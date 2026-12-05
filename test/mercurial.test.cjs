const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, mkdir, readFile, realpath, rm, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { test } = require('node:test');
const { HgRepository, findRoot, hasPendingBranch, workingNode } = require('../out/hg');
const { layoutGraph } = require('../out/lanes');

const executable = process.env.HG_TEST_PATH ?? 'hg';
process.env.HGRCPATH = '';
process.env.HGUSER = 'Mercurial Workbench Tests <test@example.invalid>';
process.env.HGPLAIN = '1';
process.env.HGENCODING = 'UTF-8';

function hg(root, ...args) {
  return execFileSync(executable, ['--noninteractive', ...args], { cwd: root, encoding: 'utf8' });
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'mercurial-workbench-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  hg(root, 'init');
  const repository = new HgRepository(root, () => executable);
  await writeFile(join(root, 'base.txt'), 'original\n');
  await repository.add(['base.txt']);
  await repository.commit('Initial commit');
  const base = (await repository.workingCopy()).parents[0];
  return { root, repository, base };
}

async function addCommit(root, repository, file, content, message) {
  await writeFile(join(root, file), content);
  await repository.add([file]);
  await repository.commit(message);
  return (await repository.workingCopy()).parents[0];
}

test('annotate preserves committed authors after local insertions and handles binary files', async t => {
  const { root, repository, base } = await setup(t);
  const file = '- заметки [1].txt';
  const first = await addCommit(root, repository, file, 'first\r\nsecond\r\n', 'Write notes\n\nFull message here');
  await writeFile(join(root, file), 'first\r\nrevised\r\n');
  hg(root, 'commit', '--user', 'Second Author <second@example.invalid>', '--message', 'Revise notes');
  const [second] = (await repository.workingCopy()).parents;
  await writeFile(join(root, file), 'inserted\r\nfirst\r\nrevised\r\n');
  const lines = await repository.annotate(file);

  assert.deepEqual(lines.map(line => line.node), [workingNode, first.node, second.node]);
  assert.deepEqual(lines.map(line => line.line), ['inserted\r\n', 'first\r\n', 'revised\r\n']);
  assert.equal(lines[1].user, base.user);
  assert.equal(lines[1].desc, 'Write notes');
  assert.equal(lines[2].user, 'Second Author <second@example.invalid>');
  assert.deepEqual(lines[2].date, second.date);

  await writeFile(join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
  await repository.add(['binary.dat']);
  assert.deepEqual(await repository.annotate('binary.dat'), []);
});

test('SCM paths, working-copy status, bookmarks and reset', async t => {
  const { root, repository, base } = await setup(t);
  await mkdir(join(root, 'child'));
  assert.equal(await findRoot(join(root, 'child')), await realpath(root));
  await writeFile(join(root, 'base.txt'), 'modified\n');
  await writeFile(join(root, '- заметки [1].txt'), 'new\n');
  assert.deepEqual((await repository.workingCopy()).files.map(file => file.status), ['M', '?']);
  await assert.rejects(repository.update(base.node), /uncommitted changes/);
  await repository.update(base.node, true);
  assert.equal(await readFile(join(root, 'base.txt'), 'utf8'), 'original\n');
  assert.equal(await readFile(join(root, '- заметки [1].txt'), 'utf8'), 'new\n');

  await repository.bookmark('notes');
  await repository.add(['- заметки [1].txt']);
  await repository.commit('Add a Unicode path\n\nSecond line');
  const { bookmarks, parents: [next] } = await repository.workingCopy();
  assert.equal(bookmarks.find(bookmark => bookmark.active).node, next.node);
  assert.equal(await repository.cat(next.node, '- заметки [1].txt'), 'new\n');
  assert.deepEqual((await repository.changedFiles(next)).map(file => file.path), ['- заметки [1].txt']);

  await unlink(join(root, '- заметки [1].txt'));
  await repository.recordDelete(['- заметки [1].txt']);
  assert.equal((await repository.workingCopy()).files[0].status, 'R');
  await repository.update(base.node, true);
  await writeFile(join(root, '- заметки [1].txt'), 'do not overwrite\n');
  await assert.rejects(repository.update(next.node, true), /overwrite an untracked or ignored path/);
  assert.equal(await readFile(join(root, '- заметки [1].txt'), 'utf8'), 'do not overwrite\n');
  await unlink(join(root, '- заметки [1].txt'));

  await repository.update('notes');
  assert.equal((await repository.workingCopy()).bookmarks.find(bookmark => bookmark.active).bookmark, 'notes');
  assert.equal((await repository.history(10, [base.node])).length, 1);
});

test('a new named branch preserves edits and can be recorded with a branch-only commit', async t => {
  const { root, repository, base } = await setup(t);
  const file = join(root, 'base.txt');
  await writeFile(file, 'local edit\n');

  await repository.branch('feature/experiment');
  const pending = await repository.workingCopy();
  assert.equal(pending.branch, 'feature/experiment');
  assert.equal(pending.parents[0].node, base.node);
  assert.equal(hasPendingBranch(pending), true);
  assert.equal(await readFile(file, 'utf8'), 'local edit\n');

  await writeFile(file, 'original\n');
  await repository.commit('Start feature branch');
  const recorded = await repository.workingCopy();
  assert.equal(recorded.parents[0].branch, 'feature/experiment');
  assert.equal(hasPendingBranch(recorded), false);
  assert.ok((await repository.references()).branches.some(branch => branch.branch === 'feature/experiment'));
});

test('named branches, merge conflicts and both graph edges', async t => {
  const { root, repository, base } = await setup(t);
  await repository.branch('experiment');
  await writeFile(join(root, 'base.txt'), 'experiment\n');
  await repository.commit('Change file on experiment');
  const experiment = (await repository.workingCopy()).parents[0];
  await repository.update(base.node);
  await writeFile(join(root, 'base.txt'), 'default\n');
  await repository.commit('Change file on default');
  const defaultHead = (await repository.workingCopy()).parents[0];
  assert.deepEqual((await repository.references()).heads.map(head => head.branch), ['default', 'experiment']);

  await assert.rejects(repository.merge(experiment.node), error => error.code === 1);
  assert.deepEqual((await repository.workingCopy()).unresolved, ['base.txt']);
  await repository.abortMerge();
  assert.equal(await readFile(join(root, 'base.txt'), 'utf8'), 'default\n');

  await assert.rejects(repository.merge(experiment.node), error => error.code === 1);
  await writeFile(join(root, 'base.txt'), 'resolved\n');
  await repository.markResolved(['base.txt']);
  assert.deepEqual((await repository.workingCopy()).unresolved, []);
  await repository.commit('Merge experiment into default');
  const changesets = await repository.history(4);
  assert.deepEqual(changesets[0].parents, [defaultHead.node, experiment.node]);
  assert.equal(layoutGraph(changesets)[0].below.length, 2);

  const sameNamedHead = (await repository.references()).heads;
  assert.ok(sameNamedHead.some(head => head.node === experiment.node));
});

test('rebase keeps the named branch and leaves a sibling changeset in place', async t => {
  const { root, repository, base } = await setup(t);
  await repository.branch('feature');
  const feature = await addCommit(root, repository, 'feature.txt', 'feature\n', 'Add feature');
  await repository.bookmark('move-me');
  await repository.update(base.node);
  const target = await addCommit(root, repository, 'target.txt', 'target\n', 'Advance default');
  await repository.update(base.node);
  await repository.branch('sibling');
  const sibling = await addCommit(root, repository, 'sibling.txt', 'sibling\n', 'Add sibling');
  await repository.update('move-me');
  await repository.rebase(feature.node, target.node);
  const state = await repository.workingCopy();
  assert.equal(state.branch, 'feature');
  assert.deepEqual(state.parents[0].parents, [target.node]);
  assert.equal(state.bookmarks.find(bookmark => bookmark.bookmark === 'move-me').node, state.parents[0].node);
  assert.ok((await repository.history(10)).some(node => node.node === sibling.node));
});

test('rebase can continue or abort after a conflict', async t => {
  const { root, repository, base } = await setup(t);
  await writeFile(join(root, 'base.txt'), 'target\n');
  await repository.commit('Target change');
  const target = (await repository.workingCopy()).parents[0];
  await repository.update(base.node);
  await writeFile(join(root, 'base.txt'), 'local\n');
  await repository.commit('Local change');
  const local = (await repository.workingCopy()).parents[0];

  await assert.rejects(repository.rebase(local.node, target.node), error => error.code === 1);
  assert.equal((await repository.workingCopy()).rebasing, true);
  await repository.abortRebase();
  assert.equal((await repository.workingCopy()).parents[0].node, local.node);
  assert.deepEqual((await repository.workingCopy()).unresolved, []);

  await assert.rejects(repository.rebase(local.node, target.node), error => error.code === 1);
  await writeFile(join(root, 'base.txt'), 'merged\n');
  await repository.markResolved(['base.txt']);
  await repository.continueRebase();
  assert.equal((await repository.workingCopy()).rebasing, false);
  assert.deepEqual((await repository.workingCopy()).parents[0].parents, [target.node]);
});

test('local pull and push use the configured remote and can push a bookmark', async t => {
  const { root, repository, base } = await setup(t);
  const remoteRoot = await mkdtemp(join(tmpdir(), 'mercurial-workbench-remote-'));
  t.after(() => rm(remoteRoot, { recursive: true, force: true }));
  const remote = new HgRepository(remoteRoot, () => executable);
  hg(root, 'clone', '.', remoteRoot);
  await writeFile(join(root, '.hg', 'hgrc'), `[paths]\ndefault = ${remoteRoot}\n`);

  const incoming = await addCommit(remoteRoot, remote, 'incoming.txt', 'incoming\n', 'Incoming');
  await repository.pull(false);
  assert.equal((await repository.workingCopy()).parents[0].node, base.node);
  await repository.pull(true);
  assert.equal((await repository.workingCopy()).parents[0].node, incoming.node);

  await repository.bookmark('outgoing');
  const outgoing = await addCommit(root, repository, 'outgoing.txt', 'outgoing\n', 'Outgoing');
  await repository.push(true, false);
  const remoteBookmark = (await remote.workingCopy()).bookmarks.find(bookmark => bookmark.bookmark === 'outgoing');
  assert.equal(remoteBookmark.node, outgoing.node);
  await repository.push(true, false);

  await repository.update(incoming.node);
  await repository.update(outgoing.node);
  await addCommit(remoteRoot, remote, 'divergent.txt', 'remote head\n', 'Advance the remote head');
  await assert.rejects(repository.pull(true), /multiple heads/);
  assert.equal((await repository.workingCopy()).parents[0].node, outgoing.node);
});

test('backout prepares changes for review without making a commit', async t => {
  const { root, repository, base } = await setup(t);
  await writeFile(join(root, 'base.txt'), 'changed\n');
  await repository.commit('Change the file');
  const [change] = (await repository.workingCopy()).parents;
  await repository.backout(change.node);
  const state = await repository.workingCopy();
  assert.equal(state.parents[0].node, change.node);
  assert.equal(await readFile(join(root, 'base.txt'), 'utf8'), await repository.cat(base.node, 'base.txt'));
});
