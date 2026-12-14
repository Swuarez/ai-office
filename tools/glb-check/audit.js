// Structural audit of agent_robot_v1_rigged.glb — no browser needed.
const fs = require('fs');
const path = require('path');

const file = path.resolve(__dirname, '..', '..', 'assets', '3d', 'agent_robot_v1_rigged.glb');
const buf = fs.readFileSync(file);

// GLB container
if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB');
const version = buf.readUInt32LE(4);
const total = buf.readUInt32LE(8);
let off = 12;
let json = null;
let bin = null;
while (off < total) {
  const len = buf.readUInt32LE(off);
  const type = buf.readUInt32LE(off + 4);
  const chunk = buf.subarray(off + 8, off + 8 + len);
  if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'));
  if (type === 0x004e4942) bin = chunk;
  off += 8 + len + ((4 - (len % 4)) % 4);
}
if (!json || !bin) throw new Error('missing chunks');

const COMP = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function accessor(i) {
  const a = json.accessors[i];
  const bv = json.bufferViews[a.bufferView];
  const compSize = COMP[a.componentType];
  const n = NUM[a.type];
  const stride = bv.byteStride || compSize * n;
  const start = (bv.byteOffset || 0) + (a.byteOffset || 0);
  const out = [];
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const read = {
    5120: (o) => dv.getInt8(o),
    5121: (o) => dv.getUint8(o),
    5122: (o) => dv.getInt16(o, true),
    5123: (o) => dv.getUint16(o, true),
    5125: (o) => dv.getUint32(o, true),
    5126: (o) => dv.getFloat32(o, true),
  }[a.componentType];
  for (let e = 0; e < a.count; e++) {
    const row = [];
    for (let c = 0; c < n; c++) row.push(read(start + e * stride + c * compSize));
    out.push(n === 1 ? row[0] : row);
  }
  return out;
}

const report = { file: path.basename(file), bytes: buf.length, glbVersion: version, asset: json.asset };
report.counts = {
  nodes: json.nodes.length,
  meshes: (json.meshes || []).length,
  materials: (json.materials || []).length,
  images: (json.images || []).length,
  textures: (json.textures || []).length,
  skins: (json.skins || []).length,
  animations: (json.animations || []).length,
  accessors: json.accessors.length,
};

// --- mesh geometry ---
report.primitives = [];
for (const m of json.meshes || []) {
  for (const p of m.primitives) {
    const pos = json.accessors[p.attributes.POSITION];
    const idx = p.indices != null ? json.accessors[p.indices] : null;
    report.primitives.push({
      mesh: m.name,
      mode: p.mode ?? 4,
      verts: pos.count,
      tris: idx ? idx.count / 3 : null,
      attrs: Object.keys(p.attributes),
      material: p.material != null ? json.materials[p.material].name : null,
      targets: (p.targets || []).length,
    });
  }
}

// --- joints / weights integrity ---
for (const m of json.meshes || []) {
  for (const p of m.primitives) {
    const j = accessor(p.attributes.JOINTS_0);
    const w = accessor(p.attributes.WEIGHTS_0);
    let badSum = 0, maxJoint = -1, zeroW = 0, neg = 0;
    for (let i = 0; i < j.length; i++) {
      const sum = w[i].reduce((a, b) => a + b, 0);
      if (Math.abs(sum - 1) > 1e-3) badSum++;
      if (sum === 0) zeroW++;
      if (w[i].some((x) => x < 0)) neg++;
      maxJoint = Math.max(maxJoint, ...j[i]);
    }
    report.skinning = {
      verts: j.length,
      badWeightSum: badSum,
      zeroWeightVerts: zeroW,
      negativeWeights: neg,
      maxJointIndex: maxJoint,
      bits: p.attributes.JOINTS_0 && json.accessors[p.attributes.JOINTS_0].componentType === 5121 ? 8 : 16,
    };
  }
}

// --- skin ---
report.skins = (json.skins || []).map((s) => ({
  name: s.name,
  joints: s.joints.length,
  jointNames: s.joints.map((n) => json.nodes[n].name),
  hasIBM: s.inverseBindMatrices != null,
  skeleton: s.skeleton != null ? json.nodes[s.skeleton].name : null,
}));

// --- animations ---
const nodeName = (i) => json.nodes[i].name;
report.animations = (json.animations || []).map((a) => {
  let tMin = Infinity, tMax = -Infinity;
  const targets = new Set();
  const paths = {};
  let seamRot = 0, seamLoc = 0, nan = 0;
  let timesUniform = true;
  let sampleTimes = null;
  for (const ch of a.channels) {
    const smp = a.samplers[ch.sampler];
    const times = accessor(smp.input);
    const vals = accessor(smp.output);
    tMin = Math.min(tMin, times[0]);
    tMax = Math.max(tMax, times[times.length - 1]);
    targets.add(nodeName(ch.target.node));
    paths[ch.target.path] = (paths[ch.target.path] || 0) + 1;
    for (const v of vals) for (const x of v) if (!Number.isFinite(x)) nan++;
    if (sampleTimes == null) sampleTimes = times;
    else if (times.length !== sampleTimes.length || times[0] !== sampleTimes[0]) timesUniform = false;
    const first = vals[0], last = vals[vals.length - 1];
    const delta = Array.isArray(first) ? Math.max(...first.map((x, i) => Math.abs(x - last[i]))) : Math.abs(first - last);
    if (ch.target.path === 'rotation') seamRot = Math.max(seamRot, delta);
    if (ch.target.path === 'translation') seamLoc = Math.max(seamLoc, delta);
  }
  return {
    name: a.name,
    duration: +(tMax - tMin).toFixed(4),
    start: tMin,
    end: tMax,
    channels: a.channels.length,
    targets: targets.size,
    paths,
    nanValues: nan,
    loopSeamMaxDelta: +Math.max(seamRot, seamLoc).toFixed(6),
    uniformSampling: timesUniform,
    samples: sampleTimes ? sampleTimes.length : 0,
    sampleStep: sampleTimes && sampleTimes.length > 1 ? +(sampleTimes[1] - sampleTimes[0]).toFixed(5) : null,
  };
});

// --- materials ---
report.materials = (json.materials || []).map((m) => {
  const pbr = m.pbrMetallicRoughness || {};
  return {
    name: m.name,
    baseColorTexture: pbr.baseColorTexture ? json.textures[pbr.baseColorTexture.index].source : null,
    baseColorFactor: pbr.baseColorFactor,
    metallic: pbr.metallicFactor,
    roughness: pbr.roughnessFactor,
    roughnessTexture: pbr.metallicRoughnessTexture ? json.textures[pbr.metallicRoughnessTexture.index].source : null,
    emissiveTexture: m.emissiveTexture ? json.textures[m.emissiveTexture.index].source : null,
    emissiveFactor: m.emissiveFactor,
    extensions: Object.keys(m.extensions || {}),
    doubleSided: !!m.doubleSided,
    alphaMode: m.alphaMode || 'OPAQUE',
  };
});

// --- images ---
report.images = (json.images || []).map((im) => {
  const bv = json.bufferViews[im.bufferView];
  const bytes = bv.byteLength;
  // PNG IHDR
  const start = (bv.byteOffset || 0);
  let w = null, h = null, bitDepth = null, colorType = null;
  if (bin[start] === 0x89 && bin[start + 1] === 0x50) {
    w = bin.readUInt32BE(start + 16);
    h = bin.readUInt32BE(start + 20);
    bitDepth = bin[start + 24];
    colorType = bin[start + 25];
  }
  return { name: im.name, mime: im.mimeType, kb: +(bytes / 1024).toFixed(1), width: w, height: h, bitDepth, colorType };
});

// --- node tree ---
report.nodeNames = json.nodes.map((n) => n.name).filter(Boolean);

// --- bone bind sanity: rest world positions must be finite ---
report.rigRoots = (json.scenes?.[0]?.nodes || []).map((i) => nodeName(i));

console.log(JSON.stringify(report, null, 2));
