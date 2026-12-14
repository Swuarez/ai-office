#!/usr/bin/env node
// Count GPU triangles in a GLB: node glb-tris.js <file.glb>
const fs = require('fs');

const file = process.argv[2];
if (!file) {
  console.error('usage: node glb-tris.js <file.glb>');
  process.exit(2);
}

const buf = fs.readFileSync(file);
if (buf.readUInt32LE(0) !== 0x46546c67) {
  console.error('not a GLB');
  process.exit(2);
}
const jsonLen = buf.readUInt32LE(12);
const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
const accessors = json.accessors || [];
let tris = 0;
for (const mesh of json.meshes || []) {
  for (const prim of mesh.primitives || []) {
    const count = prim.indices != null
      ? accessors[prim.indices].count
      : accessors[prim.attributes.POSITION].count;
    tris += count / 3;
  }
}
console.log(JSON.stringify({
  file: file.split(/[\\/]/).pop(),
  bytes: buf.length,
  nodes: (json.nodes || []).length,
  meshes: (json.meshes || []).length,
  materials: (json.materials || []).length,
  triangles: Math.round(tris),
}, null, 2));
