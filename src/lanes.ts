import { Changeset, nullNode } from './hg';

interface Edge {
  top: number;
  bottom: number;
  color: number;
}

export interface GraphRow {
  column: number;
  color: number;
  width: number;
  above: Edge[];
  below: Edge[];
}

interface Lane {
  node: string;
  color: number;
}

export function layoutGraph(changesets: Changeset[]): GraphRow[] {
  const lanes: (Lane | undefined)[] = [];
  let nextColor = 0;

  function append(node: string, color: number): number {
    const vacancy = lanes.indexOf(undefined);
    const column = vacancy === -1 ? lanes.length : vacancy;
    lanes[column] = { node, color };
    return column;
  }

  return changesets.map(changeset => {
    const previous = lanes.slice();
    let column = lanes.findIndex(lane => lane?.node === changeset.node);
    if (column === -1) {
      column = append(changeset.node, nextColor++);
    }
    const color = lanes[column]!.color;
    const above: Edge[] = [];
    const below: Edge[] = [];

    previous.forEach((lane, index) => {
      if (lane) {
        above.push({ top: index, bottom: index, color: lane.color });
        if (index !== column) {
          below.push({ top: index, bottom: index, color: lane.color });
        }
      }
    });

    lanes[column] = undefined;
    const parents = changeset.parents.filter(parent => parent !== nullNode);
    parents.forEach((parent, index) => {
      let target = lanes.findIndex(lane => lane?.node === parent);
      if (target === -1 && index === 0) {
        target = column;
        lanes[target] = { node: parent, color };
      } else if (target === -1) {
        target = append(parent, nextColor++);
      }
      below.push({ top: column, bottom: target, color: lanes[target]!.color });
    });

    const width = Math.max(previous.length, lanes.length, column + 1);
    while (lanes.length && lanes.at(-1) === undefined) {
      lanes.pop();
    }
    return { column, color, width, above, below };
  });
}
