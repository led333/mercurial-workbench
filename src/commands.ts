import * as vscode from 'vscode';
import { Branch, Changeset, FileChange, HgError, WorkingCopy, firstLine, hasPendingBranch, shortNode } from './hg';
import { HgResource, Repository, fileLabels } from './repository';

interface TargetItem extends vscode.QuickPickItem {
  node: string;
  updateName: string;
}

export async function chooseTarget(repository: Repository, placeHolder: string): Promise<TargetItem | undefined> {
  const items = await referenceTargets(repository);
  if (!items.length) {
    throw new Error('This repository has no changesets to select.');
  }
  return vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true, matchOnDetail: true });
}

async function referenceTargets(repository: Repository): Promise<TargetItem[]> {
  const { branches, heads } = await repository.hg.references();
  const headItems: TargetItem[] = branches.flatMap(branch => {
    const branchHeads = heads.filter(head => head.branch === branch.branch);
    if (!branchHeads.length) {
      return [branchItem(branch)];
    }
    return branchHeads.map(head => branchItem(branch, head));
  });
  const bookmarks: TargetItem[] = (repository.state?.bookmarks ?? []).map(bookmark => ({
    label: bookmark.bookmark,
    description: `Bookmark · ${bookmark.rev}:${shortNode(bookmark.node)}${bookmark.active ? ' · active' : ''}`,
    node: bookmark.node,
    updateName: bookmark.bookmark,
  }));
  return [...bookmarks, ...headItems];
}

function branchItem(branch: Branch, head?: Changeset): TargetItem {
  const { node, rev } = head ?? branch;
  return {
    label: branch.branch,
    description: `${branch.closed ? 'Closed branch' : 'Named branch'} · ${rev}:${shortNode(node)}`,
    detail: head && firstLine(head.desc),
    node,
    updateName: node,
  };
}

function requireReady(state: WorkingCopy): void {
  if (state.rebasing) {
    throw new Error('Continue or abort the rebase first.');
  }
  if (state.parents.length > 1) {
    throw new Error('Commit or abort the merge first.');
  }
  if (state.unresolved.length) {
    throw new Error('Resolve the working copy conflicts first.');
  }
}

function requireClean(state: WorkingCopy): void {
  requireReady(state);
  if (hasPendingBranch(state)) {
    throw new Error('Make the first commit on the new named branch or use Reset Working Copy before continuing.');
  }
  if (state.files.some(file => file.status !== '?')) {
    throw new Error('Commit or discard tracked changes before continuing.');
  }
}

function currentNode(state: WorkingCopy): string {
  const node = state.parents[0]?.node;
  if (!node) {
    throw new Error('Make a first commit before using this command.');
  }
  return node;
}

async function confirm(title: string, detail: string, label: string): Promise<boolean> {
  return await vscode.window.showWarningMessage(title, { modal: true, detail }, label) === label;
}

async function mutate(
  repository: Repository,
  title: string,
  operation: (state: WorkingCopy) => Promise<unknown>,
  success?: string,
): Promise<void> {
  try {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Mercurial · ${title}`,
    }, () => repository.run(operation));
  } catch (error) {
    if (error instanceof HgError && error.code === 1 && repository.state?.unresolved.length) {
      void vscode.window.showWarningMessage('Mercurial has unresolved conflicts. Edit the files in the Conflicts group, then mark them as resolved.');
      return;
    }
    throw error;
  }
  if (success) {
    void vscode.window.showInformationMessage(success);
  }
}

export async function commit(repository: Repository): Promise<void> {
  const input = repository.scm.inputBox;
  const message = input.value.trim() ? input.value : await vscode.window.showInputBox({
    title: 'Mercurial Commit',
    prompt: 'Enter the commit message',
    validateInput: value => value.trim() ? undefined : 'Enter a commit message.',
  });
  if (!message?.trim()) {
    return;
  }
  await mutate(repository, 'Committing', async state => {
    if (state.rebasing) {
      throw new Error('Continue the rebase to finish its changesets.');
    }
    if (state.unresolved.length) {
      throw new Error('Mark resolved files before committing.');
    }
    if (state.files.some(file => file.status === '!')) {
      throw new Error('Use Record All Deletions (+) in Changes or Record Deletion on individual missing files before committing.');
    }
    await repository.hg.commit(message);
    if (input.value === message) {
      input.value = '';
    }
  }, 'Mercurial commit created.');
}

export async function pull(repository: Repository, update: boolean): Promise<void> {
  await mutate(repository, update ? 'Pulling and updating' : 'Pulling changesets', state => {
    if (update) {
      requireClean(state);
    }
    return repository.hg.pull(update);
  }, update ? 'Mercurial pull and update complete.' : 'Mercurial pull complete.');
}

export async function push(repository: Repository, newBranch: boolean): Promise<void> {
  const initial = await repository.hg.workingCopy();
  requireReady(initial);
  const node = currentNode(initial);
  const active = initial.bookmarks.find(bookmark => bookmark.active);
  if (active && active.node !== node) {
    throw new Error('The active bookmark points to another changeset. Update to the bookmark before pushing.');
  }
  if (newBranch && !await confirm(
    `Allow a new named branch on the remote?`,
    `Push ${shortNode(node)} on ${initial.parents[0].branch} and its ancestors. Mercurial will allow new named branches included in these changesets.`,
    'Push New Branch',
  )) {
    return;
  }
  let output = '';
  await mutate(repository, 'Pushing', async state => {
    requireReady(state);
    const bookmark = state.bookmarks.find(candidate => candidate.active);
    if (currentNode(state) !== node || active?.bookmark !== bookmark?.bookmark || active?.node !== bookmark?.node) {
      throw new Error('The active changeset or bookmark changed. Try push again.');
    }
    output = await repository.hg.push(Boolean(bookmark), newBranch);
  });
  if (repository.state?.unresolved.length) {
    return;
  }
  void vscode.window.showInformationMessage(!active && /\bno changes found\b/.test(output) ? 'No new Mercurial changesets to push.' : 'Mercurial push complete.');
}

export async function switchTo(repository: Repository): Promise<void> {
  type SwitchItem = vscode.QuickPickItem & { create?: 'branch' | 'bookmark' };
  const targets = await referenceTargets(repository);
  const items: (SwitchItem | TargetItem)[] = [
    { label: '$(add) Create Named Branch…', create: 'branch' },
  ];
  if (repository.state?.parents.length) {
    items.push({ label: '$(bookmark) Create Bookmark…', create: 'bookmark' });
  }
  if (targets.length) {
    items.push({ label: 'Branches and bookmarks', kind: vscode.QuickPickItemKind.Separator });
    items.push(...targets);
  }
  const choice = await vscode.window.showQuickPick(items, {
    placeHolder: 'Create a branch or bookmark, or switch to an existing one',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (choice && 'node' in choice) {
    await updateTo(repository, choice.updateName, choice.node);
  } else if (choice?.create) {
    await createReference(repository, choice.create === 'bookmark');
  }
}

async function updateTo(repository: Repository, revision: string, node = revision): Promise<void> {
  await mutate(repository, `Updating to ${shortNode(node)}`, state => {
    requireClean(state);
    if (revision !== node && !state.bookmarks.some(bookmark => bookmark.bookmark === revision && bookmark.node === node)) {
      throw new Error('The selected bookmark moved. Select it again.');
    }
    return repository.hg.update(revision);
  });
}

export async function createReference(repository: Repository, bookmark: boolean): Promise<void> {
  const title = bookmark ? 'Create Bookmark' : 'Create Named Branch';
  const input = await vscode.window.showInputBox({
    title,
    prompt: bookmark ? 'Name for the movable reference at the current changeset' : 'Name to record on the next commit',
    validateInput: value => value.trim() ? undefined : 'Enter a name.',
  });
  const name = input?.trim();
  if (name) {
    await mutate(repository, title, state => {
      requireReady(state);
      if (bookmark) {
        currentNode(state);
        return repository.hg.bookmark(name);
      }
      if (state.branch === name || state.parents[0]?.branch === name) {
        throw new Error(`The named branch "${name}" already exists.`);
      }
      return repository.hg.branch(name);
    });
  }
}

export async function reset(repository: Repository): Promise<void> {
  const choice = await vscode.window.showQuickPick([
    { label: 'Discard edits at the current changeset', current: true },
    { label: 'Reset to a branch head or bookmark…', current: false },
  ], { placeHolder: 'Choose how to reset the working copy' });
  if (!choice) {
    return;
  }

  if (choice.current) {
    const state = await repository.hg.workingCopy();
    requireReady(state);
    await resetTo(repository, state.parents[0]?.node ?? 'null', state.parents[0]?.node ?? 'null', true);
  } else {
    const target = await chooseTarget(repository, 'Select a reset destination');
    if (target) {
      await resetTo(repository, target.updateName, target.node);
    }
  }
}

async function resetTo(repository: Repository, target: string, node = target, stay = false): Promise<void> {
  const destination = node === 'null' ? 'the empty changeset' : shortNode(node);
  if (!await confirm(
    `Reset the working copy to ${destination}?`,
    'This discards uncommitted changes to tracked files. Existing changesets, branch heads and untracked files are kept.',
    'Reset Working Copy',
  )) {
    return;
  }
  await mutate(repository, 'Resetting the working copy', state => {
    requireReady(state);
    if (stay && (state.parents[0]?.node ?? 'null') !== node) {
      throw new Error('The working copy parent changed. Review the reset destination again.');
    }
    if (target !== node && !state.bookmarks.some(bookmark => bookmark.bookmark === target && bookmark.node === node)) {
      throw new Error('The selected bookmark moved. Select it again.');
    }
    return repository.hg.update(target, true);
  });
}

export async function merge(repository: Repository, revision?: string): Promise<void> {
  const destination = revision ?? (await chooseTarget(repository, 'Select changeset to merge into the current changeset'))?.node;
  if (destination) {
    await mutate(repository, `Merging ${shortNode(destination)}`, state => {
      requireClean(state);
      if (currentNode(state) === destination) {
        throw new Error('Select a changeset other than the current one.');
      }
      return repository.hg.merge(destination);
    }, 'Merge ready. Commit the merged working copy in Source Control.');
  }
}

export async function rebase(repository: Repository, revision?: string): Promise<void> {
  const destination = revision ?? (await chooseTarget(repository, 'Select the new base for the current line of changesets'))?.node;
  if (!destination) {
    return;
  }
  const state = await repository.hg.workingCopy();
  requireClean(state);
  const source = currentNode(state);
  if (source === destination) {
    throw new Error('Select a changeset other than the current one.');
  }
  if (!await confirm(
    `Rebase ${shortNode(source)} onto ${shortNode(destination)}?`,
    'This rewrites the current changeset and its ancestors that are outside the destination history. Mercurial protects public changesets.',
    'Rebase',
  )) {
    return;
  }
  await mutate(repository, 'Rebasing', latest => {
    requireClean(latest);
    if (currentNode(latest) !== source) {
      throw new Error('The working copy parent changed. Select the rebase destination again.');
    }
    return repository.hg.rebase(source, destination);
  }, 'Mercurial rebase complete.');
}

export async function finishRebase(repository: Repository, abort: boolean): Promise<void> {
  if (abort && !await confirm(
    'Abort the current rebase?',
    'Mercurial restores the pre-rebase working copy and discards changes made while resolving rebase conflicts.',
    'Abort Rebase',
  )) {
    return;
  }
  await mutate(repository, abort ? 'Aborting rebase' : 'Continuing rebase', state => {
    if (!state.rebasing) {
      throw new Error('No rebase is in progress.');
    }
    if (!abort && state.unresolved.length) {
      throw new Error('Mark resolved files before continuing the rebase.');
    }
    return abort ? repository.hg.abortRebase() : repository.hg.continueRebase();
  }, abort ? 'Mercurial rebase aborted.' : 'Mercurial rebase complete.');
}

export async function abortMerge(repository: Repository): Promise<void> {
  if (await confirm('Abort the current merge?', 'Uncommitted merge changes will be discarded.', 'Abort Merge')) {
    await mutate(repository, 'Aborting merge', state => {
      if (state.rebasing || state.parents.length !== 2) {
        throw new Error('No merge is in progress.');
      }
      return repository.hg.abortMerge();
    }, 'Mercurial merge aborted.');
  }
}

type FileAction = 'add' | 'recordDelete' | 'markResolved';

export async function changeFiles(resources: HgResource[], action: FileAction): Promise<void> {
  const byRepository = new Map<Repository, string[]>();
  for (const resource of resources) {
    const paths = byRepository.get(resource.repository) ?? [];
    paths.push(resource.file.path);
    byRepository.set(resource.repository, paths);
  }
  for (const [repository, paths] of byRepository) {
    await changeFileStatus(repository, action, paths);
  }
}

export async function changeFileStatus(repository: Repository, action: FileAction, paths?: string[]): Promise<void> {
  await mutate(repository, 'Updating file status', async state => {
    const unresolved = new Set(state.unresolved);
    const expected = action === 'add' ? '?' : '!';
    const eligible = action === 'markResolved' ? unresolved : new Set(
      state.files.filter(file => file.status === expected && !unresolved.has(file.path)).map(file => file.path),
    );
    const selected = paths ? [...new Set(paths.filter(file => eligible.has(file)))] : [...eligible];
    if (selected.length) {
      await repository.hg[action](selected);
    } else if (paths) {
      throw new Error('The selected files changed status. Refresh Source Control and try again.');
    }
  });
}

export const changesetActions = ['details', 'copy', 'update', 'merge', 'rebase', 'reset', 'backout'] as const;
type ChangesetAction = (typeof changesetActions)[number];

export async function showChangeset(repository: Repository, revision: Changeset): Promise<void> {
  const files = await repository.hg.changedFiles(revision);
  type Item = vscode.QuickPickItem & { action?: ChangesetAction; file?: FileChange };
  const actions: Item[] = [
    { label: '$(info) Commit details', action: 'details', description: revision.phase },
    { label: '$(copy) Copy changeset hash', action: 'copy' },
    { label: '$(git-commit) Update to this changeset', action: 'update' },
    { label: '$(git-merge) Merge into current changeset', action: 'merge' },
    { label: '$(git-pull-request) Rebase current line onto this changeset', action: 'rebase' },
    { label: '$(discard) Reset working copy here…', action: 'reset' },
  ];
  if (revision.parents.length < 2) {
    actions.push({ label: '$(history) Back out this changeset', action: 'backout' });
  }
  const choice = await vscode.window.showQuickPick<Item>([
    ...actions,
    { label: 'Changed files', kind: vscode.QuickPickItemKind.Separator },
    ...files.map(file => ({ label: file.path, description: fileLabels[file.status], detail: file.source, file })),
  ], {
    title: `${revision.rev}:${shortNode(revision.node)} · ${firstLine(revision.desc)}`,
    placeHolder: 'Choose an action or a file to view its diff',
    matchOnDescription: true,
  });

  if (choice?.file) {
    await repository.openRevisionDiff(revision, choice.file);
  } else if (choice?.action) {
    await runChangesetAction(repository, revision, choice.action);
  }
}

export async function runChangesetAction(repository: Repository, revision: Changeset, action: ChangesetAction): Promise<void> {
  switch (action) {
    case 'details':
      await vscode.window.showInformationMessage(firstLine(revision.desc), {
        modal: true,
        detail: [
          revision.node,
          `Branch: ${revision.branch}`,
          `Author: ${revision.user}`,
          `Date: ${new Date(revision.date[0] * 1000).toLocaleString()}`,
          `Phase: ${revision.phase}`,
          `Parents: ${revision.parents.map(shortNode).join(', ')}`,
          '',
          revision.desc,
        ].join('\n'),
      });
      break;
    case 'copy':
      await vscode.env.clipboard.writeText(revision.node);
      break;
    case 'update':
      await updateTo(repository, revision.node);
      break;
    case 'merge':
      await merge(repository, revision.node);
      break;
    case 'rebase':
      await rebase(repository, revision.node);
      break;
    case 'reset':
      await resetTo(repository, revision.node);
      break;
    case 'backout': {
      if (revision.parents.length >= 2) {
        return;
      }
      const message = `Backout ${shortNode(revision.node)}: ${firstLine(revision.desc)}`;
      await mutate(repository, 'Applying backout', async state => {
        requireClean(state);
        await repository.hg.backout(revision.node);
        repository.scm.inputBox.value ||= message;
      }, 'Backout applied to the working copy. Review and commit the changes.');
      break;
    }
  }
}
