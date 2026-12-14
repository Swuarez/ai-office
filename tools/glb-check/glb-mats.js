// Print materials, extensions and world bounds of a GLB. Usage: node glb-mats.js <file.glb>
const fs = require('fs');
const path = require('path');

const file = path.resolve(process.argv[2] || 'assets/3d/office/brain_v1.glb');
const buf = fs.readFileSync(file);

if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');
let off = 12;
let json = null, bin = null;
const total = buf.readUInt32LE(8);
while (off < total) {
  const len = buf.readUInt32LE(off);
  const type = buf.readUInt32LE(off + 4);
  const chunk = buf.subarray(off + 8, off + 8 + len);
  if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'));
  if (type === 0x004e4942) bin = chunk;
  off += 8 + len + ((4 - (len % 4)) % 4);
}

const report = {
  file: path.basename(file),
  bytes: buf.length,
  nodes: json.nodes.length,
  meshes: (json.meshes || []).length,
  materials: (json.materials || []).map((m) => ({
    name: m.name,
    baseColor: m.pbrMetallicRoughness && m.pbrMetallicRoughness.baseColorFactor,
    metallic: m.pbrMetallicRoughness && m.pbrMetallicRoughness.metallicFactor,
    roughness: m.pbrMetallicRoughness && m.pbrMetallicRoughness.roughnessFactor,
    emissiveFactor: m.emissiveFactor,
    emissiveStrength: m.extensions && m.extensions.KHR_materials_emissive_strength
      ? m.extensions.KHR_materials_emissive_strength.emissiveStrength : null,
    extensions: Object.keys(m.extensions || {}),
  })),
  extensionsUsed: json.extensionsUsed || [],
  scenes: json.scenes,
};

// bounds across all POSITION accessors (no node transforms in this asset family)
const COMP = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
for (const m of json.meshes || []) {
  for (const p of m.primitives) {
    const a = json.accessors[p.attributes.POSITION];
    if (!a.min || !a.max) continue;
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], a.min[i]);
      max[i] = Math.max(max[i], a.max[i]);
    }
  }
}
report.bounds = { min, max, size: max.map((v, i) => +(v - min[i]).toFixed(3)) };

console.log(JSON.stringify(report, null, 2));
