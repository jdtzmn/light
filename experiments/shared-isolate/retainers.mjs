// node retainers.mjs <file.heapsnapshot>
// Prints the shortest strong path from the GC roots to every ClosedMarker_* object (run.mjs tags the
// closed session's AgentSession, runtime, mode and terminal with one), i.e. what keeps it alive.
import fs from 'node:fs';

const [file] = process.argv.slice(2);
const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
const { meta } = snapshot.snapshot;
const nodeFields = meta.node_fields, edgeFields = meta.edge_fields;
const N = nodeFields.length, E = edgeFields.length;
const nodeTypes = meta.node_types[0], edgeTypes = meta.edge_types[0];
const { nodes, edges, strings } = snapshot;
const nType = nodeFields.indexOf('type'), nName = nodeFields.indexOf('name'), nEdges = nodeFields.indexOf('edge_count');
const eType = edgeFields.indexOf('type'), eName = edgeFields.indexOf('name_or_index'), eTo = edgeFields.indexOf('to_node');
const count = nodes.length / N;

const firstEdge = new Uint32Array(count + 1);
for (let i = 0, e = 0; i < count; i++) { firstEdge[i] = e; e += nodes[i * N + nEdges] * E; firstEdge[i + 1] = e; }
const name = i => strings[nodes[i * N + nName]];
const type = i => nodeTypes[nodes[i * N + nType]];
const edgeLabel = e => {
  const t = edgeTypes[edges[e + eType]];
  const raw = edges[e + eName];
  return t === 'element' || t === 'hidden' ? `[${raw}]` : `${t === 'context' ? 'ctx:' : ''}${strings[raw]}`;
};

// BFS over strong edges from the synthetic root (node 0).
const parent = new Int32Array(count).fill(-1), parentEdge = new Int32Array(count).fill(-1);
parent[0] = 0;
const queue = new Uint32Array(count);
let head = 0, tail = 0;
queue[tail++] = 0;
while (head < tail) {
  const from = queue[head++];
  for (let e = firstEdge[from]; e < firstEdge[from + 1]; e += E) {
    if (edgeTypes[edges[e + eType]] === 'weak') continue;
    // WeakMap ephemeron edges keep a value only while its key lives elsewhere; follow that other path instead.
    if (edgeTypes[edges[e + eType]] === 'internal' && strings[edges[e + eName]]?.includes('part of key')) continue;
    const to = edges[e + eTo] / N;
    if (parent[to] !== -1) continue;
    parent[to] = from; parentEdge[to] = e;
    queue[tail++] = to;
  }
}

// The closed objects are the owners of a \`__closedMarker\` property; report the path to the owner itself.
const markers = [];
for (let i = 0; i < count; i++) {
  for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) {
    if (edgeTypes[edges[e + eType]] === 'property' && strings[edges[e + eName]] === '__closedMarker') markers.push([i, name(edges[e + eTo] / N)]);
  }
}
for (const [marker, label] of markers) {
  if (parent[marker] === -1) { console.log(`${label}: unreachable (collectable)`); continue; }
  const path = [];
  for (let i = marker; i !== 0; i = parent[i]) path.push(`${edgeLabel(parentEdge[i])} -> ${type(i)} ${name(i).slice(0, 80)}`);
  console.log(`\n${label} = ${name(marker)} (depth ${path.length}):`);
  for (const line of path.reverse()) console.log(`  ${line}`);
}
