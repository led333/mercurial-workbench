import * as path from 'node:path';
import * as vscode from 'vscode';
import { HgRepository, WorkingCopy, FileChange, Changeset, hasPendingBranch, shortNode, nullNode } from './hg';

export interface HgResource extends vscode.SourceControlResourceState {
  repository: Repository;
  file: FileChange;
}

export const fileLabels: Record<FileChange['status'], string> = {
  M: 'Modified',
  A: 'Added',
  R: 'Removed',
  '!': 'Missing',
  '?': 'Untracked',
};

const groupIds = { '!': 'missing', '?': 'unknown', R: 'removed', A: 'added', M: 'modified' };

export const revisionScheme = 'hg-revision';

interface RevisionFile {
  root: string;
  node: string;
  file: string;
}

export class RevisionContent implements vscode.TextDocumentContentProvider {
  constructor(private readonly repository: (root: string) => Repository | undefined) {}

  provideTextDocumentContent(uri: vscode.Uri): vscode.ProviderResult<string> {
    const { root, node, file } = JSON.parse(uri.query) as RevisionFile;
    return node === nullNode ? '' : this.repository(root)?.hg.cat(node, file);
  }
}

export class Repository implements vscode.Disposable {
  readonly uri: vscode.Uri;
  readonly scm: vscode.SourceControl;
  state?: WorkingCopy;
  error?: string;
  private readonly changes: vscode.SourceControlResourceGroup;
  private readonly untracked: vscode.SourceControlResourceGroup;
  private readonly conflicts: vscode.SourceControlResourceGroup;
  private readonly disposables: vscode.Disposable[];
  private pendingRefresh?: Promise<void>;
  private mutation = false;
  private disposed = false;
  private refreshTimer?: NodeJS.Timeout;

  constructor(
    readonly hg: HgRepository,
    private readonly onChange: () => void,
  ) {
    this.uri = vscode.Uri.file(hg.root);
    this.scm = vscode.scm.createSourceControl('hg', 'Mercurial', this.uri);
    this.scm.inputBox.placeholder = 'Commit message';
    this.scm.acceptInputCommand = { command: 'hg.commit', title: 'Commit', arguments: [this.uri] };
    this.conflicts = this.group('conflicts', 'Conflicts');
    this.changes = this.group('changes', 'Changes');
    this.untracked = this.group('unknown', 'Untracked');
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.uri, '**/*'));
    this.disposables = [
      this.scm, watcher, watcher.onDidChange(this.onFileChange, this),
      watcher.onDidCreate(this.onFileChange, this), watcher.onDidDelete(this.onFileChange, this),
    ];
  }

  private group(id: string, label: string): vscode.SourceControlResourceGroup {
    const group = this.scm.createResourceGroup(id, label);
    group.hideWhenEmpty = true;
    return group;
  }

  get name(): string {
    return path.basename(this.hg.root) || this.hg.root;
  }

  ownsFileGroup(group: unknown): boolean {
    return group === this.untracked || group === this.changes;
  }

  get activeBookmark(): string | undefined {
    return this.state?.bookmarks.find(bookmark => bookmark.active)?.bookmark;
  }

  scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => void this.refresh(), 450);
  }

  private onFileChange(uri: vscode.Uri): void {
    const relative = path.relative(this.hg.root, uri.fsPath).split(path.sep).join('/');
    if (relative === '.hg' || (
      relative.startsWith('.hg/') &&
      !/^\.hg\/(branch|dirstate[^/]*|bookmarks[^/]*|rebasestate|merge\/.*|store\/(00changelog[^/]*|phaseroots|obsstore))$/.test(relative)
    )) {
      return;
    }
    this.scheduleRefresh();
  }

  async refresh(): Promise<void> {
    if (this.mutation || this.disposed) {
      return;
    }
    if (this.pendingRefresh) {
      return this.pendingRefresh;
    }

    this.pendingRefresh = this.readState();
    try {
      await this.pendingRefresh;
    } finally {
      this.pendingRefresh = undefined;
    }
  }

  private async readState(): Promise<void> {
    try {
      this.state = await this.hg.workingCopy();
      this.error = undefined;
    } catch (error) {
      this.state = undefined;
      this.error = error instanceof Error ? error.message : String(error);
    }
    if (!this.disposed) {
      this.render();
      this.onChange();
    }
  }

  async run<T>(operation: (state: WorkingCopy) => Promise<T>): Promise<T> {
    if (this.mutation) {
      throw new Error('Another Mercurial operation is running in this repository.');
    }

    this.mutation = true;
    try {
      await this.pendingRefresh;
      // Refresh immediately before writing, including after a picker or confirmation.
      const state = await this.hg.workingCopy();
      return await operation(state);
    } finally {
      this.mutation = false;
      await this.refresh();
    }
  }

  private render(): void {
    const state = this.state;
    const files = state?.files ?? [];
    const conflictPaths = new Set(state?.unresolved ?? []);
    const resources = files.filter(file => !conflictPaths.has(file.path)).map(file => this.resource(file));
    this.changes.resourceStates = resources.filter(resource => resource.file.status !== '?');
    this.untracked.resourceStates = resources.filter(resource => resource.file.status === '?');
    this.conflicts.resourceStates = [...conflictPaths].map(file =>
      this.resource(files.find(change => change.path === file) ?? { path: file, status: 'M' }, true),
    );
    this.scm.count = this.changes.resourceStates.length + this.conflicts.resourceStates.length + this.untracked.resourceStates.length;
    const pendingBranch = state && hasPendingBranch(state);
    const bookmark = this.activeBookmark;
    this.scm.statusBarCommands = state ? [
      {
        command: 'hg.switch',
        title: `$(git-branch) ${pendingBranch ? state.branch : bookmark ?? state.branch}`,
        tooltip: [
          `Branch ${state.branch}`,
          bookmark && `bookmark ${bookmark}`,
          pendingBranch && 'first commit pending',
        ].filter(Boolean).join(' · '),
        arguments: [this.uri],
      },
      {
        command: 'hg.showCurrent',
        title: `$(git-commit) ${state.parents.map(parent => shortNode(parent.node)).join(' + ') || 'No changesets'}`,
        tooltip: state.rebasing ? 'Rebase in progress' : 'Working copy parent changeset',
        arguments: [this.uri],
      },
    ] : [];
  }

  private resource(file: FileChange, conflict = false): HgResource {
    const resourceUri = vscode.Uri.joinPath(this.uri, file.path);
    const command: vscode.Command = conflict || file.status === '?'
      ? { command: 'vscode.open', title: 'Open File', arguments: [resourceUri] }
      : { command: 'hg.openWorkingDiff', title: 'Open Changes', arguments: [this.uri, file] };
    return {
      repository: this, file, resourceUri, command,
      contextValue: conflict ? 'conflict' : groupIds[file.status],
      decorations: {
        tooltip: conflict ? 'Unresolved conflict' : fileLabels[file.status],
        strikeThrough: file.status === '!' || file.status === 'R',
      },
    };
  }

  async openWorkingDiff(file: FileChange): Promise<void> {
    const parent = this.state?.parents[0]?.node ?? nullNode;
    const left = this.revisionUri(file.source ?? file.path, file.status === 'A' && !file.source ? nullNode : parent);
    const right = file.status === 'R' || file.status === '!'
      ? this.revisionUri(file.path, nullNode)
      : vscode.Uri.joinPath(this.uri, file.path);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file.path)} (Mercurial)`);
  }

  async openRevisionDiff(revision: Changeset, file: FileChange): Promise<void> {
    const base = file.status === 'A' && !file.source ? nullNode : revision.parents[0] ?? nullNode;
    const left = this.revisionUri(file.source ?? file.path, base);
    const right = this.revisionUri(file.path, file.status === 'R' ? nullNode : revision.node);
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path.basename(file.path)} (${shortNode(revision.node)})`);
  }

  private revisionUri(file: string, node: string): vscode.Uri {
    return vscode.Uri.joinPath(this.uri, file).with({
      scheme: revisionScheme,
      query: JSON.stringify({ root: this.hg.root, node, file } satisfies RevisionFile),
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.disposables.forEach(item => item.dispose());
  }
}
