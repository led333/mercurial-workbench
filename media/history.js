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
const laneWidth = 12;

repository.addEventListener('change', () => vscode.postMessage({ action: 'repository', value: repository.value }));
scope.addEventListener('change', () => vscode.postMessage({ action: 'scope', value: scope.value }));
more.addEventListener('click', () => vscode.postMessage({ action: 'more' }));
window.addEventListener('message', event => render(event.data));
vscode.postMessage({ action: 'ready' });

function render(data) {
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

  const focusedNode = document.activeElement?.dataset.node;
  const rows = (data.rows ?? []).map(renderRow);
  graph.replaceChildren(...rows);
  rows.find(row => row.dataset.node === focusedNode)?.focus({ preventScroll: true });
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
  button.addEventListener('click', () => vscode.postMessage({ action: 'changeset', value: changeset.node }));

  const text = element('span', 'subject', changeset.title);
  const author = element('span', 'author', changeset.author.replace(/\s*<[^>]+>$/, ''));
  const labels = element('span', 'labels', '');
  for (const { kind, name } of changeset.labels) {
    const badge = element('span', `label ${kind}`, name);
    badge.title = `${kind}: ${name}`;
    labels.append(badge);
  }
  button.append(renderGraph(changeset.graph, changeset.current), text, labels, author);
  return button;
}

function renderGraph(row, current) {
  const svg = document.createElementNS(svgNamespace, 'svg');
  svg.setAttribute('width', String(row.width * laneWidth + 4));
  svg.setAttribute('height', String(rowHeight));
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('lanes');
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
