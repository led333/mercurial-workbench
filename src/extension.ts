import * as path from 'node:path';
import * as vscode from 'vscode';
import { findRoot, HgRepository, shortNode } from './hg';
import { HgResource, Repository, RevisionContent, revisionScheme } from './repository';
import { HistoryView, historyViewId } from './history';
import { InlineBlame } from './inlineBlame';
import * as commands from './commands';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Mercurial');
  const repositories = new Map<string, Repository>();
  let selected: Repository | undefined;
  let editorRepository: Repository | undefined;
  let discoveryGeneration = 0;

  function report(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(message);
    void vscode.window.showErrorMessage(`Mercurial: ${message}`, 'Show Output').then(choice => {
      if (choice) {
        output.show();
      }
    });
  }

  function containing(uri?: vscode.Uri): Repository | undefined {
    if (uri?.scheme !== 'file') {
      return undefined;
    }
    const matches = [...repositories.values()].filter(repository => {
      const relative = path.relative(repository.hg.root, uri.fsPath);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
    return matches.sort((a, b) => b.hg.root.length - a.hg.root.length)[0];
  }

  function updateHistory(): void {
    history.setRepositories([...repositories.values()], selected);
  }

  const inlineBlame = new InlineBlame(containing);
  const history = new HistoryView(context.extensionUri, repository => {
    selected = repository;
    updateHistory();
  }, report);

  async function discover(): Promise<void> {
    if (!vscode.workspace.isTrusted) {
      return;
    }
    const generation = ++discoveryGeneration;
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
    const roots = await Promise.all(folders.map(async folder => {
      try {
        return await findRoot(folder.uri.fsPath);
      } catch (error) {
        output.appendLine(`[${folder.uri.fsPath}] ${String(error)}`);
        return undefined;
      }
    }));
    if (generation !== discoveryGeneration) {
      return;
    }

    const uniqueRoots = new Set(roots.filter(root => root !== undefined));
    for (const [root, repository] of repositories) {
      if (!uniqueRoots.has(root)) {
        repository.dispose();
        repositories.delete(root);
      }
    }
    for (const root of uniqueRoots) {
      if (!repositories.has(root)) {
        const hg = new HgRepository(
          root,
          () => vscode.workspace.getConfiguration('hg').get<string>('path', 'hg').trim() || 'hg',
          line => output.appendLine(line),
        );
        repositories.set(root, new Repository(hg, () => {
          updateHistory();
          inlineBlame.refresh();
        }));
      }
    }

    editorRepository = containing(vscode.window.activeTextEditor?.document.uri);
    if (!selected || !repositories.has(selected.hg.root)) {
      selected = editorRepository ?? repositories.values().next().value;
    }
    updateHistory();
    inlineBlame.refresh();
    await vscode.commands.executeCommand('setContext', 'hg.available', repositories.size > 0);
    await Promise.all([...repositories.values()].map(repository => repository.refresh()));
  }

  function source(arg: unknown): Repository | undefined {
    const uri = arg instanceof vscode.Uri ? arg
      : typeof arg === 'object' && arg !== null && 'rootUri' in arg && arg.rootUri instanceof vscode.Uri ? arg.rootUri
      : undefined;
    return uri ? containing(uri) : selected;
  }

  function register(name: string, handler: (...args: unknown[]) => unknown): void {
    context.subscriptions.push(vscode.commands.registerCommand(`hg.${name}`, async (...args) => {
      try {
        return await handler(...args);
      } catch (error) {
        report(error);
      }
    }));
  }

  function repoCommand(name: string, handler: (repository: Repository) => Promise<void>): void {
    register(name, async arg => {
      const repository = source(arg);
      if (!repository) {
        throw new Error('Open a folder in a Mercurial repository.');
      }
      await handler(repository);
    });
  }

  function resources(args: unknown[]): HgResource[] {
    return args.flat().filter((arg): arg is HgResource => (
      typeof arg === 'object' && arg !== null && 'repository' in arg && arg.repository instanceof Repository && 'file' in arg
    ));
  }

  function changeGroupFiles(group: unknown, action: 'add' | 'recordDelete'): Promise<void> | undefined {
    const repository = [...repositories.values()].find(candidate => candidate.ownsFileGroup(group));
    if (repository) {
      return commands.changeFileStatus(repository, action);
    }
  }

  context.subscriptions.push(
    output,
    inlineBlame,
    { dispose: () => repositories.forEach(repository => repository.dispose()) },
    vscode.window.registerWebviewViewProvider(historyViewId, history),
    vscode.workspace.registerTextDocumentContentProvider(revisionScheme, new RevisionContent(root => repositories.get(root))),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void discover().catch(report)),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void discover().catch(report)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('hg')) {
        void discover().catch(report);
      }
    }),
    vscode.window.onDidChangeWindowState(event => {
      if (event.focused) {
        repositories.forEach(repository => repository.scheduleRefresh());
      }
    }),
    vscode.window.onDidEndTerminalShellExecution(event => {
      // The terminal can run hg through aliases and task scripts.
      const repository = containing(event.execution.cwd);
      if (repository) {
        repository.scheduleRefresh();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(editor => {
      const repository = containing(editor?.document.uri);
      if (repository && repository !== editorRepository) {
        selected = repository;
        updateHistory();
      }
      editorRepository = repository;
    }),
  );

  register('refresh', () => discover());
  register('output', () => output.show());
  register('gitGuide', async () => {
    const guide = vscode.Uri.joinPath(context.extensionUri, 'docs', 'git-to-hg.md');
    try {
      await vscode.commands.executeCommand('markdown.showPreview', guide);
    } catch {
      await vscode.window.showTextDocument(guide);
    }
  });
  register('openWorkingDiff', async (arg, file) => {
    await source(arg)?.openWorkingDiff(file as HgResource['file']);
  });
  register('openFile', async (...args) => {
    for (const resource of resources(args)) {
      await vscode.commands.executeCommand('vscode.open', resource.resourceUri);
    }
  });
  register('add', (...args) => commands.changeFiles(resources(args), 'add'));
  register('addAll', group => changeGroupFiles(group, 'add'));
  register('recordDelete', (...args) => commands.changeFiles(resources(args), 'recordDelete'));
  register('recordDeleteAll', group => changeGroupFiles(group, 'recordDelete'));
  register('resolve', (...args) => commands.changeFiles(resources(args), 'markResolved'));
  for (const action of commands.changesetActions) {
    register(`history.${action}`, async context => {
      const target = history.changeset(context);
      if (target) {
        await commands.runChangesetAction(target.repository, target.revision, action);
      }
    });
  }

  repoCommand('commit', commands.commit);
  repoCommand('pull', repository => commands.pull(repository, true));
  repoCommand('pullOnly', repository => commands.pull(repository, false));
  repoCommand('push', repository => commands.push(repository, false));
  repoCommand('pushNewBranch', repository => commands.push(repository, true));
  repoCommand('switch', commands.switchTo);
  repoCommand('bookmark', repository => commands.createReference(repository, true));
  repoCommand('branch', repository => commands.createReference(repository, false));
  repoCommand('reset', commands.reset);
  repoCommand('merge', commands.merge);
  repoCommand('mergeAbort', commands.abortMerge);
  repoCommand('rebase', commands.rebase);
  repoCommand('rebaseContinue', repository => commands.finishRebase(repository, false));
  repoCommand('rebaseAbort', repository => commands.finishRebase(repository, true));
  repoCommand('showCurrent', async repository => {
    const parents = repository.state?.parents ?? [];
    if (!parents.length) {
      void vscode.window.showInformationMessage('This Mercurial repository has no checked-out changeset.');
      return;
    }
    const parent = parents.length === 1 ? parents[0] : (await vscode.window.showQuickPick(
      parents.map((parent, index) => ({
        label: shortNode(parent.node), description: index === 0 ? 'First parent' : 'Merge parent', parent,
      })), { placeHolder: 'Choose a working copy parent' },
    ))?.parent;
    if (parent) {
      await commands.showChangeset(repository, parent);
    }
  });

  void discover().catch(report);
}
