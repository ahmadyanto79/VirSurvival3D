import * as THREE from 'three';

// Konfigurasi Supabase dibaca otomatis dari file public/supabase-config.js
const SB_CFG = window.SUPABASE_CONFIG || {};
const SUPABASE_URL = typeof SB_CFG.url === 'string' ? SB_CFG.url.trim() : '';
const SUPABASE_ANON_KEY = typeof SB_CFG.anonKey === 'string' ? SB_CFG.anonKey.trim() : '';
const SUPABASE_ROOM = typeof SB_CFG.roomName === 'string' && SB_CFG.roomName.trim()
  ? SB_CFG.roomName.trim()
  : 'survival-3d-global';

const hasSupabaseConfig =
  SUPABASE_URL.startsWith('https://') &&
  !SUPABASE_URL.includes('GANTI-') &&
  SUPABASE_ANON_KEY.length > 20 &&
  !SUPABASE_ANON_KEY.includes('GANTI-');

const WORLD_SIZE = 500;
const HALF_WORLD = 238;
const WATER_LEVEL = -2.2;
const SWIM_DEPTH_THRESHOLD = 0.72; // Mulai berenang otomatis saat kedalaman air > 0.72m
const TOWN_HEIGHT = 1.2;
const DAY_DURATION_SEC = 1440; // 24 menit = 1 hari penuh (1 menit nyata = 1 jam game, transisi Pagi-Siang-Sore-Malam santai & realistis)

const isMobileDevice = window.matchMedia('(pointer: coarse)').matches;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerpAngle(a, b, t) {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

function getDistanceToRoad(x, z) {
  const dEW = Math.hypot(x - clamp(x, -180, 180), z);
  const dNS = Math.hypot(x, z - clamp(z, -180, 180));
  const dRingN = Math.hypot(x - clamp(x, -110, 110), z + 110);
  const dRingS = Math.hypot(x - clamp(x, -110, 110), z - 110);
  const dRingW = Math.hypot(x + 110, z - clamp(z, -110, 110));
  const dRingE = Math.hypot(x - 110, z - clamp(z, -110, 110));
  return Math.min(dEW, dNS, dRingN, dRingS, dRingW, dRingE);
}

function getTerrainHeight(x, z) {
  const h1 = Math.sin(x * 0.018) * Math.cos(z * 0.018) * 10.5;
  const h2 = Math.sin(x * 0.045 + 1.3) * Math.sin(z * 0.042 + 0.7) * 3.4;
  const h3 = Math.cos((x + z) * 0.011) * 4.2;

  const lake1 = Math.hypot(x + 165, z - 165);
  const lake2 = Math.hypot(x - 165, z + 165);
  const lakeCity = Math.hypot(x - 58, z - 58);

  let raw = h1 + h2 + h3;
  if (lake1 < 55) raw -= (1 - lake1 / 55) * 9.5;
  if (lake2 < 52) raw -= (1 - lake2 / 52) * 9.0;
  if (lakeCity < 28) raw -= (1 - lakeCity / 28) * 10.5;

  const roadDist = getDistanceToRoad(x, z);
  const flatBlend = 1 - smoothstep(14, 34, roadDist);
  return raw * (1 - flatBlend) + TOWN_HEIGHT * flatBlend;
}

function disposeObject(obj) {
  if (!obj) return;
  obj.traverse((child) => {
    if (child.geometry) child.geometry.dispose();
    if (child.material) {
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      mats.forEach((m) => {
        if (m.map) m.map.dispose();
        m.dispose();
      });
    }
  });
}

// --- SISTEM AUDIO & SOUND EFFECT GAME (WEB AUDIO API PROSEDURAL - 0% ERROR) ---
class GameSoundEngine {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this.noiseBuffer = null;
    this.muted = false;
    this.unlocked = false;

    // Suara mesin kendaraan dinamis
    this.engineNodes = null;
    this.engineType = null;

    // Suara alam (angin + desis api unggun)
    this.windGain = null;
    this.fireGain = null;
    this.ambientTimer = 2.0;
    this.lastStepPhase = 0;
    this.lastSwimPhase = 0;
    this.lastEatPhase = 0;
    this.wasSwimming = false;
    this.wasOnGround = true;

    try {
      this.muted = localStorage.getItem('survival3d_muted') === '1';
    } catch (e) {}
  }

  init() {
    if (this.unlocked && this.ctx) {
      if (this.ctx.state === 'suspended' && !this.muted) {
        this.ctx.resume().catch(() => {});
      }
      return;
    }
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    try {
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.muted ? 0 : 0.72;
      this.masterGain.connect(this.ctx.destination);

      // Buffer white noise untuk langkah, air, angin, api unggun & tebang pohon
      const sampleRate = this.ctx.sampleRate;
      const len = sampleRate * 2;
      this.noiseBuffer = this.ctx.createBuffer(1, len, sampleRate);
      const data = this.noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }

      this._setupAmbientLoops();
      this.unlocked = true;
      if (this.ctx.state === 'suspended' && !this.muted) {
        this.ctx.resume().catch(() => {});
      }
    } catch (e) {
      // Browser tidak mengizinkan audio
    }
  }

  _setupAmbientLoops() {
    if (!this.ctx || !this.noiseBuffer) return;

    // Angin lembut alam terbuka
    const windSrc = this.ctx.createBufferSource();
    windSrc.buffer = this.noiseBuffer;
    windSrc.loop = true;
    const windFilter = this.ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 340;
    windFilter.Q.value = 1.4;
    this.windGain = this.ctx.createGain();
    this.windGain.gain.value = 0.028;
    windSrc.connect(windFilter).connect(this.windGain).connect(this.masterGain);
    windSrc.start();

    // Desis api unggun saat dekat api
    const fireSrc = this.ctx.createBufferSource();
    fireSrc.buffer = this.noiseBuffer;
    fireSrc.loop = true;
    const fireFilter = this.ctx.createBiquadFilter();
    fireFilter.type = 'bandpass';
    fireFilter.frequency.value = 950;
    fireFilter.Q.value = 0.8;
    this.fireGain = this.ctx.createGain();
    this.fireGain.gain.value = 0.0;
    fireSrc.connect(fireFilter).connect(this.fireGain).connect(this.masterGain);
    fireSrc.start();
  }

  setMuted(flag) {
    this.muted = Boolean(flag);
    try {
      localStorage.setItem('survival3d_muted', this.muted ? '1' : '0');
    } catch (e) {}
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(this.muted ? 0 : 0.72, this.ctx.currentTime, 0.04);
    }
    if (this.ctx && !this.muted && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  toggleMute() {
    this.init();
    this.setMuted(!this.muted);
    if (!this.muted) this.playClick();
    return this.muted;
  }

  setSuspended(hidden) {
    if (!this.ctx) return;
    if (hidden) {
      this.ctx.suspend().catch(() => {});
    } else if (!this.muted) {
      this.ctx.resume().catch(() => {});
    }
  }

  _canPlay() {
    return Boolean(this.ctx && this.masterGain && !this.muted && this.ctx.state === 'running');
  }

  playClick() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, t);
    osc.frequency.exponentialRampToValueAtTime(420, t + 0.055);
    g.gain.setValueAtTime(0.11, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    osc.connect(g).connect(this.masterGain);
    osc.start(t);
    osc.stop(t + 0.065);
  }

  playChatPing() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    [587.33, 880].forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, t + idx * 0.06);
      g.gain.setValueAtTime(0.09, t + idx * 0.06);
      g.gain.exponentialRampToValueAtTime(0.001, t + idx * 0.06 + 0.14);
      osc.connect(g).connect(this.masterGain);
      osc.start(t + idx * 0.06);
      osc.stop(t + idx * 0.06 + 0.15);
    });
  }

  playFootstep(onRoad = false, sprinting = false) {
    if (!this._canPlay() || !this.noiseBuffer) return;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = (onRoad ? 920 : 420) + Math.random() * 140;
    filter.Q.value = onRoad ? 2.2 : 1.1;

    const g = this.ctx.createGain();
    const vol = (sprinting ? 0.16 : 0.10) * (onRoad ? 1.15 : 0.95);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.075);

    src.connect(filter).connect(g).connect(this.masterGain);
    src.start(t, Math.random() * 1.4, 0.085);
  }

  playJump() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(160, t);
    osc.frequency.exponentialRampToValueAtTime(340, t + 0.14);
    g.gain.setValueAtTime(0.14, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    osc.connect(g).connect(this.masterGain);
    osc.start(t);
    osc.stop(t + 0.17);
  }

  playLand() {
    if (!this._canPlay() || !this.noiseBuffer) return;
    const t = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(115, t);
    osc.frequency.exponentialRampToValueAtTime(48, t + 0.11);
    g.gain.setValueAtTime(0.18, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    osc.connect(g).connect(this.masterGain);
    osc.start(t);
    osc.stop(t + 0.13);
  }

  playSplash(big = true) {
    if (!this._canPlay() || !this.noiseBuffer) return;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(big ? 1150 : 780, t);
    filter.frequency.exponentialRampToValueAtTime(320, t + (big ? 0.38 : 0.18));
    filter.Q.value = 0.9;

    const g = this.ctx.createGain();
    g.gain.setValueAtTime(big ? 0.28 : 0.11, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + (big ? 0.42 : 0.2));

    src.connect(filter).connect(g).connect(this.masterGain);
    src.start(t, Math.random() * 1.1, big ? 0.45 : 0.22);
  }

  playChopWood() {
    if (!this._canPlay() || !this.noiseBuffer) return;
    const t = this.ctx.currentTime;
    [0, 0.13].forEach((delay) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(210 + Math.random() * 35, t + delay);
      osc.frequency.exponentialRampToValueAtTime(75, t + delay + 0.08);
      g.gain.setValueAtTime(0.24, t + delay);
      g.gain.exponentialRampToValueAtTime(0.001, t + delay + 0.09);
      osc.connect(g).connect(this.masterGain);
      osc.start(t + delay);
      osc.stop(t + delay + 0.1);

      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const flt = this.ctx.createBiquadFilter();
      flt.type = 'bandpass';
      flt.frequency.value = 1400;
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(0.16, t + delay);
      ng.gain.exponentialRampToValueAtTime(0.001, t + delay + 0.06);
      src.connect(flt).connect(ng).connect(this.masterGain);
      src.start(t + delay, Math.random(), 0.07);
    });
  }

  playEat() {
    if (!this._canPlay() || !this.noiseBuffer) return;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const flt = this.ctx.createBiquadFilter();
    flt.type = 'bandpass';
    flt.frequency.value = 1100 + Math.random() * 450;
    flt.Q.value = 2.0;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.13, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    src.connect(flt).connect(g).connect(this.masterGain);
    src.start(t, Math.random(), 0.1);
  }

  playDrink() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    [0, 0.14].forEach((d, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(320 + idx * 60, t + d);
      osc.frequency.exponentialRampToValueAtTime(620 + idx * 70, t + d + 0.11);
      g.gain.setValueAtTime(0.14, t + d);
      g.gain.exponentialRampToValueAtTime(0.001, t + d + 0.12);
      osc.connect(g).connect(this.masterGain);
      osc.start(t + d);
      osc.stop(t + d + 0.13);
    });
  }

  playCoin() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    [987.77, 1318.51].forEach((freq, idx) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t + idx * 0.075);
      g.gain.setValueAtTime(0.16, t + idx * 0.075);
      g.gain.exponentialRampToValueAtTime(0.001, t + idx * 0.075 + 0.24);
      osc.connect(g).connect(this.masterGain);
      osc.start(t + idx * 0.075);
      osc.stop(t + idx * 0.075 + 0.25);
    });
  }

  playFireIgnite() {
    if (!this._canPlay() || !this.noiseBuffer) return;
    const t = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const flt = this.ctx.createBiquadFilter();
    flt.type = 'lowpass';
    flt.frequency.setValueAtTime(2200, t);
    flt.frequency.exponentialRampToValueAtTime(320, t + 0.45);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.28, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
    src.connect(flt).connect(g).connect(this.masterGain);
    src.start(t, 0, 0.52);
  }

  playHorn(type = 'car') {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    const freqs = type === 'car' ? [392, 493.88] : [587.33];
    const dur = type === 'car' ? 0.32 : 0.22;
    freqs.forEach((f) => {
      const osc = this.ctx.createOscillator();
      const flt = this.ctx.createBiquadFilter();
      const g = this.ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f, t);
      flt.type = 'lowpass';
      flt.frequency.value = 1600;
      g.gain.setValueAtTime(0.001, t);
      g.gain.linearRampToValueAtTime(type === 'car' ? 0.14 : 0.18, t + 0.02);
      g.gain.setValueAtTime(type === 'car' ? 0.14 : 0.18, t + dur - 0.04);
      g.gain.exponentialRampToValueAtTime(0.001, t + dur);
      osc.connect(flt).connect(g).connect(this.masterGain);
      osc.start(t);
      osc.stop(t + dur + 0.02);
    });
  }

  startEngine(type = 'car') {
    if (!this.ctx || !this.masterGain) return;
    this.stopEngine();

    const t = this.ctx.currentTime;
    const isCar = type === 'car';

    // Suara starter mesin singkat
    if (!this.muted && this.ctx.state === 'running') {
      const starter = this.ctx.createOscillator();
      const sg = this.ctx.createGain();
      starter.type = 'sawtooth';
      starter.frequency.setValueAtTime(isCar ? 65 : 105, t);
      starter.frequency.exponentialRampToValueAtTime(isCar ? 120 : 190, t + 0.22);
      sg.gain.setValueAtTime(0.12, t);
      sg.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
      starter.connect(sg).connect(this.masterGain);
      starter.start(t);
      starter.stop(t + 0.26);
    }

    // Deruman mesin kontinu (2 oscillator harmonik + filter lowpass)
    const osc1 = this.ctx.createOscillator();
    const osc2 = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();

    osc1.type = 'sawtooth';
    osc2.type = isCar ? 'triangle' : 'square';
    osc1.frequency.value = isCar ? 48 : 74;
    osc2.frequency.value = isCar ? 96 : 148;

    filter.type = 'lowpass';
    filter.frequency.value = isCar ? 240 : 420;
    filter.Q.value = 2.2;

    gain.gain.value = 0.001;
    gain.gain.setTargetAtTime(isCar ? 0.11 : 0.095, t + 0.08, 0.08);

    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain).connect(this.masterGain);
    osc1.start();
    osc2.start();

    this.engineNodes = { osc1, osc2, filter, gain };
    this.engineType = type;
  }

  updateEngine(speedAbs, boosting = false) {
    if (!this.engineNodes || !this.ctx) return;
    const t = this.ctx.currentTime;
    const isCar = this.engineType === 'car';
    const ratio = clamp(speedAbs / (isCar ? 26 : 32), 0, 1.35);

    const baseFreq = isCar ? (46 + ratio * 76 + (boosting ? 18 : 0)) : (72 + ratio * 145 + (boosting ? 28 : 0));
    this.engineNodes.osc1.frequency.setTargetAtTime(baseFreq, t, 0.06);
    this.engineNodes.osc2.frequency.setTargetAtTime(baseFreq * (isCar ? 1.5 : 2.0), t, 0.06);
    this.engineNodes.filter.frequency.setTargetAtTime(
      (isCar ? 210 : 380) + ratio * (isCar ? 520 : 880) + (boosting ? 260 : 0),
      t,
      0.06
    );
    this.engineNodes.gain.gain.setTargetAtTime(
      (isCar ? 0.09 : 0.08) + ratio * 0.09 + (boosting ? 0.035 : 0),
      t,
      0.06
    );
  }

  stopEngine() {
    if (!this.engineNodes) return;
    try {
      const t = this.ctx ? this.ctx.currentTime : 0;
      this.engineNodes.gain.gain.setTargetAtTime(0.0001, t, 0.04);
      const nodes = this.engineNodes;
      setTimeout(() => {
        try {
          nodes.osc1.stop();
          nodes.osc2.stop();
          nodes.osc1.disconnect();
          nodes.osc2.disconnect();
          nodes.filter.disconnect();
          nodes.gain.disconnect();
        } catch (e) {}
      }, 150);
    } catch (e) {}
    this.engineNodes = null;
    this.engineType = null;
  }

  _playBirdChirp() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    const base = 1950 + Math.random() * 950;
    const notes = 2 + Math.floor(Math.random() * 2);
    for (let i = 0; i < notes; i++) {
      const st = t + i * 0.11;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(base, st);
      osc.frequency.exponentialRampToValueAtTime(base * (1.2 + Math.random() * 0.25), st + 0.045);
      osc.frequency.exponentialRampToValueAtTime(base * 0.92, st + 0.09);
      g.gain.setValueAtTime(0.001, st);
      g.gain.linearRampToValueAtTime(0.045, st + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, st + 0.095);
      osc.connect(g).connect(this.masterGain);
      osc.start(st);
      osc.stop(st + 0.1);
    }
  }

  _playCricketChirp() {
    if (!this._canPlay()) return;
    const t = this.ctx.currentTime;
    const freq = 3950 + Math.random() * 450;
    for (let i = 0; i < 4; i++) {
      const st = t + i * 0.055;
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, st);
      g.gain.setValueAtTime(0.001, st);
      g.gain.linearRampToValueAtTime(0.028, st + 0.01);
      g.gain.exponentialRampToValueAtTime(0.001, st + 0.045);
      osc.connect(g).connect(this.masterGain);
      osc.start(st);
      osc.stop(st + 0.05);
    }
  }

  updateAmbient(dt, isNight, nearFireDist) {
    if (!this.ctx || !this.unlocked) return;
    const t = this.ctx.currentTime;
    if (this.fireGain) {
      const fireVol = nearFireDist < 9 ? (1 - nearFireDist / 9) * 0.14 : 0;
      this.fireGain.gain.setTargetAtTime(fireVol, t, 0.15);
    }
    if (this.windGain) {
      this.windGain.gain.setTargetAtTime(isNight ? 0.02 : 0.032, t, 0.4);
    }

    if (!this._canPlay()) return;
    this.ambientTimer -= dt;
    if (this.ambientTimer <= 0) {
      if (isNight) {
        this._playCricketChirp();
        this.ambientTimer = 2.4 + Math.random() * 3.5;
      } else {
        this._playBirdChirp();
        this.ambientTimer = 4.2 + Math.random() * 5.8;
      }
    }
  }
}

const sfx = new GameSoundEngine();

// Unlock Web Audio API otomatis pada interaksi klik/sentuh/tombol pertama
const unlockAudioOnce = () => {
  sfx.init();
};
window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
window.addEventListener('keydown', unlockAudioOnce, { passive: true });

// --- SISTEM MODE MIRING (LANDSCAPE) 100% OTOMATIS DI HP ---
const appStage = document.getElementById('appStage') || document.body;
let isForceLandscape = false;
let stageWidth = window.innerWidth;
let stageHeight = window.innerHeight;

function updateStageOrientation() {
  const vw = window.visualViewport ? Math.round(window.visualViewport.width) : window.innerWidth;
  const vh = window.visualViewport ? Math.round(window.visualViewport.height) : window.innerHeight;
  isForceLandscape = isMobileDevice && vh > vw;

  if (isForceLandscape) {
    stageWidth = vh;
    stageHeight = vw;
    appStage.style.width = `${stageWidth}px`;
    appStage.style.height = `${stageHeight}px`;
    appStage.style.transform = `translate3d(${vw}px, 0, 0) rotate(90deg)`;
  } else {
    stageWidth = vw;
    stageHeight = vh;
    appStage.style.width = '100%';
    appStage.style.height = '100%';
    appStage.style.transform = 'none';
  }

  document.body.classList.toggle('mobile-compact', isMobileDevice || stageHeight <= 540);
}

updateStageOrientation();

// --- INISIALISASI SCENE, KAMERA, DAN RENDERER HD ---
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87ceeb);
scene.fog = new THREE.FogExp2(0x9bd4f5, 0.0024);

const camera = new THREE.PerspectiveCamera(64, stageWidth / stageHeight, 0.12, 850);

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  powerPreference: 'high-performance'
});
renderer.setSize(stageWidth, stageHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
appStage.prepend(renderer.domElement);

const MAX_ANISO = Math.min(8, renderer.capabilities.getMaxAnisotropy());

// --- GENERATOR TEKSTUR PBR HD PROSEDURAL (TAJAM, BERDETAIL, BEBAS BURIK) ---
function makeCanvasTex(size, drawFn, repeatX = 1, repeatY = 1, isColor = true) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  drawFn(ctx, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.anisotropy = MAX_ANISO;
  if (isColor) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function createHDTexturePack() {
  // 1. Detail rumput & tanah HD (berpadu dengan vertex colors)
  const terrainDetail = makeCanvasTex(512, (ctx, s) => {
    ctx.fillStyle = '#e8ebe6';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 6500; i++) {
      const x = Math.random() * s;
      const y = Math.random() * s;
      const shade = 205 + Math.floor(Math.random() * 48);
      ctx.fillStyle = `rgb(${shade},${shade + 4},${shade - 2})`;
      ctx.fillRect(x, y, 2 + Math.random() * 2, 4 + Math.random() * 6);
    }
    for (let i = 0; i < 900; i++) {
      const x = Math.random() * s;
      const y = Math.random() * s;
      ctx.fillStyle = 'rgba(120, 145, 110, 0.22)';
      ctx.beginPath();
      ctx.arc(x, y, 2 + Math.random() * 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }, 44, 44, true);

  const terrainBump = makeCanvasTex(512, (ctx, s) => {
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 6000; i++) {
      const v = 90 + Math.floor(Math.random() * 90);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect(Math.random() * s, Math.random() * s, 2 + Math.random() * 3, 2 + Math.random() * 4);
    }
  }, 44, 44, false);

  // 2. Aspal jalan HD + tekstur kerikil halus
  const asphalt = makeCanvasTex(512, (ctx, s) => {
    ctx.fillStyle = '#2d323b';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 9000; i++) {
      const v = 30 + Math.floor(Math.random() * 38);
      ctx.fillStyle = `rgb(${v},${v + 2},${v + 5})`;
      ctx.fillRect(Math.random() * s, Math.random() * s, 2, 2);
    }
    ctx.fillStyle = 'rgba(255,255,255,0.03)';
    ctx.fillRect(s * 0.18, 0, s * 0.18, s);
    ctx.fillRect(s * 0.64, 0, s * 0.18, s);
  }, 4, 28, true);

  const asphaltBump = makeCanvasTex(256, (ctx, s) => {
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 5000; i++) {
      const v = 90 + Math.floor(Math.random() * 85);
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect(Math.random() * s, Math.random() * s, 2, 2);
    }
  }, 4, 28, false);

  // 3. Trotoar paving blok HD
  const sidewalk = makeCanvasTex(256, (ctx, s) => {
    ctx.fillStyle = '#a3b0bf';
    ctx.fillRect(0, 0, s, s);
    ctx.strokeStyle = '#6c7a89';
    ctx.lineWidth = 3;
    const step = 64;
    for (let y = 0; y < s; y += step) {
      for (let x = 0; x < s; x += step) {
        const shade = 152 + Math.floor(Math.random() * 24);
        ctx.fillStyle = `rgb(${shade},${shade + 6},${shade + 12})`;
        ctx.fillRect(x + 2, y + 2, step - 4, step - 4);
        ctx.strokeRect(x, y, step, step);
      }
    }
  }, 6, 40, true);

  // 4. Dinding plester rumah HD
  const plaster = makeCanvasTex(512, (ctx, s) => {
    ctx.fillStyle = '#f2f2ef';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 7000; i++) {
      const v = 222 + Math.floor(Math.random() * 28);
      ctx.fillStyle = `rgb(${v},${v},${v - 2})`;
      ctx.fillRect(Math.random() * s, Math.random() * s, 3, 3);
    }
    // Garis panel plester halus
    ctx.strokeStyle = 'rgba(0,0,0,0.05)';
    ctx.lineWidth = 2;
    for (let y = 0; y < s; y += 64) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(s, y);
      ctx.stroke();
    }
  }, 2, 2, true);

  // 5. Genteng atap rumah HD + bump
  const roofTiles = makeCanvasTex(512, (ctx, s) => {
    ctx.fillStyle = '#d8d8d8';
    ctx.fillRect(0, 0, s, s);
    const rows = 12;
    const cols = 8;
    const rh = s / rows;
    const cw = s / cols;
    for (let r = 0; r < rows; r++) {
      const offset = (r % 2) * (cw * 0.5);
      for (let c = -1; c <= cols; c++) {
        const shade = 195 + ((r * 7 + c * 13) % 35);
        ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
        ctx.fillRect(c * cw + offset + 2, r * rh + 2, cw - 4, rh - 4);
        ctx.fillStyle = 'rgba(0,0,0,0.22)';
        ctx.fillRect(c * cw + offset, (r + 1) * rh - 5, cw, 5);
        ctx.fillStyle = 'rgba(255,255,255,0.16)';
        ctx.fillRect(c * cw + offset + 2, r * rh + 2, cw - 4, 4);
      }
    }
  }, 4, 4, true);

  // 6. Kaca jendela dengan bingkai mullions HD
  const windowGlass = makeCanvasTex(256, (ctx, s) => {
    const grad = ctx.createLinearGradient(0, 0, s, s);
    grad.addColorStop(0, '#bae6fd');
    grad.addColorStop(0.5, '#7dd3fc');
    grad.addColorStop(1, '#38bdf8');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, s, s);
    // Pantulan diagonal kaca
    ctx.fillStyle = 'rgba(255,255,255,0.28)';
    ctx.beginPath();
    ctx.moveTo(20, 0); ctx.lineTo(95, 0); ctx.lineTo(0, 140); ctx.lineTo(0, 65);
    ctx.fill();
    // Kisi jendela
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(s / 2 - 5, 0, 10, s);
    ctx.fillRect(0, s / 2 - 5, s, 10);
  }, 1, 1, true);

  // 7. Serat kayu & kulit pohon HD
  const wood = makeCanvasTex(256, (ctx, s) => {
    ctx.fillStyle = '#9c6840';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 160; i++) {
      const y = (i / 160) * s;
      const alpha = 0.08 + Math.random() * 0.14;
      ctx.fillStyle = i % 2 === 0 ? `rgba(55,30,12,${alpha})` : `rgba(195,145,95,${alpha})`;
      ctx.fillRect(0, y, s, 2 + Math.random() * 3);
    }
  }, 1, 1, true);

  const bark = makeCanvasTex(256, (ctx, s) => {
    ctx.fillStyle = '#5c4033';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 240; i++) {
      const x = Math.random() * s;
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(38,24,18,0.45)' : 'rgba(115,84,65,0.35)';
      ctx.fillRect(x, Math.random() * s, 3 + Math.random() * 4, 24 + Math.random() * 55);
    }
  }, 2, 2, true);

  // 8. Tekstur daun rimbun HD
  const foliage = makeCanvasTex(256, (ctx, s) => {
    ctx.fillStyle = '#2f6a29';
    ctx.fillRect(0, 0, s, s);
    for (let i = 0; i < 950; i++) {
      const g = 88 + Math.floor(Math.random() * 72);
      const r = 28 + Math.floor(Math.random() * 42);
      const b = 22 + Math.floor(Math.random() * 30);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.beginPath();
      ctx.ellipse(Math.random() * s, Math.random() * s, 4 + Math.random() * 6, 2 + Math.random() * 4, Math.random() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }
  }, 2, 2, true);

  // 9. Riak ombak air HD (dianimasikan setiap frame!)
  const waterBump = makeCanvasTex(512, (ctx, s) => {
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, s, s);
    for (let y = 0; y < s; y += 4) {
      for (let x = 0; x < s; x += 4) {
        const w1 = Math.sin((x / s) * Math.PI * 10 + Math.sin((y / s) * Math.PI * 6) * 1.4);
        const w2 = Math.cos((y / s) * Math.PI * 14 + Math.cos((x / s) * Math.PI * 8) * 1.2);
        const v = Math.floor(128 + (w1 + w2) * 44);
        ctx.fillStyle = `rgb(${v},${v},${v})`;
        ctx.fillRect(x, y, 4, 4);
      }
    }
  }, 22, 22, false);

  return {
    terrainDetail,
    terrainBump,
    asphalt,
    asphaltBump,
    sidewalk,
    plaster,
    roofTiles,
    windowGlass,
    wood,
    bark,
    foliage,
    waterBump
  };
}

const HD_TEX = createHDTexturePack();

// --- ENVIRONMENT MAP PROSEDURAL (REFLEKSI KILAP MOBIL, KACA & AIR) ---
function setupProceduralEnvironment() {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  const envGeo = new THREE.SphereGeometry(40, 24, 16);
  const envMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    vertexShader: `
      varying vec3 vPos;
      void main() {
        vPos = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      varying vec3 vPos;
      void main() {
        float h = normalize(vPos).y;
        vec3 ground = vec3(0.22, 0.28, 0.20);
        vec3 horizon = vec3(0.78, 0.89, 0.98);
        vec3 zenith = vec3(0.28, 0.58, 0.92);
        vec3 col = h < 0.0 ? mix(horizon, ground, clamp(-h * 3.0, 0.0, 1.0)) : mix(horizon, zenith, pow(clamp(h, 0.0, 1.0), 0.7));
        gl_FragColor = vec4(col, 1.0);
      }
    `
  });
  envScene.add(new THREE.Mesh(envGeo, envMat));
  const envRT = pmrem.fromScene(envScene, 0.04);
  scene.environment = envRT.texture;
  envGeo.dispose();
  envMat.dispose();
  pmrem.dispose();
}
setupProceduralEnvironment();

// --- KUBAH LANGIT GRADIEN HD (SKY DOME) + MATAHARI + BULAN + BINTANG + AWAN 3D ---
const skyUniforms = {
  uTopColor: { value: new THREE.Color(0x2563eb) },
  uHorizonColor: { value: new THREE.Color(0xbbe3ff) },
  uGroundColor: { value: new THREE.Color(0x475569) },
  uSunDir: { value: new THREE.Vector3(0.5, 0.5, -0.3).normalize() },
  uSunGlowColor: { value: new THREE.Color(0xffedd5) },
  uSunGlowStrength: { value: 0.45 }
};

const skyDome = new THREE.Mesh(
  new THREE.SphereGeometry(440, 32, 20),
  new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: skyUniforms,
    vertexShader: `
      varying vec3 vWorldDir;
      void main() {
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uTopColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uGroundColor;
      uniform vec3 uSunDir;
      uniform vec3 uSunGlowColor;
      uniform float uSunGlowStrength;
      varying vec3 vWorldDir;
      void main() {
        vec3 dir = normalize(vWorldDir);
        float h = dir.y;
        vec3 col = h >= 0.0
          ? mix(uHorizonColor, uTopColor, pow(clamp(h, 0.0, 1.0), 0.55))
          : mix(uHorizonColor, uGroundColor, clamp(-h * 4.0, 0.0, 1.0));
        float sunDot = max(dot(dir, normalize(uSunDir)), 0.0);
        col += uSunGlowColor * pow(sunDot, 14.0) * uSunGlowStrength;
        col += uSunGlowColor * pow(sunDot, 160.0) * uSunGlowStrength * 1.4;
        gl_FragColor = vec4(col, 1.0);
      }
    `
  })
);
scene.add(skyDome);

const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x3f6212, 0.72);
scene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfffbeb, 1.65);
sunLight.castShadow = true;
sunLight.shadow.mapSize.width = 2048;
sunLight.shadow.mapSize.height = 2048;
sunLight.shadow.camera.near = 5;
sunLight.shadow.camera.far = 260;
const shadowBound = 72;
sunLight.shadow.camera.left = -shadowBound;
sunLight.shadow.camera.right = shadowBound;
sunLight.shadow.camera.top = shadowBound;
sunLight.shadow.camera.bottom = -shadowBound;
sunLight.shadow.bias = -0.0004;
sunLight.shadow.normalBias = 0.025;
scene.add(sunLight);
scene.add(sunLight.target);

const sunMesh = new THREE.Mesh(
  new THREE.SphereGeometry(11, 20, 20),
  new THREE.MeshBasicMaterial({ color: 0xfff7d6, fog: false })
);
scene.add(sunMesh);

const moonMesh = new THREE.Mesh(
  new THREE.SphereGeometry(7.5, 20, 20),
  new THREE.MeshBasicMaterial({ color: 0xe2e8f0, fog: false })
);
scene.add(moonMesh);

function createStarfield() {
  const count = 900;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(0.12 + Math.random() * 0.88);
    const r = 385;
    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.cos(phi);
    positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({
    color: 0xffffff,
    size: 2.1,
    transparent: true,
    opacity: 0,
    fog: false
  });
  const stars = new THREE.Points(geo, mat);
  scene.add(stars);
  return stars;
}
const starField = createStarfield();

// Awan 3D lembut bergerak pelan di langit
const cloudGroup = new THREE.Group();
const cloudMat = new THREE.MeshLambertMaterial({
  color: 0xffffff,
  transparent: true,
  opacity: 0.88,
  fog: false
});
const cloudList = [];
function createClouds() {
  const puffGeo = new THREE.DodecahedronGeometry(1, 1);
  for (let i = 0; i < 28; i++) {
    const c = new THREE.Group();
    const puffs = 3 + (i % 3);
    for (let p = 0; p < puffs; p++) {
      const m = new THREE.Mesh(puffGeo, cloudMat);
      const sx = 8 + Math.random() * 9;
      const sy = 3.2 + Math.random() * 2.5;
      const sz = 6 + Math.random() * 7;
      m.scale.set(sx, sy, sz);
      m.position.set((p - (puffs - 1) / 2) * 8.5, Math.random() * 1.8, (Math.random() - 0.5) * 4.5);
      c.add(m);
    }
    c.position.set(
      (Math.random() - 0.5) * 520,
      78 + Math.random() * 34,
      (Math.random() - 0.5) * 520
    );
    c.userData = { speed: 1.0 + Math.random() * 1.3 };
    cloudGroup.add(c);
    cloudList.push(c);
  }
  scene.add(cloudGroup);
}
createClouds();

// --- PETA 3D LUAS (500x500) + 3 DANAU RENANG ---
let waterMesh = null;

function createTerrain() {
  const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, 160, 160);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const colors = [];
  const color = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const y = getTerrainHeight(x, z);
    pos.setY(i, y);

    const roadDist = getDistanceToRoad(x, z);
    if (y < WATER_LEVEL + 0.1) {
      color.setHex(0x7c6a58);
    } else if (y < WATER_LEVEL + 1.2) {
      color.setHex(0xd6c39c);
    } else if (roadDist < 12) {
      color.setHex(0x5d8c46);
    } else if (y < 6.8) {
      color.setHex(0x477b36);
    } else if (y < 11.2) {
      color.setHex(0x6b7280);
    } else {
      color.setHex(0xe2e8f0);
    }

    const variation = (Math.sin(x * 0.35) * Math.cos(z * 0.35)) * 0.035;
    color.offsetHSL(0, 0, variation);
    colors.push(color.r, color.g, color.b);
  }

  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    map: HD_TEX.terrainDetail,
    bumpMap: HD_TEX.terrainBump,
    bumpScale: 0.24,
    roughness: 0.88,
    metalness: 0.02
  });

  const terrain = new THREE.Mesh(geo, mat);
  terrain.receiveShadow = true;
  scene.add(terrain);

  const waterGeo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, 32, 32);
  waterGeo.rotateX(-Math.PI / 2);
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0x1384ab,
    bumpMap: HD_TEX.waterBump,
    bumpScale: 0.35,
    roughness: 0.09,
    metalness: 0.55,
    envMapIntensity: 1.4,
    transparent: true,
    opacity: 0.80
  });
  waterMesh = new THREE.Mesh(waterGeo, waterMat);
  waterMesh.position.y = WATER_LEVEL;
  waterMesh.receiveShadow = true;
  scene.add(waterMesh);
}

// Rumput 3D & bunga liar (InstancedMesh - 1 draw call untuk 1.800 rumpun!)
function createInstancedGrass() {
  const count = 1800;
  const bladeGeo = new THREE.ConeGeometry(0.18, 0.55, 4);
  bladeGeo.translate(0, 0.27, 0);
  const bladeMat = new THREE.MeshStandardMaterial({
    color: 0x4d8b31,
    roughness: 0.85,
    metalness: 0.0
  });
  const inst = new THREE.InstancedMesh(bladeGeo, bladeMat, count);
  inst.receiveShadow = true;

  const dummy = new THREE.Object3D();
  const c = new THREE.Color();
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  let placed = 0;
  let tries = 0;
  while (placed < count && tries < count * 8) {
    tries++;
    const x = (rand() - 0.5) * 420;
    const z = (rand() - 0.5) * 420;
    const y = getTerrainHeight(x, z);
    const rd = getDistanceToRoad(x, z);
    if (y > WATER_LEVEL + 1.0 && y < 6.4 && rd > 7.8) {
      dummy.position.set(x, y - 0.03, z);
      dummy.rotation.set((rand() - 0.5) * 0.25, rand() * Math.PI * 2, (rand() - 0.5) * 0.25);
      const s = 0.65 + rand() * 0.95;
      dummy.scale.set(s, s * (0.8 + rand() * 0.6), s);
      dummy.updateMatrix();
      inst.setMatrixAt(placed, dummy.matrix);
      c.setHSL(0.26 + (rand() - 0.5) * 0.06, 0.48 + rand() * 0.16, 0.32 + rand() * 0.16);
      inst.setColorAt(placed, c);
      placed++;
    }
  }
  inst.count = placed;
  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  scene.add(inst);
}

createTerrain();
createInstancedGrass();

// --- JARINGAN JALAN ASPAL, MARKA, TROTOAR & LAMPU JALAN ---
const nightGlowMaterials = [];
const lampHaloMeshes = [];

function createRoadsAndStreetlamps() {
  const roadGroup = new THREE.Group();
  const roadY = TOWN_HEIGHT + 0.05;
  const curbY = TOWN_HEIGHT + 0.03;
  const markY = TOWN_HEIGHT + 0.08;

  const asphaltMat = new THREE.MeshStandardMaterial({
    map: HD_TEX.asphalt,
    bumpMap: HD_TEX.asphaltBump,
    bumpScale: 0.12,
    roughness: 0.82,
    metalness: 0.08
  });
  const sidewalkMat = new THREE.MeshStandardMaterial({
    map: HD_TEX.sidewalk,
    roughness: 0.86,
    metalness: 0.04
  });
  const dashMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });
  const edgeMat = new THREE.MeshBasicMaterial({ color: 0xe2e8f0 });

  function addRoadStrip(cx, cz, length, width, isEW) {
    const w = isEW ? length : width;
    const d = isEW ? width : length;

    const curb = new THREE.Mesh(
      new THREE.BoxGeometry(isEW ? length + 2.4 : width + 2.4, 0.08, isEW ? width + 2.4 : length + 2.4),
      sidewalkMat
    );
    curb.position.set(cx, curbY, cz);
    curb.receiveShadow = true;
    roadGroup.add(curb);

    const road = new THREE.Mesh(new THREE.BoxGeometry(w, 0.09, d), asphaltMat);
    road.position.set(cx, roadY, cz);
    road.receiveShadow = true;
    roadGroup.add(road);

    const edgeOffset = width / 2 - 0.35;
    [-edgeOffset, edgeOffset].forEach((off) => {
      const edge = new THREE.Mesh(
        new THREE.PlaneGeometry(isEW ? length : 0.16, isEW ? 0.16 : length),
        edgeMat
      );
      edge.rotation.x = -Math.PI / 2;
      edge.position.set(isEW ? cx : cx + off, markY, isEW ? cz + off : cz);
      roadGroup.add(edge);
    });

    const step = 8;
    const halfLen = length / 2 - 4;
    for (let pos = -halfLen; pos <= halfLen; pos += step) {
      const wx = isEW ? cx + pos : cx;
      const wz = isEW ? cz : cz + pos;
      if (Math.abs(wx) < 5.5 && Math.abs(wz) < 5.5) continue;
      if ((Math.abs(Math.abs(wx) - 110) < 5) && (Math.abs(Math.abs(wz) - 110) < 5)) continue;
      if ((Math.abs(wx) < 5 && Math.abs(Math.abs(wz) - 110) < 5) || (Math.abs(wz) < 5 && Math.abs(Math.abs(wx) - 110) < 5)) continue;

      const dash = new THREE.Mesh(
        new THREE.PlaneGeometry(isEW ? 3.8 : 0.22, isEW ? 0.22 : 3.8),
        dashMat
      );
      dash.rotation.x = -Math.PI / 2;
      dash.position.set(wx, markY, wz);
      roadGroup.add(dash);
    }
  }

  addRoadStrip(0, 0, 360, 10, true);
  addRoadStrip(0, 0, 360, 10, false);
  addRoadStrip(0, -110, 228, 8, true);
  addRoadStrip(0, 110, 228, 8, true);
  addRoadStrip(-110, 0, 228, 8, false);
  addRoadStrip(110, 0, 228, 8, false);

  const poleMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.6, roughness: 0.4 });
  const bulbMat = new THREE.MeshStandardMaterial({
    color: 0xfffbeb,
    emissive: 0xffb703,
    emissiveIntensity: 0.0
  });
  nightGlowMaterials.push(bulbMat);

  const haloMat = new THREE.MeshBasicMaterial({
    color: 0xfde68a,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    side: THREE.DoubleSide
  });

  function addStreetLamp(x, z, armDirX, armDirZ) {
    const lamp = new THREE.Group();
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.14, 5.2, 6), poleMat);
    pole.position.y = 2.6;
    pole.castShadow = true;
    lamp.add(pole);

    const arm = new THREE.Mesh(new THREE.BoxGeometry(Math.abs(armDirX) ? 1.4 : 0.14, 0.12, Math.abs(armDirZ) ? 1.4 : 0.14), poleMat);
    arm.position.set(armDirX * 0.65, 5.1, armDirZ * 0.65);
    lamp.add(arm);

    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.24, 8, 8), bulbMat);
    bulb.position.set(armDirX * 1.25, 4.95, armDirZ * 1.25);
    lamp.add(bulb);

    const halo = new THREE.Mesh(new THREE.ConeGeometry(2.6, 4.8, 12, 1, true), haloMat);
    halo.position.set(armDirX * 1.25, 2.5, armDirZ * 1.25);
    lamp.add(halo);
    lampHaloMeshes.push(halo);

    lamp.position.set(x, TOWN_HEIGHT, z);
    roadGroup.add(lamp);
  }

  for (let d = -150; d <= 150; d += 30) {
    if (Math.abs(d) < 15 || Math.abs(Math.abs(d) - 110) < 12) continue;
    addStreetLamp(d, -6.5, 0, 1);
    addStreetLamp(d, 6.5, 0, -1);
    addStreetLamp(-6.5, d, 1, 0);
    addStreetLamp(6.5, d, -1, 0);
  }

  scene.add(roadGroup);
}

createRoadsAndStreetlamps();

// --- BANGUNAN RUMAH 3D ---
const HOUSES = [
  { id: 'h1', x: -35, z: -17, rotY: 0, w: 9, d: 8, h: 4.4, wall: '#e2d4be', roof: '#8c3b2b' },
  { id: 'h2', x: -65, z: -17, rotY: 0, w: 10, d: 8, h: 4.6, wall: '#d5e0d5', roof: '#334155' },
  { id: 'h3', x: 35, z: -17, rotY: 0, w: 9.5, d: 8, h: 4.5, wall: '#e8dcc8', roof: '#7c2d12' },
  { id: 'h4', x: 65, z: -17, rotY: 0, w: 8.5, d: 7.5, h: 4.2, wall: '#cbd5e1', roof: '#1e3a5f' },
  { id: 'h5', x: -35, z: 17, rotY: Math.PI, w: 9.5, d: 8, h: 4.5, wall: '#f1e5d1', roof: '#6b3e26' },
  { id: 'h6', x: -65, z: 17, rotY: Math.PI, w: 8.5, d: 7.5, h: 4.2, wall: '#d6d3d1', roof: '#7f1d1d' },
  { id: 'h7', x: 35, z: 17, rotY: Math.PI, w: 10, d: 8.5, h: 4.8, wall: '#e7e5e4', roof: '#374151' },
  { id: 'h8', x: 65, z: 17, rotY: Math.PI, w: 9, d: 8, h: 4.4, wall: '#fef3c7', roof: '#9a3412' },
  { id: 'h9', x: -17, z: -48, rotY: Math.PI / 2, w: 9, d: 8, h: 4.4, wall: '#e2e8f0', roof: '#475569' },
  { id: 'h10', x: 17, z: -48, rotY: -Math.PI / 2, w: 9.5, d: 8, h: 4.6, wall: '#e6ccb2', roof: '#7c2d12' },
  { id: 'h11', x: -17, z: 48, rotY: Math.PI / 2, w: 9, d: 8, h: 4.5, wall: '#d8e2dc', roof: '#3b4252' },
  { id: 'h12', x: 17, z: 48, rotY: -Math.PI / 2, w: 10, d: 8, h: 4.7, wall: '#ede0d4', roof: '#8c3b2b' },
  { id: 'h13', x: -55, z: -93, rotY: Math.PI, w: 9.5, d: 8, h: 4.4, wall: '#e2d4be', roof: '#1e3a5f' },
  { id: 'h14', x: 55, z: -93, rotY: Math.PI, w: 9.5, d: 8, h: 4.5, wall: '#d6e2e9', roof: '#7f1d1d' },
  { id: 'h15', x: -55, z: 93, rotY: 0, w: 9.5, d: 8, h: 4.5, wall: '#f3e8d2', roof: '#5c4033' },
  { id: 'h16', x: 55, z: 93, rotY: 0, w: 10, d: 8, h: 4.6, wall: '#dbeafe', roof: '#334155' },
  { id: 'h17', x: -93, z: -50, rotY: Math.PI / 2, w: 9, d: 8, h: 4.4, wall: '#e7e5e4', roof: '#8c3b2b' },
  { id: 'h18', x: 93, z: 50, rotY: -Math.PI / 2, w: 9, d: 8, h: 4.4, wall: '#e2d4be', roof: '#374151' }
];

const solidColliders = [];

function createHouses() {
  const windowMat = new THREE.MeshStandardMaterial({
    map: HD_TEX.windowGlass,
    roughness: 0.14,
    metalness: 0.55,
    envMapIntensity: 1.35,
    emissive: 0xffc857,
    emissiveIntensity: 0.0
  });
  nightGlowMaterials.push(windowMat);

  const doorMat = new THREE.MeshStandardMaterial({ map: HD_TEX.wood, color: 0x9b6640, roughness: 0.78 });
  const baseMat = new THREE.MeshStandardMaterial({ map: HD_TEX.sidewalk, color: 0x7c8796, roughness: 0.92 });
  const trimMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.65 });

  HOUSES.forEach((cfg) => {
    const group = new THREE.Group();
    const wallMat = new THREE.MeshStandardMaterial({
      color: cfg.wall,
      map: HD_TEX.plaster,
      bumpMap: HD_TEX.plaster,
      bumpScale: 0.06,
      roughness: 0.84
    });
    const roofMat = new THREE.MeshStandardMaterial({
      color: cfg.roof,
      map: HD_TEX.roofTiles,
      bumpMap: HD_TEX.roofTiles,
      bumpScale: 0.16,
      roughness: 0.76
    });

    const foundation = new THREE.Mesh(new THREE.BoxGeometry(cfg.w + 0.5, 0.5, cfg.d + 0.5), baseMat);
    foundation.position.y = 0.25;
    foundation.receiveShadow = true;
    foundation.castShadow = true;
    group.add(foundation);

    const body = new THREE.Mesh(new THREE.BoxGeometry(cfg.w, cfg.h, cfg.d), wallMat);
    body.position.y = 0.5 + cfg.h / 2;
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);

    const roofRadius = Math.hypot(cfg.w, cfg.d) * 0.56;
    const roof = new THREE.Mesh(new THREE.ConeGeometry(roofRadius, 2.7, 4), roofMat);
    roof.rotation.y = Math.PI / 4;
    roof.position.y = 0.5 + cfg.h + 1.32;
    roof.castShadow = true;
    roof.receiveShadow = true;
    group.add(roof);

    const chimney = new THREE.Mesh(new THREE.BoxGeometry(0.9, 1.8, 0.9), baseMat);
    chimney.position.set(cfg.w * 0.26, 0.5 + cfg.h + 1.4, -cfg.d * 0.18);
    chimney.castShadow = true;
    group.add(chimney);

    const door = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2.5, 0.14), doorMat);
    door.position.set(0, 1.75, cfg.d / 2 + 0.04);
    group.add(door);

    const porch = new THREE.Mesh(new THREE.BoxGeometry(2.6, 0.35, 1.4), baseMat);
    porch.position.set(0, 0.18, cfg.d / 2 + 0.7);
    porch.receiveShadow = true;
    group.add(porch);

    const addWindow = (wx, wy, wz, rotY = 0) => {
      const frame = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.3, 0.14), trimMat);
      frame.position.set(wx, wy, wz);
      frame.rotation.y = rotY;
      const pane = new THREE.Mesh(new THREE.BoxGeometry(1.26, 1.06, 0.17), windowMat);
      pane.position.set(wx, wy, wz);
      pane.rotation.y = rotY;
      group.add(frame, pane);
    };

    const wy = 2.4;
    addWindow(-cfg.w * 0.28, wy, cfg.d / 2 + 0.03, 0);
    addWindow(cfg.w * 0.28, wy, cfg.d / 2 + 0.03, 0);
    addWindow(-cfg.w * 0.25, wy, -cfg.d / 2 - 0.03, 0);
    addWindow(cfg.w * 0.25, wy, -cfg.d / 2 - 0.03, 0);
    addWindow(-cfg.w / 2 - 0.03, wy, 0, Math.PI / 2);
    addWindow(cfg.w / 2 + 0.03, wy, 0, Math.PI / 2);

    const y = getTerrainHeight(cfg.x, cfg.z);
    group.position.set(cfg.x, y, cfg.z);
    group.rotation.y = cfg.rotY;
    scene.add(group);

    const rotated = Math.abs(Math.cos(cfg.rotY)) < 0.5;
    solidColliders.push({
      x: cfg.x,
      z: cfg.z,
      hw: (rotated ? cfg.d : cfg.w) / 2 + 0.6,
      hd: (rotated ? cfg.w : cfg.d) / 2 + 0.6
    });
  });
}

createHouses();

function isPointBlocked(x, z, radius = 0.65) {
  for (const box of solidColliders) {
    if (Math.abs(x - box.x) < box.hw + radius && Math.abs(z - box.z) < box.hd + radius) {
      return true;
    }
  }
  return false;
}

function resolveSolidCollisions(x, z, radius = 0.65) {
  let nx = x;
  let nz = z;
  for (const box of solidColliders) {
    const dx = nx - box.x;
    const dz = nz - box.z;
    const ox = box.hw + radius - Math.abs(dx);
    const oz = box.hd + radius - Math.abs(dz);
    if (ox > 0 && oz > 0) {
      if (ox < oz) {
        nx += dx >= 0 ? ox : -ox;
      } else {
        nz += dz >= 0 ? oz : -oz;
      }
    }
  }
  return { x: nx, z: nz };
}

// --- MODEL KARAKTER 3D DENGAN PERSENDIAN LUTUT & SIKU PRESISI (BEBAS BUG) ---
function createNameLabel(name, bgColor = 'rgba(15, 23, 42, 0.72)') {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgColor;
  ctx.fillRect(10, 10, 300, 44);
  ctx.font = 'bold 24px Segoe UI, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(name, 160, 32);

  const texture = new THREE.CanvasTexture(canvas);
  const mat = new THREE.SpriteMaterial({ map: texture, transparent: true });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(2.3, 0.48, 1);
  sprite.position.y = 2.42;
  return sprite;
}

function createCharacterMesh(name, cfg, options = {}) {
  const height = clamp(Number(cfg?.height) || 1.0, 0.85, 1.15);
  const build = clamp(Number(cfg?.build) || 1.0, 0.85, 1.2);

  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);

  const skinMat = new THREE.MeshStandardMaterial({ color: cfg.skinColor || '#f1c27d', roughness: 0.7 });
  const shirtMat = new THREE.MeshStandardMaterial({ color: cfg.shirtColor || '#2e7d32', roughness: 0.8 });
  const pantsMat = new THREE.MeshStandardMaterial({ color: cfg.pantsColor || '#2c3e50', roughness: 0.85 });
  const shoeMat = new THREE.MeshStandardMaterial({ color: 0x1e1e1e, roughness: 0.9 });
  const soleMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.9 });
  const hatMat = new THREE.MeshStandardMaterial({ color: cfg.hatColor || '#3b2f2f', roughness: 0.75 });
  const packMat = new THREE.MeshStandardMaterial({ color: 0x5c4033, roughness: 0.9 });

  const makePart = (w, h, d, mat, yOffset, zOffset = 0) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(0, yOffset, zOffset);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  };

  // Pinggul/Pelvis penghubung torso & kaki agar tidak pernah berlubang saat duduk/melangkah
  const pelvis = makePart(0.54, 0.2, 0.28, pantsMat, 0.82);
  body.add(pelvis);

  // Fungsi pembuat kaki bersendi (Pinggul -> Paha -> Lutut -> Betis -> Sepatu)
  // Total tinggi dari pinggul (0.82) ke alas sepatu = 0.40 (paha) + 0.32 (betis) + 0.10 (sepatu) = 0.82 -> pas di y = 0.00!
  const makeLeg = (xPos) => {
    const hipPivot = new THREE.Group();
    hipPivot.position.set(xPos, 0.82, 0);

    // Paha (sedikit overlap ke atas di pinggul agar sambungan rapat)
    hipPivot.add(makePart(0.22, 0.42, 0.22, pantsMat, -0.19));

    // Sendi Lutut
    const kneePivot = new THREE.Group();
    kneePivot.position.set(0, -0.40, 0);
    kneePivot.add(makePart(0.20, 0.34, 0.20, pantsMat, -0.16));
    // Sepatu + sol putih (ujung kaki mengarah ke -Z depan)
    kneePivot.add(makePart(0.22, 0.10, 0.30, shoeMat, -0.36, -0.04));
    kneePivot.add(makePart(0.23, 0.03, 0.31, soleMat, -0.405, -0.04));

    hipPivot.add(kneePivot);
    body.add(hipPivot);
    return { hipPivot, kneePivot };
  };

  const leftLeg = makeLeg(-0.145);
  const rightLeg = makeLeg(0.145);

  // Badan (Torso) + Leher
  const torso = makePart(0.56, 0.66, 0.30, shirtMat, 1.22);
  body.add(torso);

  const neck = makePart(0.18, 0.12, 0.18, skinMat, 1.56);
  body.add(neck);

  // Celemek untuk NPC Pedagang, atau Tas Ransel untuk Pemain
  if (options.apronColor) {
    const apronMat = new THREE.MeshStandardMaterial({ color: options.apronColor, roughness: 0.85 });
    const apron = makePart(0.46, 0.62, 0.04, apronMat, 1.08, -0.17);
    body.add(apron);
  } else {
    const backpack = makePart(0.42, 0.50, 0.20, packMat, 1.22, 0.23);
    const pocket = makePart(0.32, 0.22, 0.06, new THREE.MeshStandardMaterial({ color: 0x3e2723, roughness: 0.9 }), 1.12, 0.34);
    body.add(backpack, pocket);
  }

  // Fungsi pembuat lengan bersendi (Bahu -> Lengan Atas -> Siku -> Lengan Bawah & Tangan)
  const makeArm = (xPos) => {
    const shoulderPivot = new THREE.Group();
    shoulderPivot.position.set(xPos, 1.48, 0);

    // Lengan atas (lengan baju)
    shoulderPivot.add(makePart(0.18, 0.34, 0.18, shirtMat, -0.14));

    // Sendi Siku
    const elbowPivot = new THREE.Group();
    elbowPivot.position.set(0, -0.31, 0);
    elbowPivot.add(makePart(0.16, 0.20, 0.16, skinMat, -0.09));
    elbowPivot.add(makePart(0.15, 0.12, 0.15, skinMat, -0.24));

    shoulderPivot.add(elbowPivot);
    body.add(shoulderPivot);
    return { shoulderPivot, elbowPivot };
  };

  const leftArm = makeArm(-0.38);
  const rightArm = makeArm(0.38);

  // Kepala dengan pivot di leher (y = 1.60) & fitur wajah bebas z-fighting
  const headPivot = new THREE.Group();
  headPivot.position.set(0, 1.60, 0);

  const head = makePart(0.42, 0.42, 0.42, skinMat, 0.21);
  headPivot.add(head);

  // Mata (putih + pupil) & mulut halus menghadap -Z (depan)
  const whiteMat = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.4 });
  const pupilMat = new THREE.MeshStandardMaterial({ color: 0x111827, roughness: 0.4 });
  const mouthMat = new THREE.MeshStandardMaterial({ color: 0x8d5524, roughness: 0.8 });

  [-0.095, 0.095].forEach((ex) => {
    const sclera = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.065, 0.02), whiteMat);
    sclera.position.set(ex, 0.24, -0.212);
    const pupil = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.05, 0.022), pupilMat);
    pupil.position.set(ex, 0.24, -0.216);
    headPivot.add(sclera, pupil);
  });

  const mouth = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.028, 0.018), mouthMat);
  mouth.position.set(0, 0.11, -0.212);
  headPivot.add(mouth);

  // Rambut / Topi
  if (cfg.hatStyle === 'hair') {
    headPivot.add(makePart(0.45, 0.14, 0.45, hatMat, 0.45));
    headPivot.add(makePart(0.45, 0.30, 0.09, hatMat, 0.27, 0.21));
  } else if (cfg.hatStyle === 'cap') {
    headPivot.add(makePart(0.46, 0.16, 0.46, hatMat, 0.45));
    headPivot.add(makePart(0.46, 0.05, 0.26, hatMat, 0.38, -0.28));
  } else if (cfg.hatStyle === 'explorer') {
    const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.44, 0.05, 16), hatMat);
    brim.position.y = 0.41;
    brim.castShadow = true;
    const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.26, 0.20, 16), hatMat);
    crown.position.y = 0.52;
    crown.castShadow = true;
    headPivot.add(brim, crown);
  }
  body.add(headPivot);

  body.scale.set(build, height, build);

  // Riak air saat berenang (posisi Y disetel dinamis tepat di permukaan WATER_LEVEL)
  const ripple = new THREE.Mesh(
    new THREE.RingGeometry(0.45, 0.72, 22),
    new THREE.MeshBasicMaterial({
      color: 0xe0f2fe,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false
    })
  );
  ripple.rotation.x = -Math.PI / 2;
  ripple.position.y = 0.04;
  ripple.visible = false;
  root.add(ripple);

  const label = createNameLabel(name, options.labelBg);
  label.position.y = 2.42 * height;
  root.add(label);

  root.userData = {
    height,
    build,
    parts: {
      body,
      headPivot,
      leftLegPivot: leftLeg.hipPivot,
      rightLegPivot: rightLeg.hipPivot,
      leftKneePivot: leftLeg.kneePivot,
      rightKneePivot: rightLeg.kneePivot,
      leftArmPivot: leftArm.shoulderPivot,
      rightArmPivot: rightArm.shoulderPivot,
      leftElbowPivot: leftArm.elbowPivot,
      rightElbowPivot: rightArm.elbowPivot,
      ripple,
      label
    },
    walkCycle: 0,
    swimCycle: 0,
    eatCycle: 0
  };
  return root;
}

// Animasi karakter lengkap dengan arah rotasi matematis yang 100% akurat
// (Karakter menghadap -Z: rotX positif pada kaki/lengan = mengayun ke DEPAN -Z!)
// Solver Inverse Kinematics (IK) 2-Tulang Eksak untuk Tangan Karakter
// Mengunci kedua telapak tangan 100% presisi ke grip stang motor / setir mobil untuk semua tinggi & postur!
function solveArmIK(sideSign, height, build, bodyY, bodyZ, bodyRx, targetX, targetY, targetZ) {
  const ty0 = targetY - bodyY;
  const tz0 = targetZ - bodyZ;
  const cB = Math.cos(-bodyRx);
  const sB = Math.sin(-bodyRx);
  const tyRot = ty0 * cB - tz0 * sB;
  const tzRot = ty0 * sB + tz0 * cB;

  const dx = targetX / build - sideSign * 0.38;
  const dy = tyRot / height - 1.48;
  const dz = tzRot / build;

  const L1 = 0.31;
  const L2 = 0.26;
  const dist = Math.hypot(dx, dy, dz);
  const clampedD = clamp(dist, Math.abs(L1 - L2) + 0.02, L1 + L2 - 0.004);

  const cosEl = clamp((clampedD * clampedD - L1 * L1 - L2 * L2) / (2 * L1 * L2), -1, 1);
  const elRx = Math.acos(cosEl); // Siku menekuk alami ke depan (tidak pernah terbalik!)

  const vy = -L1 - L2 * Math.cos(elRx);
  const vz = -L2 * Math.sin(elRx);
  const sinRz = clamp(dx / (-vy), -0.85, 0.85);
  const rz = Math.asin(sinRz);

  const yp = vy * Math.cos(rz);
  const zp = vz;
  let rx = Math.atan2(dz, dy) - Math.atan2(zp, yp);
  rx = ((rx + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (rx < -Math.PI) rx += Math.PI * 2;
  return { rx, rz, elRx };
}

function animateCharacter(mesh, opts, dt) {
  const { parts, height = 1.0, build = 1.0 } = mesh.userData;
  if (!parts) return;

  const {
    isMoving = false,
    speedMult = 1,
    isRiding = false,
    vehicleType = 'motorcycle',
    steerInput = 0,
    isSwimming = false,
    isSitting = false,
    isEating = false,
    isJumping = false
  } = opts;

  const smooth = Math.min(1, dt * 12);
  const lerpTo = (cur, target) => cur + (target - cur) * smooth;

  if (parts.ripple) {
    parts.ripple.visible = isSwimming;
  }

  // 1. MODE BERENANG & MENGAPUNG DI AIR
  if (isSwimming) {
    mesh.userData.swimCycle += dt * (isMoving ? 7.2 * speedMult : 3.2);
    const sc = mesh.userData.swimCycle;

    // Saat bergerak: tengkurap mendayung di permukaan air; saat diam: mengapung vertikal setinggi dada
    const targetPitch = isMoving ? -1.28 : -0.12;
    const targetBodyY = isMoving ? -0.32 * height : -1.38 * height;
    const targetBodyZ = isMoving ? 0.85 * height : 0;
    const targetHeadPitch = isMoving ? 0.92 : 0.08;

    parts.body.rotation.x = lerpTo(parts.body.rotation.x, targetPitch);
    parts.body.position.y = lerpTo(parts.body.position.y, targetBodyY);
    parts.body.position.z = lerpTo(parts.body.position.z, targetBodyZ);
    parts.headPivot.rotation.x = lerpTo(parts.headPivot.rotation.x, targetHeadPitch);
    parts.headPivot.rotation.y = lerpTo(parts.headPivot.rotation.y, 0);

    if (isMoving) {
      // Gaya bebas (lengan mengayun ke depan melewati kepala & mendayung ke bawah)
      parts.leftArmPivot.rotation.x = 2.35 + Math.sin(sc) * 0.85;
      parts.rightArmPivot.rotation.x = 2.35 - Math.sin(sc) * 0.85;
      parts.leftArmPivot.rotation.z = -0.22 - Math.max(0, Math.cos(sc)) * 0.35;
      parts.rightArmPivot.rotation.z = 0.22 + Math.max(0, -Math.cos(sc)) * 0.35;
      parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, 0.35);
      parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, 0.35);

      // Tendangan kaki gaya bebas + tekukan lutut halus
      const kick = Math.sin(sc * 2.0);
      parts.leftLegPivot.rotation.x = kick * 0.42;
      parts.rightLegPivot.rotation.x = -kick * 0.42;
      parts.leftLegPivot.rotation.z = lerpTo(parts.leftLegPivot.rotation.z, 0);
      parts.rightLegPivot.rotation.z = lerpTo(parts.rightLegPivot.rotation.z, 0);
      parts.leftKneePivot.rotation.x = -0.25 - Math.max(0, kick) * 0.35;
      parts.rightKneePivot.rotation.x = -0.25 - Math.max(0, -kick) * 0.35;
    } else {
      // Mengapung tenang di tempat (treading water)
      parts.leftArmPivot.rotation.x = 0.35 + Math.sin(sc) * 0.32;
      parts.rightArmPivot.rotation.x = 0.35 - Math.sin(sc) * 0.32;
      parts.leftArmPivot.rotation.z = -0.45 - Math.sin(sc) * 0.22;
      parts.rightArmPivot.rotation.z = 0.45 + Math.sin(sc) * 0.22;
      parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, 0.45);
      parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, 0.45);

      const tread = Math.sin(sc * 1.6);
      parts.leftLegPivot.rotation.x = 0.25 + tread * 0.35;
      parts.rightLegPivot.rotation.x = 0.25 - tread * 0.35;
      parts.leftLegPivot.rotation.z = lerpTo(parts.leftLegPivot.rotation.z, 0);
      parts.rightLegPivot.rotation.z = lerpTo(parts.rightLegPivot.rotation.z, 0);
      parts.leftKneePivot.rotation.x = -0.45 - Math.max(0, tread) * 0.3;
      parts.rightKneePivot.rotation.x = -0.45 - Math.max(0, -tread) * 0.3;
    }

    // Riak air selalu pas di permukaan WATER_LEVEL & nametag pas di atas kepala
    if (parts.ripple) {
      const wavePhase = (sc * 0.3) % 1;
      parts.ripple.position.y = WATER_LEVEL - mesh.position.y + 0.05;
      parts.ripple.scale.setScalar(0.95 + wavePhase * 0.95);
      parts.ripple.material.opacity = (1 - wavePhase) * 0.65;
    }
    if (parts.label) {
      const targetLabelY = (WATER_LEVEL - mesh.position.y) + (isMoving ? 0.95 : 1.05);
      parts.label.position.y = lerpTo(parts.label.position.y, targetLabelY);
    }
    return;
  }

  // Reset z-offset & label height saat di darat
  parts.body.position.z = lerpTo(parts.body.position.z, 0);
  parts.body.rotation.x = lerpTo(parts.body.rotation.x, 0);
  if (parts.label) {
    const labelOffset = isSitting ? 2.15 * height : 2.42 * height;
    parts.label.position.y = lerpTo(parts.label.position.y, labelOffset);
  }

  // 2. MODE DUDUK & MAKAN DI BANGKU WARUNG
  if (isSitting) {
    // Dudukkan pinggul (0.72 * height) tepat menempel di permukaan bangku (y = 0.505)
    const sitBodyY = 0.505 - 0.72 * height;
    parts.body.position.y = lerpTo(parts.body.position.y, sitBodyY);

    // Paha ke DEPAN (+1.50 rad), lutut menekuk ke BAWAH (-1.50 rad)
    parts.leftLegPivot.rotation.x = lerpTo(parts.leftLegPivot.rotation.x, 1.50);
    parts.rightLegPivot.rotation.x = lerpTo(parts.rightLegPivot.rotation.x, 1.50);
    parts.leftLegPivot.rotation.z = lerpTo(parts.leftLegPivot.rotation.z, -0.06);
    parts.rightLegPivot.rotation.z = lerpTo(parts.rightLegPivot.rotation.z, 0.06);
    parts.leftKneePivot.rotation.x = lerpTo(parts.leftKneePivot.rotation.x, -1.50);
    parts.rightKneePivot.rotation.x = lerpTo(parts.rightKneePivot.rotation.x, -1.50);

    // Lengan kiri santai di atas meja
    parts.leftArmPivot.rotation.x = lerpTo(parts.leftArmPivot.rotation.x, 0.72);
    parts.leftArmPivot.rotation.z = lerpTo(parts.leftArmPivot.rotation.z, 0.10);
    parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, 0.75);

    if (isEating) {
      mesh.userData.eatCycle += dt * 5.8;
      const scoop = (Math.sin(mesh.userData.eatCycle) + 1) * 0.5; // 0 = ambil di mangkuk, 1 = suap ke mulut
      parts.rightArmPivot.rotation.x = 0.75 + scoop * 0.35;
      parts.rightArmPivot.rotation.z = -0.18 - scoop * 0.14;
      parts.rightElbowPivot.rotation.x = 0.70 + scoop * 0.95;
      parts.headPivot.rotation.x = -0.16 + scoop * 0.12;
    } else {
      parts.rightArmPivot.rotation.x = lerpTo(parts.rightArmPivot.rotation.x, 0.72);
      parts.rightArmPivot.rotation.z = lerpTo(parts.rightArmPivot.rotation.z, -0.10);
      parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, 0.75);
      parts.headPivot.rotation.x = lerpTo(parts.headPivot.rotation.x, 0);
    }
    return;
  }

  // 3. MODE MENGENDARAI MOTOR & MOBIL (IK TANGAN PRESISI 100% MENEMPEL DI STANG & SETIR!)
  if (isRiding) {
    const isCarMode = vehicleType === 'car';
    const steerClamped = clamp(steerInput || 0, -1, 1);

    if (isCarMode) {
      // Duduk di jok pengemudi mobil (kepala & topi aman di bawah atap SUV y=2.08m)
      const rideBodyY = Math.min(0.66 - 0.72 * height, 1.98 - 2.24 * height);
      const rideBodyRx = -0.06;
      parts.body.position.y = lerpTo(parts.body.position.y, rideBodyY);
      parts.body.rotation.x = lerpTo(parts.body.rotation.x, rideBodyRx);
      parts.headPivot.rotation.x = lerpTo(parts.headPivot.rotation.x, 0.04);
      parts.headPivot.rotation.y = lerpTo(parts.headPivot.rotation.y, steerClamped * 0.22);

      // Kaki duduk menginjak pedal mobil
      parts.leftLegPivot.rotation.x = lerpTo(parts.leftLegPivot.rotation.x, 1.38);
      parts.rightLegPivot.rotation.x = lerpTo(parts.rightLegPivot.rotation.x, 1.28);
      parts.leftLegPivot.rotation.z = lerpTo(parts.leftLegPivot.rotation.z, -0.06);
      parts.rightLegPivot.rotation.z = lerpTo(parts.rightLegPivot.rotation.z, 0.06);
      parts.leftKneePivot.rotation.x = lerpTo(parts.leftKneePivot.rotation.x, -1.18);
      parts.rightKneePivot.rotation.x = lerpTo(parts.rightKneePivot.rotation.x, -1.08);

      // IK 2-Tulang: Kedua tangan menggenggam & ikut memutar setir 3D mobil!
      const wheelAngle = steerClamped * 0.58;
      const wheelR = 0.21;
      const cW = Math.cos(wheelAngle);
      const sW = Math.sin(wheelAngle);
      const ikL = solveArmIK(-1, height, build, rideBodyY, 0, rideBodyRx, -wheelR * cW, 1.18 - wheelR * sW, -0.46);
      const ikR = solveArmIK(+1, height, build, rideBodyY, 0, rideBodyRx, +wheelR * cW, 1.18 + wheelR * sW, -0.46);

      parts.leftArmPivot.rotation.x = lerpTo(parts.leftArmPivot.rotation.x, ikL.rx);
      parts.leftArmPivot.rotation.z = lerpTo(parts.leftArmPivot.rotation.z, ikL.rz);
      parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, ikL.elRx);

      parts.rightArmPivot.rotation.x = lerpTo(parts.rightArmPivot.rotation.x, ikR.rx);
      parts.rightArmPivot.rotation.z = lerpTo(parts.rightArmPivot.rotation.z, ikR.rz);
      parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, ikR.elRx);
    } else {
      // Duduk di jok motor (z = +0.18 lokal motor) dengan pose sporty natural
      const rideBodyY = 0.99 - 0.72 * height;
      const rideBodyRx = -0.25;
      parts.body.position.y = lerpTo(parts.body.position.y, rideBodyY);
      parts.body.rotation.x = lerpTo(parts.body.rotation.x, rideBodyRx);
      parts.headPivot.rotation.x = lerpTo(parts.headPivot.rotation.x, 0.20);
      parts.headPivot.rotation.y = lerpTo(parts.headPivot.rotation.y, steerClamped * 0.25);

      // Kaki mengangkang di sisi rangka motor, lutut menekuk pas ke footstep
      parts.leftLegPivot.rotation.x = lerpTo(parts.leftLegPivot.rotation.x, 0.65);
      parts.rightLegPivot.rotation.x = lerpTo(parts.rightLegPivot.rotation.x, 0.65);
      parts.leftLegPivot.rotation.z = lerpTo(parts.leftLegPivot.rotation.z, -0.26);
      parts.rightLegPivot.rotation.z = lerpTo(parts.rightLegPivot.rotation.z, 0.26);
      parts.leftKneePivot.rotation.x = lerpTo(parts.leftKneePivot.rotation.x, -1.16);
      parts.rightKneePivot.rotation.x = lerpTo(parts.rightKneePivot.rotation.x, -1.16);

      // IK 2-Tulang: Kedua tangan mengunci pas pada grip kiri & kanan stang yang ikut berbelok!
      // Poros stang di (0, 1.24, -0.56) motor = (0, 1.24, -0.74) relatif terhadap root pengendara di z=+0.18
      // Ujung grip karet di (±0.40, 1.24, -0.36) motor = (±0.40, 0, +0.20) relatif terhadap poros stang
      const steerAngle = steerClamped * 0.22;
      const cS = Math.cos(steerAngle);
      const sS = Math.sin(steerAngle);

      const gxL = -0.40 * cS + 0.20 * sS;
      const gzL = 0.40 * sS + 0.20 * cS - 0.74;
      const gxR = 0.40 * cS + 0.20 * sS;
      const gzR = -0.40 * sS + 0.20 * cS - 0.74;

      const ikL = solveArmIK(-1, height, build, rideBodyY, 0, rideBodyRx, gxL, 1.24, gzL);
      const ikR = solveArmIK(+1, height, build, rideBodyY, 0, rideBodyRx, gxR, 1.24, gzR);

      parts.leftArmPivot.rotation.x = lerpTo(parts.leftArmPivot.rotation.x, ikL.rx);
      parts.leftArmPivot.rotation.z = lerpTo(parts.leftArmPivot.rotation.z, ikL.rz);
      parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, ikL.elRx);

      parts.rightArmPivot.rotation.x = lerpTo(parts.rightArmPivot.rotation.x, ikR.rx);
      parts.rightArmPivot.rotation.z = lerpTo(parts.rightArmPivot.rotation.z, ikR.rz);
      parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, ikR.elRx);
    }
    return;
  }

  // 4. MODE NORMAL DI DARAT (BERDIRI, BERJALAN, LARI, LOMPAT)
  parts.body.position.y = lerpTo(parts.body.position.y, 0);
  parts.headPivot.rotation.x = lerpTo(parts.headPivot.rotation.x, 0);
  parts.headPivot.rotation.y = lerpTo(parts.headPivot.rotation.y, 0);
  parts.leftLegPivot.rotation.z = lerpTo(parts.leftLegPivot.rotation.z, 0);
  parts.rightLegPivot.rotation.z = lerpTo(parts.rightLegPivot.rotation.z, 0);
  parts.leftArmPivot.rotation.z = lerpTo(parts.leftArmPivot.rotation.z, 0);
  parts.rightArmPivot.rotation.z = lerpTo(parts.rightArmPivot.rotation.z, 0);

  if (isJumping) {
    // Pose lompat natural (lutut sedikit tertekuk, tangan seimbang)
    parts.leftLegPivot.rotation.x = lerpTo(parts.leftLegPivot.rotation.x, 0.42);
    parts.rightLegPivot.rotation.x = lerpTo(parts.rightLegPivot.rotation.x, -0.25);
    parts.leftKneePivot.rotation.x = lerpTo(parts.leftKneePivot.rotation.x, -0.65);
    parts.rightKneePivot.rotation.x = lerpTo(parts.rightKneePivot.rotation.x, -0.45);
    parts.leftArmPivot.rotation.x = lerpTo(parts.leftArmPivot.rotation.x, 0.55);
    parts.rightArmPivot.rotation.x = lerpTo(parts.rightArmPivot.rotation.x, -0.35);
    parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, 0.45);
    parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, 0.45);
    return;
  }

  if (isMoving) {
    mesh.userData.walkCycle += dt * 9.2 * speedMult;
    const wc = mesh.userData.walkCycle;
    const amp = speedMult > 1.2 ? 0.78 : 0.58;
    const swing = Math.sin(wc) * amp;

    parts.leftLegPivot.rotation.x = swing;
    parts.rightLegPivot.rotation.x = -swing;

    // Tekukan lutut natural hanya saat kaki terangkat ke belakang/maju
    parts.leftKneePivot.rotation.x = -Math.max(0, -Math.cos(wc)) * (speedMult > 1.2 ? 0.75 : 0.45);
    parts.rightKneePivot.rotation.x = -Math.max(0, Math.cos(wc)) * (speedMult > 1.2 ? 0.75 : 0.45);

    parts.leftArmPivot.rotation.x = -swing * 0.8;
    parts.rightArmPivot.rotation.x = swing * 0.8;
    parts.leftElbowPivot.rotation.x = speedMult > 1.2 ? 0.65 : 0.25;
    parts.rightElbowPivot.rotation.x = speedMult > 1.2 ? 0.65 : 0.25;

    // Sedikit condong ke depan saat berlari cepat
    parts.body.rotation.x = lerpTo(parts.body.rotation.x, speedMult > 1.2 ? -0.10 : -0.03);
  } else {
    parts.leftLegPivot.rotation.x = lerpTo(parts.leftLegPivot.rotation.x, 0);
    parts.rightLegPivot.rotation.x = lerpTo(parts.rightLegPivot.rotation.x, 0);
    parts.leftKneePivot.rotation.x = lerpTo(parts.leftKneePivot.rotation.x, 0);
    parts.rightKneePivot.rotation.x = lerpTo(parts.rightKneePivot.rotation.x, 0);
    parts.leftArmPivot.rotation.x = lerpTo(parts.leftArmPivot.rotation.x, 0);
    parts.rightArmPivot.rotation.x = lerpTo(parts.rightArmPivot.rotation.x, 0);
    parts.leftElbowPivot.rotation.x = lerpTo(parts.leftElbowPivot.rotation.x, 0.08);
    parts.rightElbowPivot.rotation.x = lerpTo(parts.rightElbowPivot.rotation.x, 0.08);
  }
}

// --- PEDAGANG PINGGIR JALAN (GEROBAK, TENDA, ORANG PEDAGANG, MEJA & BANGKU MAKAN) ---
const VENDORS = [
  {
    id: 'v1_bakso',
    stallName: 'Warung Bakso Pak Budi',
    npcName: 'Pak Budi (Pedagang)',
    x: 20,
    z: -10.8,
    rotY: 0,
    canopyColor: '#dc2626',
    stripeColor: '#f8fafc',
    npcCfg: { skinColor: '#e0ac69', shirtColor: '#f8fafc', pantsColor: '#1e293b', hatStyle: 'cap', hatColor: '#111827', height: 1.0, build: 1.05 },
    apronColor: '#b91c1c',
    items: [
      { id: 'bakso', name: 'Bakso Urat Hangat', price: 15, hunger: 45, thirst: 15, health: 15, dishType: 'bowl' },
      { id: 'mie_ayam', name: 'Mie Ayam Pangsit', price: 12, hunger: 38, thirst: 5, health: 10, dishType: 'bowl' },
      { id: 'es_teh', name: 'Es Teh Manis', price: 5, hunger: 5, thirst: 40, health: 5, dishType: 'drink' }
    ]
  },
  {
    id: 'v2_sate',
    stallName: 'Angkringan & Sate Bu Siti',
    npcName: 'Bu Siti (Pedagang)',
    x: -20,
    z: 10.8,
    rotY: Math.PI,
    canopyColor: '#2563eb',
    stripeColor: '#f8fafc',
    npcCfg: { skinColor: '#f1c27d', shirtColor: '#0d9488', pantsColor: '#334155', hatStyle: 'hair', hatColor: '#27272a', height: 0.94, build: 0.96 },
    apronColor: '#eab308',
    items: [
      { id: 'sate_ayam', name: 'Sate Ayam Lontong', price: 18, hunger: 52, thirst: 5, health: 18, dishType: 'plate' },
      { id: 'nasi_kucing', name: 'Nasi Kucing & Gorengan', price: 8, hunger: 28, thirst: 0, health: 8, dishType: 'plate' },
      { id: 'wedang_jahe', name: 'Wedang Jahe Hangat', price: 7, hunger: 5, thirst: 35, health: 15, dishType: 'drink' }
    ]
  },
  {
    id: 'v3_nasgor',
    stallName: 'Kedai Nasi Goreng Mas Andi',
    npcName: 'Mas Andi (Pedagang)',
    x: -10.8,
    z: -24,
    rotY: Math.PI / 2,
    canopyColor: '#ea580c',
    stripeColor: '#fef3c7',
    npcCfg: { skinColor: '#d2996c', shirtColor: '#1e293b', pantsColor: '#374151', hatStyle: 'cap', hatColor: '#ea580c', height: 1.04, build: 1.0 },
    apronColor: '#f97316',
    items: [
      { id: 'nasi_goreng', name: 'Nasi Goreng Spesial', price: 16, hunger: 50, thirst: 5, health: 15, dishType: 'plate' },
      { id: 'ayam_geprek', name: 'Ayam Geprek Lalapan', price: 17, hunger: 48, thirst: 5, health: 16, dishType: 'plate' },
      { id: 'es_jeruk', name: 'Es Jeruk Peras', price: 6, hunger: 5, thirst: 45, health: 8, dishType: 'drink' }
    ]
  },
  {
    id: 'v4_kopi',
    stallName: 'Warung Kopi & Kelapa Mbak Rina',
    npcName: 'Mbak Rina (Pedagang)',
    x: 10.8,
    z: 24,
    rotY: -Math.PI / 2,
    canopyColor: '#16a34a',
    stripeColor: '#fef08a',
    npcCfg: { skinColor: '#f1c27d', shirtColor: '#9333ea', pantsColor: '#1e293b', hatStyle: 'hair', hatColor: '#3f2a1d', height: 0.96, build: 0.95 },
    apronColor: '#fef3c7',
    items: [
      { id: 'kelapa_muda', name: 'Es Kelapa Muda Segar', price: 10, hunger: 15, thirst: 60, health: 15, dishType: 'drink' },
      { id: 'kopi_susu', name: 'Kopi Susu Gula Aren', price: 8, hunger: 8, thirst: 35, health: 10, dishType: 'drink' },
      { id: 'pisang_goreng', name: 'Pisang Goreng Keju', price: 9, hunger: 32, thirst: 0, health: 10, dishType: 'plate' }
    ]
  }
];

const vendorInstances = [];

function createStallSign(title, bgHex) {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 96;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, 512, 96);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 6;
  ctx.strokeRect(6, 6, 500, 84);
  ctx.font = 'bold 30px Segoe UI, sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(title.toUpperCase(), 256, 48);

  const tex = new THREE.CanvasTexture(canvas);
  return new THREE.MeshBasicMaterial({ map: tex });
}

function createDishMesh(dishType) {
  const g = new THREE.Group();
  if (dishType === 'bowl') {
    const bowl = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.14, 0.16, 12),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3 })
    );
    bowl.position.y = 0.08;
    const soup = new THREE.Mesh(
      new THREE.CylinderGeometry(0.21, 0.21, 0.03, 12),
      new THREE.MeshStandardMaterial({ color: 0xd97706, roughness: 0.4 })
    );
    soup.position.y = 0.14;
    const meatball1 = new THREE.Mesh(
      new THREE.SphereGeometry(0.06, 8, 8),
      new THREE.MeshStandardMaterial({ color: 0x78350f })
    );
    meatball1.position.set(-0.06, 0.16, 0.03);
    const meatball2 = meatball1.clone();
    meatball2.position.set(0.07, 0.16, -0.02);
    g.add(bowl, soup, meatball1, meatball2);
  } else if (dishType === 'plate') {
    const plate = new THREE.Mesh(
      new THREE.CylinderGeometry(0.28, 0.22, 0.05, 14),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.3 })
    );
    plate.position.y = 0.03;
    const food = new THREE.Mesh(
      new THREE.SphereGeometry(0.18, 10, 8),
      new THREE.MeshStandardMaterial({ color: 0xb45309, roughness: 0.8 })
    );
    food.scale.set(1.1, 0.45, 1.0);
    food.position.y = 0.09;
    const veggie = new THREE.Mesh(
      new THREE.SphereGeometry(0.07, 8, 8),
      new THREE.MeshStandardMaterial({ color: 0x22c55e })
    );
    veggie.position.set(0.12, 0.08, 0.08);
    g.add(plate, food, veggie);
  } else {
    const cup = new THREE.Mesh(
      new THREE.CylinderGeometry(0.11, 0.085, 0.28, 12),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.72, roughness: 0.15 })
    );
    cup.position.y = 0.14;
    const liquid = new THREE.Mesh(
      new THREE.CylinderGeometry(0.095, 0.075, 0.22, 10),
      new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.3 })
    );
    liquid.position.y = 0.12;
    const straw = new THREE.Mesh(
      new THREE.CylinderGeometry(0.014, 0.014, 0.36, 6),
      new THREE.MeshStandardMaterial({ color: 0xef4444 })
    );
    straw.position.set(0.03, 0.22, 0);
    straw.rotation.z = -0.18;
    g.add(cup, liquid, straw);
  }
  return g;
}

function createRoadsideVendors() {
  const woodMat = new THREE.MeshStandardMaterial({ map: HD_TEX.wood, color: 0xb67b4b, roughness: 0.82 });
  const darkWoodMat = new THREE.MeshStandardMaterial({ map: HD_TEX.wood, color: 0x6f4728, roughness: 0.88 });
  const steelMat = new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.7, roughness: 0.3 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0xe0f2fe, transparent: true, opacity: 0.48, roughness: 0.15 });
  const stallBulbMat = new THREE.MeshStandardMaterial({
    color: 0xfffbeb,
    emissive: 0xffb703,
    emissiveIntensity: 0.0
  });
  nightGlowMaterials.push(stallBulbMat);

  VENDORS.forEach((v) => {
    const group = new THREE.Group();
    const baseY = getTerrainHeight(v.x, v.z);

    const poleCoords = [
      [-1.9, -1.2], [4.1, -1.2], [-1.9, 1.9], [4.1, 1.9]
    ];
    poleCoords.forEach(([px, pz]) => {
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 3.0, 6), steelMat);
      pole.position.set(px, 1.5, pz);
      pole.castShadow = true;
      group.add(pole);
    });

    const canopyMat1 = new THREE.MeshStandardMaterial({ color: v.canopyColor, roughness: 0.8 });
    const canopyMat2 = new THREE.MeshStandardMaterial({ color: v.stripeColor, roughness: 0.8 });
    for (let i = 0; i < 6; i++) {
      const strip = new THREE.Mesh(new THREE.BoxGeometry(1.08, 0.1, 3.5), i % 2 === 0 ? canopyMat1 : canopyMat2);
      strip.position.set(-1.55 + i * 1.06, 3.02, 0.35);
      strip.rotation.x = 0.08;
      strip.castShadow = true;
      group.add(strip);
    }

    const signMesh = new THREE.Mesh(
      new THREE.BoxGeometry(4.4, 0.68, 0.1),
      createStallSign(v.stallName, v.canopyColor)
    );
    signMesh.position.set(1.1, 2.7, 2.02);
    group.add(signMesh);

    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 8), stallBulbMat);
    bulb.position.set(1.1, 2.75, 0.5);
    group.add(bulb);

    const cartBody = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.05, 1.05), woodMat);
    cartBody.position.set(-0.35, 0.65, 0.45);
    cartBody.castShadow = true;
    cartBody.receiveShadow = true;
    group.add(cartBody);

    const showcase = new THREE.Mesh(new THREE.BoxGeometry(1.4, 0.65, 0.72), glassMat);
    showcase.position.set(-0.85, 1.5, 0.45);
    group.add(showcase);

    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.28, 0.38, 12), steelMat);
    pot.position.set(0.35, 1.36, 0.45);
    group.add(pot);

    const displayFood = createDishMesh(v.items[0].dishType);
    displayFood.position.set(-0.85, 1.2, 0.45);
    group.add(displayFood);

    const npcMesh = createCharacterMesh(v.npcName, v.npcCfg, {
      apronColor: v.apronColor,
      labelBg: 'rgba(180, 83, 9, 0.82)'
    });
    npcMesh.position.set(-0.35, 0, -0.58);
    npcMesh.rotation.y = Math.PI;
    group.add(npcMesh);

    const tableX = 2.65;
    const tableZ = 0.25;
    const tableTop = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.1, 1.05), woodMat);
    tableTop.position.set(tableX, 0.84, tableZ);
    tableTop.castShadow = true;
    tableTop.receiveShadow = true;
    group.add(tableTop);

    [[-0.88, -0.4], [0.88, -0.4], [-0.88, 0.4], [0.88, 0.4]].forEach(([lx, lz]) => {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.84, 0.1), darkWoodMat);
      leg.position.set(tableX + lx, 0.42, tableZ + lz);
      group.add(leg);
    });

    const sauceBottle = new THREE.Mesh(
      new THREE.CylinderGeometry(0.05, 0.05, 0.22, 8),
      new THREE.MeshStandardMaterial({ color: 0xdc2626 })
    );
    sauceBottle.position.set(tableX - 0.65, 1.0, tableZ - 0.2);
    const tissueBox = new THREE.Mesh(
      new THREE.BoxGeometry(0.24, 0.12, 0.16),
      new THREE.MeshStandardMaterial({ color: 0xf8fafc })
    );
    tissueBox.position.set(tableX + 0.65, 0.95, tableZ - 0.2);
    group.add(sauceBottle, tissueBox);

    const benchZ = 1.22;
    const benchTop = new THREE.Mesh(new THREE.BoxGeometry(2.0, 0.09, 0.46), darkWoodMat);
    benchTop.position.set(tableX, 0.46, benchZ);
    benchTop.castShadow = true;
    benchTop.receiveShadow = true;
    group.add(benchTop);

    [-0.8, 0.8].forEach((bx) => {
      const bLeg = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.46, 0.36), darkWoodMat);
      bLeg.position.set(tableX + bx, 0.23, benchZ);
      group.add(bLeg);
    });

    const activeDishHolder = new THREE.Group();
    activeDishHolder.position.set(tableX, 0.90, tableZ + 0.20);
    group.add(activeDishHolder);

    group.position.set(v.x, baseY, v.z);
    group.rotation.y = v.rotY;
    scene.add(group);

    const cosR = Math.cos(v.rotY);
    const sinR = Math.sin(v.rotY);
    const seatLocalX = tableX;
    const seatLocalZ = benchZ;
    const seatWorldX = v.x + seatLocalX * cosR + seatLocalZ * sinR;
    const seatWorldZ = v.z - seatLocalX * sinR + seatLocalZ * cosR;

    const cartWorldX = v.x + (-0.35) * cosR + 0.2 * sinR;
    const cartWorldZ = v.z - (-0.35) * sinR + 0.2 * cosR;
    solidColliders.push({
      x: cartWorldX,
      z: cartWorldZ,
      hw: 1.5,
      hd: 1.5
    });

    vendorInstances.push({
      data: v,
      group,
      npcMesh,
      activeDishHolder,
      seatWorld: {
        x: seatWorldX,
        y: baseY, // Tetap di permukaan tanah; offset duduk dihitung presisi di animateCharacter
        z: seatWorldZ,
        yaw: v.rotY
      }
    });
  });
}

createRoadsideVendors();

// --- MODEL 3D MOBIL & MOTOR HD (CAT KILAP METALIK, SPION, GRILLE, VELG & PENGENDARA AI) ---
const vehicleHeadlightMats = [];
const vehicleTaillightMats = [];
const vehicleBeamMats = [];

function createVehicleMesh(v) {
  const group = new THREE.Group();
  const bodyMat = new THREE.MeshPhysicalMaterial({
    color: v.color,
    roughness: 0.22,
    metalness: 0.55,
    clearcoat: 0.9,
    clearcoatRoughness: 0.12,
    envMapIntensity: 1.35
  });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x1a2230, roughness: 0.68, metalness: 0.2 });
  const tireMat = new THREE.MeshStandardMaterial({ color: 0x111418, roughness: 0.9 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.18, metalness: 0.9, envMapIntensity: 1.5 });
  const glassMat = new THREE.MeshPhysicalMaterial({
    color: 0x93c5fd,
    roughness: 0.08,
    metalness: 0.65,
    clearcoat: 1.0,
    envMapIntensity: 1.6,
    transparent: true,
    opacity: 0.72
  });

  const headMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: 0xfffbeb,
    emissiveIntensity: 0.2
  });
  const tailMat = new THREE.MeshStandardMaterial({
    color: 0xdc2626,
    emissive: 0xef4444,
    emissiveIntensity: 0.25
  });
  const beamMat = new THREE.MeshBasicMaterial({
    color: 0xfef9c3,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    side: THREE.DoubleSide
  });
  vehicleHeadlightMats.push(headMat);
  vehicleTaillightMats.push(tailMat);
  vehicleBeamMats.push(beamMat);

  const wheels = [];
  const makeWheel = (radius, width, wx, wy, wz) => {
    const wGroup = new THREE.Group();
    wGroup.position.set(wx, wy, wz);
    const tire = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, width, 20), tireMat);
    tire.rotation.z = Math.PI / 2;
    tire.castShadow = true;
    const rim = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.58, radius * 0.58, width + 0.025, 16), rimMat);
    rim.rotation.z = Math.PI / 2;
    const hub = new THREE.Mesh(new THREE.CylinderGeometry(radius * 0.18, radius * 0.18, width + 0.04, 10), darkMat);
    hub.rotation.z = Math.PI / 2;
    // Palang velg agar putaran roda terlihat tajam saat melaju
    const spoke1 = new THREE.Mesh(new THREE.BoxGeometry(width + 0.032, radius * 1.05, 0.055), darkMat);
    const spoke2 = new THREE.Mesh(new THREE.BoxGeometry(width + 0.032, 0.055, radius * 1.05), darkMat);
    wGroup.add(tire, rim, hub, spoke1, spoke2);
    group.add(wGroup);
    wheels.push(wGroup);
  };

  const aiRider = new THREE.Group();
  const riderHelmetMat = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.25, metalness: 0.5 });
  const riderJacketMat = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.78 });

  let steerPivot = null;
  let steerWheel = null;

  if (v.type === 'car') {
    // Sasis utama + kap mesin + kabin SUV Open-Pillar HD (karakter terlihat nyata menyetir di dalam!)
    const lowerBody = new THREE.Mesh(new THREE.BoxGeometry(2.16, 0.56, 4.52), bodyMat);
    lowerBody.position.y = 0.62;
    lowerBody.castShadow = true;
    lowerBody.receiveShadow = true;
    group.add(lowerBody);

    // Kap mesin depan & bagasi belakang
    const hood = new THREE.Mesh(new THREE.BoxGeometry(2.12, 0.28, 1.38), bodyMat);
    hood.position.set(0, 1.02, -1.56);
    hood.castShadow = true;
    const trunk = new THREE.Mesh(new THREE.BoxGeometry(2.12, 0.30, 0.85), bodyMat);
    trunk.position.set(0, 1.03, 1.82);
    trunk.castShadow = true;
    group.add(hood, trunk);

    // Pintu samping kiri & kanan (bagian bawah sampai jendela y=1.16)
    [-1.02, 1.02].forEach((dx) => {
      const doorPanel = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.32, 2.36), bodyMat);
      doorPanel.position.set(dx, 1.02, 0.22);
      doorPanel.castShadow = true;
      group.add(doorPanel);
    });

    // Atap kabin tinggi (y = 2.08..2.18) agar kepala & topi karakter 100% aman di dalam
    const roof = new THREE.Mesh(new THREE.BoxGeometry(1.98, 0.12, 2.32), bodyMat);
    roof.position.set(0, 2.13, 0.24);
    roof.castShadow = true;
    group.add(roof);

    // 4 Pilar kabin kokoh (A-pillar & C-pillar)
    [[-0.92, -0.84], [0.92, -0.84], [-0.92, 1.32], [0.92, 1.32]].forEach(([px, pz]) => {
      const pillar = new THREE.Mesh(new THREE.BoxGeometry(0.11, 1.02, 0.12), darkMat);
      pillar.position.set(px, 1.62, pz);
      pillar.castShadow = true;
      group.add(pillar);
    });

    // Kaca depan & kaca belakang bening transparan
    const clearGlass = new THREE.MeshPhysicalMaterial({
      color: 0xbae6fd,
      roughness: 0.08,
      metalness: 0.2,
      transparent: true,
      opacity: 0.30,
      depthWrite: false
    });
    const frontWindshield = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.92, 0.05), clearGlass);
    frontWindshield.position.set(0, 1.62, -0.86);
    frontWindshield.rotation.x = 0.12;
    const rearWindshield = new THREE.Mesh(new THREE.BoxGeometry(1.78, 0.92, 0.05), clearGlass);
    rearWindshield.position.set(0, 1.62, 1.34);
    group.add(frontWindshield, rearWindshield);

    // Interior: Dashboard, Kursi Pengemudi & Penumpang, serta Setir 3D yang Berputar!
    const dashboard = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.32, 0.48), darkMat);
    dashboard.position.set(0, 1.04, -0.66);
    group.add(dashboard);

    [0.42, -0.42].forEach((sx) => {
      const seatBase = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.16, 0.56), darkMat);
      seatBase.position.set(sx, 0.62, 0.22);
      const seatBack = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.72, 0.14), darkMat);
      seatBack.position.set(sx, 1.02, 0.46);
      seatBack.rotation.x = -0.1;
      group.add(seatBase, seatBack);
    });

    // Setir 3D (posisi kanan Indonesia: x = +0.42, y = 1.18, z = -0.26)
    const steerCol = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.42, 8), darkMat);
    steerCol.rotation.x = Math.PI / 2 - 0.32;
    steerCol.position.set(0.42, 1.12, -0.44);
    group.add(steerCol);

    steerWheel = new THREE.Group();
    steerWheel.position.set(0.42, 1.18, -0.24);
    steerWheel.rotation.x = -0.28;
    const wheelRim = new THREE.Mesh(new THREE.TorusGeometry(0.21, 0.028, 10, 22), darkMat);
    const wheelHub = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.04, 10), rimMat);
    wheelHub.rotation.x = Math.PI / 2;
    const wheelSpoke = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.038, 0.025), darkMat);
    const wheelSpokeDown = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.18, 0.025), darkMat);
    wheelSpokeDown.position.y = -0.10;
    steerWheel.add(wheelRim, wheelHub, wheelSpoke, wheelSpokeDown);
    group.add(steerWheel);

    // Kaca spion kiri & kanan
    [-1.12, 1.12].forEach((mx) => {
      const mirror = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.13, 0.14), bodyMat);
      mirror.position.set(mx, 1.24, -0.78);
      group.add(mirror);
    });

    // Grille depan, plat nomor & bemper
    const grille = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.24, 0.08), darkMat);
    grille.position.set(0, 0.74, -2.27);
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.15, 0.06), rimMat);
    plate.position.set(0, 0.50, -2.30);
    const rearPlate = plate.clone();
    rearPlate.position.z = 2.30;
    const frontBumper = new THREE.Mesh(new THREE.BoxGeometry(2.22, 0.26, 0.22), darkMat);
    frontBumper.position.set(0, 0.48, -2.26);
    const rearBumper = frontBumper.clone();
    rearBumper.position.z = 2.26;
    group.add(grille, plate, rearPlate, frontBumper, rearBumper);

    // Lampu depan, belakang & sorot cahaya malam
    [-0.75, 0.75].forEach((lx) => {
      const hl = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.21, 0.1), headMat);
      hl.position.set(lx, 0.85, -2.26);
      const tl = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.20, 0.1), tailMat);
      tl.position.set(lx, 0.85, 2.26);
      const beam = new THREE.Mesh(new THREE.ConeGeometry(1.15, 6.2, 12, 1, true), beamMat);
      beam.rotation.x = Math.PI / 2;
      beam.position.set(lx, 0.72, -5.3);
      group.add(hl, tl, beam);
    });

    // Pengemudi AI duduk rapi di kursi kanan memegang setir (otomatis hilang saat pemain masuk)
    const drvHead = new THREE.Mesh(new THREE.SphereGeometry(0.18, 12, 12), riderHelmetMat);
    drvHead.position.set(0.42, 1.60, 0.22);
    const drvTorso = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.52, 0.24), riderJacketMat);
    drvTorso.position.set(0.42, 1.18, 0.24);
    const makeSegment = (p1, p2, r, mat) => {
      const a = new THREE.Vector3(...p1);
      const b = new THREE.Vector3(...p2);
      const len = a.distanceTo(b);
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 8), mat);
      m.position.copy(a).add(b).multiplyScalar(0.5);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
      return m;
    };
    const drvArmL = makeSegment([0.19, 1.34, 0.20], [0.22, 1.18, -0.22], 0.065, riderJacketMat);
    const drvArmR = makeSegment([0.65, 1.34, 0.20], [0.62, 1.18, -0.22], 0.065, riderJacketMat);
    aiRider.add(drvHead, drvTorso, drvArmL, drvArmR);
    group.add(aiRider);

    makeWheel(0.42, 0.32, -1.07, 0.42, -1.36);
    makeWheel(0.42, 0.32, 1.07, 0.42, -1.36);
    makeWheel(0.42, 0.32, -1.07, 0.42, 1.36);
    makeWheel(0.42, 0.32, 1.07, 0.42, 1.36);
  } else {
    // Motor Sport HD dengan Stang yang Bisa Berbelok (steerPivot) & Grip Karet Ergonomis
    const frame = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.42, 1.58), bodyMat);
    frame.position.set(0, 0.72, 0.05);
    frame.castShadow = true;
    group.add(frame);

    const tank = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.32, 0.62), bodyMat);
    tank.position.set(0, 0.99, -0.28);
    tank.castShadow = true;
    group.add(tank);

    const seat = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.14, 0.80), darkMat);
    seat.position.set(0, 0.96, 0.28);
    group.add(seat);

    // Pijakan kaki kiri & kanan (footstep)
    const footstepBar = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.72, 8), darkMat);
    footstepBar.rotation.z = Math.PI / 2;
    footstepBar.position.set(0, 0.46, 0.16);
    group.add(footstepBar);

    const exhaust = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.075, 0.88, 10), rimMat);
    exhaust.rotation.x = Math.PI / 2 - 0.12;
    exhaust.position.set(0.24, 0.46, 0.56);
    group.add(exhaust);

    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.14, 0.1), tailMat);
    tl.position.set(0, 0.91, 0.88);
    group.add(tl);

    // Rangkaian Stang, Garpu Depan, Lampu & Visor di dalam steerPivot (berbelok halus!)
    steerPivot = new THREE.Group();
    steerPivot.position.set(0, 0, -0.56);

    const forkL = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.96, 8), rimMat);
    forkL.position.set(-0.12, 0.82, -0.16);
    forkL.rotation.x = 0.32;
    const forkR = forkL.clone();
    forkR.position.x = 0.12;
    steerPivot.add(forkL, forkR);

    // Batang stang tengah + cabang menyudut ke grip kiri/kanan di (±0.40, 1.24, +0.20 relatif poros = -0.36 motor)
    const barCenter = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.36, 8), rimMat);
    barCenter.rotation.z = Math.PI / 2;
    barCenter.position.set(0, 1.24, 0);
    steerPivot.add(barCenter);

    const addBarSegment = (p1, p2, r, mat) => {
      const a = new THREE.Vector3(...p1);
      const b = new THREE.Vector3(...p2);
      const len = a.distanceTo(b);
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 10), mat);
      m.position.copy(a).add(b).multiplyScalar(0.5);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
      steerPivot.add(m);
    };
    addBarSegment([-0.16, 1.24, 0.0], [-0.34, 1.24, 0.16], 0.028, rimMat);
    addBarSegment([0.16, 1.24, 0.0], [0.34, 1.24, 0.16], 0.028, rimMat);
    // Karet grip stang kiri & kanan (tepat di titik target IK tangan!)
    addBarSegment([-0.32, 1.24, 0.14], [-0.47, 1.24, 0.25], 0.038, darkMat);
    addBarSegment([0.32, 1.24, 0.14], [0.47, 1.24, 0.25], 0.038, darkMat);

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.26, 0.06), glassMat);
    visor.position.set(0, 1.24, -0.20);
    visor.rotation.x = -0.45;
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.22, 0.14), headMat);
    hl.position.set(0, 1.07, -0.27);
    const beam = new THREE.Mesh(new THREE.ConeGeometry(0.95, 5.4, 10, 1, true), beamMat);
    beam.rotation.x = Math.PI / 2;
    beam.position.set(0, 0.85, -2.94);
    steerPivot.add(visor, hl, beam);
    group.add(steerPivot);

    // Pengendara AI berhelm di atas motor dengan tangan tersambung persis dari bahu ke grip stang!
    const rTorso = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.56, 0.26), riderJacketMat);
    rTorso.position.set(0, 1.34, 0.18);
    rTorso.rotation.x = -0.26;
    rTorso.castShadow = true;
    const rHelmet = new THREE.Mesh(new THREE.SphereGeometry(0.20, 12, 12), riderHelmetMat);
    rHelmet.position.set(0, 1.76, 0.06);
    rHelmet.castShadow = true;
    const rVisor = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.11, 0.14), glassMat);
    rVisor.position.set(0, 1.76, -0.08);

    const makeLimbSeg = (p1, p2, r, mat) => {
      const a = new THREE.Vector3(...p1);
      const b = new THREE.Vector3(...p2);
      const len = a.distanceTo(b);
      const m = new THREE.Mesh(new THREE.CylinderGeometry(r, r, len, 8), mat);
      m.position.copy(a).add(b).multiplyScalar(0.5);
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), b.clone().sub(a).normalize());
      m.castShadow = true;
      return m;
    };

    // Lengan kiri & kanan (Bahu -> Siku -> Grip Stang di (±0.40, 1.24, -0.36))
    const lUpper = makeLimbSeg([-0.26, 1.54, 0.10], [-0.36, 1.34, -0.10], 0.075, riderJacketMat);
    const lFore = makeLimbSeg([-0.36, 1.34, -0.10], [-0.40, 1.24, -0.36], 0.065, darkMat);
    const rUpper = makeLimbSeg([0.26, 1.54, 0.10], [0.36, 1.34, -0.10], 0.075, riderJacketMat);
    const rFore = makeLimbSeg([0.36, 1.34, -0.10], [0.40, 1.24, -0.36], 0.065, darkMat);

    // Kaki kiri & kanan (Pinggul -> Lutut -> Footstep)
    const lThigh = makeLimbSeg([-0.18, 1.04, 0.22], [-0.28, 0.80, -0.04], 0.085, darkMat);
    const lShin = makeLimbSeg([-0.28, 0.80, -0.04], [-0.26, 0.48, 0.16], 0.072, darkMat);
    const rThigh = makeLimbSeg([0.18, 1.04, 0.22], [0.28, 0.80, -0.04], 0.085, darkMat);
    const rShin = makeLimbSeg([0.28, 0.80, -0.04], [0.26, 0.48, 0.16], 0.072, darkMat);

    aiRider.add(rTorso, rHelmet, rVisor, lUpper, lFore, rUpper, rFore, lThigh, lShin, rThigh, rShin);
    group.add(aiRider);

    makeWheel(0.38, 0.18, 0, 0.38, -0.85);
    makeWheel(0.38, 0.22, 0, 0.38, 0.82);
  }

  group.position.set(v.x, v.y, v.z);
  group.rotation.y = v.yaw || 0;
  group.userData = { wheels, type: v.type, aiRider, steerPivot, steerWheel };
  return group;
}

const activeHeadlight = new THREE.PointLight(0xfffbeb, 0, 28);
scene.add(activeHeadlight);

// --- OBJEK ALAM ---
function createResourceMesh(res) {
  const group = new THREE.Group();
  if (res.type === 'tree') {
    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.22, 0.38, 3.0, 10),
      new THREE.MeshStandardMaterial({ map: HD_TEX.bark, bumpMap: HD_TEX.bark, bumpScale: 0.14, roughness: 0.92 })
    );
    trunk.position.y = 1.5;
    trunk.castShadow = true;
    trunk.receiveShadow = true;
    group.add(trunk);

    if (res.variant === 1) {
      const leafMat = new THREE.MeshStandardMaterial({ map: HD_TEX.foliage, color: 0x9be082, bumpMap: HD_TEX.foliage, bumpScale: 0.14, roughness: 0.84 });
      const crown1 = new THREE.Mesh(new THREE.DodecahedronGeometry(1.78, 2), leafMat);
      crown1.position.y = 3.85;
      crown1.castShadow = true;
      crown1.receiveShadow = true;
      const crown2 = new THREE.Mesh(new THREE.DodecahedronGeometry(1.28, 2), leafMat);
      crown2.position.set(0.82, 3.35, 0.5);
      crown2.castShadow = true;
      const crown3 = new THREE.Mesh(new THREE.DodecahedronGeometry(1.12, 2), leafMat);
      crown3.position.set(-0.75, 3.4, -0.45);
      crown3.castShadow = true;
      group.add(crown1, crown2, crown3);
    } else {
      const pineMat = new THREE.MeshStandardMaterial({ map: HD_TEX.foliage, color: 0x6cb862, bumpMap: HD_TEX.foliage, bumpScale: 0.12, roughness: 0.82 });
      const cone1 = new THREE.Mesh(new THREE.ConeGeometry(1.85, 2.9, 10), pineMat);
      cone1.position.y = 3.35;
      cone1.castShadow = true;
      const cone2 = new THREE.Mesh(new THREE.ConeGeometry(1.42, 2.5, 10), pineMat);
      cone2.position.y = 4.75;
      cone2.castShadow = true;
      const cone3 = new THREE.Mesh(new THREE.ConeGeometry(0.95, 1.9, 10), pineMat);
      cone3.position.y = 5.95;
      cone3.castShadow = true;
      group.add(cone1, cone2, cone3);
    }
  } else if (res.type === 'bush') {
    const bush = new THREE.Mesh(
      new THREE.DodecahedronGeometry(0.75, 1),
      new THREE.MeshStandardMaterial({ color: 0x2e7d32, roughness: 0.9 })
    );
    bush.position.y = 0.55;
    bush.castShadow = true;
    group.add(bush);

    const berryMat = new THREE.MeshStandardMaterial({ color: 0xdc2626, roughness: 0.4 });
    [
      [0.45, 0.7, 0.3], [-0.4, 0.8, 0.35], [0.1, 0.95, -0.45], [-0.35, 0.55, -0.4]
    ].forEach(([bx, by, bz]) => {
      const berry = new THREE.Mesh(new THREE.SphereGeometry(0.11, 7, 7), berryMat);
      berry.position.set(bx, by, bz);
      group.add(berry);
    });
  } else {
    const rock = new THREE.Mesh(
      new THREE.DodecahedronGeometry(1.0, 0),
      new THREE.MeshStandardMaterial({ color: 0x64748b, roughness: 0.95 })
    );
    rock.position.y = 0.45;
    rock.scale.set(1.25, 0.75, 1.0);
    rock.castShadow = true;
    rock.receiveShadow = true;
    group.add(rock);
  }

  group.scale.setScalar(res.scale);
  group.position.set(res.x, res.y, res.z);
  group.visible = res.active;
  return group;
}

function createCampfireMesh(data) {
  const group = new THREE.Group();
  const logMat = new THREE.MeshStandardMaterial({ color: 0x4a2f1d, roughness: 0.95 });

  for (let i = 0; i < 4; i++) {
    const log = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 1.1, 6), logMat);
    log.rotation.z = Math.PI / 2;
    log.rotation.y = (i * Math.PI) / 4;
    log.position.y = 0.1;
    log.castShadow = true;
    group.add(log);
  }

  const flame = new THREE.Mesh(
    new THREE.ConeGeometry(0.34, 0.88, 7),
    new THREE.MeshBasicMaterial({ color: 0xff6b00 })
  );
  flame.position.y = 0.46;
  group.add(flame);

  const light = new THREE.PointLight(0xff7b29, 4.5, 18);
  light.position.y = 0.95;
  group.add(light);

  group.position.set(data.x, data.y, data.z);
  group.userData = { flame, light };
  return group;
}

// --- KONEKSI MULTIPLAYER SUPABASE REALTIME + CLOUD SAVE ---
let supabaseClient = null;
let realtimeChannel = null;
let onlineConnected = false;
let cloudDbAvailable = hasSupabaseConfig;

const profileId = (() => {
  try {
    let saved = localStorage.getItem('survival3d_profile_id');
    if (!saved) {
      saved = 'prof_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
      localStorage.setItem('survival3d_profile_id', saved);
    }
    return saved;
  } catch (e) {
    return 'prof_' + Math.random().toString(36).slice(2, 10);
  }
})();

// ID sesi unik per tab browser agar bisa uji multiplayer di 2 tab sekaligus
const sessionId = 'p_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);

if (hasSupabaseConfig && window.supabase && typeof window.supabase.createClient === 'function') {
  supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    realtime: {
      params: { eventsPerSecond: 20 }
    }
  });
}

const remotePlayers = new Map();
const resourceMeshes = new Map();
const resourceData = new Map();
const campfireMeshes = new Map();
const campfireData = new Map();
const vehicleData = new Map();
const vehicleMeshes = new Map();

let joined = false;
let customizerOpen = true;
let activeVendorModal = null;
let worldTime = ((Date.now() / 1000) / DAY_DURATION_SEC + 0.28) % 1;
let worldPopulated = false;
let previewYaw = 0; // Sudut putar pratinjau karakter 360° di menu kustomisasi

const localState = {
  x: 10,
  y: getTerrainHeight(10, 9),
  z: 9,
  vy: 0,
  cameraYaw: 0,
  charYaw: 0,
  pitch: 0.22,
  onGround: true,
  isSwimming: false,
  isSitting: false,
  isEating: false,
  sitStartedAt: 0,
  eatingUntil: 0,
  eatingLabel: '',
  sittingVendor: null,
  stamina: 100,
  stats: { health: 100, hunger: 100, thirst: 100, wood: 0, coins: 50 },
  mesh: null,
  vehicleId: null,
  vehicleSpeed: 0,
  steerSmooth: 0
};

// --- REFERENSI UI ---
const ui = {
  customizer: document.getElementById('customizer'),
  startBtn: document.getElementById('startBtn'),
  hud: document.getElementById('hud'),
  topInfo: document.getElementById('topInfo'),
  chatBox: document.getElementById('chatBox'),
  chatMessages: document.getElementById('chatMessages'),
  chatInput: document.getElementById('chatInput'),
  interactPrompt: document.getElementById('interactPrompt'),
  topBarCenter: document.getElementById('topBarCenter'),
  timeBadge: document.getElementById('timeBadge'),
  soundBtn: document.getElementById('soundBtn'),
  statusBadge: document.getElementById('statusBadge'),
  toast: document.getElementById('toast'),
  connText: document.getElementById('connText'),
  vendorModal: document.getElementById('vendorModal'),
  vendorTitle: document.getElementById('vendorTitle'),
  vendorNpcSub: document.getElementById('vendorNpcSub'),
  vendorCoinsText: document.getElementById('vendorCoinsText'),
  vendorWoodText: document.getElementById('vendorWoodText'),
  vendorMenuList: document.getElementById('vendorMenuList'),
  vendorStatus: document.getElementById('vendorStatus'),
  closeVendorBtn: document.getElementById('closeVendorBtn'),
  sellWoodBtn: document.getElementById('sellWoodBtn'),
  mobileControls: document.getElementById('mobileControls'),
  joystickZone: document.getElementById('joystickZone'),
  joystickKnob: document.getElementById('joystickKnob'),
  btnVehicle: document.getElementById('btnVehicle'),
  btnInteract: document.getElementById('btnInteract'),
  btnJump: document.getElementById('btnJump'),
  btnFire: document.getElementById('btnFire'),
  btnCustom: document.getElementById('btnCustom'),
  btnBoost: document.getElementById('btnBoost'),
  name: document.getElementById('playerName'),
  skinColor: document.getElementById('skinColor'),
  shirtColor: document.getElementById('shirtColor'),
  pantsColor: document.getElementById('pantsColor'),
  hatColor: document.getElementById('hatColor'),
  hatStyle: document.getElementById('hatStyle'),
  height: document.getElementById('charHeight'),
  build: document.getElementById('charBuild'),
  heightVal: document.getElementById('heightVal'),
  buildVal: document.getElementById('buildVal'),
  healthBar: document.getElementById('healthBar'),
  hungerBar: document.getElementById('hungerBar'),
  thirstBar: document.getElementById('thirstBar'),
  staminaBar: document.getElementById('staminaBar'),
  healthText: document.getElementById('healthText'),
  hungerText: document.getElementById('hungerText'),
  thirstText: document.getElementById('thirstText'),
  staminaText: document.getElementById('staminaText'),
  woodText: document.getElementById('woodText'),
  coinsText: document.getElementById('coinsText'),
  onlineText: document.getElementById('onlineText'),
  graphicsQuality: document.getElementById('graphicsQuality')
};

let toastTimer = null;
function showToast(msg, color = '#bbf7d0') {
  ui.toast.textContent = msg;
  ui.toast.style.color = color;
  ui.toast.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.style.display = 'none';
  }, 3200);
}

function populateResourcesAndVehicles(resList, vehList) {
  if (worldPopulated) return;
  worldPopulated = true;

  resList.forEach((res) => {
    if (resourceMeshes.has(res.id)) return;
    resourceData.set(res.id, res);
    const mesh = createResourceMesh(res);
    resourceMeshes.set(res.id, mesh);
    scene.add(mesh);
  });

  vehList.forEach((v) => {
    if (vehicleMeshes.has(v.id)) return;
    vehicleData.set(v.id, { ...v, targetX: v.x, targetY: v.y, targetZ: v.z, targetYaw: v.yaw || 0 });
    const mesh = createVehicleMesh(v);
    vehicleMeshes.set(v.id, mesh);
    scene.add(mesh);
  });
}

function initOfflineWorldFallback() {
  if (worldPopulated) return;
  // Jalur lalu lintas tertutup searah (kanan jalan) agar semua mobil & motor berjalan tertib tanpa tabrakan
  const TRAFFIC_LOOPS = {
    SE: [[2.4, 2.4], [108, 2.4], [108, 108], [2.4, 108]],
    NE: [[2.4, -2.4], [2.4, -108], [108, -108], [108, -2.4]],
    NW: [[-108, -2.4], [-108, -108], [-2.4, -108], [-2.4, -2.4]],
    SW: [[-108, 108], [-108, 2.4], [-2.4, 2.4], [-2.4, 108]],
    OUTER: [[112, -112], [-112, -112], [-112, 112], [112, 112]]
  };

  window.__TRAFFIC_LOOPS = TRAFFIC_LOOPS;

  const fallbackVehicles = [
    { id: 'car_1', type: 'car', color: '#dc2626', x: 18, z: 2.4, yaw: -Math.PI / 2, loopKey: 'SE', wpIndex: 1, cruiseSpeed: 10.5, driverId: null },
    { id: 'car_2', type: 'car', color: '#2563eb', x: -24, z: -2.4, yaw: Math.PI / 2, loopKey: 'NW', wpIndex: 0, cruiseSpeed: 11.2, driverId: null },
    { id: 'car_3', type: 'car', color: '#f8fafc', x: 2.4, z: -26, yaw: 0, loopKey: 'NE', wpIndex: 1, cruiseSpeed: 10.8, driverId: null },
    { id: 'car_4', type: 'car', color: '#eab308', x: -2.4, z: 32, yaw: Math.PI, loopKey: 'SW', wpIndex: 3, cruiseSpeed: 10.2, driverId: null },
    { id: 'car_5', type: 'car', color: '#16a34a', x: 112, z: -20, yaw: 0, loopKey: 'OUTER', wpIndex: 0, cruiseSpeed: 12.2, driverId: null },
    { id: 'car_6', type: 'car', color: '#475569', x: -112, z: 25, yaw: Math.PI, loopKey: 'OUTER', wpIndex: 2, cruiseSpeed: 11.8, driverId: null },
    { id: 'moto_1', type: 'motorcycle', color: '#f97316', x: 44, z: -2.4, yaw: Math.PI / 2, loopKey: 'NE', wpIndex: 0, cruiseSpeed: 13.5, driverId: null },
    { id: 'moto_2', type: 'motorcycle', color: '#06b6d4', x: -42, z: 2.4, yaw: -Math.PI / 2, loopKey: 'SW', wpIndex: 2, cruiseSpeed: 13.0, driverId: null },
    { id: 'moto_3', type: 'motorcycle', color: '#e11d48', x: 2.4, z: 54, yaw: 0, loopKey: 'SE', wpIndex: 0, cruiseSpeed: 13.8, driverId: null },
    { id: 'moto_4', type: 'motorcycle', color: '#84cc16', x: -2.4, z: -56, yaw: Math.PI, loopKey: 'NW', wpIndex: 3, cruiseSpeed: 12.8, driverId: null },
    { id: 'moto_5', type: 'motorcycle', color: '#a855f7', x: 24, z: 112, yaw: -Math.PI / 2, loopKey: 'OUTER', wpIndex: 3, cruiseSpeed: 14.2, driverId: null },
    { id: 'moto_6', type: 'motorcycle', color: '#f59e0b', x: -24, z: -112, yaw: Math.PI / 2, loopKey: 'OUTER', wpIndex: 1, cruiseSpeed: 14.0, driverId: null }
  ].map((v) => ({
    ...v,
    y: getTerrainHeight(v.x, v.z),
    aiSpeed: v.cruiseSpeed * 0.6,
    aiPausedUntil: 0
  }));

  const fallbackResources = [];
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  let cid = 1;
  const gen = (type, count, minS, maxS) => {
    let made = 0;
    let tries = 0;
    while (made < count && tries < count * 15) {
      tries++;
      const x = (rand() - 0.5) * (WORLD_SIZE - 28);
      const z = (rand() - 0.5) * (WORLD_SIZE - 28);
      const y = getTerrainHeight(x, z);
      const rDist = getDistanceToRoad(x, z);
      const hitSolid = solidColliders.some((b) => Math.abs(x - b.x) < b.hw + 4 && Math.abs(z - b.z) < b.hd + 4);
      const nearVendor = VENDORS.some((v) => Math.hypot(x - v.x, z - v.z) < 9);
      if (y > WATER_LEVEL + 0.9 && y < 11.5 && rDist > 12 && !hitSolid && !nearVendor) {
        fallbackResources.push({
          id: `res_${cid++}`,
          type,
          variant: rand() < 0.55 ? 0 : 1,
          x,
          y,
          z,
          scale: minS + rand() * (maxS - minS),
          active: true
        });
        made++;
      }
    }
  };
  gen('tree', 235, 0.9, 1.55);
  gen('bush', 80, 0.85, 1.25);
  gen('rock', 65, 0.75, 1.7);

  populateResourcesAndVehicles(fallbackResources, fallbackVehicles);
}

// Semua klien membangun peta pohon, semak, batu & kendaraan dengan seed yang sama persis
initOfflineWorldFallback();

function findSafeTownSpawn() {
  const spots = [
    { x: 10, z: 9 },
    { x: -10, z: 9 },
    { x: 10, z: -9 },
    { x: -10, z: -9 },
    { x: 16, z: 8 },
    { x: -16, z: -8 }
  ];
  const pick = spots[Math.floor(Math.random() * spots.length)];
  const x = pick.x + (Math.random() - 0.5) * 2.0;
  const z = pick.z + (Math.random() - 0.5) * 2.0;
  return { x, y: getTerrainHeight(x, z), z };
}

function getCustomizationForm() {
  return {
    name: ui.name.value.trim() || 'Survivor',
    customization: {
      skinColor: ui.skinColor.value,
      shirtColor: ui.shirtColor.value,
      pantsColor: ui.pantsColor.value,
      hatStyle: ui.hatStyle.value,
      hatColor: ui.hatColor.value,
      height: parseFloat(ui.height.value),
      build: parseFloat(ui.build.value)
    }
  };
}

function rebuildLocalCharacter() {
  const prevVisible = localState.mesh ? localState.mesh.visible : true;
  if (localState.mesh) {
    scene.remove(localState.mesh);
    disposeObject(localState.mesh);
  }
  const { name, customization } = getCustomizationForm();
  localState.mesh = createCharacterMesh(name, customization);
  localState.mesh.position.set(localState.x, localState.y, localState.z);
  localState.mesh.rotation.y = customizerOpen ? previewYaw : localState.charYaw;
  localState.mesh.visible = prevVisible;
  scene.add(localState.mesh);
}

function applyLoadedProfile(data) {
  if (!data || typeof data !== 'object') return;
  if (typeof data.name === 'string' && data.name.trim()) {
    ui.name.value = data.name.trim().slice(0, 18);
  }
  const c = data.customization;
  if (c && typeof c === 'object') {
    if (typeof c.skinColor === 'string') ui.skinColor.value = c.skinColor;
    if (typeof c.shirtColor === 'string') ui.shirtColor.value = c.shirtColor;
    if (typeof c.pantsColor === 'string') ui.pantsColor.value = c.pantsColor;
    if (typeof c.hatColor === 'string') ui.hatColor.value = c.hatColor;
    if (['cap', 'explorer', 'hair', 'none'].includes(c.hatStyle)) ui.hatStyle.value = c.hatStyle;
    if (Number.isFinite(Number(c.height))) {
      ui.height.value = clamp(Number(c.height), 0.85, 1.15).toFixed(2);
      ui.heightVal.textContent = Number(ui.height.value).toFixed(2);
    }
    if (Number.isFinite(Number(c.build))) {
      ui.build.value = clamp(Number(c.build), 0.85, 1.2).toFixed(2);
      ui.buildVal.textContent = Number(ui.build.value).toFixed(2);
    }
  }
  if (Number.isFinite(Number(data.coins))) localState.stats.coins = Math.max(0, Math.round(Number(data.coins)));
  if (Number.isFinite(Number(data.wood))) localState.stats.wood = Math.max(0, Math.round(Number(data.wood)));
  rebuildLocalCharacter();
}

// Muat progres tersimpan dari browser & Supabase Database (jika tabel sudah dibuat)
(() => {
  try {
    const localSaved = localStorage.getItem('survival3d_save_v5');
    if (localSaved) applyLoadedProfile(JSON.parse(localSaved));
  } catch (e) {}
})();

async function loadCloudProfile() {
  if (!supabaseClient || !cloudDbAvailable) return;
  try {
    const { data, error } = await supabaseClient
      .from('survivor_profiles')
      .select('name, customization, coins, wood')
      .eq('profile_id', profileId)
      .maybeSingle();
    if (error) {
      cloudDbAvailable = false;
      return;
    }
    if (data) applyLoadedProfile(data);
  } catch (e) {
    cloudDbAvailable = false;
  }
}

let saveCloudTimer = null;
function scheduleSaveProfile() {
  const form = getCustomizationForm();
  const payload = {
    profile_id: profileId,
    name: form.name,
    customization: form.customization,
    coins: Math.max(0, Math.round(localState.stats.coins ?? 0)),
    wood: Math.max(0, Math.round(localState.stats.wood ?? 0)),
    updated_at: new Date().toISOString()
  };

  try {
    localStorage.setItem('survival3d_save_v5', JSON.stringify(payload));
  } catch (e) {}

  if (!supabaseClient || !cloudDbAvailable) return;
  clearTimeout(saveCloudTimer);
  saveCloudTimer = setTimeout(async () => {
    try {
      const { error } = await supabaseClient
        .from('survivor_profiles')
        .upsert(payload, { onConflict: 'profile_id' });
      if (error) cloudDbAvailable = false;
    } catch (e) {
      cloudDbAvailable = false;
    }
  }, 1500);
}

rebuildLocalCharacter();
loadCloudProfile();

[ui.name, ui.skinColor, ui.shirtColor, ui.pantsColor, ui.hatColor, ui.hatStyle, ui.height, ui.build].forEach((el) => {
  el.addEventListener('input', () => {
    ui.heightVal.textContent = Number(ui.height.value).toFixed(2);
    ui.buildVal.textContent = Number(ui.build.value).toFixed(2);
    rebuildLocalCharacter();
  });
});

function applyGraphicsQuality(level) {
  const dpr = window.devicePixelRatio || 1;
  if (level === 'ultra') {
    renderer.setPixelRatio(Math.min(dpr, 2.5));
    sunLight.shadow.mapSize.set(2048, 2048);
    renderer.shadowMap.enabled = true;
    cloudGroup.visible = true;
  } else if (level === 'light') {
    renderer.setPixelRatio(Math.min(dpr, 1.25));
    sunLight.shadow.mapSize.set(1024, 1024);
    renderer.shadowMap.enabled = true;
    cloudGroup.visible = true;
  } else {
    // HD default
    renderer.setPixelRatio(Math.min(dpr, 2.0));
    sunLight.shadow.mapSize.set(2048, 2048);
    renderer.shadowMap.enabled = true;
    cloudGroup.visible = true;
  }
  if (sunLight.shadow.map) {
    sunLight.shadow.map.dispose();
    sunLight.shadow.map = null;
  }
  updateStageOrientation();
  renderer.setSize(stageWidth, stageHeight);
}

if (ui.graphicsQuality) {
  ui.graphicsQuality.addEventListener('change', () => {
    applyGraphicsQuality(ui.graphicsQuality.value);
  });
}

let landscapeLockBusy = false;
async function lockLandscapeMode(requireFullscreen = true) {
  if (!isMobileDevice || landscapeLockBusy) return;
  landscapeLockBusy = true;
  try {
    const docEl = document.documentElement;
    if (requireFullscreen && !document.fullscreenElement && !document.webkitFullscreenElement) {
      if (docEl.requestFullscreen) {
        await docEl.requestFullscreen({ navigationUI: 'hide' }).catch(() => docEl.requestFullscreen());
      } else if (docEl.webkitRequestFullscreen) {
        await docEl.webkitRequestFullscreen();
      }
    }
    if (screen.orientation && screen.orientation.lock) {
      await screen.orientation.lock('landscape');
    }
  } catch (err) {
    // Jika browser (seperti Safari iOS) atau pengaturan HP memblokir native lock,
    // stage #appStage sudah otomatis berputar 90° ke mode miring tanpa perlu manual!
  } finally {
    landscapeLockBusy = false;
    handleScreenResize();
  }
}

// Coba kunci mode miring otomatis sejak awal dibuka (berhasil langsung di PWA/WebView)
if (isMobileDevice) {
  lockLandscapeMode(false);
  // Di sentuhan pertama di layar, otomatis masuk fullscreen + kunci native landscape
  const triggerAutoLandscapeOnce = () => {
    if (isForceLandscape || !document.fullscreenElement) {
      lockLandscapeMode(true);
    }
  };
  window.addEventListener('pointerdown', triggerAutoLandscapeOnce, { passive: true });
}

function updateSoundButtonUI() {
  if (!ui.soundBtn) return;
  ui.soundBtn.textContent = sfx.muted ? '🔇' : '🔊';
  ui.soundBtn.classList.toggle('muted', sfx.muted);
}
updateSoundButtonUI();

if (ui.soundBtn) {
  ui.soundBtn.addEventListener('click', () => {
    sfx.toggleMute();
    updateSoundButtonUI();
  });
}

ui.startBtn.addEventListener('click', async () => {
  sfx.init();
  sfx.playClick();
  await lockLandscapeMode();

  const payload = getCustomizationForm();
  scheduleSaveProfile();

  if (!joined) {
    const spawn = findSafeTownSpawn();
    localState.x = spawn.x;
    localState.y = spawn.y;
    localState.z = spawn.z;
    localState.mesh.position.set(spawn.x, spawn.y, spawn.z);

    joined = true;
    ui.hud.style.display = 'block';
    ui.topBarCenter.style.display = 'flex';
    ui.chatBox.style.display = 'block';
    if (isMobileDevice) {
      ui.mobileControls.style.display = 'block';
    } else {
      ui.topInfo.style.display = 'block';
    }
    ui.startBtn.textContent = 'Simpan Perubahan';
    updateHUD();

    if (supabaseClient) {
      connectSupabaseRealtime();
    } else {
      ui.connText.textContent = 'Lokal';
      ui.connText.style.color = '#fbbf24';
      appendChat('SISTEM', 'Mode lokal aktif. Isi URL & Anon Key di public/supabase-config.js untuk multiplayer Supabase.');
    }
  } else {
    if (onlineConnected) {
      sendBroadcast('player_customized', {
        id: sessionId,
        name: payload.name,
        customization: payload.customization
      });
      trackLocalPresence();
    }
  }
  customizerOpen = false;
  ui.customizer.style.display = 'none';
  localState.mesh.rotation.y = localState.charYaw;
});

function updateHUD() {
  const s = localState.stats;
  ui.healthBar.style.width = `${s.health}%`;
  ui.hungerBar.style.width = `${s.hunger}%`;
  ui.thirstBar.style.width = `${s.thirst}%`;
  ui.staminaBar.style.width = `${localState.stamina}%`;

  ui.healthText.textContent = Math.round(s.health);
  ui.hungerText.textContent = Math.round(s.hunger);
  ui.thirstText.textContent = Math.round(s.thirst);
  ui.staminaText.textContent = Math.round(localState.stamina);
  ui.woodText.textContent = s.wood;
  ui.coinsText.textContent = s.coins ?? 0;
  ui.onlineText.textContent = remotePlayers.size + (joined ? 1 : 0);

  if (activeVendorModal) {
    renderVendorMenu(activeVendorModal);
  }
}

// --- SISTEM BELANJA PEDAGANG & MAKAN DI TEMPAT ---
function openVendorModal(vendorInst) {
  if (!vendorInst) return;
  activeVendorModal = vendorInst;
  ui.vendorStatus.textContent = '';
  renderVendorMenu(vendorInst);
  ui.vendorModal.style.display = 'block';
  clearAllInputs();
  if (document.pointerLockElement) {
    document.exitPointerLock();
  }
}

function closeVendorModal() {
  activeVendorModal = null;
  ui.vendorModal.style.display = 'none';
}

function renderVendorMenu(vendorInst) {
  const v = vendorInst.data;
  ui.vendorTitle.textContent = v.stallName;
  ui.vendorNpcSub.textContent = `Dilayani oleh ${v.npcName.replace(' (Pedagang)', '')} • Beli & langsung makan di meja warung`;
  ui.vendorCoinsText.textContent = localState.stats.coins ?? 0;
  ui.vendorWoodText.textContent = localState.stats.wood ?? 0;
  ui.sellWoodBtn.disabled = (localState.stats.wood ?? 0) < 1;

  ui.vendorMenuList.innerHTML = '';
  v.items.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'menu-item';

    const info = document.createElement('div');
    info.className = 'menu-info';

    const title = document.createElement('div');
    title.className = 'menu-title';
    title.textContent = item.name;

    const effParts = [];
    if (item.hunger > 0) effParts.push(`+${item.hunger} Kenyang`);
    if (item.thirst > 0) effParts.push(`+${item.thirst} Hidrasi`);
    if (item.health > 0) effParts.push(`+${item.health} Kesehatan`);

    const effects = document.createElement('div');
    effects.className = 'menu-effects';
    effects.textContent = effParts.join(' • ');

    info.append(title, effects);

    const btn = document.createElement('button');
    btn.className = 'buy-btn';
    btn.textContent = `Makan di Tempat (${item.price} Koin)`;
    btn.disabled = (localState.stats.coins ?? 0) < item.price;
    btn.addEventListener('click', () => handleBuyFromVendor(vendorInst, item));

    row.append(info, btn);
    ui.vendorMenuList.appendChild(row);
  });
}

function startDineIn(vendorInst, item) {
  closeVendorModal();
  clearAllInputs();

  localState.isSitting = true;
  localState.isEating = true;
  localState.isSwimming = false;
  localState.sitStartedAt = performance.now();
  localState.eatingLabel = item.name;
  localState.eatingUntil = performance.now() + 4500;
  localState.sittingVendor = vendorInst;

  localState.x = vendorInst.seatWorld.x;
  localState.y = vendorInst.seatWorld.y;
  localState.z = vendorInst.seatWorld.z;
  localState.vy = 0;
  localState.charYaw = vendorInst.seatWorld.yaw;
  localState.cameraYaw = vendorInst.seatWorld.yaw + 0.72;
  localState.mesh.position.set(localState.x, localState.y, localState.z);
  localState.mesh.rotation.y = localState.charYaw;
  localState.mesh.rotation.z = 0;

  while (vendorInst.activeDishHolder.children.length > 0) {
    const old = vendorInst.activeDishHolder.children[0];
    vendorInst.activeDishHolder.remove(old);
    disposeObject(old);
  }
  const dish = createDishMesh(item.dishType);
  vendorInst.activeDishHolder.add(dish);

  showToast(`Menikmati ${item.name} di ${vendorInst.data.stallName}!`, '#fde047');
}

function standUpFromBench() {
  if (!localState.isSitting) return;
  const vInst = localState.sittingVendor;
  if (vInst) {
    const stepBackX = clamp(localState.x + Math.sin(localState.charYaw) * 1.15, -HALF_WORLD, HALF_WORLD);
    const stepBackZ = clamp(localState.z + Math.cos(localState.charYaw) * 1.15, -HALF_WORLD, HALF_WORLD);
    const safe = resolveSolidCollisions(stepBackX, stepBackZ, 0.55);
    localState.x = safe.x;
    localState.z = safe.z;
    localState.y = getTerrainHeight(localState.x, localState.z);

    while (vInst.activeDishHolder.children.length > 0) {
      const old = vInst.activeDishHolder.children[0];
      vInst.activeDishHolder.remove(old);
      disposeObject(old);
    }
  }
  localState.isSitting = false;
  localState.isEating = false;
  localState.sittingVendor = null;
}

function handleBuyFromVendor(vendorInst, item) {
  if ((localState.stats.coins ?? 0) < item.price) {
    ui.vendorStatus.style.color = '#fca5a5';
    ui.vendorStatus.textContent = 'Koin kamu belum cukup!';
    return;
  }

  localState.stats.coins -= item.price;
  localState.stats.hunger = Math.min(100, localState.stats.hunger + item.hunger);
  localState.stats.thirst = Math.min(100, localState.stats.thirst + item.thirst);
  localState.stats.health = Math.min(100, localState.stats.health + item.health);
  if (item.id === 'kopi_susu') localState.stamina = Math.min(100, localState.stamina + 30);
  updateHUD();
  scheduleSaveProfile();
  sfx.playCoin();
  startDineIn(vendorInst, item);
}

ui.closeVendorBtn.addEventListener('click', closeVendorModal);

ui.sellWoodBtn.addEventListener('click', () => {
  if (!activeVendorModal) return;
  if (localState.stats.wood >= 1) {
    localState.stats.wood -= 1;
    localState.stats.coins += 10;
    ui.vendorStatus.style.color = '#4ade80';
    ui.vendorStatus.textContent = 'Berhasil jual 1 Kayu (+10 Koin)!';
    sfx.playCoin();
    updateHUD();
    scheduleSaveProfile();
  } else {
    ui.vendorStatus.style.color = '#fca5a5';
    ui.vendorStatus.textContent = 'Kamu belum punya kayu untuk dijual.';
  }
});

function appendChat(sender, text) {
  const div = document.createElement('div');
  const strong = document.createElement('b');
  strong.style.color = sender === 'SISTEM' ? '#38bdf8' : '#fde047';
  strong.textContent = `${sender}: `;
  const span = document.createElement('span');
  span.textContent = text;
  div.append(strong, span);
  ui.chatMessages.appendChild(div);
  ui.chatMessages.scrollTop = ui.chatMessages.scrollHeight;
}

ui.chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && joined) {
    const msg = ui.chatInput.value.trim();
    if (msg) {
      const sender = ui.name.value.trim() || 'Survivor';
      appendChat(sender, msg);
      sendBroadcast('chat_message', { sender, text: msg });
      ui.chatInput.value = '';
    }
    ui.chatInput.blur();
  }
});

// --- SUPABASE REALTIME MULTIPLAYER (PRESENCE + BROADCAST) ---
function clearRemotePlayers() {
  for (const rp of remotePlayers.values()) {
    scene.remove(rp.mesh);
    disposeObject(rp.mesh);
  }
  remotePlayers.clear();
}

function addRemotePlayer(p) {
  if (!p || !p.id || p.id === sessionId || remotePlayers.has(p.id)) return;
  const x = Number.isFinite(Number(p.x)) ? Number(p.x) : 10;
  const z = Number.isFinite(Number(p.z)) ? Number(p.z) : 9;
  const y = Number.isFinite(Number(p.y)) ? Number(p.y) : getTerrainHeight(x, z);
  const yaw = Number.isFinite(Number(p.yaw)) ? Number(p.yaw) : 0;
  const mesh = createCharacterMesh(p.name || 'Survivor', p.customization || {});
  mesh.position.set(x, y, z);
  mesh.rotation.y = yaw;
  scene.add(mesh);
  remotePlayers.set(p.id, {
    id: p.id,
    name: p.name || 'Survivor',
    mesh,
    targetX: x,
    targetY: y,
    targetZ: z,
    targetYaw: yaw,
    isMoving: Boolean(p.isMoving),
    isSwimming: Boolean(p.isSwimming),
    isSitting: Boolean(p.isSitting),
    isEating: Boolean(p.isEating),
    isJumping: Boolean(p.isJumping),
    vehicleId: p.vehicleId || null
  });
  updateHUD();
}

function removeRemotePlayer(id) {
  const rp = remotePlayers.get(id);
  if (rp) {
    scene.remove(rp.mesh);
    disposeObject(rp.mesh);
    remotePlayers.delete(id);
  }
  // Bebaskan kendaraan jika pemain yang keluar sedang menyetir
  for (const v of vehicleData.values()) {
    if (v.driverId === id) {
      v.driverId = null;
    }
  }
  updateHUD();
}

function sendBroadcast(event, payload) {
  if (!realtimeChannel || !onlineConnected) return;
  realtimeChannel.send({
    type: 'broadcast',
    event,
    payload
  }).catch(() => {});
}

function trackLocalPresence() {
  if (!realtimeChannel || !onlineConnected) return;
  const { name, customization } = getCustomizationForm();
  realtimeChannel.track({
    id: sessionId,
    name,
    customization,
    x: Number(localState.x.toFixed(2)),
    y: Number(localState.y.toFixed(2)),
    z: Number(localState.z.toFixed(2)),
    yaw: Number(localState.charYaw.toFixed(3)),
    vehicleId: localState.vehicleId
  }).catch(() => {});
}

function spawnCampfireLocal(cf) {
  if (!cf || !cf.id || campfireMeshes.has(cf.id)) return;
  const mesh = createCampfireMesh(cf);
  campfireMeshes.set(cf.id, mesh);
  campfireData.set(cf.id, {
    id: cf.id,
    x: cf.x,
    y: cf.y,
    z: cf.z,
    expiresAt: cf.expiresAt || (Date.now() + 180000)
  });
  scene.add(mesh);
}

function connectSupabaseRealtime() {
  if (!supabaseClient || realtimeChannel) return;

  ui.connText.textContent = 'Menghubungkan...';
  ui.connText.style.color = '#fbbf24';

  realtimeChannel = supabaseClient.channel(SUPABASE_ROOM, {
    config: {
      broadcast: { self: false },
      presence: { key: sessionId }
    }
  });

  // 1. Presence Sync: daftar semua pemain online
  realtimeChannel.on('presence', { event: 'sync' }, () => {
    const state = realtimeChannel.presenceState();
    const activeIds = new Set();

    Object.entries(state).forEach(([key, entries]) => {
      const latest = Array.isArray(entries) && entries.length > 0 ? entries[entries.length - 1] : null;
      const pid = latest?.id || key;
      activeIds.add(pid);
      if (pid === sessionId) return;
      if (!remotePlayers.has(pid)) {
        addRemotePlayer({ ...latest, id: pid });
      }
    });

    for (const existingId of Array.from(remotePlayers.keys())) {
      if (!activeIds.has(existingId)) {
        removeRemotePlayer(existingId);
      }
    }
    updateHUD();
  });

  realtimeChannel.on('presence', { event: 'join' }, ({ key, newPresences }) => {
    const latest = Array.isArray(newPresences) && newPresences.length > 0 ? newPresences[newPresences.length - 1] : null;
    const pid = latest?.id || key;
    if (pid === sessionId) return;
    if (!remotePlayers.has(pid)) {
      addRemotePlayer({ ...latest, id: pid });
      appendChat('SISTEM', `${latest?.name || 'Survivor'} bergabung ke dunia survival.`);
    }
    // Kirim posisi terkini kita & api unggun/kendaraan ke pemain baru
    sendBroadcast('player_move', {
      id: sessionId,
      x: localState.x,
      y: localState.y,
      z: localState.z,
      yaw: localState.charYaw,
      isMoving: false,
      isSwimming: localState.isSwimming,
      isSitting: localState.isSitting,
      isEating: localState.isEating,
      isJumping: false,
      vehicleId: localState.vehicleId
    });
    if (localState.vehicleId) {
      const v = vehicleData.get(localState.vehicleId);
      if (v) {
        sendBroadcast('vehicle_update', {
          id: v.id,
          driverId: sessionId,
          x: v.x,
          y: v.y,
          z: v.z,
          yaw: v.yaw
        });
      }
    }
  });

  realtimeChannel.on('presence', { event: 'leave' }, ({ key, leftPresences }) => {
    const latest = Array.isArray(leftPresences) && leftPresences.length > 0 ? leftPresences[0] : null;
    const pid = latest?.id || key;
    if (pid === sessionId) return;
    const name = remotePlayers.get(pid)?.name || latest?.name || 'Survivor';
    removeRemotePlayer(pid);
    appendChat('SISTEM', `${name} meninggalkan dunia.`);
  });

  // 2. Broadcast Events: gerak pemain, kustomisasi, kendaraan, pohon/beri, api unggun & chat
  realtimeChannel.on('broadcast', { event: 'player_move' }, ({ payload }) => {
    if (!payload || payload.id === sessionId) return;
    const rp = remotePlayers.get(payload.id);
    if (!rp) return;
    rp.targetX = payload.x;
    rp.targetY = payload.y;
    rp.targetZ = payload.z;
    rp.targetYaw = payload.yaw;
    rp.isMoving = Boolean(payload.isMoving);
    rp.isSwimming = Boolean(payload.isSwimming);
    rp.isSitting = Boolean(payload.isSitting);
    rp.isEating = Boolean(payload.isEating);
    rp.isJumping = Boolean(payload.isJumping);
    rp.vehicleId = payload.vehicleId || null;
  });

  realtimeChannel.on('broadcast', { event: 'player_customized' }, ({ payload }) => {
    if (!payload || payload.id === sessionId) return;
    const rp = remotePlayers.get(payload.id);
    if (!rp) return;
    const pos = rp.mesh.position.clone();
    const rotY = rp.mesh.rotation.y;
    const vis = rp.mesh.visible;
    scene.remove(rp.mesh);
    disposeObject(rp.mesh);

    rp.name = payload.name || 'Survivor';
    rp.mesh = createCharacterMesh(rp.name, payload.customization || {});
    rp.mesh.position.copy(pos);
    rp.mesh.rotation.y = rotY;
    rp.mesh.visible = vis;
    scene.add(rp.mesh);
  });

  realtimeChannel.on('broadcast', { event: 'vehicle_update' }, ({ payload }) => {
    if (!payload || !payload.id) return;
    const existing = vehicleData.get(payload.id);
    if (!existing) return;
    if (localState.vehicleId === payload.id && payload.driverId !== sessionId) return;
    existing.driverId = payload.driverId ?? null;
    if (localState.vehicleId !== payload.id) {
      if (Number.isFinite(payload.x)) existing.targetX = payload.x;
      if (Number.isFinite(payload.y)) existing.targetY = payload.y;
      if (Number.isFinite(payload.z)) existing.targetZ = payload.z;
      if (Number.isFinite(payload.yaw)) existing.targetYaw = payload.yaw;
    }
  });

  realtimeChannel.on('broadcast', { event: 'resource_update' }, ({ payload }) => {
    if (!payload || !payload.id) return;
    const res = resourceData.get(payload.id);
    const mesh = resourceMeshes.get(payload.id);
    if (res) {
      res.active = Boolean(payload.active);
      res.respawnAt = payload.respawnAt || 0;
    }
    if (mesh) mesh.visible = Boolean(payload.active);
  });

  realtimeChannel.on('broadcast', { event: 'campfire_added' }, ({ payload }) => {
    spawnCampfireLocal(payload);
  });

  realtimeChannel.on('broadcast', { event: 'chat_message' }, ({ payload }) => {
    if (!payload || !payload.text) return;
    appendChat(payload.sender || 'Survivor', payload.text);
    sfx.playChatPing();
  });

  realtimeChannel.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      onlineConnected = true;
      ui.connText.textContent = 'Supabase';
      ui.connText.style.color = '#4ade80';
      trackLocalPresence();
      appendChat('SISTEM', 'Terhubung ke server multiplayer Supabase Real-Time!');
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
      onlineConnected = false;
      ui.connText.textContent = 'Offline';
      ui.connText.style.color = '#fbbf24';
    }
  });
}

function handleLocalRespawn() {
  standUpFromBench();
  closeVendorModal();
  if (localState.vehicleId) {
    const v = vehicleData.get(localState.vehicleId);
    if (v) {
      v.driverId = null;
      sendBroadcast('vehicle_update', { id: v.id, driverId: null, x: v.x, y: v.y, z: v.z, yaw: v.yaw });
    }
    localState.vehicleId = null;
    localState.vehicleSpeed = 0;
    localState.steerSmooth = 0;
    sfx.stopEngine();
    if (ui.btnFire) ui.btnFire.textContent = 'API';
  }
  const spawn = findSafeTownSpawn();
  localState.isSwimming = false;
  localState.x = spawn.x;
  localState.y = spawn.y;
  localState.z = spawn.z;
  localState.vy = 0;
  localState.mesh.visible = true;
  localState.mesh.rotation.z = 0;
  localState.stats = {
    health: 100,
    hunger: 100,
    thirst: 100,
    wood: 0,
    coins: Math.max(30, localState.stats.coins ?? 30)
  };
  ui.btnVehicle.textContent = 'NAIK';
  updateHUD();
  scheduleSaveProfile();
  const msg = `${ui.name.value.trim() || 'Survivor'} tumbang dan kembali di titik awal.`;
  appendChat('SISTEM', msg);
  sendBroadcast('chat_message', { sender: 'SISTEM', text: msg });
}

// --- KONTROL DESKTOP & ANTI-STUCK INPUT ---
const keys = {};
let isDraggingMouse = false;
let mobileBoostHeld = false;
const joyState = { active: false, id: null, dx: 0, dy: 0 };
const camTouch = { active: false, id: null, lastX: 0, lastY: 0 };

function clearAllInputs() {
  for (const k of Object.keys(keys)) keys[k] = false;
  isDraggingMouse = false;
  mobileBoostHeld = false;
  joyState.active = false;
  joyState.id = null;
  joyState.dx = 0;
  joyState.dy = 0;
  camTouch.active = false;
  camTouch.id = null;
  if (ui.joystickKnob) ui.joystickKnob.style.transform = 'translate(0px, 0px)';
}

window.addEventListener('blur', clearAllInputs);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearAllInputs();
  sfx.setSuspended(document.hidden);
});

function isTyping() {
  const tag = document.activeElement?.tagName;
  return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
}

function toggleCustomizer() {
  if (!joined) return;
  if (!customizerOpen && localState.vehicleId) {
    showToast('Turun dari kendaraan dulu untuk ganti penampilan.', '#fde047');
    return;
  }
  if (!customizerOpen && localState.isSitting) {
    standUpFromBench();
  }
  closeVendorModal();
  clearAllInputs();
  customizerOpen = !customizerOpen;
  ui.customizer.style.display = customizerOpen ? 'block' : 'none';
  if (customizerOpen) {
    previewYaw = localState.charYaw;
    if (document.pointerLockElement) document.exitPointerLock();
  } else {
    localState.mesh.rotation.y = localState.charYaw;
  }
}

function findSafeVehicleExit(v) {
  const candidates = [
    { x: v.x + Math.cos(v.yaw) * 2.3, z: v.z - Math.sin(v.yaw) * 2.3 }, // Kanan
    { x: v.x - Math.cos(v.yaw) * 2.3, z: v.z + Math.sin(v.yaw) * 2.3 }, // Kiri
    { x: v.x + Math.sin(v.yaw) * 3.0, z: v.z + Math.cos(v.yaw) * 3.0 }, // Belakang
    { x: v.x - Math.sin(v.yaw) * 3.0, z: v.z - Math.cos(v.yaw) * 3.0 }  // Depan
  ];

  for (const c of candidates) {
    const cx = clamp(c.x, -HALF_WORLD, HALF_WORLD);
    const cz = clamp(c.z, -HALF_WORLD, HALF_WORLD);
    const cy = getTerrainHeight(cx, cz);
    if (!isPointBlocked(cx, cz, 0.65) && cy > WATER_LEVEL + 0.1) {
      return { x: cx, y: cy, z: cz };
    }
  }
  const safe = resolveSolidCollisions(clamp(v.x, -HALF_WORLD, HALF_WORLD), clamp(v.z, -HALF_WORLD, HALF_WORLD), 0.7);
  return { x: safe.x, y: getTerrainHeight(safe.x, safe.z), z: safe.z };
}

function toggleVehicle() {
  if (!joined || customizerOpen || activeVendorModal) return;

  if (localState.isSitting) {
    standUpFromBench();
  }

  if (localState.vehicleId) {
    const v = vehicleData.get(localState.vehicleId);
    const vMesh = vehicleMeshes.get(localState.vehicleId);
    if (vMesh) vMesh.rotation.z = 0;
    if (v) {
      v.driverId = null;
      v.aiSpeed = 0;
      v.aiPausedUntil = performance.now() + 18000;
      sendBroadcast('vehicle_update', { id: v.id, driverId: null, x: v.x, y: v.y, z: v.z, yaw: v.yaw });
      const exitPos = findSafeVehicleExit(v);
      localState.x = exitPos.x;
      localState.y = exitPos.y;
      localState.z = exitPos.z;
      localState.charYaw = v.yaw;
    }
    localState.vehicleId = null;
    localState.vehicleSpeed = 0;
    localState.steerSmooth = 0;
    localState.mesh.visible = true;
    localState.mesh.rotation.z = 0;
    ui.btnVehicle.textContent = 'NAIK';
    if (ui.btnFire) ui.btnFire.textContent = 'API';
    sfx.stopEngine();
    sfx.playClick();
    trackLocalPresence();
    return;
  }

  if (nearestVehicle && !localState.isSwimming) {
    localState.vehicleId = nearestVehicle.id;
    localState.vehicleSpeed = 0;
    localState.steerSmooth = 0;
    nearestVehicle.driverId = sessionId;
    localState.cameraYaw = nearestVehicle.yaw;
    localState.charYaw = nearestVehicle.yaw;
    ui.btnVehicle.textContent = 'TURUN';
    if (ui.btnFire) ui.btnFire.textContent = 'KLAKSON';
    sfx.startEngine(nearestVehicle.type);
    sendBroadcast('vehicle_update', {
      id: nearestVehicle.id,
      driverId: sessionId,
      x: nearestVehicle.x,
      y: nearestVehicle.y,
      z: nearestVehicle.z,
      yaw: nearestVehicle.yaw
    });
    trackLocalPresence();
  }
}

function placeLocalOrOnlineCampfire() {
  if (!joined || customizerOpen || activeVendorModal || localState.vehicleId || localState.isSwimming || localState.isSitting) return;
  if (localState.stats.wood < 3) {
    showToast('Butuh 3 Kayu untuk membuat Api Unggun!', '#fca5a5');
    return;
  }
  const fx = clamp(localState.x - Math.sin(localState.charYaw) * 2.5, -HALF_WORLD, HALF_WORLD);
  const fz = clamp(localState.z - Math.cos(localState.charYaw) * 2.5, -HALF_WORLD, HALF_WORLD);
  const fy = getTerrainHeight(fx, fz);
  if (fy <= WATER_LEVEL + 0.2) {
    showToast('Tidak bisa menyalakan api unggun di dalam air!', '#fca5a5');
    return;
  }

  localState.stats.wood -= 3;
  const cf = {
    id: `fire_${sessionId}_${Date.now()}`,
    x: Number(fx.toFixed(2)),
    y: Number(fy.toFixed(2)),
    z: Number(fz.toFixed(2)),
    ownerName: ui.name.value.trim() || 'Survivor',
    expiresAt: Date.now() + 180000
  };
  spawnCampfireLocal(cf);
  sendBroadcast('campfire_added', cf);
  updateHUD();
  scheduleSaveProfile();
  sfx.playFireIgnite();
  showToast('Api unggun menyala! Dekati untuk memulihkan kesehatan.', '#fde047');
}

window.addEventListener('keydown', (e) => {
  if (isTyping()) return;
  const code = e.code;

  if (code === 'Escape' && activeVendorModal) {
    closeVendorModal();
    return;
  }

  keys[code] = true;

  if (code === 'KeyC') {
    toggleCustomizer();
  } else if (code === 'KeyV') {
    toggleVehicle();
  } else if (code === 'KeyE' && joined && !customizerOpen && !localState.vehicleId) {
    if (activeVendorModal) {
      closeVendorModal();
    } else if (localState.isSitting) {
      standUpFromBench();
    } else {
      handleInteract();
    }
  } else if (code === 'KeyF') {
    placeLocalOrOnlineCampfire();
  } else if (code === 'KeyH' && joined && localState.vehicleId) {
    const v = vehicleData.get(localState.vehicleId);
    sfx.playHorn(v ? v.type : 'car');
  } else if (code === 'KeyM') {
    sfx.toggleMute();
    updateSoundButtonUI();
  }
});

window.addEventListener('keyup', (e) => {
  keys[e.code] = false;
});

renderer.domElement.addEventListener('mousedown', () => {
  if (activeVendorModal || isTyping() || isMobileDevice) return;
  isDraggingMouse = true;
  if (joined && !customizerOpen && document.pointerLockElement !== renderer.domElement) {
    renderer.domElement.requestPointerLock?.();
  }
});

window.addEventListener('mouseup', () => {
  isDraggingMouse = false;
});

window.addEventListener('mousemove', (e) => {
  if (activeVendorModal) return;
  if (customizerOpen) {
    if (isDraggingMouse) {
      previewYaw += e.movementX * 0.01;
    }
    return;
  }
  if (!joined) return;
  const locked = document.pointerLockElement === renderer.domElement;
  if (!locked && !isDraggingMouse) return;

  localState.cameraYaw -= e.movementX * 0.0028;
  localState.pitch = clamp(localState.pitch + e.movementY * 0.0025, -0.18, 0.92);
});

// --- KONTROL SENTUH KHUSUS HP ---
ui.joystickZone.addEventListener('touchstart', (e) => {
  e.preventDefault();
  const touch = e.changedTouches[0];
  joyState.active = true;
  joyState.id = touch.identifier;
  updateJoystick(touch);
}, { passive: false });

ui.joystickZone.addEventListener('touchmove', (e) => {
  e.preventDefault();
  for (const touch of e.changedTouches) {
    if (touch.identifier === joyState.id) {
      updateJoystick(touch);
      break;
    }
  }
}, { passive: false });

function resetJoystick(e) {
  for (const touch of e.changedTouches) {
    if (touch.identifier === joyState.id) {
      joyState.active = false;
      joyState.id = null;
      joyState.dx = 0;
      joyState.dy = 0;
      ui.joystickKnob.style.transform = 'translate(0px, 0px)';
      break;
    }
  }
}

ui.joystickZone.addEventListener('touchend', resetJoystick);
ui.joystickZone.addEventListener('touchcancel', resetJoystick);

function updateJoystick(touch) {
  const rect = ui.joystickZone.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const maxR = Math.min(rect.width, rect.height) * 0.36;

  let dx;
  let dy;
  if (isForceLandscape) {
    // Konversi koordinat sentuh fisik ke koordinat lokal stage yang diputar 90° otomatis
    dx = touch.clientY - cy;
    dy = -(touch.clientX - cx);
  } else {
    dx = touch.clientX - cx;
    dy = touch.clientY - cy;
  }

  const dist = Math.hypot(dx, dy);
  if (dist > maxR) {
    dx = (dx / dist) * maxR;
    dy = (dy / dist) * maxR;
  }
  ui.joystickKnob.style.transform = `translate(${dx}px, ${dy}px)`;
  joyState.dx = dx / maxR;
  joyState.dy = dy / maxR;
}

renderer.domElement.addEventListener('touchstart', (e) => {
  if (activeVendorModal) return;
  for (const touch of e.changedTouches) {
    if (!camTouch.active && touch.identifier !== joyState.id) {
      camTouch.active = true;
      camTouch.id = touch.identifier;
      camTouch.lastX = touch.clientX;
      camTouch.lastY = touch.clientY;
      break;
    }
  }
}, { passive: true });

renderer.domElement.addEventListener('touchmove', (e) => {
  if (!camTouch.active || activeVendorModal) return;
  for (const touch of e.changedTouches) {
    if (touch.identifier === camTouch.id) {
      const rawX = touch.clientX - camTouch.lastX;
      const rawY = touch.clientY - camTouch.lastY;
      camTouch.lastX = touch.clientX;
      camTouch.lastY = touch.clientY;
      const mx = isForceLandscape ? rawY : rawX;
      const my = isForceLandscape ? -rawX : rawY;
      if (customizerOpen) {
        previewYaw += mx * 0.012;
      } else if (joined) {
        localState.cameraYaw -= mx * 0.0055;
        localState.pitch = clamp(localState.pitch + my * 0.0045, -0.18, 0.92);
      }
      break;
    }
  }
}, { passive: true });

function endCamTouch(e) {
  for (const touch of e.changedTouches) {
    if (touch.identifier === camTouch.id) {
      camTouch.active = false;
      camTouch.id = null;
      break;
    }
  }
}

renderer.domElement.addEventListener('touchend', endCamTouch);
renderer.domElement.addEventListener('touchcancel', endCamTouch);

ui.btnVehicle.addEventListener('touchstart', (e) => {
  e.preventDefault();
  toggleVehicle();
}, { passive: false });

ui.btnJump.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (!joined || customizerOpen || activeVendorModal) return;
  if (localState.isSitting) {
    standUpFromBench();
  } else if (localState.vehicleId) {
    localState.vehicleSpeed *= 0.4;
  } else if (localState.isSwimming) {
    localState.vy = 4.2;
  } else if (localState.onGround) {
    localState.vy = 7.4;
    localState.onGround = false;
    sfx.playJump();
  }
}, { passive: false });

ui.btnInteract.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (!joined || customizerOpen || localState.vehicleId) return;
  if (localState.isSitting) {
    standUpFromBench();
  } else if (!activeVendorModal) {
    handleInteract();
  }
}, { passive: false });

ui.btnFire.addEventListener('touchstart', (e) => {
  e.preventDefault();
  if (localState.vehicleId) {
    const v = vehicleData.get(localState.vehicleId);
    sfx.playHorn(v ? v.type : 'car');
  } else {
    placeLocalOrOnlineCampfire();
  }
}, { passive: false });

ui.btnCustom.addEventListener('touchstart', (e) => {
  e.preventDefault();
  toggleCustomizer();
}, { passive: false });

ui.btnBoost.addEventListener('touchstart', (e) => {
  e.preventDefault();
  mobileBoostHeld = true;
}, { passive: false });

ui.btnBoost.addEventListener('touchend', () => { mobileBoostHeld = false; });
ui.btnBoost.addEventListener('touchcancel', () => { mobileBoostHeld = false; });

// --- RESIZE & ORIENTASI LAYAR OTOMATIS ---
function handleScreenResize() {
  updateStageOrientation();
  camera.aspect = stageWidth / stageHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(stageWidth, stageHeight);
}

window.addEventListener('resize', handleScreenResize);
window.addEventListener('orientationchange', () => {
  handleScreenResize();
  setTimeout(handleScreenResize, 180);
});
document.addEventListener('fullscreenchange', () => setTimeout(handleScreenResize, 100));
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', handleScreenResize);
}

// --- INTERAKSI PEDAGANG, KENDARAAN & OBJEK TERDEKAT ---
let nearestResource = null;
let nearestVehicle = null;
let nearestVendor = null;
let nearWater = false;

function updateNearestInteraction() {
  nearestResource = null;
  nearestVehicle = null;
  nearestVendor = null;

  if (!joined || customizerOpen || activeVendorModal) {
    ui.interactPrompt.style.display = 'none';
    return;
  }

  const keyVeh = isMobileDevice ? 'NAIK' : 'V';
  const keyAct = isMobileDevice ? 'AKSI' : 'E';

  if (localState.isSitting) {
    ui.interactPrompt.textContent = `[${keyAct} / WASD] Berdiri dari Bangku Warung`;
    ui.interactPrompt.style.display = 'block';
    return;
  }

  if (localState.vehicleId) {
    ui.interactPrompt.style.display = 'none';
    return;
  }

  let minVendorDist = 6.2;
  for (const vInst of vendorInstances) {
    const d = Math.hypot(localState.x - vInst.data.x, localState.z - vInst.data.z);
    if (d < minVendorDist) {
      minVendorDist = d;
      nearestVendor = vInst;
    }
  }

  let minVehDist = 5.4;
  if (!localState.isSwimming) {
    for (const v of vehicleData.values()) {
      if (v.driverId) continue;
      const d = Math.hypot(localState.x - v.x, localState.z - v.z);
      if (d < minVehDist) {
        minVehDist = d;
        nearestVehicle = v;
      }
    }
  }

  let minResDist = 4.4;
  for (const res of resourceData.values()) {
    if (!res.active || res.type === 'rock') continue;
    const d = Math.hypot(localState.x - res.x, localState.z - res.z);
    if (d < minResDist) {
      minResDist = d;
      nearestResource = res;
    }
  }

  nearWater = getTerrainHeight(localState.x, localState.z) < WATER_LEVEL + 1.2;

  if (nearestVendor) {
    ui.interactPrompt.textContent = `[${keyAct}] Beli & Makan di ${nearestVendor.data.stallName}`;
    ui.interactPrompt.style.display = 'block';
  } else if (nearestVehicle) {
    const vLabel = nearestVehicle.type === 'car' ? 'Mobil' : 'Motor';
    ui.interactPrompt.textContent = `[${keyVeh}] Naik ${vLabel}`;
    ui.interactPrompt.style.display = 'block';
  } else if (nearestResource) {
    const label = nearestResource.type === 'tree'
      ? `[${keyAct}] Tebang Pohon (+2 Kayu, +5 Koin)`
      : `[${keyAct}] Makan Beri (+Kenyang, +3 Koin)`;
    ui.interactPrompt.textContent = label;
    ui.interactPrompt.style.display = 'block';
  } else if (nearWater) {
    ui.interactPrompt.textContent = `[${keyAct}] Minum Air (+Hidrasi)`;
    ui.interactPrompt.style.display = 'block';
  } else {
    ui.interactPrompt.style.display = 'none';
  }
}

function handleInteract() {
  if (nearestVendor) {
    openVendorModal(nearestVendor);
    return;
  }

  if (nearestResource) {
    const respawnMs = nearestResource.type === 'tree' ? 35000 : 25000;
    const respawnAt = Date.now() + respawnMs;
    nearestResource.active = false;
    nearestResource.respawnAt = respawnAt;
    const mesh = resourceMeshes.get(nearestResource.id);
    if (mesh) mesh.visible = false;

    if (nearestResource.type === 'tree') {
      localState.stats.wood += 2;
      localState.stats.coins += 5;
      sfx.playChopWood();
      showToast('+2 Kayu & +5 Koin!');
    } else if (nearestResource.type === 'bush') {
      localState.stats.hunger = Math.min(100, localState.stats.hunger + 28);
      localState.stats.health = Math.min(100, localState.stats.health + 8);
      localState.stats.coins += 3;
      sfx.playEat();
      showToast('Makan Beri (+Kenyang & +3 Koin)!');
    }

    sendBroadcast('resource_update', {
      id: nearestResource.id,
      active: false,
      respawnAt
    });
    updateHUD();
    scheduleSaveProfile();
  } else if (nearWater) {
    localState.stats.thirst = Math.min(100, localState.stats.thirst + 35);
    sfx.playDrink();
    showToast('Minum air segar (+35 Hidrasi)!');
    updateHUD();
  }
}

// --- SIKLUS OTOMATIS PAGI -> SIANG -> SORE -> MALAM (24 MENIT REALISTIS + SKY DOME HD) ---
const cTopNight = new THREE.Color(0x040917);
const cHorNight = new THREE.Color(0x111c36);
const cTopDawn = new THREE.Color(0x2d4373);
const cHorDawn = new THREE.Color(0xfb923c);
const cTopMorning = new THREE.Color(0x1d6fd6);
const cHorMorning = new THREE.Color(0xa6dcff);
const cTopNoon = new THREE.Color(0x155cc7);
const cHorNoon = new THREE.Color(0xbce6ff);
const cTopSunset = new THREE.Color(0x3b2c59);
const cHorSunset = new THREE.Color(0xf97316);

const cSunWarm = new THREE.Color(0xffcfa3);
const cSunNoon = new THREE.Color(0xfffcf0);
const cMoonCool = new THREE.Color(0x93c5fd);
const cCloudDay = new THREE.Color(0xffffff);
const cCloudWarm = new THREE.Color(0xffc99e);
const cCloudNight = new THREE.Color(0x283652);

const skyTopCur = new THREE.Color();
const skyHorCur = new THREE.Color();
const sunDirVec = new THREE.Vector3();

function updateDayNight() {
  // 24 menit = 1 siklus penuh (1 menit nyata = 1 jam di game), tersinkronisasi global via UTC
  worldTime = ((Date.now() / 1000) / DAY_DURATION_SEC + 0.31) % 1;

  const totalMinutes = Math.floor(worldTime * 24 * 60);
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');

  let phase = 'Malam';
  if (hours >= 5 && hours < 10) phase = 'Pagi';
  else if (hours >= 10 && hours < 15) phase = 'Siang';
  else if (hours >= 15 && hours < 19) phase = 'Sore';
  ui.timeBadge.textContent = `${hh}:${mm} • ${phase}`;

  const angle = worldTime * Math.PI * 2 - Math.PI / 2;
  const sunX = Math.cos(angle);
  const sunY = Math.sin(angle);
  const orbitR = 320;

  skyDome.position.set(localState.x, 0, localState.z);
  sunMesh.position.set(localState.x + sunX * orbitR, sunY * orbitR, localState.z - 80);
  moonMesh.position.set(localState.x - sunX * orbitR, -sunY * orbitR, localState.z + 80);
  sunMesh.visible = sunY > -0.14;
  moonMesh.visible = sunY < 0.14;
  starField.position.set(localState.x, 0, localState.z);

  sunDirVec.set(sunX, sunY, -0.25).normalize();
  skyUniforms.uSunDir.value.copy(sunDirVec);

  // Transisi mulus 4 fase: Subuh -> Pagi -> Siang -> Sore (Golden Hour) -> Malam
  let warmBlend = 0;
  if (worldTime >= 0.20 && worldTime < 0.26) {
    const t = smoothstep(0.20, 0.26, worldTime);
    skyTopCur.lerpColors(cTopNight, cTopDawn, t);
    skyHorCur.lerpColors(cHorNight, cHorDawn, t);
    warmBlend = t;
  } else if (worldTime >= 0.26 && worldTime < 0.34) {
    const t = smoothstep(0.26, 0.34, worldTime);
    skyTopCur.lerpColors(cTopDawn, cTopMorning, t);
    skyHorCur.lerpColors(cHorDawn, cHorMorning, t);
    warmBlend = 1 - t;
  } else if (worldTime >= 0.34 && worldTime < 0.62) {
    const t = Math.sin(((worldTime - 0.34) / 0.28) * Math.PI);
    skyTopCur.lerpColors(cTopMorning, cTopNoon, t);
    skyHorCur.lerpColors(cHorMorning, cHorNoon, t);
  } else if (worldTime >= 0.62 && worldTime < 0.74) {
    const t = smoothstep(0.62, 0.74, worldTime);
    skyTopCur.lerpColors(cTopMorning, cTopSunset, t);
    skyHorCur.lerpColors(cHorMorning, cHorSunset, t);
    warmBlend = t;
  } else if (worldTime >= 0.74 && worldTime < 0.80) {
    const t = smoothstep(0.74, 0.80, worldTime);
    skyTopCur.lerpColors(cTopSunset, cTopNight, t);
    skyHorCur.lerpColors(cHorSunset, cHorNight, t);
    warmBlend = 1 - t;
  } else {
    skyTopCur.copy(cTopNight);
    skyHorCur.copy(cHorNight);
  }

  skyUniforms.uTopColor.value.copy(skyTopCur);
  skyUniforms.uHorizonColor.value.copy(skyHorCur);
  skyUniforms.uSunGlowColor.value.lerpColors(cSunNoon, cHorSunset, warmBlend);
  skyUniforms.uSunGlowStrength.value = sunY > -0.1 ? (0.35 + warmBlend * 0.55) : 0.0;

  scene.background.copy(skyHorCur);
  scene.fog.color.copy(skyHorCur);

  const isNight = sunY < 0;
  const nightBlend = clamp((-sunY + 0.10) / 0.30, 0, 1);

  // Warna awan mengikuti pagi, siang, sore & malam
  cloudMat.color.copy(cCloudDay).lerp(cCloudWarm, warmBlend * 0.85).lerp(cCloudNight, nightBlend * 0.88);
  cloudMat.opacity = 0.88 - nightBlend * 0.35;

  if (!isNight) {
    sunLight.position.set(localState.x + sunX * 105, Math.max(14, sunY * 105), localState.z - 32);
    sunLight.color.lerpColors(cSunWarm, cSunNoon, clamp(sunY * 1.9, 0, 1));
    sunLight.intensity = 0.42 + sunY * 1.48;
    hemiLight.intensity = 0.34 + sunY * 0.50;
  } else {
    sunLight.position.set(localState.x - sunX * 105, Math.max(18, -sunY * 105), localState.z + 32);
    sunLight.color.copy(cMoonCool);
    sunLight.intensity = 0.38;
    hemiLight.intensity = 0.28;
  }
  sunLight.target.position.set(localState.x, localState.y, localState.z);

  starField.material.opacity = nightBlend * 0.92;
  for (const mat of nightGlowMaterials) {
    mat.emissiveIntensity = nightBlend * 1.45;
  }
  if (lampHaloMeshes.length > 0) {
    lampHaloMeshes[0].material.opacity = nightBlend * 0.18;
  }
  for (const hm of vehicleHeadlightMats) {
    hm.emissiveIntensity = 0.18 + nightBlend * 1.85;
  }
  for (const tm of vehicleTaillightMats) {
    tm.emissiveIntensity = 0.28 + nightBlend * 1.35;
  }
  for (const bm of vehicleBeamMats) {
    bm.opacity = nightBlend * 0.14;
  }

  if (localState.vehicleId && nightBlend > 0.2) {
    const v = vehicleData.get(localState.vehicleId);
    if (v) {
      activeHeadlight.intensity = nightBlend * 7.2;
      activeHeadlight.position.set(
        v.x - Math.sin(v.yaw) * 4.4,
        v.y + 1.4,
        v.z - Math.cos(v.yaw) * 4.4
      );
    }
  } else {
    activeHeadlight.intensity = 0;
  }
}

// --- LOOP UTAMA GAME ---
const clock = new THREE.Clock();
const targetCamPos = new THREE.Vector3();
let lastNetSend = 0;
let offlineStatTimer = 0;

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.08);
  const elapsed = clock.getElapsedTime();

  updateDayNight();

  if (waterMesh) {
    waterMesh.position.y = WATER_LEVEL + Math.sin(elapsed * 1.6) * 0.035;
    HD_TEX.waterBump.offset.x = (elapsed * 0.028) % 1;
    HD_TEX.waterBump.offset.y = (elapsed * 0.019) % 1;
  }

  // Gerakkan awan 3D pelan melintasi langit
  for (const c of cloudList) {
    c.position.x += c.userData.speed * dt;
    if (c.position.x > localState.x + 280) c.position.x = localState.x - 280;
    if (c.position.x < localState.x - 280) c.position.x = localState.x + 280;
    if (c.position.z > localState.z + 280) c.position.z = localState.z - 280;
    if (c.position.z < localState.z - 280) c.position.z = localState.z + 280;
  }

  // Animasi NPC Pedagang (melambaikan tangan kanan ke depan atas dengan sudut anatomi benar!)
  vendorInstances.forEach((vInst, idx) => {
    const parts = vInst.npcMesh.userData.parts;
    if (!parts) return;
    const dist = Math.hypot(localState.x - vInst.data.x, localState.z - vInst.data.z);
    const s = Math.min(1, dt * 8);
    if (dist < 11) {
      parts.rightArmPivot.rotation.x += (2.45 - parts.rightArmPivot.rotation.x) * s;
      parts.rightArmPivot.rotation.z = 0.35 + Math.sin(elapsed * 7 + idx) * 0.32;
      parts.rightElbowPivot.rotation.x += (0.55 - parts.rightElbowPivot.rotation.x) * s;
      parts.headPivot.rotation.y = Math.sin(elapsed * 2 + idx) * 0.16;
    } else {
      parts.rightArmPivot.rotation.x *= 1 - s;
      parts.rightArmPivot.rotation.z *= 1 - s;
      parts.rightElbowPivot.rotation.x *= 1 - s;
      parts.headPivot.rotation.y = Math.sin(elapsed * 1.1 + idx) * 0.2;
    }
  });

  // Loop dunia per 1 detik: respawn pohon/beri, padamkan api unggun, & update statistik survival
  offlineStatTimer += dt;
  if (offlineStatTimer >= 1.0) {
    offlineStatTimer = 0;
    const nowMs = Date.now();

    for (const res of resourceData.values()) {
      if (!res.active && res.respawnAt && nowMs >= res.respawnAt) {
        res.active = true;
        res.respawnAt = 0;
        const m = resourceMeshes.get(res.id);
        if (m) m.visible = true;
      }
    }

    for (const [cfId, cf] of Array.from(campfireData.entries())) {
      if (nowMs >= cf.expiresAt) {
        const mesh = campfireMeshes.get(cfId);
        if (mesh) {
          scene.remove(mesh);
          disposeObject(mesh);
          campfireMeshes.delete(cfId);
        }
        campfireData.delete(cfId);
      }
    }

    if (joined) {
      localState.stats.hunger = Math.max(0, Number((localState.stats.hunger - 0.22).toFixed(2)));
      localState.stats.thirst = Math.max(0, Number((localState.stats.thirst - 0.30).toFixed(2)));

      let nearFire = false;
      for (const cf of campfireData.values()) {
        if (Math.hypot(localState.x - cf.x, localState.z - cf.z) <= 6.5) {
          nearFire = true;
          break;
        }
      }
      if (nearFire && localState.stats.hunger > 15 && localState.stats.thirst > 15) {
        localState.stats.health = Math.min(100, Number((localState.stats.health + 2.5).toFixed(2)));
      }
      if (localState.stats.hunger <= 0 || localState.stats.thirst <= 0) {
        localState.stats.health = Math.max(0, Number((localState.stats.health - 1.8).toFixed(2)));
      }

      if (localState.stats.health <= 0) {
        handleLocalRespawn();
      } else {
        updateHUD();
      }
    }
  }

  for (const cf of campfireMeshes.values()) {
    const flicker = 0.85 + Math.sin(elapsed * 16 + cf.position.x) * 0.15;
    cf.userData.flame.scale.set(1, flicker, 1);
    cf.userData.light.intensity = 4.0 * flicker;
  }

  let isMoving = false;
  let speedMult = 1;

  if (joined && !customizerOpen && !activeVendorModal && !isTyping()) {
    if (localState.isSitting) {
      if (localState.isEating && performance.now() >= localState.eatingUntil) {
        localState.isEating = false;
        showToast(`Selesai menyantap ${localState.eatingLabel}!`, '#4ade80');
      }

      // Grace period 450ms setelah duduk agar tidak langsung berdiri tanpa sengaja
      const canLeave = performance.now() - localState.sitStartedAt > 450;
      const wantsLeave =
        canLeave && (
          keys['KeyW'] || keys['KeyS'] || keys['KeyA'] || keys['KeyD'] || keys['Space'] ||
          (joyState.active && Math.hypot(joyState.dx, joyState.dy) > 0.35)
        );

      if (wantsLeave) {
        standUpFromBench();
      } else {
        localState.mesh.visible = true;
        localState.mesh.position.set(localState.x, localState.y, localState.z);
        localState.mesh.rotation.y = localState.charYaw;
        localState.mesh.rotation.z = 0;
        animateCharacter(localState.mesh, { isSitting: true, isEating: localState.isEating }, dt);
        if (localState.isEating) {
          const eatTick = Math.floor((localState.mesh.userData.eatCycle || 0) / (Math.PI * 1.4));
          if (eatTick !== sfx.lastEatPhase) {
            sfx.lastEatPhase = eatTick;
            sfx.playEat();
          }
        }

        ui.statusBadge.textContent = localState.isEating
          ? `Sedang Makan: ${localState.eatingLabel}`
          : 'Duduk Santai di Warung';
        ui.statusBadge.style.color = '#fde047';
        ui.statusBadge.style.display = 'block';

        const now = performance.now();
        if (onlineConnected && now - lastNetSend >= 140) {
          lastNetSend = now;
          sendBroadcast('player_move', {
            id: sessionId,
            x: Number(localState.x.toFixed(2)),
            y: Number(localState.y.toFixed(2)),
            z: Number(localState.z.toFixed(2)),
            yaw: Number(localState.charYaw.toFixed(3)),
            isMoving: false,
            isSwimming: false,
            isSitting: true,
            isEating: localState.isEating,
            isJumping: false,
            vehicleId: null
          });
        }
      }
    } else if (localState.vehicleId) {
      // --- FISIKA MENGEMUDI MOBIL & MOTOR ---
      localState.isSwimming = false;
      const v = vehicleData.get(localState.vehicleId);
      const vMesh = vehicleMeshes.get(localState.vehicleId);

      if (v && vMesh) {
        let throttle = 0;
        let steer = 0;
        if (keys['KeyW']) throttle += 1;
        if (keys['KeyS']) throttle -= 1;
        if (keys['KeyA']) steer += 1;
        if (keys['KeyD']) steer -= 1;

        if (joyState.active) {
          throttle -= joyState.dy;
          steer -= joyState.dx;
        }

        const isCar = v.type === 'car';
        const boosting = (keys['ShiftLeft'] || mobileBoostHeld) && localState.stamina > 5 && throttle > 0.2;
        if (boosting) localState.stamina = Math.max(0, localState.stamina - 18 * dt);
        else localState.stamina = Math.min(100, localState.stamina + 14 * dt);

        const maxFwd = (isCar ? 22 : 27) * (boosting ? 1.32 : 1.0);
        const maxRev = isCar ? -9 : -6;
        const accel = (isCar ? 18 : 24) * (boosting ? 1.35 : 1.0);

        if (Math.abs(throttle) > 0.08) {
          localState.vehicleSpeed += throttle * accel * dt;
        } else {
          localState.vehicleSpeed *= Math.max(0, 1 - 2.6 * dt);
          if (Math.abs(localState.vehicleSpeed) < 0.08) localState.vehicleSpeed = 0;
        }

        if (keys['Space']) {
          localState.vehicleSpeed *= Math.max(0, 1 - 8 * dt);
        }

        localState.vehicleSpeed = clamp(localState.vehicleSpeed, maxRev, maxFwd);

        const speedRatio = clamp(Math.abs(localState.vehicleSpeed) / 7, 0, 1);
        const dirSign = localState.vehicleSpeed >= 0 ? 1 : -1;
        const turnRate = isCar ? 2.1 : 2.9;
        v.yaw += steer * turnRate * speedRatio * dirSign * dt;

        const nextX = clamp(v.x - Math.sin(v.yaw) * localState.vehicleSpeed * dt, -HALF_WORLD, HALF_WORLD);
        const nextZ = clamp(v.z - Math.cos(v.yaw) * localState.vehicleSpeed * dt, -HALF_WORLD, HALF_WORLD);
        const nextGround = getTerrainHeight(nextX, nextZ);

        if (nextGround > WATER_LEVEL + 0.15) {
          const safe = resolveSolidCollisions(nextX, nextZ, isCar ? 1.7 : 0.9);
          v.x = safe.x;
          v.z = safe.z;
          v.y = getTerrainHeight(v.x, v.z);
        } else {
          localState.vehicleSpeed *= -0.25;
        }

        if (vMesh.userData.aiRider) vMesh.userData.aiRider.visible = false;
        localState.steerSmooth += (clamp(steer, -1, 1) - localState.steerSmooth) * Math.min(1, dt * 10);
        const targetLean = isCar ? 0 : localState.steerSmooth * 0.22 * speedRatio;
        vMesh.position.set(v.x, v.y, v.z);
        vMesh.rotation.y = v.yaw;
        vMesh.rotation.z = lerpAngle(vMesh.rotation.z, targetLean, Math.min(1, dt * 8));

        // Putar setir mobil / stang motor sesuai kemudi
        if (isCar && vMesh.userData.steerWheel) {
          vMesh.userData.steerWheel.rotation.z = localState.steerSmooth * 0.58;
        } else if (!isCar && vMesh.userData.steerPivot) {
          vMesh.userData.steerPivot.rotation.y = localState.steerSmooth * 0.22;
        }

        const wheelSpin = localState.vehicleSpeed * dt * 2.2;
        vMesh.userData.wheels.forEach((w) => {
          w.rotation.x -= wheelSpin;
        });

        sfx.updateEngine(Math.abs(localState.vehicleSpeed), boosting);

        localState.x = v.x;
        localState.y = v.y;
        localState.z = v.z;
        localState.charYaw = v.yaw;
        if (Math.abs(localState.vehicleSpeed) > 1.2 && !isDraggingMouse && !camTouch.active) {
          localState.cameraYaw = lerpAngle(localState.cameraYaw, v.yaw, Math.min(1, dt * 3.8));
        }

        localState.mesh.visible = true;
        const cosY = Math.cos(v.yaw);
        const sinY = Math.sin(v.yaw);
        if (isCar) {
          // Dudukkan karakter nyata di kursi pengemudi mobil (x=+0.42, z=+0.22 lokal mobil) memegang setir!
          const seatX = v.x + 0.42 * cosY + 0.22 * sinY;
          const seatZ = v.z - 0.42 * sinY + 0.22 * cosY;
          localState.mesh.position.set(seatX, v.y, seatZ);
          localState.mesh.rotation.y = v.yaw;
          localState.mesh.rotation.z = 0;
          animateCharacter(localState.mesh, { isRiding: true, vehicleType: 'car', steerInput: localState.steerSmooth }, dt);
        } else {
          // Dudukkan karakter tepat di JOK MOTOR (z = +0.18 lokal motor) dengan IK tangan mengunci di grip stang!
          const seatX = v.x + sinY * 0.18;
          const seatZ = v.z + cosY * 0.18;
          localState.mesh.position.set(seatX, v.y, seatZ);
          localState.mesh.rotation.y = v.yaw;
          localState.mesh.rotation.z = vMesh.rotation.z;
          animateCharacter(localState.mesh, { isRiding: true, vehicleType: 'motorcycle', steerInput: localState.steerSmooth }, dt);
        }

        const kmh = Math.round(Math.abs(localState.vehicleSpeed) * 3.6);
        ui.statusBadge.textContent = `${isCar ? 'Mobil' : 'Motor'} • ${kmh} km/j`;
        ui.statusBadge.style.color = '#38bdf8';
        ui.statusBadge.style.display = 'block';
        ui.staminaBar.style.width = `${localState.stamina}%`;
        ui.staminaText.textContent = Math.round(localState.stamina);

        const now = performance.now();
        if (onlineConnected && now - lastNetSend >= 65) {
          lastNetSend = now;
          sendBroadcast('vehicle_update', {
            id: v.id,
            driverId: sessionId,
            x: Number(v.x.toFixed(2)),
            y: Number(v.y.toFixed(2)),
            z: Number(v.z.toFixed(2)),
            yaw: Number(v.yaw.toFixed(3))
          });
          sendBroadcast('player_move', {
            id: sessionId,
            x: Number(localState.x.toFixed(2)),
            y: Number(localState.y.toFixed(2)),
            z: Number(localState.z.toFixed(2)),
            yaw: Number(v.yaw.toFixed(3)),
            isMoving: Math.abs(localState.vehicleSpeed) > 0.5,
            isSwimming: false,
            isSitting: false,
            isEating: false,
            isJumping: false,
            vehicleId: v.id
          });
        }
      }
    } else {
      // --- GERAKAN BERJALAN KAKI & BERENANG DI AIR ---
      localState.mesh.visible = true;
      localState.mesh.rotation.z = 0;

      let moveForward = 0;
      let moveRight = 0;
      if (keys['KeyW']) moveForward += 1;
      if (keys['KeyS']) moveForward -= 1;
      if (keys['KeyA']) moveRight -= 1;
      if (keys['KeyD']) moveRight += 1;

      if (joyState.active) {
        moveForward -= joyState.dy;
        moveRight += joyState.dx;
      }

      const len = Math.hypot(moveForward, moveRight);
      const currentGroundY = getTerrainHeight(localState.x, localState.z);
      const wasOnGround = localState.onGround;
      localState.isSwimming = (WATER_LEVEL - currentGroundY) > SWIM_DEPTH_THRESHOLD;

      const joySprint = joyState.active && len > 0.88;
      const wantsSprint = (keys['ShiftLeft'] || mobileBoostHeld || joySprint) && len > 0.15 && localState.stamina > 5;

      if (wantsSprint) {
        localState.stamina = Math.max(0, localState.stamina - (localState.isSwimming ? 16 : 22) * dt);
        speedMult = localState.isSwimming ? 1.52 : 1.68;
      } else {
        localState.stamina = Math.min(100, localState.stamina + 14 * dt);
      }

      if (len > 0.1) {
        isMoving = true;
        const scaleMove = Math.min(1, len);
        moveForward = (moveForward / len) * scaleMove;
        moveRight = (moveRight / len) * scaleMove;

        const baseSpeed = localState.isSwimming ? 4.4 : 6.6;
        const speed = baseSpeed * speedMult * dt;

        const forwardX = -Math.sin(localState.cameraYaw);
        const forwardZ = -Math.cos(localState.cameraYaw);
        const rightX = Math.cos(localState.cameraYaw);
        const rightZ = -Math.sin(localState.cameraYaw);

        const moveX = forwardX * moveForward + rightX * moveRight;
        const moveZ = forwardZ * moveForward + rightZ * moveRight;

        // Putar tubuh karakter secara halus menghadap arah melangkah / berenang (tidak moonwalk!)
        const targetCharYaw = Math.atan2(-moveX, -moveZ);
        localState.charYaw = lerpAngle(localState.charYaw, targetCharYaw, Math.min(1, dt * 12));

        const candX = clamp(localState.x + moveX * speed, -HALF_WORLD, HALF_WORLD);
        const candZ = clamp(localState.z + moveZ * speed, -HALF_WORLD, HALF_WORLD);
        const safe = resolveSolidCollisions(candX, candZ, 0.55);
        localState.x = safe.x;
        localState.z = safe.z;
      }

      const groundY = getTerrainHeight(localState.x, localState.z);
      const newWaterDepth = WATER_LEVEL - groundY;
      localState.isSwimming = newWaterDepth > SWIM_DEPTH_THRESHOLD;

      if (localState.isSwimming) {
        // Fisika mengapung tepat di WATER_LEVEL (ketinggian tubuh diatur proporsional di animateCharacter)
        if (keys['Space'] && localState.y <= WATER_LEVEL + 0.18) {
          localState.vy = 4.0;
        }
        const bobTarget = WATER_LEVEL + Math.sin(elapsed * 3.0) * 0.055;
        const buoyancyForce = (bobTarget - localState.y) * 16;
        localState.vy += buoyancyForce * dt;
        localState.vy *= Math.max(0, 1 - 6.0 * dt);
        localState.y += localState.vy * dt;
        if (localState.y < groundY) {
          localState.y = groundY;
          localState.vy = 0;
        }
        localState.onGround = false;

        ui.statusBadge.textContent = isMoving ? 'Sedang Berenang' : 'Mengapung di Air';
        ui.statusBadge.style.color = '#7dd3fc';
        ui.statusBadge.style.display = 'block';
      } else {
        let jumpedThisFrame = false;
        if (keys['Space'] && localState.onGround) {
          localState.vy = 7.4;
          localState.onGround = false;
          jumpedThisFrame = true;
          sfx.playJump();
        }

        if (!jumpedThisFrame && wasOnGround && localState.vy <= 0 && localState.y - groundY > 0 && localState.y - groundY < 0.48) {
          // Tempel halus saat berjalan menuruni lereng bukit agar tidak tersendat/berkedip
          localState.y = groundY;
          localState.vy = 0;
          localState.onGround = true;
        } else {
          localState.vy -= 19.6 * dt;
          localState.y += localState.vy * dt;

          if (localState.y <= groundY) {
            localState.y = groundY;
            localState.vy = 0;
            localState.onGround = true;
          }
        }
        ui.statusBadge.style.display = 'none';
      }

      const isJumping = !localState.isSwimming && !localState.onGround && (localState.y - groundY > 0.22);

      localState.mesh.position.set(localState.x, localState.y, localState.z);
      localState.mesh.rotation.y = localState.charYaw;

      const now = performance.now();
      const sendInterval = isMoving || isJumping || localState.isSwimming ? 65 : 350;
      if (onlineConnected && now - lastNetSend >= sendInterval) {
        lastNetSend = now;
        sendBroadcast('player_move', {
          id: sessionId,
          x: Number(localState.x.toFixed(2)),
          y: Number(localState.y.toFixed(2)),
          z: Number(localState.z.toFixed(2)),
          yaw: Number(localState.charYaw.toFixed(3)),
          isMoving,
          isSwimming: localState.isSwimming,
          isSitting: false,
          isEating: false,
          isJumping,
          vehicleId: null
        });
      }

      ui.staminaBar.style.width = `${localState.stamina}%`;
      ui.staminaText.textContent = Math.round(localState.stamina);
      animateCharacter(localState.mesh, { isMoving, speedMult, isSwimming: localState.isSwimming, isJumping }, dt);

      // Efek suara langkah kaki, mendarat, ceburan air & kayuhan renang
      if (localState.isSwimming && !sfx.wasSwimming) {
        sfx.playSplash(true);
      }
      if (!localState.isSwimming && localState.onGround && !sfx.wasOnGround && !wasOnGround) {
        sfx.playLand();
      }
      sfx.wasSwimming = localState.isSwimming;
      sfx.wasOnGround = localState.onGround;

      if (localState.isSwimming && isMoving) {
        const swimStep = Math.floor((localState.mesh.userData.swimCycle || 0) / Math.PI);
        if (swimStep !== sfx.lastSwimPhase) {
          sfx.lastSwimPhase = swimStep;
          sfx.playSplash(false);
        }
      } else if (!localState.isSwimming && localState.onGround && isMoving) {
        const stepNum = Math.floor((localState.mesh.userData.walkCycle || 0) / Math.PI);
        if (stepNum !== sfx.lastStepPhase) {
          sfx.lastStepPhase = stepNum;
          const onRoad = getDistanceToRoad(localState.x, localState.z) < 6.2;
          sfx.playFootstep(onRoad, speedMult > 1.2);
        }
      }
    }
  } else {
    if (!joined || customizerOpen) ui.statusBadge.style.display = 'none';
    if (customizerOpen) {
      localState.mesh.visible = true;
      localState.mesh.rotation.y = previewYaw;
      localState.mesh.rotation.z = 0;
      animateCharacter(localState.mesh, { isMoving: false, isSwimming: false, isSitting: false }, dt);
    } else {
      animateCharacter(localState.mesh, { isSwimming: localState.isSwimming, isSitting: localState.isSitting, isEating: localState.isEating }, dt);
    }
  }

  // Simulasi Lalu Lintas Otomatis untuk SEMUA Mobil & Motor + Interpolasi Kendaraan Pemain Lain
  const interp = Math.min(1, dt * 12);
  const nowPerf = performance.now();
  const loops = window.__TRAFFIC_LOOPS;

  for (const [vid, v] of vehicleData.entries()) {
    if (vid === localState.vehicleId) continue;
    const mesh = vehicleMeshes.get(vid);
    if (!mesh) continue;

    if (v.driverId) {
      // Sedang dikendarai pemain lain via Supabase -> interpolasi halus
      if (mesh.userData.aiRider) mesh.userData.aiRider.visible = false;
      const prevX = v.x;
      const prevZ = v.z;
      v.x += (v.targetX - v.x) * interp;
      v.y += (v.targetY - v.y) * interp;
      v.z += (v.targetZ - v.z) * interp;
      v.yaw = lerpAngle(v.yaw, v.targetYaw, interp);
      mesh.position.set(v.x, v.y, v.z);
      mesh.rotation.y = v.yaw;
      mesh.rotation.z *= Math.max(0, 1 - dt * 8);
      const moved = Math.hypot(v.x - prevX, v.z - prevZ);
      if (moved > 0.002) {
        mesh.userData.wheels.forEach((w) => { w.rotation.x -= moved * 2.2; });
      }
      continue;
    }

    // Jika baru saja diparkir pemain, tunggu hingga 18 detik & pemain menjauh > 18m baru lanjut jalan lagi
    const distToPlayer = Math.hypot(localState.x - v.x, localState.z - v.z);
    if (v.aiPausedUntil && (nowPerf < v.aiPausedUntil || distToPlayer < 18)) {
      if (mesh.userData.aiRider) mesh.userData.aiRider.visible = false;
      mesh.rotation.z *= Math.max(0, 1 - dt * 8);
      continue;
    }
    if (v.aiPausedUntil) {
      v.aiPausedUntil = 0;
      // Cari titik jalur terdekat agar kembali ke jalan dengan mulus
      if (loops && loops[v.loopKey]) {
        const pts = loops[v.loopKey];
        let bestIdx = 0;
        let bestD = Infinity;
        pts.forEach(([px, pz], idx) => {
          const d = Math.hypot(v.x - px, v.z - pz);
          if (d < bestD) { bestD = d; bestIdx = idx; }
        });
        v.wpIndex = bestIdx;
      }
    }

    // Jalankan mobil & motor otomatis menyusuri jaringan jalan kota
    if (loops && loops[v.loopKey]) {
      const pts = loops[v.loopKey];
      const targetPt = pts[v.wpIndex % pts.length];
      const dx = targetPt[0] - v.x;
      const dz = targetPt[1] - v.z;
      const distWp = Math.hypot(dx, dz);

      if (distWp < 4.8) {
        v.wpIndex = (v.wpIndex + 1) % pts.length;
      }

      const desiredYaw = Math.atan2(-dx, -dz);
      const prevYaw = v.yaw;
      v.yaw = lerpAngle(v.yaw, desiredYaw, Math.min(1, dt * 4.2));
      let yawDelta = v.yaw - prevYaw;
      if (yawDelta > Math.PI) yawDelta -= Math.PI * 2;
      if (yawDelta < -Math.PI) yawDelta += Math.PI * 2;

      const fwdX = -Math.sin(v.yaw);
      const fwdZ = -Math.cos(v.yaw);

      // Cek hambatan di depan (kendaraan lain & pemain) agar mengerem sopan
      let targetSpeed = v.cruiseSpeed || (v.type === 'car' ? 10.5 : 13.2);

      // Kurangi kecepatan saat berbelok di tikungan
      if (distWp < 12) targetSpeed *= 0.72;

      // Berhenti halus jika pemain lokal berdiri di depan atau sangat dekat (memudahkan tombol NAIK!)
      if (!localState.vehicleId && !localState.isSitting && distToPlayer < 10.5) {
        const toPX = localState.x - v.x;
        const toPZ = localState.z - v.z;
        const ahead = toPX * fwdX + toPZ * fwdZ;
        const side = Math.abs(toPX * (-fwdZ) + toPZ * fwdX);
        if (ahead > 0 && ahead < 8.5 && side < 3.4) {
          targetSpeed = 0;
        } else if (distToPlayer < 5.5) {
          targetSpeed = Math.min(targetSpeed, 1.8);
        }
      }

      // Jaga jarak aman terhadap kendaraan lain di depan
      for (const [otherId, ov] of vehicleData.entries()) {
        if (otherId === vid) continue;
        const toOX = ov.x - v.x;
        const toOZ = ov.z - v.z;
        const dOther = Math.hypot(toOX, toOZ);
        if (dOther < 13.0) {
          const ahead = toOX * fwdX + toOZ * fwdZ;
          const side = Math.abs(toOX * (-fwdZ) + toOZ * fwdX);
          if (ahead > 0.5 && ahead < 11.5 && side < 3.2) {
            targetSpeed = ahead < 6.5 ? 0 : Math.min(targetSpeed, 3.2);
          }
        }
      }

      const accelRate = targetSpeed < (v.aiSpeed || 0) ? 14 : 6.5;
      v.aiSpeed = (v.aiSpeed || 0) + (targetSpeed - (v.aiSpeed || 0)) * Math.min(1, dt * accelRate);
      if (v.aiSpeed < 0.05) v.aiSpeed = 0;

      const stepX = clamp(v.x + fwdX * v.aiSpeed * dt, -HALF_WORLD, HALF_WORLD);
      const stepZ = clamp(v.z + fwdZ * v.aiSpeed * dt, -HALF_WORLD, HALF_WORLD);
      const safePos = resolveSolidCollisions(stepX, stepZ, v.type === 'car' ? 1.55 : 0.85);
      v.x = safePos.x;
      v.z = safePos.z;
      v.y = getTerrainHeight(v.x, v.z);
      v.targetX = v.x;
      v.targetY = v.y;
      v.targetZ = v.z;
      v.targetYaw = v.yaw;

      mesh.position.set(v.x, v.y, v.z);
      mesh.rotation.y = v.yaw;
      if (v.type === 'motorcycle') {
        const lean = clamp(yawDelta * 9.0, -0.24, 0.24);
        mesh.rotation.z = lerpAngle(mesh.rotation.z, lean, Math.min(1, dt * 8));
        if (mesh.userData.steerPivot) {
          mesh.userData.steerPivot.rotation.y = lerpAngle(mesh.userData.steerPivot.rotation.y, lean * 0.7, Math.min(1, dt * 8));
        }
      } else {
        mesh.rotation.z = 0;
        if (mesh.userData.steerWheel) {
          mesh.userData.steerWheel.rotation.z = lerpAngle(mesh.userData.steerWheel.rotation.z, clamp(yawDelta * 14, -0.5, 0.5), Math.min(1, dt * 8));
        }
      }
      if (mesh.userData.aiRider) mesh.userData.aiRider.visible = true;

      const spin = v.aiSpeed * dt * 2.2;
      mesh.userData.wheels.forEach((w) => { w.rotation.x -= spin; });
    }
  }

  // Interpolasi pemain lain (posisi jok motor, renang, duduk, makan, lompat)
  for (const rp of remotePlayers.values()) {
    const v = rp.vehicleId ? vehicleData.get(rp.vehicleId) : null;
    if (v && v.type === 'car') {
      rp.mesh.visible = true;
      const cY = Math.cos(v.yaw);
      const sY = Math.sin(v.yaw);
      rp.mesh.position.set(v.x + 0.42 * cY + 0.22 * sY, v.y, v.z - 0.42 * sY + 0.22 * cY);
      rp.mesh.rotation.y = v.yaw;
      rp.mesh.rotation.z = 0;
      animateCharacter(rp.mesh, { isRiding: true, vehicleType: 'car', steerInput: 0 }, dt);
    } else if (v && v.type === 'motorcycle') {
      rp.mesh.visible = true;
      const seatX = v.x + Math.sin(v.yaw) * 0.18;
      const seatZ = v.z + Math.cos(v.yaw) * 0.18;
      rp.mesh.position.set(seatX, v.y, seatZ);
      rp.mesh.rotation.y = v.yaw;
      rp.mesh.rotation.z = 0;
      animateCharacter(rp.mesh, { isRiding: true, vehicleType: 'motorcycle', steerInput: 0 }, dt);
    } else {
      rp.mesh.visible = true;
      rp.mesh.position.x += (rp.targetX - rp.mesh.position.x) * interp;
      rp.mesh.position.y += (rp.targetY - rp.mesh.position.y) * interp;
      rp.mesh.position.z += (rp.targetZ - rp.mesh.position.z) * interp;
      rp.mesh.rotation.y = lerpAngle(rp.mesh.rotation.y, rp.targetYaw, interp);
      rp.mesh.rotation.z = 0;
      animateCharacter(rp.mesh, {
        isMoving: rp.isMoving,
        speedMult: 1,
        isRiding: false,
        isSwimming: rp.isSwimming,
        isSitting: rp.isSitting,
        isEating: rp.isEating,
        isJumping: rp.isJumping
      }, dt);
    }
  }

  // Kamera
  if (customizerOpen) {
    // Kamera menghadap wajah karakter dengan ruang nyaman di samping panel kustomisasi
    const camDist = 3.5;
    const camX = localState.x;
    const camZ = localState.z - camDist;
    const lookY = localState.y + 1.12 * (localState.mesh?.userData?.height || 1.0);
    camera.position.set(camX, lookY + 0.35, camZ);
    camera.lookAt(localState.x, lookY, localState.z);
  } else if (localState.isSitting) {
    const camYaw = localState.cameraYaw;
    const camX = localState.x + Math.sin(camYaw) * 3.8;
    const camZ = localState.z + Math.cos(camYaw) * 3.8;
    targetCamPos.set(camX, localState.y + 2.05, camZ);
    camera.position.lerp(targetCamPos, Math.min(1, dt * 8));
    camera.lookAt(localState.x, localState.y + 1.08, localState.z);
  } else {
    const inVeh = Boolean(localState.vehicleId);
    const camDist = inVeh ? 9.5 : 6.4;
    const camYaw = localState.cameraYaw;
    const horizDist = camDist * Math.cos(localState.pitch);
    const camX = localState.x + Math.sin(camYaw) * horizDist;
    const camZ = localState.z + Math.cos(camYaw) * horizDist;
    const focusY = localState.isSwimming
      ? WATER_LEVEL + 0.45
      : localState.y + (inVeh ? 1.35 : 1.42 * (localState.mesh?.userData?.height || 1.0));
    let camY = focusY + 0.45 + camDist * Math.sin(localState.pitch);

    const floorUnderCam = Math.max(getTerrainHeight(camX, camZ), WATER_LEVEL) + 0.7;
    if (camY < floorUnderCam) camY = floorUnderCam;

    targetCamPos.set(camX, camY, camZ);
    camera.position.lerp(targetCamPos, Math.min(1, dt * 12));
    camera.lookAt(localState.x, focusY, localState.z);
  }

  // Update suara alam (kicauan burung siang / jangkrik malam + desis api unggun)
  let minFireDist = 999;
  for (const cf of campfireData.values()) {
    const df = Math.hypot(localState.x - cf.x, localState.z - cf.z);
    if (df < minFireDist) minFireDist = df;
  }
  const isNightAudio = worldTime < 0.22 || worldTime > 0.77;
  if (joined) {
    sfx.updateAmbient(dt, isNightAudio, minFireDist);
  }

  updateNearestInteraction();
  renderer.render(scene, camera);
}

animate();
