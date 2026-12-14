// Dump GLB structure: nodes, meshes, primitives, materials, textures, animations.
// Usage: node glb-dump.js <file.glb>
const fs = require('fs');
const path = require('path');

const file = path.resolve(process.argv[2]);
const buf = fs.readFileSync(file);
if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');
let off = 12, json = null;
const total = buf.readUInt32LE(8);
while (off < total) {
  const len = buf.readUInt32LE(off);
  const type = buf.readUInt32LE(off + 4);
  if (type === 0x4e4f534a) json = JSON.parse(buf.subarray(off + 8, off + 8 + len).toString('utf8'));
  off += 8 + len + ((4 - (len % 4)) % 4);
}

const MODES = { 0: 'POINTS', 1: 'LINES', 2: 'LINE_LOOP', 3: 'LINE_STRIP', 4: 'TRIANGLES', 5: 'TRI_STRIP', 6: 'TRI_FAN' };
const num = (a, k) => (a && a[k] != null ? a[k] : null);

const report = {
  asset: json.asset,
  scene: json.scene,
  nodes: (json.nodes || []).map((n, i) => ({
    i, name: n.name, mesh: n.mesh, children: n.children,
    t: n.translation, r: n.rotation, s: n.scale,
    matrix: n.matrix ? n.matrix.map(v => +v.toFixed(4)) : undefined,
  })),
  meshes: (json.meshes || []).map((m, i) => ({
    i, name: m.name,
    prims: m.primitives.map(p => {
      const pos = json.accessors[p.attributes.POSITION];
      const idx = p.indices != null ? json.accessors[p.indices] : null;
      return {
        mode: MODES[p.mode == null ? 4 : p.mode],
        material: p.material,
        verts: pos && pos.count,
        indices: idx && idx.count,
        attrs: Object.keys(p.attributes),
        posMin: pos && pos.min && pos.min.map(v => +v.toFixed(3)),
        posMax: pos && pos.max && pos.max.map(v => +v.toFixed(3)),
      };
    }),
  })),
  materials: (json.materials || []).map((m, i) => ({
    i, name: m.name, alphaMode: m.alphaMode, doubleSided: m.doubleSided,
    pbr: m.pbrMetallicRoughness,
    emissive: m.emissiveFactor,
    emissiveTex: num(m, 'emissiveTexture'),
    normalTex: num(m, 'normalTexture'),
    ext: m.extensions,
  })),
  textures: (json.textures || []).map((t, i) => ({ i, source: t.source, sampler: t.sampler })),
  images: (json.images || []).map((im, i) => ({
    i, name: im.name, mime: im.mimeType, bufferView: im.bufferView, uri: im.uri,
    bytes: im.bufferView != null ? json.bufferViews[im.bufferView].byteLength : null,
  })),
  animations: (json.animations || []).map(a => ({
    name: a.name, channels: a.channels.length,
    targets: [...new Set(a.channels.map(c => (c.target.node != null ? 'node:' + c.target.node : '?')))],
    paths: [...new Set(a.channels.map(c => c.target.path))],
  })),
  extensionsUsed: json.extensionsUsed,
  extensionsRequired: json.extensionsRequired,
};
console.log(JSON.stringify(report, null, 2));
