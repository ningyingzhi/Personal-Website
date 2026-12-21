// app.js v3: 3D stack drawn as coloured plexus networks (dots + feature edges + nearest-neighbour links + drifting
// dots) sampled from the print-CAD meshes, on black, with one floating panel per block joined by a leader line
// (layout from Allen's sketch, 2026-12-12). Drives engine.js. Plan step: demo / virtual synth website.
// Written by Claude for Allen, 2026-12-13.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS3DRenderer, CSS3DObject } from 'three/addons/renderers/CSS3DRenderer.js';

const $ = id => document.getElementById(id);
// page options (set window.VS before loading): base = path to this folder, layout = alternative page layout name
const CFG = window.VS || {}, BASE = CFG.base || '';
const NOTE = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const MODE_NAMES = ['Lydian', 'Dorian', 'Mixolydian', 'Phrygian'];
const DIST_MODES = ['soft', 'hard clip', 'bit-crush'];
const expMap = (p, lo, hi) => lo * Math.pow(hi / lo, p);
const ms = s => (s < 1 ? Math.round(s * 1000) + ' ms' : s.toFixed(2) + ' s');

// ---------------- state ----------------
const S = {
  on: false, mode: 0,
  knobs: { root: 0.04, steps: 0.3, adsr0: 0.3, adsr1: 0.5, adsr2: 0.7, adsr3: 0.5, dist0: 0.5, dist1: 0.6, dist2: 0.8, rev0: 0.5, rev1: 0.7, vol: 0.7 },
  distMode: 0, adsrDrone: false,
  stack: []                      // bottom to top, ids of 'adsr' | 'dist' | 'rev'
};
const MOD = {
  adsr: { name: 'ADSR', glb: 'adsr', color: 0xa9bc86, knobs: { knob_a: 'adsr0', knob_d: 'adsr1', knob_s: 'adsr2', knob_r: 'adsr3' } },
  dist: { name: 'Distortion', glb: 'distortion', color: 0x6f8c86, knobs: { knob_drive: 'dist0', knob_tone: 'dist1', knob_level: 'dist2' } },
  rev:  { name: 'Reverb', glb: 'reverb', color: 0xa8432f, knobs: { knob_decay: 'rev0', knob_mix: 'rev1' } }
};
const LABEL = { root: 'Root', steps: 'Steps', adsr0: 'Attack', adsr1: 'Decay', adsr2: 'Sustain', adsr3: 'Release', dist0: 'Drive', dist1: 'Tone', dist2: 'Level', rev0: 'Decay', rev1: 'Mix', vol: 'Volume' };

function fmt(k, v) {
  switch (k) {
    case 'root': return NOTE[Math.min(11, Math.floor(v * 12))] + '3';
    case 'steps': return (Math.min(3, Math.floor(v * 4)) + 1) + ' per bar';
    case 'adsr0': return ms(expMap(v, 0.005, 2));
    case 'adsr1': return ms(expMap(v, 0.01, 4));
    case 'adsr2': return v < 0.01 ? '−∞ dB' : (-40 * (1 - v)).toFixed(1) + ' dB';
    case 'adsr3': return ms(expMap(v, 0.01, 6));
    case 'dist0': return S.distMode === 2 ? [16, 12, 10, 8, 6, 5, 4, 3, 2][Math.min(8, Math.floor(v * 9))] + ' bits' : '+' + (36 * v).toFixed(1) + ' dB';
    case 'dist1': return S.distMode === 2 ? '÷' + [1, 2, 3, 4, 6, 8, 12, 16][Math.min(7, Math.floor(v * 8))] : (expMap(v, 1000, 12000) / 1000).toFixed(1) + ' kHz';
    case 'dist2': return (-30 * (1 - v)).toFixed(1) + ' dB';
    case 'rev0': return 'RT60 ' + expMap(v, 0.3, 6).toFixed(1) + ' s';
    case 'rev1': return Math.round(v * 100) + ' %';
    case 'vol': return Math.round(v * 100) + ' %';
  }
}

// ---------------- audio ----------------
let ctx = null, node = null, master = null, lastStatus = null;
async function startAudio() {
  if (ctx) return;
  ctx = new AudioContext({ sampleRate: 44100, latencyHint: 'playback' });
  try { await ctx.audioWorklet.addModule(BASE + 'engine.js'); }
  catch (e) {
    const src = await (await fetch(BASE + 'engine.js')).text();
    await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  }
  node = new AudioWorkletNode(ctx, 'core-engine', { numberOfInputs: 0, outputChannelCount: [2] });
  master = ctx.createGain(); master.gain.value = volGain();
  node.connect(master).connect(ctx.destination);
  node.port.onmessage = e => { if (e.data.type === 'status') { lastStatus = e.data; readout(); } };
  sendAll();
}
const volGain = () => Math.pow(S.knobs.vol, 2) * 1.4;
const post = m => node && node.port.postMessage(m);
function sendAll() {
  post({ type: 'root', v: S.knobs.root }); post({ type: 'steps', v: S.knobs.steps });
  sendModules(); post({ type: 'power', on: S.on });
}
function sendModules() {
  const k = S.knobs, inStack = id => S.stack.includes(id);
  post({ type: 'adsr', on: inStack('adsr'), drone: S.adsrDrone, k: [k.adsr0, k.adsr1, k.adsr2, k.adsr3] });
  post({ type: 'dist', on: inStack('dist'), mode: S.distMode, k: [k.dist0, k.dist1, k.dist2] });
  post({ type: 'rev', on: inStack('rev'), k: [k.rev0, k.rev1] });
  const order = S.stack.filter(id => id !== 'adsr');
  for (const id of ['dist', 'rev']) if (!order.includes(id)) order.push(id);
  post({ type: 'order', order });
}

// ---------------- controls (panel) ----------------
function setKnob(k, v, from) {
  v = Math.min(1, Math.max(0, v));
  S.knobs[k] = v;
  const el = $(k); if (el && from !== 'slider') el.value = v;
  const out = document.querySelector(`output[for=${k}]`); if (out) out.textContent = fmt(k, v);
  if (k === 'root' || k === 'steps') post({ type: k, v });
  else if (k === 'vol') { if (master) master.gain.setTargetAtTime(volGain(), ctx.currentTime, 0.03); }
  else sendModules();
  const m = knobMesh[k]; if (m) turn(m, v);
}
for (const k of Object.keys(S.knobs)) {
  const el = $(k); if (!el) continue;
  el.value = S.knobs[k];
  el.addEventListener('input', () => setKnob(k, +el.value, 'slider'));
  document.querySelector(`output[for=${k}]`).textContent = fmt(k, S.knobs[k]);
}
async function togglePower() {
  S.on = !S.on;
  await startAudio();
  if (ctx.state !== 'running') await ctx.resume();
  post({ type: 'power', on: S.on });
  $('power').textContent = S.on ? 'Sound on' : 'Sound off';
  $('power').classList.toggle('on', S.on); $('power').setAttribute('aria-pressed', S.on);
  if (switchMesh) switchMesh.userData.target = S.on ? 1 : 0;
  if (!S.on) readout();
  document.dispatchEvent(new CustomEvent('vs:power', { detail: S.on }));
}
function nextMode() {
  S.mode = (S.mode + 1) % 4; post({ type: 'mode' });
  $('mode').textContent = 'Mode: ' + MODE_NAMES[S.mode];
  press(coreButton);
}
function nextDistMode() {
  S.distMode = (S.distMode + 1) % 3;
  $('distMode').textContent = 'Mode: ' + DIST_MODES[S.distMode];
  for (const k of ['dist0', 'dist1']) document.querySelector(`output[for=${k}]`).textContent = fmt(k, S.knobs[k]);
  sendModules(); press(distButton);
}
$('power').onclick = togglePower;
$('mode').onclick = nextMode;
$('distMode').onclick = nextDistMode;
$('adsrDrone').onchange = e => { S.adsrDrone = e.target.checked; sendModules(); };

function readout() {
  const s = lastStatus;
  if (!S.on || !s) { $('readout').textContent = 'Switch the sound on to start.'; return; }
  const bar = 'AABA'[s.bar] + (s.bar === 3 ? "'" : '');
  $('readout').textContent = `${MODE_NAMES[s.mode]} on ${NOTE[s.root]}3 · ${s.steps} step${s.steps > 1 ? 's' : ''} per 4 s bar · bar ${bar} · motif ${s.motif.join(' ')}`;
}

function renderStack() {
  for (const id of Object.keys(MOD)) {
    const i = S.stack.indexOf(id), on = i >= 0, n = S.stack.length;
    $('p-' + id).classList.toggle('off', !on);
    $('t-' + id).textContent = on ? `in the stack, ${i + 1} of ${n} from the Core` : 'on the shelf';
    $('a-' + id).innerHTML = on
      ? `<button data-a="off" data-id="${id}">Take off</button>
         <button data-a="up" data-id="${id}" aria-label="Move ${MOD[id].name} up" ${i === n - 1 ? 'disabled' : ''}>Up</button>
         <button data-a="down" data-id="${id}" aria-label="Move ${MOD[id].name} down" ${i === 0 ? 'disabled' : ''}>Down</button>`
      : `<button data-a="on" data-id="${id}">Snap on</button>`;
  }
}
document.addEventListener('click', e => {
  const b = e.target.closest('button[data-a]'); if (!b) return;
  const id = b.dataset.id, i = S.stack.indexOf(id);
  if (b.dataset.a === 'on') S.stack.push(id);
  else if (b.dataset.a === 'off') S.stack.splice(i, 1);
  else if (b.dataset.a === 'up' && i < S.stack.length - 1) [S.stack[i], S.stack[i + 1]] = [S.stack[i + 1], S.stack[i]];
  else if (b.dataset.a === 'down' && i > 0) [S.stack[i], S.stack[i - 1]] = [S.stack[i - 1], S.stack[i]];
  stackChanged();
});
function stackChanged() { renderStack(); sendModules(); layout(); document.dispatchEvent(new CustomEvent('vs:stack', { detail: S.stack.slice() })); }

// ---------------- 3D ----------------
const stage = $('stage');
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(2, devicePixelRatio));
renderer.setClearColor(CFG.clear ?? 0x000000, 1);
stage.prepend(renderer.domElement);
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(30, 1, 5, 8000);
camera.position.set(0, CFG.studio ? 300 : 420, 1300);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(-7, CFG.targetY ?? 230, 0); controls.enableDamping = true; controls.maxPolarAngle = Math.PI * 0.52;
controls.minDistance = 250; controls.maxDistance = 3000;

const groups = {}, knobMesh = {}, knobBase = new Map();
let coreButton = null, distButton = null, switchMesh = null, screenTex = null, screenCanvas = null;
let info = null, AX = new THREE.Vector3(), CORE_TOP = 80;

// photo colours, lifted a little so they read on black
const C = { slate: 0x56627a, slateTop: 0x65718a, butter: 0xd2c68e, white: 0xd6d3cb, bolt: 0xc8ccd0, petg: 0xa9b6b2 };
const nets = [];
// dark shaded body under each network: hides the far side and shows the facets; dots and edges sit on top
const bodyMat = c => new THREE.MeshLambertMaterial({ color: new THREE.Color(c).multiplyScalar(0.25), transparent: true, opacity: CFG.bodyOpacity ?? 0.14, polygonOffset: true, polygonOffsetFactor: 1.5, polygonOffsetUnits: 3 });
// controls stay solid so they are easy to find and grab
const ctlMat = () => new THREE.MeshStandardMaterial({ color: 0xdfe3e8, metalness: 0.25, roughness: 0.4, emissive: 0x2a2a2a, transparent: true, opacity: 0.88 });
scene.add(new THREE.HemisphereLight(0xffffff, 0x202020, 1.1));
const key = new THREE.DirectionalLight(0xffffff, 2.4); key.position.set(-500, 700, 700); scene.add(key);
const rim = new THREE.DirectionalLight(0xffffff, 0.8); rim.position.set(600, 300, -500); scene.add(rim);
const glass = new THREE.MeshBasicMaterial({ color: 0x0b0d14 });


// ---------------- studio backdrop (CFG.studio): grey felt wall, white ledge, dark steel table, soft shadows ----------------
// rebuilt from Allen's photo of the stack on the steel table (2026-12-13); no cable
function noiseTex(w, h, base, amt, fibres, seams, blotches = 300, glow = false) {
  const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d');
  g.fillStyle = base; g.fillRect(0, 0, w, h);
  const im = g.getImageData(0, 0, w, h), d = im.data;
  for (let i = 0; i < d.length; i += 4) { const n = (Math.random() - 0.5) * amt; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  g.putImageData(im, 0, 0);
  for (let i = 0; i < fibres; i++) {                       // felt fibres / steel scuffs
    const x = Math.random() * w, y = Math.random() * h, a = Math.random() * Math.PI, l = 3 + Math.random() * 14;
    g.strokeStyle = Math.random() < 0.5 ? 'rgba(255,255,255,.07)' : 'rgba(0,0,0,.07)'; g.lineWidth = 0.6;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + Math.cos(a) * l, y + Math.sin(a) * l); g.stroke();
  }
  for (let i = 0; i < blotches; i++) {                     // slow, soft mottling like felt / brushed steel
    const x = Math.random() * w, y = Math.random() * h, r = 20 + Math.random() * w / 8, gr = g.createRadialGradient(x, y, 0, x, y, r);
    const c0 = Math.random() < 0.5 ? '255,255,255' : '0,0,0'; gr.addColorStop(0, `rgba(${c0},.035)`); gr.addColorStop(1, `rgba(${c0},0)`); g.fillStyle = gr; g.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  if (glow) { const gr = g.createRadialGradient(w * 0.5, h * 0.25, 0, w * 0.5, h * 0.25, w * 0.5); gr.addColorStop(0, 'rgba(255,255,255,.16)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, w, h); }
  for (const sx of seams || []) { g.fillStyle = 'rgba(0,0,0,.045)'; g.fillRect(sx * w, 0, 2, h); g.fillStyle = 'rgba(255,255,255,.04)'; g.fillRect(sx * w + 2, 0, 1, h); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t;
}
function buildStudio() {
  renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const WALL_Z = -520, LEDGE_Z = -400, W = 6000;
  const wallT = noiseTex(2048, 1024, '#c2c2bf', 9, 14000, [0.24, 0.81], 500); wallT.wrapS = THREE.RepeatWrapping; wallT.repeat.set(1.5, 1);
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(W, 2600), new THREE.MeshLambertMaterial({ map: wallT, emissive: 0x1c1c1c }));
  wall.position.set(0, 1200, WALL_Z); wall.receiveShadow = true; scene.add(wall);
  const ledge = new THREE.Mesh(new THREE.BoxGeometry(W, 38, WALL_Z - LEDGE_Z < 0 ? LEDGE_Z - WALL_Z : 120), new THREE.MeshLambertMaterial({ color: 0xffffff, emissive: 0x6e6e6c }));
  ledge.position.set(0, 13, (WALL_Z + LEDGE_Z) / 2); ledge.receiveShadow = true; scene.add(ledge);
  const steelT = noiseTex(2048, 1024, '#565553', 8, 9000, [], 400, true);
  const table = new THREE.Mesh(new THREE.PlaneGeometry(W, 4000), new THREE.MeshStandardMaterial({ map: steelT, color: 0xffffff, metalness: 0.25, roughness: 0.5 }));
  table.rotation.x = -Math.PI / 2; table.position.set(0, -0.5, LEDGE_Z + 2000); table.receiveShadow = true; scene.add(table);
  // soft light from the front right (the photo's shadow falls on the wall to the left), cool fill from the room
  key.position.set(700, 1100, 900); key.intensity = 2.2; key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048); key.shadow.radius = 9; key.shadow.bias = -0.0004;
  Object.assign(key.shadow.camera, { left: -900, right: 900, top: 900, bottom: -300, near: 100, far: 4000 }); key.shadow.camera.updateProjectionMatrix();
  rim.intensity = 0.35;
  // contact shadow under the stack and the shelf blocks
  const cc = document.createElement('canvas'); cc.width = cc.height = 128; const g = cc.getContext('2d');
  const gr = g.createRadialGradient(64, 64, 0, 64, 64, 64); gr.addColorStop(0, 'rgba(0,0,0,.5)'); gr.addColorStop(1, 'rgba(0,0,0,0)'); g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
  studioShadowTex = new THREE.CanvasTexture(cc);
  controls.minAzimuthAngle = -0.9; controls.maxAzimuthAngle = 0.9; controls.maxPolarAngle = Math.PI * 0.49; controls.maxDistance = 2400;
}
let studioShadowTex = null;
function contactShadow(g, size) {
  if (!studioShadowTex) return;
  const m = new THREE.Mesh(new THREE.PlaneGeometry(size, size), new THREE.MeshBasicMaterial({ map: studioShadowTex, transparent: true, depthWrite: false }));
  m.rotation.x = -Math.PI / 2; m.position.y = 0.6; m.raycast = () => {}; g.add(m); return m;
}

if (CFG.studio) buildStudio();
function turn(mesh, v) {
  const base = knobBase.get(mesh);
  mesh.quaternion.copy(base).multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (0.5 - v) * Math.PI * 5 / 3));
}
function press(mesh) { if (mesh) mesh.userData.pressT = performance.now(); }

// ---------------- plexus ----------------
const U = { uTime: { value: 0 }, uScale: { value: 400 }, uAmp: { value: 0 } };
const dotMat = new THREE.ShaderMaterial({
  uniforms: U,
  vertexShader: `
    attribute vec3 color; attribute float size; attribute vec3 drift; attribute float seed;
    uniform float uTime, uScale, uAmp;
    varying vec3 vC; varying float vA;
    void main() {
      vec3 p = position; vA = 1.0;
      if (dot(drift, drift) > 0.0) {                     // drifting dot: leaves the surface, fades, loops
        float ph = fract(uTime * (0.05 + 0.08 * seed) + seed * 7.0);
        p += drift * ph * (30.0 + 90.0 * uAmp);
        vA = (1.0 - ph) * smoothstep(0.0, 0.08, ph);
      }
      vec4 mv = modelViewMatrix * vec4(p, 1.0);
      gl_Position = projectionMatrix * mv;
      vC = color;
      gl_PointSize = max(1.5, size * uScale / -mv.z);
    }`,
  fragmentShader: `
    varying vec3 vC; varying float vA;
    void main() {
      float r = length(gl_PointCoord - 0.5);
      float a = (1.0 - smoothstep(0.38, 0.5, r)) * vA;
      if (a < 0.02) discard;
      gl_FragColor = vec4(vC, a);
      #include <colorspace_fragment>
    }`,
  transparent: true, depthWrite: false
});
const lineMat = c => new THREE.LineBasicMaterial({ color: c, transparent: true, opacity: 0.26, depthWrite: false });
const edgeMat = c => new THREE.LineBasicMaterial({ color: new THREE.Color(c).multiplyScalar(1.1), transparent: true, opacity: 0.5, depthWrite: false });

function buildNets() {
  const tri = o => { const g = o.geometry, p = g.attributes.position, idx = g.index, n = idx ? idx.count : p.count; const T = [], cum = []; let t = 0;
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (let i = 0; i < n; i += 3) { const ii = idx ? [idx.getX(i), idx.getX(i + 1), idx.getX(i + 2)] : [i, i + 1, i + 2];
      a.fromBufferAttribute(p, ii[0]); b.fromBufferAttribute(p, ii[1]); c.fromBufferAttribute(p, ii[2]);
      const e1 = b.clone().sub(a), e2 = c.clone().sub(a), nn = e1.clone().cross(e2); const ar = nn.length() / 2;
      if (ar < 1e-6) continue; t += ar; cum.push(t); T.push([a.clone(), e1, e2, nn.normalize()]); }
    return { T, cum, total: t }; };
  const D = nets.map(tri), total = D.reduce((x, y) => x + y.total, 0);
  const dens = (innerWidth < 700 ? 10000 : 22000) / total;
  nets.forEach((o, k) => {
    const { T, cum, total: t } = D[k]; if (!T.length) return;
    const n = Math.max(24, Math.round(t * dens)), nd = Math.max(6, Math.round(n * 0.16)), N = n + nd;
    const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), size = new Float32Array(N), drift = new Float32Array(N * 3), seed = new Float32Array(N);
    const base = new THREE.Color(o.userData.col), q = new THREE.Vector3();
    for (let i = 0; i < N; i++) {
      const r = Math.random() * t; let lo = 0, hi = cum.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < r) lo = m + 1; else hi = m; }
      const [a, e1, e2, nn] = T[lo]; let u = Math.random(), v = Math.random(); if (u + v > 1) { u = 1 - u; v = 1 - v; }
      q.copy(a).addScaledVector(e1, u).addScaledVector(e2, v).addScaledVector(nn, (Math.random() - 0.3) * 3.5); q.toArray(pos, i * 3);
      const big = Math.random() < 0.06, sh = 0.6 + Math.random() * 0.4;
      col[i * 3] = base.r * sh; col[i * 3 + 1] = base.g * sh; col[i * 3 + 2] = base.b * sh;
      size[i] = big ? 2.2 + Math.random() * 1.8 : 0.7 + Math.random() * 1.1;
      seed[i] = Math.random();
      if (i >= n) { const d = nn.clone().add(new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(1.2)).normalize(); d.toArray(drift, i * 3); size[i] = 1 + Math.random() * 2; }
    }
    const geo = new THREE.BufferGeometry();
    for (const [nm, arr, w] of [['position', pos, 3], ['color', col, 3], ['size', size, 1], ['drift', drift, 3], ['seed', seed, 1]]) geo.setAttribute(nm, new THREE.BufferAttribute(arr, w));
    const dots = new THREE.Points(geo, dotMat); dots.raycast = () => {}; dots.frustumCulled = false; o.add(dots);
    // links: each surface dot to its 2-3 nearest neighbours (spatial hash)
    const sp = 1 / Math.sqrt(dens), R = sp * 2.1, cell = new Map(), key = (x, y, z) => `${Math.floor(x / R)},${Math.floor(y / R)},${Math.floor(z / R)}`;
    for (let i = 0; i < n; i++) { const kk = key(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]); (cell.get(kk) || cell.set(kk, []).get(kk)).push(i); }
    const seg = [];
    for (let i = 0; i < n; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2], cx = Math.floor(x / R), cy = Math.floor(y / R), cz = Math.floor(z / R), near = [];
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (const j of cell.get(`${cx + a},${cy + b},${cz + c}`) || []) {
        if (j <= i) continue; const d = (pos[j * 3] - x) ** 2 + (pos[j * 3 + 1] - y) ** 2 + (pos[j * 3 + 2] - z) ** 2; if (d < R * R) near.push([d, j]); }
      near.sort((p, q) => p[0] - q[0]);
      for (const [, j] of near.slice(0, 2 + (Math.random() < 0.4 ? 1 : 0))) seg.push(x, y, z, pos[j * 3], pos[j * 3 + 1], pos[j * 3 + 2]);
    }
    const lg = new THREE.BufferGeometry(); lg.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
    const links = new THREE.LineSegments(lg, lineMat(base)); links.raycast = () => {}; o.add(links);
    // the CAD's feature edges, drawn as chains of dots with short zig-zag links (no solid lines)
    const eg = new THREE.EdgesGeometry(o.geometry, 30).attributes.position, step = sp * 0.55;
    const ep = [], ec = [], es = [], eseg = [], A = new THREE.Vector3(), B = new THREE.Vector3(), P = new THREE.Vector3();
    for (let i = 0; i < eg.count; i += 2) {
      A.fromBufferAttribute(eg, i); B.fromBufferAttribute(eg, i + 1);
      const L = A.distanceTo(B), m = Math.max(1, Math.round(L / step)); let prev = -1;
      for (let k = 0; k <= m; k++) {
        P.lerpVectors(A, B, k / m).add(new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(sp * 0.35));
        const j = ep.length / 3; ep.push(P.x, P.y, P.z);
        const sh = 0.9 + Math.random() * 0.35; ec.push(Math.min(1, base.r * sh * 1.15), Math.min(1, base.g * sh * 1.15), Math.min(1, base.b * sh * 1.15));
        es.push(Math.random() < 0.12 ? 2 + Math.random() * 1.6 : 0.9 + Math.random() * 0.9);
        if (prev >= 0) eseg.push(ep[prev * 3], ep[prev * 3 + 1], ep[prev * 3 + 2], P.x, P.y, P.z);
        if (prev >= 1 && Math.random() < 0.35) eseg.push(ep[(prev - 1) * 3], ep[(prev - 1) * 3 + 1], ep[(prev - 1) * 3 + 2], P.x, P.y, P.z);  // skip-link = little triangles
        // tie into the surface net
        const cx = Math.floor(P.x / R), cy = Math.floor(P.y / R), cz = Math.floor(P.z / R); let best = -1, bd = R * R;
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) for (const q2 of cell.get(`${cx + a},${cy + b},${cz + c}`) || []) {
          const d = (pos[q2 * 3] - P.x) ** 2 + (pos[q2 * 3 + 1] - P.y) ** 2 + (pos[q2 * 3 + 2] - P.z) ** 2; if (d < bd) { bd = d; best = q2; } }
        if (best >= 0 && Math.random() < 0.5) eseg.push(P.x, P.y, P.z, pos[best * 3], pos[best * 3 + 1], pos[best * 3 + 2]);
        prev = j;
      }
    }
    const eGeo = new THREE.BufferGeometry(), En = es.length;
    eGeo.setAttribute('position', new THREE.Float32BufferAttribute(ep, 3)); eGeo.setAttribute('color', new THREE.Float32BufferAttribute(ec, 3));
    eGeo.setAttribute('size', new THREE.Float32BufferAttribute(es, 1)); eGeo.setAttribute('drift', new THREE.BufferAttribute(new Float32Array(En * 3), 3));
    eGeo.setAttribute('seed', new THREE.BufferAttribute(new Float32Array(En), 1));
    const eDots = new THREE.Points(eGeo, dotMat); eDots.raycast = () => {}; eDots.frustumCulled = false; o.add(eDots);
    const elg = new THREE.BufferGeometry(); elg.setAttribute('position', new THREE.Float32BufferAttribute(eseg, 3));
    const eLinks = new THREE.LineSegments(elg, edgeMat(base)); eLinks.raycast = () => {}; o.add(eLinks);
  });
}

async function load() {
  const loader = new GLTFLoader();
  info = await (await fetch(BASE + 'models/modules.json')).json();
  const names = ['core', 'adsr', 'reverb', 'distortion', 'speaker'];
  const got = {}, total = {};
  const show = () => { const a = Object.values(got).reduce((x, y) => x + y, 0), b = Object.values(total).reduce((x, y) => x + y, 0);
    $('load').textContent = `Loading the CAD… ${(a / 1048576).toFixed(1)}${b ? ' of ' + (b / 1048576).toFixed(1) : ''} MB`; };
  const gl = await Promise.all(names.map(n => new Promise((res, rej) => loader.load(`${BASE}models/${n}.glb`, res,
    p => { got[n] = p.loaded; if (p.total) total[n] = p.total; show(); }, rej))));
  gl.forEach((g, i) => setup(names[i], g.scene));
  buildNets();
  $('load').remove();
  renderStack(); layout(true); document.dispatchEvent(new CustomEvent('vs:stack', { detail: S.stack.slice() }));
}

function solid(o) {
  if (CFG.studio) o.castShadow = true;
  o.userData.solid = true; o.material = ctlMat();
  const e = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 30), new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35 }));
  e.raycast = () => {}; o.add(e);
}
let hot = null;
function highlight(o) {
  if (hot === o) return;
  if (hot) hot.material.emissive.setHex(0x2a2a2a);
  hot = o; if (hot) hot.material.emissive.setHex(0x8a7a3a);
}
function setup(name, root) {
  const id = { core: 'core', adsr: 'adsr', reverb: 'rev', distortion: 'dist', speaker: 'speaker' }[name];
  const g = new THREE.Group(); g.add(root); g.userData.id = id; groups[id] = g; scene.add(g);
  root.traverse(o => {
    if (!o.isMesh) return;
    const n = o.name;
    o.userData.module = id;
    let col;
    if (n.startsWith('knob_')) {
      solid(o); knobBase.set(o, o.quaternion.clone());
      const k = id === 'core' ? n.slice(5) : MOD[id].knobs[n];
      o.userData.knob = k; knobMesh[k] = o; turn(o, S.knobs[k]);
    } else if (n === 'button_mode') {
      solid(o); o.userData.button = id; o.userData.home = o.position.clone();
      if (id === 'core') coreButton = o; else distButton = o;
    } else if (n === 'core_switch') { solid(o); o.userData.switch = true; o.userData.home = o.position.clone(); o.userData.pos = 0; o.userData.target = 0; switchMesh = o; }
    else if (n === 'core_screen') { o.material = glass; return; }
    else if (n.includes('PETG')) col = C.petg;
    else if (n === 'core_pad_v9') col = C.white;
    else if (id === 'core') col = C.butter;
    else if (id === 'speaker') col = n.includes('panel') ? C.slateTop : C.slate;
    else col = MOD[id].color;
    if (o.userData.solid) return;
    o.userData.col = col; o.material = bodyMat(col); nets.push(o);
    if (CFG.studio) o.castShadow = true;
  });
  if (id === 'core') {
    AX.set(info.core.axis[0], 0, -info.core.axis[1]); CORE_TOP = info.core.top;
    makeScreen(g);
  }
  g.userData.h = { adsr: info.adsr.top, rev: info.reverb.top, dist: info.distortion.top, speaker: info.speaker.top }[id] || 0;
}

function makeScreen(g) {
  const c = info.core.screen, v = k => new THREE.Vector3(...c[k]);
  const tl = v('tl'), tr = v('tr'), bl = v('bl');
  const w = tl.distanceTo(tr), h = tl.distanceTo(bl);
  screenCanvas = document.createElement('canvas'); screenCanvas.width = 240; screenCanvas.height = 320;
  screenTex = new THREE.CanvasTexture(screenCanvas); screenTex.colorSpace = THREE.SRGBColorSpace;
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.94, h * 0.94), new THREE.MeshBasicMaterial({ map: screenTex, toneMapped: false }));
  const x = tr.clone().sub(tl).normalize(), y = tl.clone().sub(bl).normalize(), z = x.clone().cross(y);
  plane.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z));
  plane.position.copy(tl).add(tr).add(bl).add(v('br')).multiplyScalar(0.25).addScaledVector(z, 0.3);
  g.add(plane);
  drawScreen();
}
function drawScreen() {
  if (!screenCanvas) return;
  const c = screenCanvas.getContext('2d'), s = lastStatus;
  c.fillStyle = '#9fbcf2'; c.fillRect(0, 0, 240, 320);
  c.strokeStyle = '#86a3dc'; c.lineWidth = 1;
  for (let y = 20; y <= 180; y += 40) { c.beginPath(); c.moveTo(0, y); c.lineTo(240, y); c.stroke(); }
  if (S.on && s) {
    c.strokeStyle = '#1a2350'; c.lineWidth = 2; c.beginPath();
    for (let i = 0; i < 240; i++) { const y = 100 - s.pts[i] * 78; i ? c.lineTo(i, y) : c.moveTo(i, y); }
    c.stroke();
  }
  c.fillStyle = '#121a3c'; c.font = 'bold 18px DM Sans, sans-serif';
  c.fillText(S.on && s ? `${MODE_NAMES[s.mode]}  ${NOTE[s.root]}3` : 'SOUND OFF', 10, 210);
  if (S.on && s) {
    c.font = '14px DM Sans, sans-serif'; c.fillStyle = '#2a3566';
    c.fillText(`${s.steps} step${s.steps > 1 ? 's' : ''} / bar   bar ${'AABA'[s.bar]}`, 10, 230);
    c.fillStyle = '#86a3dc'; c.fillRect(10, 238, 220, 4); c.fillStyle = '#1a2350'; c.fillRect(10, 238, 220 * s.play, 4);
  }
  const mods = [['ADSR', 'adsr'], ['DIST', 'dist'], ['REVERB', 'rev']];
  c.font = 'bold 14px DM Sans, sans-serif';
  mods.forEach(([t, id], i) => {
    const on = S.stack.includes(id), x = 10 + i * 76;
    c.fillStyle = on ? '#1a2350' : '#86a3dc'; c.fillRect(x, 258, 70, 50);
    c.fillStyle = on ? '#fff' : '#3c4a80'; c.fillText(t, x + 6, 280);
    c.font = '12px DM Sans, sans-serif'; c.fillText(on ? 'IN' : 'out', x + 6, 298); c.font = 'bold 14px DM Sans, sans-serif';
  });
  screenTex.needsUpdate = true;
}

// stack / shelf positions
// shelf: unplugged blocks wait on the floor beside the stack, on the side of their panel
const SHELF = { rev: new THREE.Vector3(-230, 0, 110), adsr: new THREE.Vector3(230, 0, 110), dist: new THREE.Vector3(400, 0, 60) };
const ROT = Math.PI / 4;           // the Core pad (and so the whole stack) is turned 45 deg
function layout(snap) {
  if (!groups.core) return;
  let y = CORE_TOP;
  for (const id of S.stack) { const g = groups[id]; g.userData.target = new THREE.Vector3(AX.x, y, AX.z); g.userData.rotT = ROT; y += g.userData.h; }
  groups.speaker.userData.target = new THREE.Vector3(AX.x, y, AX.z); groups.speaker.userData.rotT = ROT;
  for (const id of Object.keys(MOD)) if (!S.stack.includes(id)) { groups[id].userData.target = SHELF[id].clone(); groups[id].userData.rotT = ROT; }
  for (const g of Object.values(groups)) if (g.userData.target && snap) { g.position.copy(g.userData.target); g.rotation.y = g.userData.rotT; }
  drawScreen();
}

// picking
const ray = new THREE.Raycaster(), ptr = new THREE.Vector2();
let drag = null;
function pick(e) {
  const r = renderer.domElement.getBoundingClientRect();
  ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ptr, camera);
  const hit = ray.intersectObjects(Object.values(groups), true)[0];
  return hit || null;
}
function hitRole(hit) {
  if (!hit) return null;
  const o = hit.object, u = o.userData;
  if (u.knob) return { kind: 'knob', k: u.knob, o };
  if (u.button) return { kind: 'button', id: u.button };
  if (u.switch) return { kind: 'switch' };
  if (MOD[u.module]) return { kind: 'module', id: u.module, point: hit.point };
  return null;
}
const plane = new THREE.Plane(), tmpV = new THREE.Vector3();
renderer.domElement.addEventListener('pointerdown', e => {
  const role = hitRole(pick(e));
  if (!role) return;
  controls.enabled = false;
  renderer.domElement.setPointerCapture(e.pointerId);
  drag = { role, x: e.clientX, y: e.clientY, moved: false };
  if (role.kind === 'knob') drag.v0 = S.knobs[role.k];
  if (role.kind === 'module') {
    const g = groups[role.id], n = camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize().negate();
    // drag in the vertical plane through the stack axis, so any block (front or back) can reach the stack
    plane.setFromNormalAndCoplanarPoint(n, new THREE.Vector3(AX.x, 0, AX.z));
    const hitP = ray.ray.intersectPlane(plane, new THREE.Vector3()) || role.point.clone();
    drag.off = new THREE.Vector3(0, g.position.y - hitP.y, 0);
    drag.dx = g.position.clone().sub(hitP).setY(0);
  }
}, { capture: true });
renderer.domElement.addEventListener('pointermove', e => {
  if (!drag) { hover(e); return; }
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.hypot(dx, dy) > 4) drag.moved = true;
  const r = drag.role;
  if (r.kind === 'knob') { setKnob(r.k, drag.v0 - dy / 220); tip(e, `${LABEL[r.k]}: ${fmt(r.k, S.knobs[r.k])}`); }
  if (r.kind === 'module' && drag.moved) {
    pick(e);
    if (ray.ray.intersectPlane(plane, tmpV)) {
      const g = groups[r.id]; g.userData.dragging = true;
      g.position.copy(tmpV.add(drag.off)); g.position.y = Math.max(0, g.position.y);
      const k = Math.min(1, Math.hypot(tmpV.x - AX.x, tmpV.z - AX.z) / 300);   // ease the grab offset away near the stack
      g.position.addScaledVector(drag.dx, k);
    }
  }
});
renderer.domElement.addEventListener('pointerup', e => {
  if (!drag) return;
  const r = drag.role;
  if (r.kind === 'switch' && !drag.moved) togglePower();
  if (r.kind === 'button' && !drag.moved) (r.id === 'core' ? nextMode : nextDistMode)();
  if (r.kind === 'module') {
    const g = groups[r.id], i = S.stack.indexOf(r.id);
    if (!drag.moved) { if (i >= 0) S.stack.splice(i, 1); else S.stack.push(r.id); }
    else {
      g.userData.dragging = false;
      if (i >= 0) S.stack.splice(i, 1);
      const near = Math.hypot(g.position.x - AX.x, g.position.z - AX.z) < 190;
      if (near) {                 // insert where it was dropped, by height
        let y = CORE_TOP, at = S.stack.length;
        for (let j = 0; j < S.stack.length; j++) { const h = groups[S.stack[j]].userData.h; if (g.position.y < y + h / 2) { at = j; break; } y += h; }
        S.stack.splice(at, 0, r.id);
      }
    }
    stackChanged();
  }
  drag = null; controls.enabled = true; $('tip').style.display = 'none';
});
function tip(e, text) {
  const t = $('tip');
  t.textContent = text; t.style.display = 'block'; t.style.left = (e.clientX + 14) + 'px'; t.style.top = (e.clientY + 10) + 'px';
}
function hover(e) {
  const role = hitRole(pick(e));
  renderer.domElement.style.cursor = role ? (role.kind === 'knob' ? 'ns-resize' : role.kind === 'module' ? 'grab' : 'pointer') : '';
  const h = role && role.kind !== 'module' ? pick(e)?.object : null; highlight(h && h.userData.solid ? h : null);
  if (!role) { $('tip').style.display = 'none'; return; }
  const text = role.kind === 'knob' ? `${LABEL[role.k]}: ${fmt(role.k, S.knobs[role.k])}` :
    role.kind === 'switch' ? `SOUND switch: ${S.on ? 'on' : 'off'}` :
    role.kind === 'button' ? (role.id === 'core' ? `WAVE button: mode ${MODE_NAMES[S.mode]}` : `MODE button: ${DIST_MODES[S.distMode]}`) :
    `${MOD[role.id].name}: ${S.stack.includes(role.id) ? 'click to take off, or drag' : 'click to snap on, or drag onto the Core'}`;
  tip(e, text);
}

// floating panels live in the 3D scene (CSS3D), so they turn, pan and zoom with the stack (Allen's sketch layout)
const use3D = !CFG.layout && innerWidth > 900;   // other layouts (e.g. the Haas page) keep their panels in the page
const css = new CSS3DRenderer();
if (use3D) {
  Object.assign(css.domElement.style, { position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: 2 });
  document.body.appendChild(css.domElement);
  $('wires')?.remove();
}
const PANEL = {            // world position (mm), turn toward the stack, which side the leader line leaves from
  rev:  { p: [-440, 440, 0],  ry: 0.28,  side: 1 },
  core: { p: [-440, 90, 80], ry: 0.28,  side: 1 },
  dist: { p: [450, 470, 0],   ry: -0.28, side: -1 },
  adsr: { p: [430, 150, 40],  ry: -0.28, side: -1 }
};
const PSCALE = 0.85, CSSC = { core: 0xd2c68e, rev: 0xa8432f, dist: 0x6f8c86, adsr: 0xa9bc86 };
const panels = {};
if (use3D) for (const id of Object.keys(PANEL)) {
  const el = $('p-' + id); el.classList.add('in3d'); Object.assign(el.style, { left: 'auto', top: 'auto', right: 'auto', bottom: 'auto' });
  const o = new CSS3DObject(el); o.position.set(...PANEL[id].p); o.rotation.y = PANEL[id].ry; o.scale.setScalar(PSCALE);
  scene.add(o);
  const geo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]);
  const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: new THREE.Color(CSSC[id]).multiplyScalar(1.3), transparent: true, opacity: 0.85 }));
  const dot = new THREE.Mesh(new THREE.SphereGeometry(2.6, 12, 8), new THREE.MeshBasicMaterial({ color: CSSC[id] }));
  line.raycast = dot.raycast = () => {};
  scene.add(line, dot);
  panels[id] = { o, el, line, dot };
}
const av = new THREE.Vector3(), pv = new THREE.Vector3();
function drawWires() {
  for (const [id, P] of Object.entries(panels)) {
    if (id === 'core') { if (!knobMesh.root) continue; knobMesh.root.getWorldPosition(av); }
    else { const g = groups[id]; if (!g) continue; av.copy(g.position); av.y += g.userData.h * 0.55; }
    const w = P.el.offsetWidth * PSCALE, h = P.el.offsetHeight * PSCALE, side = PANEL[id].side;
    pv.set(side * w / 2, Math.max(-h / 2 + 12, Math.min(h / 2 - 12, 0)), 0).applyEuler(P.o.rotation).add(P.o.position);
    const mid = pv.clone().add(new THREE.Vector3(side * 40, 0, 0).applyEuler(P.o.rotation));
    const a = P.line.geometry.attributes.position; a.setXYZ(0, pv.x, pv.y, pv.z); a.setXYZ(1, mid.x, mid.y, mid.z); a.setXYZ(2, av.x, av.y, av.z); a.needsUpdate = true;
    P.dot.position.copy(av);
    const on = id === 'core' || S.stack.includes(id);
    P.line.material.opacity = on ? 0.85 : 0.3; P.dot.visible = on;
  }
}

// render loop
function resize() {
  const w = stage.clientWidth, h = stage.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
  if (use3D) css.setSize(innerWidth, innerHeight);
  U.uScale.value = renderer.domElement.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
  // fit a full stack (about 620 mm tall) and the shelf (about 600 mm wide) in the middle third of the screen
  const tv = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const d = CFG.layout ? (camera.aspect < 0.8 ? Math.max(330 / tv, 470 / (tv * camera.aspect)) : Math.max(440 / tv, 600 / (tv * camera.aspect))) : use3D ? Math.max(400 / tv, 690 / (tv * camera.aspect)) : Math.max(310 / tv, 330 / (tv * camera.aspect * 0.9));
  camera.position.sub(controls.target).setLength(d).add(controls.target);
}
new ResizeObserver(resize).observe(stage);
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
let lastDraw = 0;

// ---------------- live colour field background (CFG.gradient): soft blobs of the active blocks' colours drifting and blending ----------------
// Core's colour leans left, stacked blocks spread to the right in stack order, the speaker's blue always at the right end; every blob wanders slowly (20-50 s loops) and the
// colours ease over when a block snaps on or off. Kept dark (about a fifth brightness) so the dot networks stay readable; swells a little with the sound.
const GRAD = { core: 0xd2c68e, adsr: 0xa9bc86, rev: 0xa8432f, dist: 0x6f8c86, speaker: 0x48505c }, NB = 8;
let bgCan = null, bgCtx = null, bgTex = null, blobs = null, bgBlur = null;
function updateBg(level, t) {
  if (!CFG.gradient) return;
  const W = 320, H = 180;
  if (!bgCan) {
    bgCan = document.createElement('canvas'); bgCan.width = W; bgCan.height = H; bgCtx = bgCan.getContext('2d');
    bgTex = new THREE.CanvasTexture(bgCan); bgTex.colorSpace = THREE.SRGBColorSpace; bgTex.minFilter = bgTex.magFilter = THREE.LinearFilter; scene.background = bgTex;
    blobs = Array.from({ length: NB }, (_, i) => ({ c: new THREE.Color(GRAD.core), ph: Math.random() * 6.28, ph2: Math.random() * 6.28,
      fx: 1 / (15 + Math.random() * 25), fy: 1 / (18 + Math.random() * 25), r: 0.45 + Math.random() * 0.35 }));
  }
  const ids = ['core', ...S.stack, 'speaker'], gain = (CFG.gradient.level ?? 0.2) * (1 + 0.25 * level), T = reduce ? 0 : t / 1000, k = reduce ? 1 : 0.02;
  bgCtx.globalCompositeOperation = 'source-over'; bgCtx.fillStyle = '#121212'; bgCtx.fillRect(0, 0, W, H);
  bgCtx.globalCompositeOperation = 'lighter';
  blobs.forEach((bl, i) => {
    const slot = i % ids.length, home = ids.length === 1 ? 0.5 : slot / (ids.length - 1);       // Core left ... top of the stack right
    bl.c.lerp(new THREE.Color(GRAD[ids[slot]]), k);
    const x = (0.12 + 0.76 * home + 0.28 * Math.sin(T * 6.28 * bl.fx + bl.ph)) * W;
    const y = (0.5 + 0.38 * Math.sin(T * 6.28 * bl.fy + bl.ph2)) * H;
    const r = bl.r * W * (0.85 + 0.25 * Math.sin(T * 0.4 + i));
    const c = bl.c.clone().offsetHSL(0, 0.18, 0).multiplyScalar(gain * 1.15), g = bgCtx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(${c.r * 255 | 0},${c.g * 255 | 0},${c.b * 255 | 0},0.9)`); g.addColorStop(0.55, `rgba(${c.r * 255 | 0},${c.g * 255 | 0},${c.b * 255 | 0},0.35)`); g.addColorStop(1, 'rgba(0,0,0,0)');
    bgCtx.fillStyle = g; bgCtx.fillRect(0, 0, W, H);
  });
  // blur look on the background only (the blocks are drawn on top in the 3D scene, so they always stay sharp): edges softer than the middle
  if (!bgBlur) { bgBlur = document.createElement('canvas'); bgBlur.width = W; bgBlur.height = H; }
  const bc = bgBlur.getContext('2d'); bc.globalCompositeOperation = 'source-over'; bc.clearRect(0, 0, W, H);
  bc.filter = 'blur(9px)'; bc.drawImage(bgCan, 0, 0); bc.filter = 'none';
  const m = bc.createRadialGradient(W / 2, H * 0.55, H * 0.15, W / 2, H * 0.55, W * 0.6); m.addColorStop(0, 'rgba(0,0,0,0)'); m.addColorStop(1, 'rgba(0,0,0,1)');
  bc.globalCompositeOperation = 'destination-in'; bc.fillStyle = m; bc.fillRect(0, 0, W, H);
  bgCtx.globalCompositeOperation = 'source-over'; bgCtx.drawImage(bgBlur, 0, 0);
  bgTex.needsUpdate = true;
}

renderer.setAnimationLoop(t => {
  U.uTime.value = reduce ? 0 : t / 1000;
  const lvl = S.on && lastStatus ? Math.max(0, (lastStatus.level + 40) / 34) : 0;   // drifting dots fly further with the sound
  U.uAmp.value += 0.08 * ((reduce ? 0 : lvl) - U.uAmp.value);
  updateBg(Math.min(1, U.uAmp.value), t);
  for (const g of Object.values(groups)) {
    const u = g.userData; if (!u.target || u.dragging) continue;
    const a = reduce ? 1 : 0.16;
    g.position.lerp(u.target, a); g.rotation.y += a * (u.rotT - g.rotation.y);
  }
  for (const b of [coreButton, distButton]) {
    if (!b) continue;
    const dt = (performance.now() - (b.userData.pressT || 0)) / 160, depth = dt < 1 ? Math.sin(dt * Math.PI) * 1.5 : 0;
    const ax = new THREE.Vector3(0, 1, 0).applyQuaternion(b.quaternion);
    b.position.copy(b.userData.home).addScaledVector(ax, -depth);
  }
  if (switchMesh) {
    const u = switchMesh.userData; u.pos += 0.2 * (u.target - u.pos);
    switchMesh.position.copy(u.home).add(new THREE.Vector3(2 * u.pos, 0, 0));
  }
  if (t - lastDraw > 50) { lastDraw = t; drawScreen(); }
  controls.update();
  drawWires();
  renderer.render(scene, camera);
  if (use3D) css.render(scene, camera);
});
load().catch(err => { $('load').textContent = 'Could not load the CAD: ' + err.message; console.error(err); });
renderStack();
window.__vs = { S, groups, setKnob, togglePower, stackChanged, camera, THREE, knobMesh };
