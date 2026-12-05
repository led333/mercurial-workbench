import * as path from 'node:path';
import * as vscode from 'vscode';
import { AnnotatedLine, firstLine, shortNode, workingNode } from './hg';
import { Repository } from './repository';

interface Match {
  version: number;
  prefix: number;
  suffixStart: number;
  offset: number;
}

interface Annotation {
  document: vscode.TextDocument;
  repository: Repository;
  key: string;
  lines?: AnnotatedLine[];
  match?: Match;
}

export class InlineBlame implements vscode.Disposable {
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3ch' },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private readonly subscriptions: vscode.Disposable[];
  private annotation?: Annotation;
  private decoratedEditor?: vscode.TextEditor;

  constructor(private readonly containing: (uri: vscode.Uri) => Repository | undefined) {
    this.subscriptions = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.window.onDidChangeTextEditorSelection(event => {
        if (event.textEditor === vscode.window.activeTextEditor) {
          this.refresh();
        }
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document === vscode.window.activeTextEditor?.document && event.contentChanges.length) {
          if (!event.document.isDirty) {
            this.annotation = undefined;
          }
          this.refresh();
        }
      }),
      vscode.workspace.onDidSaveTextDocument(document => {
        if (document === vscode.window.activeTextEditor?.document) {
          this.annotation = undefined;
          this.refresh();
        }
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('hg.inlineBlame.enabled') || event.affectsConfiguration('hg.path')) {
          this.annotation = undefined;
          this.refresh();
        }
      }),
    ];
  }

  refresh(): void {
    const editor = vscode.window.activeTextEditor;
    if (this.decoratedEditor !== editor) {
      this.clear();
    }
    const document = editor?.document;
    const repository = document && this.containing(document.uri);
    const state = repository?.state;
    if (!editor || !document || !repository || !state ||
      !vscode.workspace.getConfiguration('hg', document.uri).get('inlineBlame.enabled', true)) {
      this.annotation = undefined;
      this.clear();
      return;
    }

    const file = path.relative(repository.hg.root, document.uri.fsPath).split(path.sep).join('/');
    const change = state.files.find(entry => entry.path === file);
    if (!file || file.startsWith('.hg/') || change?.status === '?' || change?.status === '!' || change?.status === 'R') {
      this.annotation = undefined;
      this.clear();
      return;
    }

    const key = `${state.parents.map(parent => parent.node).join(':')}:${change?.status ?? ''}:${change?.source ?? ''}`;
    const annotation = this.annotation;
    if (!annotation || annotation.document !== document || annotation.repository !== repository || annotation.key !== key) {
      this.clear();
      const request: Annotation = { document, repository, key };
      this.annotation = request;
      void repository.hg.annotate(file).then(lines => {
        // Ignored files may be returned by annotate, entirely attributed to the working copy.
        request.lines = change || lines.some(line => line.node !== workingNode) ? lines : [];
        if (this.annotation === request) {
          this.refresh();
        }
      }).catch(() => {
        // Mercurial has already logged the error. A new snapshot can retry it.
      });
      return;
    }

    this.render(editor, annotation);
  }

  private render(editor: vscode.TextEditor, annotation: Annotation): void {
    const lines = annotation.lines;
    if (!lines?.length) {
      this.clear();
      return;
    }

    const document = editor.document;
    if (annotation.match?.version !== document.version) {
      annotation.match = matchLines(document, lines);
    }
    const { prefix, suffixStart, offset } = annotation.match;
    const index = editor.selection.active.line;
    const sourceIndex = index < prefix ? index : index >= suffixStart ? index + offset : undefined;
    const line = sourceIndex === undefined ? undefined : lines[sourceIndex];
    const range = document.lineAt(index).range;

    if (!line && (sourceIndex !== undefined || !document.isDirty)) {
      this.clear();
      return;
    }

    const label = !line ? 'Unsaved edits' : line.node === workingNode ? 'Uncommitted changes' : commitLabel(line);
    const hoverMessage = line && line.node !== workingNode ? commitHover(line) : undefined;
    editor.setDecorations(this.decoration, [{
      range,
      hoverMessage,
      renderOptions: { after: { contentText: label.replace(/[\r\n\u2028\u2029]/g, ' ') } },
    }]);
    this.decoratedEditor = editor;
  }

  private clear(): void {
    this.decoratedEditor?.setDecorations(this.decoration, []);
    this.decoratedEditor = undefined;
  }

  dispose(): void {
    this.annotation = undefined;
    this.decoration.dispose();
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}

function matchLines(document: vscode.TextDocument, lines: AnnotatedLine[]): Match {
  const saved = lines.map(line => line.line.replace(/\r?\n$/, ''));
  if (lines.at(-1)?.line.endsWith('\n')) {
    saved.push('');
  }
  const current = document.getText().split(/\r\n|\n|\r/);
  const limit = Math.min(saved.length, current.length);
  let prefix = 0;
  let suffix = 0;
  // Match the unchanged edges. Inside a pending edit, wait for the next saved snapshot.
  while (prefix < limit && saved[prefix] === current[prefix]) {
    prefix++;
  }
  while (prefix + suffix < limit && saved[saved.length - 1 - suffix] === current[current.length - 1 - suffix]) {
    suffix++;
  }
  return { version: document.version, prefix, suffixStart: current.length - suffix, offset: saved.length - current.length };
}

const relativeTime = new Intl.RelativeTimeFormat(vscode.env.language, { numeric: 'auto' });

function commitLabel(line: AnnotatedLine): string {
  const date = new Date(line.date[0] * 1000);
  const minutes = (date.getTime() - Date.now()) / 60_000;
  const age = Math.abs(minutes) < 60 ? relativeTime.format(Math.round(minutes), 'minute')
    : Math.abs(minutes) < 1440 ? relativeTime.format(Math.round(minutes / 60), 'hour')
    : date.toLocaleDateString(vscode.env.language, { dateStyle: 'medium' });
  const author = line.user.replace(/\s*<[^>]+>$/, '') || line.user;
  return `${author}, ${age} · ${firstLine(line.desc)}`;
}

function commitHover(line: AnnotatedLine): vscode.MarkdownString {
  const date = new Date(line.date[0] * 1000);
  const message = new vscode.MarkdownString();
  message.appendText(line.user);
  message.appendMarkdown('  \n');
  message.appendText(date.toLocaleString(vscode.env.language, { dateStyle: 'long', timeStyle: 'short' }));
  message.appendMarkdown('  \n');
  message.appendText(`${shortNode(line.node)} · ${firstLine(line.desc)}`);
  return message;
}
