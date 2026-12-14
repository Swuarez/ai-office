// Bake approved material values into a GLB so the file looks right in any viewer.
// Usage: node bake-mats.js <brain|pad> <in.glb> <out.glb>
//
// brain: Sketchfab's emissive strength of 10 blows out under bloom, and its
//        magenta particle pass is outside the app's cyan palette.
// pad:   the projector pad is dimmed so it does not outshine the hologram.
const fs = require('fs');
const path = require('path');

const RECIPES = {
  brain: (m) => {
    setStrength(m, 2.6);
    if (m.name === 'Particle_2') m.emissiveFactor = [0.18, 0.46, 1.0];
  },
  pad: (m) => {
    if (m.name === 'M_Brain_Glow') setStrength(m, strength(m) * 0.55);
    if (m.name === 'M_Brain_Pad') setStrength(m, strength(m) * 0.28);
  },
};

function strength(m) {
  const ext = m.extensions && m.extensions.KHR_materials_emissive_strength;
  return ext ? ext.emissiveStrength : 1;
}

function setStrength(m, v) {
  m.extensions = m.extensions || {};
  m.extensions.KHR_materials_emissive_strength = { emissiveStrength: v };
}

const recipe = RECIPES[process.argv[2]];
if (!recipe) throw new Error('recipe must be brain or pad');

const inFile = path.resolve(process.argv[3]);
const outFile = path.resolve(process.argv[4]);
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

for (const m of json.materials || []) recipe(m);

const used = new Set(json.extensionsUsed || []);
used.add('KHR_materials_emissive_strength');
json.extensionsUsed = [...used];

let jsonText = JSON.stringify(json);
while (jsonText.length % 4 !== 0) jsonText += ' ';
const jsonChunk = Buffer.from(jsonText, 'utf8');
const binChunk = bin || Buffer.alloc(0);
const binPad = (4 - (binChunk.length % 4)) % 4;

const outLen = 12 + 8 + jsonChunk.length + (bin ? 8 + binChunk.length + binPad : 0);
const out = Buffer.alloc(outLen);
let p = 0;
out.writeUInt32LE(0x46546c67, p); p += 4;
out.writeUInt32LE(2, p); p += 4;
out.writeUInt32LE(outLen, p); p += 4;
out.writeUInt32LE(jsonChunk.length, p); p += 4;
out.writeUInt32LE(0x4e4f534a, p); p += 4;
jsonChunk.copy(out, p); p += jsonChunk.length;
if (bin) {
  out.writeUInt32LE(binChunk.length + binPad, p); p += 4;
  out.writeUInt32LE(0x004e4942, p); p += 4;
  binChunk.copy(out, p); p += binChunk.length;
}

fs.writeFileSync(outFile, out);
console.log(JSON.stringify({
  recipe: process.argv[2],
  out: path.basename(outFile),
  materials: (json.materials || []).map((m) => ({
    name: m.name,
    emissive: m.emissiveFactor,
    strength: strength(m),
  })),
  bytes: out.length,
}, null, 2));
