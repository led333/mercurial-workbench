import { execFile } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import * as path from 'node:path';

export const nullNode = '0'.repeat(40);
export const workingNode = 'f'.repeat(40);
const rebaseConfig = ['--config', 'extensions.rebase='];
const mergeTool = ['--tool', 'internal:merge'];
const json = ['--template', 'json'];
const annotationTemplate = "{if(lines, lines % '{dict(line, node, date, user, desc=desc|firstline)|json}\\n')}";

export interface Changeset {
  node: string;
  rev: number;
  branch: string;
  bookmarks: string[];
  tags: string[];
  parents: string[];
  user: string;
  date: [number, number];
  desc: string;
  phase: 'public' | 'draft' | 'secret';
}

export interface FileChange {
  path: string;
  status: 'M' | 'A' | 'R' | '!' | '?';
  source?: string;
}

export interface AnnotatedLine {
  line: string;
  node: string;
  date: Changeset['date'];
  user: string;
  desc: string;
}

export interface Branch {
  branch: string;
  node: string;
  rev: number;
  closed: boolean;
}

export interface Bookmark {
  bookmark: string;
  node: string;
  rev: number;
  active: boolean;
}

export interface WorkingCopy {
  branch: string;
  parents: Changeset[];
  bookmarks: Bookmark[];
  files: FileChange[];
  unresolved: string[];
  rebasing: boolean;
}

export function hasPendingBranch(state: WorkingCopy): boolean {
  return state.branch !== (state.parents[0]?.branch ?? 'default');
}

export function shortNode(node: string): string {
  return node.slice(0, 12);
}

export function firstLine(description: string): string {
  return description.split(/\r?\n/, 1)[0] || '(No commit message)';
}

export function withoutCredentials(value: string): string {
  return value.replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^\s/@]+@/gi, '$1');
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export async function findRoot(folder: string): Promise<string | undefined> {
  let current = await realpath(folder);
  for (;;) {
    if (await exists(path.join(current, '.hg'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

export class HgError extends Error {
  constructor(public readonly code: number | string | null | undefined, message: string) {
    super(message);
  }
}

export class HgRepository {
  constructor(
    public readonly root: string,
    private readonly executable: () => string,
    private readonly output: (message: string) => void = () => {},
  ) {}

  private run(args: string[], options: { write?: boolean; allowOne?: boolean; network?: boolean } = {}): Promise<string> {
    const executable = this.executable();
    if (options.write) {
      // Only record the command name. Arguments can contain credentials or commit messages.
      this.output(`[${this.root}] hg ${args[0]}`);
    }

    return new Promise((resolve, reject) => {
      const child = execFile(executable, ['--noninteractive', ...args], {
        cwd: this.root,
        env: { ...process.env, HGPLAIN: '1', HGENCODING: 'UTF-8' },
        encoding: 'utf8',
        timeout: options.network ? 300_000 : 60_000,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error && !(options.allowOne && error.code === 1)) {
          const message = error.code === 'ENOENT'
            ? `Cannot start Mercurial (${executable}). Install hg or set the hg.path setting.`
            : withoutCredentials(stderr.trim() || stdout.trim() || error.message);
          this.output(`[${this.root}] ${message}`);
          reject(new HgError(error.code, message));
          return;
        }

        if (options.write) {
          const message = withoutCredentials([stdout.trim(), stderr.trim()].filter(Boolean).join('\n'));
          if (message) {
            this.output(message);
          }
        }
        resolve(stdout);
      });
      child.stdin?.end();
    });
  }

  private async list<T>(args: string[]): Promise<T[]> {
    return JSON.parse(await this.run([...args, ...json])) as T[];
  }

  async workingCopy(): Promise<WorkingCopy> {
    const [branch, parents, bookmarks, files, conflicts, rebasing] = await Promise.all([
      this.run(['branch']),
      this.list<Changeset>(['parents']),
      this.list<Bookmark>(['bookmarks']),
      this.list<FileChange>(['status', '--copies']),
      this.list<{ path: string; mergestatus: 'R' | 'U' }>(['resolve', '--list']),
      exists(path.join(this.root, '.hg', 'rebasestate')),
    ]);
    const unresolved = conflicts.filter(file => file.mergestatus === 'U').map(file => file.path);
    return { branch: branch.replace(/\r?\n$/, ''), parents, bookmarks, files, unresolved, rebasing };
  }

  async references(): Promise<{ branches: Branch[]; heads: Changeset[] }> {
    const [branches, heads] = await Promise.all([
      this.list<Branch>(['branches', '--closed']),
      this.list<Changeset>(['log', '--rev', 'sort(head() and not closed(), -rev)']),
    ]);
    return { branches, heads };
  }

  history(limit: number, from: string[] = []): Promise<Changeset[]> {
    const scope = from.length ? `ancestors(${from.map(node => `id('${node}')`).join(' or ')})` : 'all()';
    return this.list(['log', '--rev', `sort(${scope}, -rev)`, '--limit', String(limit)]);
  }

  changedFiles(revision: Changeset): Promise<FileChange[]> {
    const base = revision.parents[0] ?? nullNode;
    return this.list(['status', '--copies', '--rev', base, '--rev', revision.node]);
  }

  cat(revision: string, file: string): Promise<string> {
    return this.run(['cat', '--rev', revision, '--', filePattern(file)]);
  }

  async annotate(file: string): Promise<AnnotatedLine[]> {
    const output = await this.run(['annotate', '--rev', 'wdir()', '--template', annotationTemplate, '--', filePattern(file)]);
    return output ? output.trimEnd().split('\n').map(line => JSON.parse(line) as AnnotatedLine) : [];
  }

  add(files: string[]): Promise<string> {
    return this.write(['add', '--', ...files.map(filePattern)]);
  }

  recordDelete(files: string[]): Promise<string> {
    return this.write(['remove', '--after', '--', ...files.map(filePattern)]);
  }

  markResolved(files: string[]): Promise<string> {
    return this.write(['resolve', '--mark', '--', ...files.map(filePattern)]);
  }

  commit(message: string): Promise<string> {
    return this.write(['commit', '--message', message]);
  }

  push(activeBookmark: boolean, newBranch: boolean): Promise<string> {
    const scope = activeBookmark ? ['--bookmark=.'] : ['--rev', '.'];
    return this.run(['push', ...scope, ...(newBranch ? ['--new-branch'] : [])], {
      write: true, network: true, allowOne: true,
    });
  }

  async pull(update: boolean): Promise<void> {
    await this.run(['pull'], { write: true, network: true });
    if (!update) {
      return;
    }

    // Hg's pull --update skips the update if the changesets were already pulled.
    // Check the heads explicitly and only move the working copy forward.
    const state = await this.workingCopy();
    const active = state.bookmarks.find(bookmark => bookmark.active);
    const parent = state.parents[0];
    const branch = parent ? 'branch(.)' : "branch('default')";
    const heads = active ? [active] : await this.list<Changeset>(['log', '--rev', `head() and ${branch} and not closed()`]);
    if (heads.length > 1 || (active && state.bookmarks.some(bookmark => bookmark.bookmark.startsWith(`${active.bookmark}@`)))) {
      throw new Error('Changesets were pulled. The current line has multiple heads. Merge or rebase to integrate them.');
    }
    const target = heads[0];
    if (!target || target.node === parent?.node) {
      return;
    }
    if (parent) {
      const forward = await this.list<Changeset>(['log', '--rev', `descendants(id('${parent.node}')) and id('${target.node}')`]);
      if (!forward.length) {
        throw new Error('Changesets were pulled. The update would switch lines of history. Merge or rebase to integrate them.');
      }
    }
    await this.update(active?.bookmark ?? target.node);
  }

  async update(revision: string, clean = false): Promise<string> {
    if (clean) {
      await this.checkUntrackedFiles(revision);
    }
    return this.write(['update', clean ? '--clean' : '--check', '--rev', revision]);
  }

  private async checkUntrackedFiles(revision: string): Promise<void> {
    // A clean update can overwrite an unknown or ignored file if the destination tracks it.
    const local = await this.list<{ path: string }>(['status', '--unknown', '--ignored']);
    if (!local.length) {
      return;
    }
    const result = await this.run(['files', '--rev', revision, ...json], { allowOne: true });
    const target = JSON.parse(result) as { path: string }[];
    const normalize = (file: string) => process.platform === 'linux' ? file : file.toLowerCase();
    const unknownFiles = new Set(local.map(file => normalize(file.path)));
    const targetFiles = new Set(target.map(file => normalize(file.path)));
    const collision = local.find(file => overlapsFile(normalize(file.path), targetFiles))?.path
      ?? target.find(file => overlapsFile(normalize(file.path), unknownFiles))?.path;
    if (collision) {
      throw new Error(`The reset would overwrite an untracked or ignored path: ${collision}. Move it first.`);
    }
  }

  bookmark(name: string): Promise<string> {
    return this.write(['bookmark', '--', name]);
  }

  branch(name: string): Promise<string> {
    return this.write(['branch', '--', name]);
  }

  merge(revision: string): Promise<string> {
    return this.write(['merge', ...mergeTool, '--rev', revision]);
  }

  abortMerge(): Promise<string> {
    return this.write(['merge', '--abort']);
  }

  rebase(source: string, destination: string): Promise<string> {
    // Limit the selection to the current changeset's ancestry exclusive of the destination.
    const revisions = `only(id('${source}'), id('${destination}'))`;
    return this.write(['rebase', ...rebaseConfig, ...mergeTool, '--keepbranches', '--rev', revisions, '--dest', destination]);
  }

  continueRebase(): Promise<string> {
    return this.write(['rebase', ...rebaseConfig, ...mergeTool, '--continue']);
  }

  abortRebase(): Promise<string> {
    return this.write(['rebase', ...rebaseConfig, '--abort']);
  }

  backout(revision: string): Promise<string> {
    return this.write(['backout', ...mergeTool, '--no-commit', '--rev', revision]);
  }

  private write(args: string[]): Promise<string> {
    return this.run(args, { write: true });
  }
}

function filePattern(file: string): string {
  return `path:${file}`;
}

function overlapsFile(file: string, otherFiles: Set<string>): boolean {
  let candidate = file;
  while (candidate) {
    if (otherFiles.has(candidate)) {
      return true;
    }
    candidate = candidate.slice(0, Math.max(0, candidate.lastIndexOf('/')));
  }
  return false;
}
