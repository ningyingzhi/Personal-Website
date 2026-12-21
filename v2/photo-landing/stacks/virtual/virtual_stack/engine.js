// engine.js: AudioWorklet port of final_core_drone_v9_teensy (Core drone + modal step sequencer) plus the
// ADSR, Distortion (distortion_v2.h) and Reverb (fdn_reverb.h) blocks, for the virtual stack website.
// Plan step: demo / virtual synth website. Written by Claude for Allen, 2026-12-13.
// Same numbers as the Teensy code. Differences: effects run in stack order (bottom to top) instead of the
// fixed Distortion -> Reverb chain, the power fade sits before the effects, and controls update once per
// 128-sample block (2.9 ms) instead of every 1 ms.
const SR = sampleRate;
const TAU = 2 * Math.PI;
const expMap = (p, lo, hi) => lo * Math.pow(hi / lo, p);
const dbToLin = db => Math.pow(10, db / 20);
const midiToHz = m => 440 * Math.pow(2, (m - 69) / 12);
const rnd = (a, b) => (b === undefined ? Math.floor(Math.random() * a) : a + Math.floor(Math.random() * (b - a)));
const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const potToSustain = p => (p < 0.01 ? 0 : Math.pow(10, (-40 * (1 - p)) / 20));

// ---------- oscillators (Teensy AudioSynthWaveform: band-limited saw, plain triangle, sine) ----------
class Osc {
  constructor(kind) { this.kind = kind; this.ph = 0; this.inc = 0; }
  freq(hz) { this.inc = hz / SR; }
  next() {
    const t = this.ph, dt = this.inc;
    let y;
    if (this.kind === 'saw') {
      y = 2 * t - 1;
      if (t < dt) { const u = t / dt; y -= u + u - u * u - 1; }
      else if (t > 1 - dt) { const u = (t - 1) / dt; y -= u * u + u + u + 1; }
    } else if (this.kind === 'tri') y = t < 0.25 ? 4 * t : t < 0.75 ? 2 - 4 * t : 4 * t - 4;
    else y = Math.sin(TAU * t);
    this.ph += dt; if (this.ph >= 1) this.ph -= 1;
    return y;
  }
}

// ---------- ExpADSR (exp_adsr.h) ----------
class ExpADSR {
  constructor() { this.stage = 0; this.env = 0; this.sus = 0.5; this.setA(0.01); this.setD(0.3); this.setR(0.5); }
  coef(tau) { return Math.exp(-1 / (tau * SR)); }
  setA(s) { this.cA = this.coef(s / 1.7918); }
  setD(s) { this.cD = this.coef(s / 6.9078); }
  setR(s) { this.cR = this.coef(s / 6.9078); }
  setS(l) { this.sus = l; }
  on() { this.stage = 1; }
  off() { if (this.stage) this.stage = 3; }
  next() {
    switch (this.stage) {
      case 1: this.env = 1.2 + (this.env - 1.2) * this.cA; if (this.env >= 1) { this.env = 1; this.stage = 2; } break;
      case 2: this.env = this.sus + (this.env - this.sus) * this.cD; break;
      case 3: this.env *= this.cR; if (this.env < 1e-4) { this.env = 0; this.stage = 0; } break;
    }
    return this.env;
  }
}

// ---------- RBJ biquad (Teensy AudioFilterBiquad formulas) ----------
class Biquad {
  constructor() { this.b0 = 1; this.b1 = this.b2 = this.a1 = this.a2 = 0; this.z1 = this.z2 = 0; }
  set(b0, b1, b2, a0, a1, a2) { this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0; }
  lowpass(f, q) {
    const w = TAU * f / SR, c = Math.cos(w), al = Math.sin(w) / (2 * q);
    this.set((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al);
  }
  lowShelf(f, gain, slope) {
    const a = Math.pow(10, gain / 40), w = TAU * f / SR, s = Math.sin(w), c = Math.cos(w), sa = Math.sqrt(a);
    const al = s / 2 * Math.sqrt((a + 1 / a) * (1 / slope - 1) + 2);
    this.set(a * ((a + 1) - (a - 1) * c + 2 * sa * al), 2 * a * ((a - 1) - (a + 1) * c), a * ((a + 1) - (a - 1) * c - 2 * sa * al),
             (a + 1) + (a - 1) * c + 2 * sa * al, -2 * ((a - 1) + (a + 1) * c), (a + 1) + (a - 1) * c - 2 * sa * al);
  }
  next(x) {   // transposed direct form II
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// ---------- AudioFilterStateVariable (Chamberlin, 2x oversampled, octave control input) ----------
class SVF {
  constructor() { this.lp = this.bp = this.prev = 0; this.f = 1000; this.damp = 1 / 0.7; this.oct = 1; }
  next(x, ctl) {
    const fc = Math.min(this.f * Math.pow(2, this.oct * ctl), SR * 0.45);
    const fm = 2 * Math.sin(Math.PI * fc / (2 * SR));
    let lp = this.lp, bp = this.bp, hp;
    lp += fm * bp; hp = (x + this.prev) * 0.5 - lp - this.damp * bp; bp += fm * hp;
    const lp1 = lp;
    lp += fm * bp; hp = x - lp - this.damp * bp; bp += fm * hp;
    this.prev = x; this.lp = lp; this.bp = bp;
    return (lp + lp1) * 0.5;
  }
}

// ---------- DistortionV2 (distortion_v2.h): 4x oversampled tanh / hard clip, tone LPF, bit-crush ----------
class Distortion {
  constructor() {
    this.TAPS = 64; this.OS = 4; this.PH = 16;
    const FC = 0.1, h = new Float32Array(64); let sum = 0;
    for (let i = 0; i < 64; i++) {
      const m = i - 31.5;
      const sinc = m === 0 ? 2 * FC : Math.sin(TAU * FC * m) / (Math.PI * m);
      const w = 0.42 - 0.5 * Math.cos(TAU * i / 63) + 0.08 * Math.cos(2 * TAU * i / 63);
      h[i] = sinc * w; sum += h[i];
    }
    for (let i = 0; i < 64; i++) h[i] /= sum;
    this.h = h; this.xh = new Float32Array(16); this.sh = new Float32Array(64);
    this.BIAS = 0.25; this.TB = Math.tanh(0.25);
    this.mode = 0; this.pending = 0;
    this.kT = 1; this.kN = 1; this.toneT = Math.log2(6000); this.toneN = this.toneT;
    this.levT = 0.5; this.levN = 0.5; this.mute = 1;
    this.hpX = this.hpY = this.dcX = this.dcY = 0; this.tz1 = this.tz2 = 0;
    this.bits = 16; this.holdN = 1; this.holdC = 0; this.held = 0;
    this.design();
  }
  design() {
    const w = TAU * Math.pow(2, this.toneN) / SR, c = Math.cos(w), al = Math.sin(w) / (2 * 0.7071), a0 = 1 + al;
    this.tb0 = (1 - c) * 0.5 / a0; this.tb1 = (1 - c) / a0; this.tb2 = this.tb0; this.ta1 = -2 * c / a0; this.ta2 = (1 - al) / a0;
  }
  shape(v, m) { return m === 0 ? Math.tanh(v + this.BIAS) - this.TB : v > 1 ? 1 : v < -1 ? -1 : v; }
  process(buf) {
    const n = buf.length;
    let k = this.kN, level = this.levN, mute = this.mute;
    this.kN += 0.2 * (this.kT - this.kN);
    this.levN += 0.2 * (this.levT - this.levN);
    const dT = this.toneT - this.toneN;
    if (Math.abs(dT) > 1e-3) { this.toneN += 0.2 * dT; this.design(); }
    const switching = this.pending !== this.mode;
    this.mute = switching ? 0 : 1;
    const dk = (this.kN - k) / n, dl = (this.levN - level) / n, dm = (this.mute - mute) / n;
    const m = this.mode, kk = k > 1 ? k : 1;
    const norm = 0.65 / (m === 0 ? Math.tanh(kk - this.BIAS) + this.TB : 1);
    const steps = Math.pow(2, this.bits - 1), hold = this.holdN, hpA = 0.98585;
    const h = this.h, xh = this.xh, sh = this.sh;
    for (let i = 0; i < n; i++) {
      const x = buf[i];
      let y;
      if (m === 2) {
        if (this.holdC === 0) this.held = Math.round(x * steps) / steps;
        if (++this.holdC >= hold) this.holdC = 0;
        y = this.held;
      } else {
        this.hpY = hpA * (this.hpY + x - this.hpX); this.hpX = x;
        xh.copyWithin(1, 0, 15); xh[0] = k * this.hpY;
        sh.copyWithin(4, 0, 60);
        for (let p = 0; p < 4; p++) {
          let acc = 0;
          for (let j = 0; j < 16; j++) acc += h[j * 4 + p] * xh[j];
          sh[3 - p] = this.shape(acc * 4, m);
        }
        let acc = 0;
        for (let t = 0; t < 64; t++) acc += h[t] * sh[t];
        y = acc * norm;
        this.dcY = y - this.dcX + 0.995 * this.dcY; this.dcX = y; y = this.dcY;
        const t0 = this.tb0 * y + this.tz1;
        this.tz1 = this.tb1 * y - this.ta1 * t0 + this.tz2;
        this.tz2 = this.tb2 * y - this.ta2 * t0;
        y = t0;
      }
      buf[i] = clamp(y * level * mute, -1, 1);
      k += dk; level += dl; mute += dm;
    }
    if (switching) {
      this.mode = this.pending; this.holdC = 0;
      xh.fill(0); sh.fill(0); this.tz1 = this.tz2 = this.dcX = this.dcY = 0;
    }
  }
}

// ---------- FDNReverb (fdn_reverb.h): 4 allpass diffusers + 8-line Householder FDN ----------
class FDN {
  constructor() {
    this.N = 8;
    this.LEN = [1433, 1601, 1867, 2053, 2251, 2399, 2617, 2797];
    this.RATE = [0.31, 0.43, 0.53, 0.61, 0.67, 0.73, 0.83, 0.89];
    this.SIGN = [1, -1, 1, -1, 1, -1, 1, -1];
    this.OSIGN = [1, 1, -1, -1, 1, -1, -1, 1];
    this.DLEN = [142, 107, 379, 277]; this.DG = [0.75, 0.75, 0.625, 0.625];
    this.LB = 2816; this.PB = 4416;
    this.line = Array.from({ length: 8 }, () => new Float32Array(this.LB));
    this.diff = Array.from({ length: 4 }, () => new Float32Array(384));
    this.pre = new Float32Array(this.PB);
    this.lw = 0; this.pw = 0; this.di = [0, 0, 0, 0]; this.lp = new Float32Array(8);
    this.hpX = this.hpY = 0;
    this.phase = [0, 0.785, 1.571, 2.356, 3.142, 3.927, 4.712, 5.498];
    this.gT = new Float32Array(8); this.gN = new Float32Array(8);
    this.damp = 0.35; this.preLen = 882; this.outT = 0.2;
    this.setRT60(2); this.setMix(0.3);
    this.gN.set(this.gT); this.dryN = this.dryT; this.wetN = this.wetT; this.outN = this.outT;
  }
  setRT60(s) {
    this.rt60 = s;
    for (let i = 0; i < 8; i++) this.gT[i] = Math.pow(10, -3 * this.LEN[i] / (s * SR));
    this.outT = 0.2 * Math.pow(2 / s, 0.35);
  }
  setMix(m) { this.mix = m; this.dryT = Math.cos(m * Math.PI / 2); this.wetT = Math.sin(m * Math.PI / 2); }
  static softLimit(v) {
    const a = Math.abs(v); if (a <= 0.8) return v;
    const l = 0.8 + 0.2 * Math.tanh((a - 0.8) * 5); return v > 0 ? l : -l;
  }
  process(buf) {
    const B = buf.length, S = 0.05, LB = this.LB;
    for (let i = 0; i < 8; i++) this.gN[i] += S * (this.gT[i] - this.gN[i]);
    this.outN += S * (this.outT - this.outN);
    const dry0 = this.dryN, wet0 = this.wetN;
    this.dryN += S * (this.dryT - this.dryN); this.wetN += S * (this.wetT - this.wetN);
    const dS = (this.dryN - dry0) / B, wS = (this.wetN - wet0) / B;
    const mod = new Float32Array(8), modS = new Float32Array(8);
    for (let i = 0; i < 8; i++) {
      const m0 = 6 * (1 + Math.sin(this.phase[i]));
      this.phase[i] += TAU * this.RATE[i] * B / SR; if (this.phase[i] > TAU) this.phase[i] -= TAU;
      const m1 = 6 * (1 + Math.sin(this.phase[i]));
      mod[i] = this.LEN[i] - 6 + m0; modS[i] = (m1 - m0) / B;
    }
    const damp = this.damp, keep = 1 - damp, hpA = 0.98305, preLen = this.preLen, out = this.outN;
    const s = new Float32Array(8);
    let dry = dry0, wet = wet0;
    for (let n = 0; n < B; n++) {
      const x = buf[n];
      this.hpY = hpA * (this.hpY + x - this.hpX); this.hpX = x;
      this.pre[this.pw] = this.hpY;
      let pr = this.pw - preLen; if (pr < 0) pr += this.PB;
      let u = this.pre[pr];
      if (++this.pw >= this.PB) this.pw = 0;
      for (let a = 0; a < 4; a++) {
        const d = this.diff[a], k = this.di[a], g = this.DG[a];
        const vd = d[k], v = u - g * vd;
        d[k] = v; u = g * v + vd;
        this.di[a] = k + 1 >= this.DLEN[a] ? 0 : k + 1;
      }
      let sum = 0, y = 0;
      for (let i = 0; i < 8; i++) {
        let pos = this.lw - mod[i]; if (pos < 0) pos += LB;
        const i0 = pos | 0, f = pos - i0, i1 = i0 + 1 >= LB ? 0 : i0 + 1, L = this.line[i];
        const o = L[i0] + f * (L[i1] - L[i0]);
        mod[i] += modS[i];
        y += this.OSIGN[i] * o;
        this.lp[i] = keep * o + damp * this.lp[i];
        s[i] = this.gN[i] * this.lp[i]; sum += s[i];
      }
      const hh = sum * 0.25;
      for (let i = 0; i < 8; i++) this.line[i][this.lw] = s[i] - hh + this.SIGN[i] * u;
      if (++this.lw >= LB) this.lw = 0;
      dry += dS; wet += wS;
      buf[n] = clamp(FDN.softLimit(dry * x + wet * out * y), -1, 1);
    }
  }
}

// ---------- the Core ----------
const MODES = [[0, 2, 4, 6, 7, 9, 11], [0, 2, 3, 5, 7, 9, 10], [0, 2, 4, 5, 7, 9, 10], [0, 1, 3, 5, 7, 8, 10]];
const COLOUR_DEG = [3, 5, 6, 1];
const CHORD = [0, 2, 4, 7, 9];
const DEG_MAX = 11, ROOT_MIDI_LO = 48;
const DRONE_LVL = 0.20, MEL_LVL = 0.42, ECHO_WET = 0.22, ECHO_FB = 0.38, OUT_GAIN = 0.85, PULSE_DEPTH = 0.12;
const MEL_PARTIALS = [0.58, 0.30, 0.07];

class CoreEngine extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.t = 0;                                   // sample clock
    this.barLen = 4 * SR;
    // drone
    this.dA = new Osc('saw'); this.dB = new Osc('saw'); this.dF = new Osc('tri'); this.dO = new Osc('sine');
    this.lfo = new Osc('sine'); this.lfo.freq(0.08);
    this.lpf = new SVF(); this.lpf.f = 380; this.lpf.damp = 1 / 0.7; this.lpf.oct = 0.7;
    this.shelf = new Biquad(); this.shelf.lowShelf(200, -9, 0.7);
    this.droneEnv = new ExpADSR();
    // melody
    this.mA = new Osc('sine'); this.mB = new Osc('sine'); this.mH = new Osc('sine');
    this.mG = [0, 0, 0]; this.melEnv = new ExpADSR();
    // echo (off by default, as on the hardware)
    this.echoBuf = new Float32Array(Math.round(0.5 * SR)); this.echoW = 0; this.echoLpf = new Biquad(); this.echoLpf.lowpass(2200, 0.707);
    this.echoOn = false; this.echoY = 0;
    // effects
    this.dist = new Distortion(); this.rev = new FDN();
    this.distMix = 0; this.revMix = 0;
    this.distKnob = [0.5, 0.6, 0.8]; this.revKnob = [0.5, 0.7];
    this.adsrKnob = [0.3, 0.5, 0.7, 0.5];
    this.adsrOn = false; this.adsrDrone = false; this.distOn = false; this.revOn = false;
    this.order = ['dist', 'rev'];
    // power fade
    this.deviceOn = false; this.fade = 0; this.fadeDir = 0;
    // sequencer
    this.mode = 0; this.rootIdx = 0; this.steps = 2; this.pendingSteps = 2;
    this.motif = []; this.barNotes = [0, 0, 0, 0]; this.cycleBar = 0; this.cycleCount = 0;
    this.nextStep = 0; this.seq = false; this.noteHeld = false; this.droneHeld = false;
    this.barStart = 0; this.noteOffAt = 0; this.lastNote = -1;
    this.droneLog = Math.log2(midiToHz(48)); this.droneTarget = this.droneLog;
    this.setDroneHz(Math.pow(2, this.droneLog));
    this.setMelody(440, 0.75);
    this.applyDistKnobs(); this.applyRevKnobs();
    this.fitMotif(this.steps); this.applyEnvelopes();
    // scope
    this.scope = new Float32Array(2048); this.sw = 0; this.peak = 0.06; this.blocks = 0;
    this.port.onmessage = e => this.onMsg(e.data);
    const init = options && options.processorOptions && options.processorOptions.init;   // offline tests
    if (init) for (const m of init) this.onMsg(m);
  }

  onMsg(m) {
    switch (m.type) {
      case 'power': if (m.on !== this.deviceOn) this.setPower(m.on); break;
      case 'mode': this.mode = (this.mode + 1) % 4; break;
      case 'root': {
        const r = clamp(Math.floor(m.v * 12), 0, 11);
        if (r !== this.rootIdx) { this.rootIdx = r; this.droneTarget = Math.log2(midiToHz(ROOT_MIDI_LO + r)); }
        break;
      }
      case 'steps': {
        this.pendingSteps = clamp(Math.floor(m.v * 4), 0, 3) + 1;
        if (!this.seq) { this.steps = this.pendingSteps; this.applyEnvelopes(); if (this.steps < this.motif.length) this.motif.length = this.steps; this.fitMotif(this.steps); }
        break;
      }
      case 'adsr': this.adsrKnob = m.k; this.adsrOn = m.on; this.adsrDrone = m.drone; this.applyEnvelopes(); break;
      case 'dist': this.distKnob = m.k; this.distOn = m.on; this.dist.pending = m.mode; this.applyDistKnobs(); break;
      case 'rev': this.revKnob = m.k; this.revOn = m.on; this.applyRevKnobs(); break;
      case 'order': this.order = m.order; break;
      case 'echo': this.echoOn = m.on; break;
    }
  }

  // ----- knobs -> DSP (same maps as the Teensy) -----
  applyDistKnobs() {
    const k = this.distKnob, d = this.dist;
    d.kT = dbToLin(36 * k[0]); d.toneT = Math.log2(expMap(k[1], 1000, 12000)); d.levT = dbToLin(-30 * (1 - k[2]));
    d.bits = [16, 12, 10, 8, 6, 5, 4, 3, 2][Math.min(8, Math.floor(k[0] * 9))];
    d.holdN = [1, 2, 3, 4, 6, 8, 12, 16][Math.min(7, Math.floor(k[1] * 8))];
  }
  applyRevKnobs() { this.rev.setRT60(expMap(this.revKnob[0], 0.3, 6)); this.rev.setMix(this.revKnob[1]); }
  setEnvelopeForSteps(n) {
    const st = (this.barLen / SR) / n, e = this.melEnv;
    e.setA(clamp(0.09 * st, 0.02, 0.25)); e.setD(0.9 * st); e.setS(0.4); e.setR(clamp(0.6 * st, 0.35, 1.5));
  }
  droneEnvOpen() { const e = this.droneEnv; e.setA(0.3); e.setD(0.3); e.setS(1); e.on(); }
  applyEnvelopes() {
    const k = this.adsrKnob;
    const A = expMap(k[0], 0.005, 2), D = expMap(k[1], 0.01, 4), S = potToSustain(k[2]), R = expMap(k[3], 0.01, 6);
    if (this.adsrOn) { const e = this.melEnv; e.setA(A); e.setD(D); e.setS(S); e.setR(R); }
    else this.setEnvelopeForSteps(this.steps);
    if (this.adsrOn && this.adsrDrone) { const e = this.droneEnv; e.setA(A); e.setD(D); e.setS(S); e.setR(R); }
    else this.droneEnvOpen();
  }

  // ----- motif (same rules as v7/v8/v9) -----
  nearestChord(d) { let b = CHORD[0]; for (let i = 1; i < 5; i++) if (Math.abs(CHORD[i] - d) < Math.abs(b - d)) b = CHORD[i]; return b; }
  reflect(d) { if (d < 0) d = -d; if (d > DEG_MAX) d = 2 * DEG_MAX - d; return clamp(d, 0, DEG_MAX); }
  stepFrom(d) { const mv = rnd(100) < 80 ? 1 : 2; return this.reflect(d + (rnd(2) ? mv : -mv)); }
  fitMotif(n) {
    const m = this.motif;
    if (m.length === 0) m.push(this.nearestChord(4 + rnd(-2, 3)));
    for (let i = m.length; i < n; i++) m.push(this.stepFrom(m[i - 1]));
    m.length = n;
    if (n >= 3) m[n - 1] = this.nearestChord(m[n - 1]);
  }
  mutateMotif() {
    const m = this.motif, L = m.length;
    if (this.cycleCount > 0 && this.cycleCount % 4 === 0) {
      const sh = rnd(2) ? 2 : -2;
      for (let k = 0; k < L; k++) m[k] = this.reflect(m[k] + sh);
      m[0] = this.nearestChord(m[0]);
      if (L >= 3) m[L - 1] = this.nearestChord(m[L - 1]);
    }
    if (rnd(100) >= 90) return;
    const i = L > 1 ? rnd(1, L) : 0;
    let d = this.reflect(m[i] + (rnd(2) ? 1 : -1));
    if (i === 0 || (L >= 3 && i === L - 1)) d = this.nearestChord(d);
    m[i] = d;
  }
  buildBar() {
    const m = this.motif, L = m.length, b = this.barNotes, cc = this.cycleCount;
    for (let i = 0; i < L; i++) b[i] = m[i];
    if (this.cycleBar === 1) {
      const last = L - 1, dir = Math.floor(cc / 3) % 2 ? -1 : 1;
      if (L === 1) b[0] = this.nearestChord(this.reflect(m[0] + 2 * dir));
      else if (cc % 3 === 0) b[last] = this.reflect(m[last] + dir);
      else if (cc % 3 === 1) { const k = L >= 3 ? Math.floor(L / 2) : 0; b[k] = this.reflect(m[k] - dir); }
      else { b[last] = m[last - 1]; b[last - 1] = m[last]; }
    }
    if (this.cycleBar === 2) {
      if (cc % 3 === 2) for (let i = 0; i < L; i++) b[i] = this.reflect(2 * m[0] - m[i]);
      else if (cc % 3 === 0) for (let i = 0; i < L; i++) b[i] = this.reflect(m[i] + 2);
      else {
        const i = Math.floor(L / 2), c = COLOUR_DEG[this.mode], c2 = c + 7;
        const cn = (Math.abs(c - m[i]) <= Math.abs(c2 - m[i]) || c2 > DEG_MAX) ? c : c2;
        if (cn !== m[i]) b[i] = cn; else for (let k = 0; k < L; k++) b[k] = this.reflect(m[k] - 2);
      }
    } else if (this.cycleBar === 3) {
      const last = L - 1; b[last] = Math.abs(b[last] - 7) <= b[last] ? 7 : 0;
    }
  }
  setMelody(hz, vel) {
    this.mA.freq(hz); this.mB.freq(hz * 1.00231); this.mH.freq(hz * 2);
    for (let i = 0; i < 3; i++) this.mG[i] = MEL_PARTIALS[i] * vel;
  }
  playStep(i, now) {
    const d = this.barNotes[i];
    const midi = ROOT_MIDI_LO + this.rootIdx + 12 + 12 * Math.floor(d / 7) + MODES[this.mode][d % 7];
    this.setMelody(midiToHz(midi), i === 0 ? 1 : 0.75);
    this.melEnv.on(); this.noteHeld = true; this.lastNote = midi; this.lastStep = i;
    this.noteOffAt = now + 0.5 * this.barLen / this.steps;
  }
  startBar(now, fresh) {
    this.barStart = now; this.nextStep = 0;
    if (fresh) this.cycleBar = 0;
    else if (++this.cycleBar >= 4) { this.cycleBar = 0; this.cycleCount++; this.mutateMotif(); }
    if (this.pendingSteps !== this.steps) {
      this.steps = this.pendingSteps; this.applyEnvelopes();
      if (this.steps < this.motif.length) this.motif.length = this.steps;
      this.fitMotif(this.steps);
    }
    this.buildBar();
    if (this.adsrOn && this.adsrDrone && this.deviceOn) this.droneEnv.on();
  }
  runSequencer(now) {
    if (!this.seq) return;
    if (now - this.barStart >= this.barLen) this.startBar(this.barStart + this.barLen, false);
    if (this.nextStep < this.steps && now - this.barStart >= this.nextStep * this.barLen / this.steps) { this.playStep(this.nextStep, now); this.nextStep++; }
    if (this.noteHeld && now >= this.noteOffAt) { this.melEnv.off(); this.noteHeld = false; }
    if (this.adsrOn && this.adsrDrone && this.droneHeld && now - this.barStart >= this.barLen / 2) { this.droneEnv.off(); this.droneHeld = false; }
    if (now - this.barStart < this.barLen / 2) this.droneHeld = true;
  }
  setDroneHz(hz) { this.dA.freq(hz); this.dB.freq(hz * 1.00145); this.dF.freq(hz * 1.49831); this.dO.freq(hz * 2); }
  setPower(on) {
    this.deviceOn = on;
    if (on) { this.seq = true; this.startBar(this.t, true); this.fadeDir = 1; }
    else { this.seq = false; if (this.noteHeld) { this.melEnv.off(); this.noteHeld = false; } this.fadeDir = -1; }
  }

  process(inputs, outputs) {
    const out = outputs[0], L = out[0], B = L.length, ticks = (B / SR) * 1000;
    const now = this.t;
    this.runSequencer(now);
    // control rate (Teensy: 1 kHz; here once per block with the same time constants)
    const step = 1 - Math.pow(1 - 0.004, ticks);
    this.droneLog += step * (this.droneTarget - this.droneLog);
    this.setDroneHz(Math.pow(2, this.droneLog));
    const xf = 1 - Math.pow(0.95, ticks);
    const dm0 = this.distMix, rm0 = this.revMix;
    this.distMix += xf * ((this.distOn ? 1 : 0) - this.distMix);
    this.revMix += xf * ((this.revOn ? 1 : 0) - this.revMix);
    const fadeStep = 1 / (1.5 * SR);
    const buf = new Float32Array(B);
    const barQ = this.barLen / 4;
    for (let n = 0; n < B; n++) {
      // drone
      const dr = 0.10 * this.dA.next() + 0.10 * this.dB.next() + 0.30 * this.dF.next() + 0.26 * this.dO.next();
      let d = this.shelf.next(this.lpf.next(dr, this.lfo.next())) * this.droneEnv.next();
      let g = DRONE_LVL;
      if (this.seq) { const beat = (now + n - this.barStart) / barQ, ph = beat - Math.floor(beat); g *= 1 - PULSE_DEPTH * 0.5 * (1 - Math.cos(TAU * ph)); }
      // melody
      const mel = (this.mG[0] * this.mA.next() + this.mG[1] * this.mB.next() + this.mG[2] * this.mH.next()) * this.melEnv.next();
      // echo
      const ed = this.echoBuf[this.echoW];
      const ey = this.echoLpf.next(ed);
      this.echoBuf[this.echoW] = (this.echoOn ? mel : 0) + ECHO_FB * ey;
      if (++this.echoW >= this.echoBuf.length) this.echoW = 0;
      let v = g * d + MEL_LVL * mel + ECHO_WET * ey;
      // power fade (AudioEffectFade, sine-shaped)
      if (this.fadeDir) { this.fade = clamp(this.fade + this.fadeDir * fadeStep, 0, 1); if (this.fade === 0 || this.fade === 1) this.fadeDir = 0; }
      const fg = Math.sin(this.fade * Math.PI / 2);
      buf[n] = clamp(v, -1, 1) * fg * fg;
    }
    // effects in stack order, each with its 20 ms in/out crossfade
    const tmp = new Float32Array(B);
    for (const id of this.order) {
      if (id === 'dist') {
        if (this.distMix < 1e-4 && dm0 < 1e-4) continue;
        tmp.set(buf); this.dist.process(tmp);
        for (let n = 0; n < B; n++) { const m = dm0 + (this.distMix - dm0) * n / B; buf[n] = (1 - m) * buf[n] + m * tmp[n]; }
      } else if (id === 'rev') {
        tmp.set(buf); this.rev.process(tmp);
        for (let n = 0; n < B; n++) { const m = rm0 + (this.revMix - rm0) * n / B; buf[n] = (1 - m) * buf[n] + m * tmp[n]; }
      }
    }
    for (let n = 0; n < B; n++) {
      const y = clamp(buf[n] * OUT_GAIN, -1, 1);
      L[n] = y; this.scope[this.sw] = y; this.sw = (this.sw + 1) & 2047;
    }
    for (let c = 1; c < out.length; c++) out[c].set(L);
    this.t += B;
    if (++this.blocks >= 17) { this.blocks = 0; this.sendStatus(); }
    return true;
  }

  sendStatus() {
    // scope like the Core screen: rising zero crossing trigger, 240 points, decimate 3, auto-scale
    const W = 240, DEC = 3, SRCH = 400, CAP = SRCH + W * DEC, start = (this.sw - CAP) & 2047, s = this.scope;
    let trig = 0;
    for (let i = 1; i < SRCH; i++) { const a = s[(start + i - 1) & 2047], b = s[(start + i) & 2047]; if (a < -0.002 && b >= 0) { trig = i; break; } }
    let peak = 1e-4;
    for (let i = 0; i < W * DEC; i++) peak = Math.max(peak, Math.abs(s[(start + trig + i) & 2047]));
    this.peak += (peak > this.peak ? 0.5 : 0.05) * (peak - this.peak);
    const gn = 0.95 / Math.max(this.peak, 0.01), pts = new Float32Array(W);
    for (let i = 0; i < W; i++) pts[i] = clamp(s[(start + trig + i * DEC) & 2047] * gn, -1, 1);
    this.port.postMessage({
      type: 'status', on: this.deviceOn, mode: this.mode, root: this.rootIdx, steps: this.pendingSteps,
      play: this.seq ? (this.t - this.barStart) / this.barLen : 0, bar: this.cycleBar, motif: this.motif.slice(),
      bars: this.barNotes.slice(0, this.steps), step: this.seq ? this.nextStep - 1 : -1, note: this.lastNote,
      level: 20 * Math.log10(Math.max(this.peak, 1e-5)), rt60: this.rev.rt60, pts
    }, [pts.buffer]);
  }
}
registerProcessor('core-engine', CoreEngine);
