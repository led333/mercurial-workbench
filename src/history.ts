import * as vscode from 'vscode';
import { Branch, Bookmark, Changeset, FileChange, firstLine, hasPendingBranch, shortNode } from './hg';
import { layoutGraph } from './lanes';
import { Repository, fileLabels } from './repository';

export const historyViewId = 'hg.history';

interface HistoryRef {
  id: string;
  label: string;
  nodes: string[];
}

export class HistoryView implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private repositories: Repository[] = [];
  private root?: string;
  private scope = '';
  private limit = 0;
  private changesets: Changeset[] = [];
  private readonly files = new Map<string, Promise<FileChange[]>>();
  private generation = 0;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onRepositorySelected: (repository: Repository) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'history.css'));
    const script = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'history.js'));
    view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${view.webview.cspSource}; style-src ${view.webview.cspSource}">
  <link rel="stylesheet" href="${css}">
  <title>Mercurial History</title>
  <script defer src="${script}"></script>
</head>
<body>
  <div class="summary">
    <select id="repository" aria-label="Mercurial repository" hidden></select>
    <div id="position" aria-live="polite"></div>
    <select id="scope" aria-label="Filter history by branch or bookmark" hidden></select>
  </div>
  <p id="message" role="status">Loading Mercurial history…</p>
  <div id="graph" aria-label="Changeset graph"></div>
  <button id="more" type="button" class="more" hidden>Load older changesets</button>
</body>
</html>`;

    const subscription = view.webview.onDidReceiveMessage(message => {
      switch (message?.action) {
        case 'ready':
          void this.refresh();
          break;
        case 'repository': {
          const selected = this.repositories.find(candidate => candidate.hg.root === message.value);
          if (selected) {
            this.onRepositorySelected(selected);
          }
          break;
        }
        case 'scope':
          if (typeof message.value === 'string') {
            this.scope = message.value;
            this.limit = 0;
            void this.refresh();
          }
          break;
        case 'more':
          this.limit = (this.limit || this.pageSize()) + this.pageSize();
          void this.refresh();
          break;
        case 'files':
          void this.sendChangedFiles(view, message).catch(this.onError);
          break;
        case 'openDiff':
          if (typeof message.path === 'string') {
            void this.openDiff(message, message.path).catch(this.onError);
          }
          break;
      }
    });
    const visibility = view.onDidChangeVisibility(() => {
      if (view.visible) {
        void this.refresh();
      }
    });
    view.onDidDispose(() => {
      subscription.dispose();
      visibility.dispose();
      if (this.view === view) {
        this.view = undefined;
      }
    });
  }

  setRepositories(repositories: Repository[], selected?: Repository): void {
    this.repositories = repositories;
    const root = selected?.hg.root;
    if (this.root !== root) {
      this.scope = '';
      this.limit = 0;
      this.changesets = [];
      this.files.clear();
      this.root = root;
    }
    void this.refresh();
  }

  changeset(context: unknown): { repository: Repository; revision: Changeset } | undefined {
    if (!context || typeof context !== 'object' || !('hgRoot' in context) || context.hgRoot !== this.root ||
      !('hgNode' in context) || typeof context.hgNode !== 'string') {
      return;
    }

    const repository = this.repositories.find(candidate => candidate.hg.root === this.root);
    const revision = this.changesets.find(candidate => candidate.node === context.hgNode);
    if (repository && revision) {
      return { repository, revision };
    }
  }

  private changedFiles(repository: Repository, revision: Changeset): Promise<FileChange[]> {
    const cached = this.files.get(revision.node);
    if (cached) {
      return cached;
    }

    const request = repository.hg.changedFiles(revision).catch(error => {
      if (this.files.get(revision.node) === request) {
        this.files.delete(revision.node);
      }
      throw error;
    });
    this.files.set(revision.node, request);
    return request;
  }

  private async sendChangedFiles(view: vscode.WebviewView, context: unknown): Promise<void> {
    const target = this.changeset(context);
    if (!target) {
      return;
    }
    const { repository, revision } = target;
    let response: { files: (FileChange & { label: string })[] } | { error: string };
    try {
      const files = await this.changedFiles(repository, revision);
      response = { files: files.map(file => ({ ...file, label: fileLabels[file.status] })) };
    } catch (error) {
      response = { error: error instanceof Error ? error.message : String(error) };
    }
    if (this.view === view && this.changeset(context)?.repository === repository) {
      await view.webview.postMessage({ action: 'files', root: repository.hg.root, node: revision.node, ...response });
    }
  }

  private async openDiff(context: unknown, path: string): Promise<void> {
    const target = this.changeset(context);
    if (target) {
      const { repository, revision } = target;
      const files = await this.changedFiles(repository, revision);
      const file = files.find(candidate => candidate.path === path);
      if (file && this.changeset(context)?.repository === repository) {
        await repository.openRevisionDiff(revision, file);
      }
    }
  }

  private pageSize(): number {
    return Math.max(10, Math.min(250, vscode.workspace.getConfiguration('hg').get<number>('historyPageSize', 75)));
  }

  async refresh(): Promise<void> {
    const generation = ++this.generation;
    const view = this.view;
    if (!view?.visible) {
      return;
    }

    const repositories = this.repositories.map(repository => [repository.hg.root, repository.name]);
    const repository = this.repositories.find(candidate => candidate.hg.root === this.root);
    const state = repository?.state;
    const bookmark = repository?.activeBookmark;
    const position = state && {
      label: bookmark ? `${bookmark} · ${state.branch}` : state.branch,
      revision: state.parents.map(parent => shortNode(parent.node)).join(' + ') || 'No changesets',
      note: state.rebasing ? 'Rebase in progress'
        : state.parents.length === 2 ? 'Merge in progress'
        : state.unresolved.length ? 'Unresolved conflicts'
        : hasPendingBranch(state) ? 'First commit pending' : '',
    };

    let data;
    try {
      if (!repository || !state) {
        data = { message: repository?.error ?? (repository ? 'Loading Mercurial history…' : 'Open a Mercurial repository.') };
      } else {
        const { branches, heads } = await repository.hg.references();
        const refs = historyRefs(branches, heads, state.bookmarks);
        const selected = refs.find(ref => ref.id === this.scope);
        const limit = this.limit || this.pageSize();
        const changesets = await repository.hg.history(limit + 1, selected?.nodes);
        if (generation !== this.generation) {
          return;
        }

        this.scope = selected?.id ?? '';
        this.changesets = changesets.slice(0, limit);
        const parentNodes = new Set(state.parents.map(parent => parent.node));
        const headNodes = new Set([...heads, ...branches].map(head => head.node));
        const lanes = layoutGraph(this.changesets);
        data = {
          refs,
          scope: this.scope,
          rows: this.changesets.map((changeset, index) => ({
            node: changeset.node,
            rev: changeset.rev,
            shortNode: shortNode(changeset.node),
            title: firstLine(changeset.desc),
            author: changeset.user,
            date: changeset.date[0],
            canBackout: changeset.parents.length < 2,
            current: parentNodes.has(changeset.node),
            branch: changeset.branch,
            labels: [
              ...(headNodes.has(changeset.node) ? [{ kind: 'branch', name: changeset.branch }] : []),
              ...changeset.bookmarks.map(name => ({ kind: 'bookmark', name })),
              ...changeset.tags.filter(tag => tag !== 'tip').map(name => ({ kind: 'tag', name })),
            ],
            graph: lanes[index],
          })),
          more: changesets.length > limit,
          message: changesets.length ? '' : 'No changesets yet. Make your first commit in Source Control.',
        };
      }
    } catch (error) {
      data = { message: error instanceof Error ? error.message : String(error) };
    }
    if (generation === this.generation) {
      if (!('rows' in data)) {
        this.changesets = [];
      }
      const visibleNodes = new Set(this.changesets.map(changeset => changeset.node));
      for (const node of this.files.keys()) {
        if (!visibleNodes.has(node)) {
          this.files.delete(node);
        }
      }
      await view.webview.postMessage({ ...data, repositories, root: this.root, position });
    }
  }
}

function historyRefs(branches: Branch[], heads: Changeset[], bookmarks: Bookmark[]): HistoryRef[] {
  return [
    ...branches.map(branch => ({
      id: `branch:${branch.branch}`,
      label: `Branch · ${branch.branch}${branch.closed ? ' (closed)' : ''}`,
      nodes: [...new Set([branch.node, ...heads.filter(head => head.branch === branch.branch).map(head => head.node)])],
    })),
    ...bookmarks.map(bookmark => ({
      id: `bookmark:${bookmark.bookmark}`,
      label: `Bookmark · ${bookmark.bookmark}`,
      nodes: [bookmark.node],
    })),
  ];
}
