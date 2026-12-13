/* global acquireVsCodeApi */
'use strict';

const vscode = acquireVsCodeApi();
const repository = document.getElementById('repository');
const scope = document.getElementById('scope');
const position = document.getElementById('position');
const message = document.getElementById('message');
const graph = document.getElementById('graph');
const more = document.getElementById('more');
const svgNamespace = 'http://www.w3.org/2000/svg';
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const rowHeight = 28;
const fileRowHeight = 23;
const laneWidth = 12;
const filePanels = new Map();
let activeRoot;

repository.addEventListener('change', () => vscode.postMessage({ action: 'repository', value: repository.value }));
scope.addEventListener('change', () => vscode.postMessage({ action: 'scope', value: scope.value }));
more.addEventListener('click', () => vscode.postMessage({ action: 'more' }));
window.addEventListener('message', ({ data }) => {
  if (data.action === 'files') {
    const panel = data.root === activeRoot && filePanels.get(data.node);
    if (panel) {
      panel.files = data.files;
      panel.error = data.error;
      panel.loading = false;
      panel.update();
    }
  } else {
    render(data);
  }
});
vscode.postMessage({ action: 'ready' });

function render(data) {
  if (activeRoot !== data.root) {
    filePanels.clear();
    activeRoot = data.root;
  }
  selectOptions(repository, data.repositories, data.root);
  repository.hidden = data.repositories.length <= 1;
  selectOptions(scope, [['', 'All branches'], ...(data.refs ?? []).map(ref => [ref.id, ref.label])], data.scope);
  scope.hidden = !data.refs?.length;
  message.textContent = data.message;
  message.hidden = !data.message;

  const current = data.position;
  position.replaceChildren();
  if (current) {
    position.append(element('strong', 'branch', current.label), element('code', 'revision', current.revision));
    if (current.note) {
      position.append(element('span', 'operation', current.note));
    }
  }

  const { node, path } = document.activeElement?.dataset ?? {};
  const changesets = data.rows ?? [];
  const visible = new Set(changesets.map(changeset => changeset.node));
  for (const cachedNode of filePanels.keys()) {
    if (!visible.has(cachedNode)) {
      filePanels.delete(cachedNode);
    }
  }
  graph.replaceChildren(...changesets.map(renderRow));
  if (node) {
    [...graph.querySelectorAll('button[data-node]')]
      .find(button => button.dataset.node === node && button.dataset.path === path)
      ?.focus({ preventScroll: true });
  }
  more.hidden = !data.more;
}

function selectOptions(element, entries, value) {
  element.replaceChildren(...entries.map(([key, label]) => {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = label;
    return option;
  }));
  element.value = value ?? '';
}

function element(tag, className, value) {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = value;
  return item;
}

function renderRow(changeset) {
  const entry = element('div', 'changeset', '');
  const button = element('button', changeset.current ? 'row current' : 'row', '');
  button.type = 'button';
  button.dataset.node = changeset.node;
  button.title = [
    changeset.title,
    `${changeset.rev}:${changeset.shortNode} · ${changeset.branch}`,
    changeset.author,
    dateFormat.format(changeset.date * 1000),
  ].join('\n');
  button.setAttribute('aria-label', [
    changeset.current ? 'Working copy parent' : '',
    changeset.title, changeset.branch, changeset.shortNode,
  ].filter(Boolean).join(', '));
  const context = { hgRoot: activeRoot, hgNode: changeset.node };
  button.dataset.vscodeContext = JSON.stringify({
    ...context,
    webviewSection: 'changeset',
    hgCanBackout: changeset.canBackout,
    preventDefaultContextMenuItems: true,
  });

  const text = element('span', 'subject', changeset.title);
  const author = element('span', 'author', changeset.author.replace(/\s*<[^>]+>$/, ''));
  const labels = element('span', 'labels', '');
  for (const { kind, name } of changeset.labels) {
    const badge = element('span', `label ${kind}`, name);
    badge.title = `${kind}: ${name}`;
    labels.append(badge);
  }
  const chevron = element('span', 'chevron', '');
  chevron.setAttribute('aria-hidden', 'true');
  button.append(renderGraph(changeset.graph, changeset.current), chevron, text, labels, author);

  const files = element('div', 'commit-files', '');
  files.id = `files-${changeset.node}`;
  button.setAttribute('aria-controls', files.id);
  const panel = filePanels.get(changeset.node) ?? { expanded: false };
  filePanels.set(changeset.node, panel);

  panel.update = () => {
    button.setAttribute('aria-expanded', String(panel.expanded));
    files.hidden = !panel.expanded;
    if (panel.expanded) {
      const rows = panel.files?.map(file => renderFile(file, context, changeset.graph));
      files.replaceChildren(...(rows?.length ? rows : [
        renderFileMessage(panel.error ?? (panel.loading ? 'Loading files…' : 'No changed files.'), changeset.graph),
      ]));
    }
  };
  button.addEventListener('click', () => {
    panel.expanded = !panel.expanded;
    if (panel.expanded && !panel.files && !panel.loading) {
      panel.loading = true;
      panel.error = undefined;
      vscode.postMessage({ action: 'files', ...context });
    }
    panel.update();
  });
  panel.update();
  entry.append(button, files);
  return entry;
}

function renderFile(file, context, layout) {
  const button = element('button', 'file-row', '');
  button.type = 'button';
  button.dataset.node = context.hgNode;
  button.dataset.path = file.path;
  button.title = file.source ? `${file.source} → ${file.path}` : file.path;
  button.setAttribute('aria-label', `${file.label} ${file.path}`);
  button.addEventListener('click', () => vscode.postMessage({ action: 'openDiff', ...context, path: file.path }));

  const separator = file.path.lastIndexOf('/');
  const path = element('span', 'file-path', '');
  path.append(element('span', 'file-name', file.path.slice(separator + 1)));
  if (separator !== -1) {
    path.append(element('span', 'file-directory', file.path.slice(0, separator)));
  }
  const status = element('span', `file-status status-${file.status}`, file.status);
  status.setAttribute('aria-hidden', 'true');
  button.append(renderGraphContinuation(layout), path, status);
  return button;
}

function renderFileMessage(text, layout) {
  const row = element('div', 'file-row file-message', '');
  row.setAttribute('role', 'status');
  row.append(renderGraphContinuation(layout), element('span', 'file-path', text));
  return row;
}

function renderGraphContinuation(row) {
  const svg = graphSvg(row.width, fileRowHeight);
  for (const edge of row.below) {
    drawEdge(svg, { top: edge.bottom, bottom: edge.bottom, color: edge.color }, 0, fileRowHeight);
  }
  return svg;
}

function renderGraph(row, current) {
  const svg = graphSvg(row.width, rowHeight);
  const middle = rowHeight / 2;

  for (const edge of row.above) {
    drawEdge(svg, edge, 0, middle);
  }
  for (const edge of row.below) {
    drawEdge(svg, edge, middle, rowHeight);
  }

  const dot = document.createElementNS(svgNamespace, 'circle');
  dot.setAttribute('cx', String(x(row.column)));
  dot.setAttribute('cy', String(middle));
  dot.setAttribute('r', current ? '4.25' : '3.2');
  dot.classList.add('dot', color(row.color));
  if (current) {
    dot.classList.add('parent');
  }
  svg.append(dot);
  return svg;
}

function graphSvg(width, height) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', String(width * laneWidth + 4));
  svg.setAttribute('height', String(height));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('lanes');
  return svg;
}

function drawEdge(svg, edge, from, to) {
  const start = x(edge.top);
  const end = x(edge.bottom);
  const line = document.createElementNS(svgNamespace, 'path');
  const middle = (from + to) / 2;
  line.setAttribute('d', start === end
    ? `M ${start},${from} V ${to}`
    : `M ${start},${from} C ${start},${middle} ${end},${middle} ${end},${to}`);
  line.classList.add('edge', color(edge.color));
  svg.append(line);
}

function x(column) {
  return 8 + column * laneWidth;
}

function color(index) {
  return `lane-${index % 6}`;
}
