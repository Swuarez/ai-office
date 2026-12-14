// Extract a whitelist of meshes from a GLB into a clean file.
// Drops every other node, mesh, material, accessor and bufferView, and repacks
// the binary chunk so the output only carries the geometry that survived.
//
// Usage: node glb-prune.js <in.glb> <out.glb> "Name1,Name2,..."
const fs = require('fs');
const path = require('path');

const inFile = path.resolve(process.argv[2]);
const outFile = path.resolve(process.argv[3]);
const keepNames = new Set(
  (process.argv[4] || '').split(',').map((s) => s.trim()).filter(Boolean)
);
if (!keepNames.size) throw new Error('no mesh names given');

const buf = fs.readFileSync(inFile);
if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');

let off = 12;
let json = null;
let bin = null;
const total = buf.readUInt32LE(8);
while (off < total) {
  const len = buf.readUInt32LE(off);
  const type = buf.readUInt32LE(off + 4);
  const chunk = buf.subarray(off + 8, off + 8 + len);
  if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'));
  if (type === 0x004e4942) bin = chunk;
  off += 8 + len + ((4 - (len % 4)) % 4);
}

// --- which meshes survive -------------------------------------------------
const keepMesh = new Set();
(json.meshes || []).forEach((m, i) => {
  if (keepNames.has(m.name)) keepMesh.add(i);
});
if (!keepMesh.size) throw new Error('none of those mesh names exist');

// --- meshes, remapping material and accessor indices ----------------------
const keepMat = new Set();
const keepAcc = new Set();
for (const m of json.meshes || []) if (keepMesh.has(json.meshes.indexOf(m))) {
  for (const p of m.primitives) {
    if (p.material != null) keepMat.add(p.material);
    for (const a of Object.values(p.attributes || {})) keepAcc.add(a);
    if (p.indices != null) keepAcc.add(p.indices);
    for (const t of p.targets || []) for (const a of Object.values(t)) keepAcc.add(a);
  }
}

const matList = [...keepMat].sort((a, b) => a - b);
const matMap = new Map(matList.map((old, i) => [old, i]));
const accList = [...keepAcc].sort((a, b) => a - b);
const accMap = new Map(accList.map((old, i) => [old, i]));

const meshList = [...keepMesh].sort((a, b) => a - b);
const meshMap = new Map(meshList.map((old, i) => [old, i]));
const meshes = meshList.map((old) => {
  const m = JSON.parse(JSON.stringify(json.meshes[old]));
  for (const p of m.primitives) {
    if (p.material != null) p.material = matMap.get(p.material);
    for (const k of Object.keys(p.attributes || {})) p.attributes[k] = accMap.get(p.attributes[k]);
    if (p.indices != null) p.indices = accMap.get(p.indices);
  }
  return m;
});

// --- nodes: keep meshes and every ancestor --------------------------------
const keepNode = new Set();
const visit = (idx, stack) => {
  const n = json.nodes[idx];
  const chain = [...stack, idx];
  if (n.mesh != null && keepMesh.has(n.mesh)) chain.forEach((c) => keepNode.add(c));
  for (const c of n.children || []) visit(c, chain);
};
for (const root of json.scenes[json.scene || 0].nodes) visit(root, []);

const nodeMap = new Map();
const nodes = [];
for (const oldIdx of [...keepNode].sort((a, b) => a - b)) {
  nodeMap.set(oldIdx, nodes.length);
  const n = JSON.parse(JSON.stringify(json.nodes[oldIdx]));
  if (n.mesh != null) n.mesh = meshMap.get(n.mesh);
  nodes.push(n);
}
for (const n of nodes) {
  if (n.children) n.children = n.children.filter((c) => keepNode.has(c)).map((c) => nodeMap.get(c));
}

// --- bufferViews: keep only those the surviving accessors use -------------
const viewList = [...new Set(accList.map((a) => json.accessors[a].bufferView).filter((v) => v != null))].sort((a, b) => a - b);
const viewMap = new Map(viewList.map((old, i) => [old, i]));

const accessors = accList.map((old) => {
  const a = JSON.parse(JSON.stringify(json.accessors[old]));
  if (a.bufferView != null) a.bufferView = viewMap.get(a.bufferView);
  return a;
});

// Repack the binary chunk, preserving each view's alignment.
const parts = [];
let cursor = 0;
const bufferViews = viewList.map((old) => {
  const v = JSON.parse(JSON.stringify(json.bufferViews[old]));
  const start = v.byteOffset || 0;
  const data = bin.subarray(start, start + v.byteLength);
  const pad = (4 - (cursor % 4)) % 4;
  if (pad) { parts.push(Buffer.alloc(pad)); cursor += pad; }
  v.byteOffset = cursor;
  parts.push(data);
  cursor += data.length;
  delete v.byteStride;
  if (v.byteStride) v.byteStride = json.bufferViews[old].byteStride;
  return v;
});
const newBin = Buffer.concat(parts);

// --- assemble -------------------------------------------------------------
const out = {
  asset: { version: '2.0', generator: 'glb-prune', extras: json.asset && json.asset.extras },
  scene: 0,
  scenes: [{ nodes: (json.scenes[json.scene || 0].nodes || []).filter((n) => keepNode.has(n)).map((n) => nodeMap.get(n)) }],
  nodes,
  meshes,
  materials: matList.map((old) => json.materials[old]),
  accessors,
  bufferViews,
  buffers: [{ byteLength: newBin.length }],
};
if (json.extensionsUsed) out.extensionsUsed = json.extensionsUsed;

const binPad = (4 - (newBin.length % 4)) % 4;
let jsonText = JSON.stringify(out);
while (jsonText.length % 4 !== 0) jsonText += ' ';
const jsonChunk = Buffer.from(jsonText, 'utf8');
const binLen = newBin.length + binPad;
const totalLen = 12 + 8 + jsonChunk.length + 8 + binLen;
const file = Buffer.alloc(totalLen);
let p = 0;
file.writeUInt32LE(0x46546c67, p); p += 4;
file.writeUInt32LE(2, p); p += 4;
file.writeUInt32LE(totalLen, p); p += 4;
file.writeUInt32LE(jsonChunk.length, p); p += 4;
file.writeUInt32LE(0x4e4f534a, p); p += 4;
jsonChunk.copy(file, p); p += jsonChunk.length;
file.writeUInt32LE(binLen, p); p += 4;
file.writeUInt32LE(0x004e4942, p); p += 4;
newBin.copy(file, p);

fs.writeFileSync(outFile, file);
console.log(JSON.stringify({
  in: path.basename(inFile),
  out: path.basename(outFile),
  nodes: nodes.length,
  meshes: meshes.map((m) => m.name),
  materials: out.materials.map((m) => m.name),
  bytes: file.length,
}, null, 2));
