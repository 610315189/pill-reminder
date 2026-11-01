/**
 * audio.js —— 闹铃声音（Web Audio / <audio> 双通道）
 *
 * 为什么不用现成的 mp3：
 *   1. 不想让「提醒铃声」依赖网络（断网、白屏都能响）；
 *   2. 10 秒铃声用 JS 合成即可，零资源体积；
 *   3. <audio> 播放比 Web Audio 更容易在后台 / 锁屏后继续存活，
 *      所以主通道用 <audio>，Web Audio 作为兜底。
 */

const SAMPLE_RATE = 22050;

const SOUND_KINDS = ['classic', 'siren', 'bell'];

function clamp(v, min = -1, max = 1) {
  return Math.min(max, Math.max(min, v));
}

function writeString(view, offset, text) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function encodeWav(samples, sampleRate = SAMPLE_RATE) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  writeString(view, 0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(view, 8, 'WAVE');
  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeString(view, 36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(offset, Math.round(clamp(samples[i]) * 0x7fff), true);
    offset += 2;
  }
  return new Blob([view], { type: 'audio/wav' });
}

/** 带 5ms 淡入淡出，避免爆音 */
function envelope(t, start, duration, attack = 0.005, release = 0.03) {
  if (t < start || t > start + duration) return 0;
  const local = t - start;
  const fadeIn = Math.min(1, local / attack);
  const fadeOut = Math.min(1, (duration - local) / release);
  return clamp(fadeIn * fadeOut, 0, 1);
}

function tone(freq, t, start, duration, amp = 0.6, harmonics = [0.35, 0.12]) {
  const env = envelope(t, start, duration);
  if (!env) return 0;
  const phase = 2 * Math.PI * freq * (t - start);
  let value = Math.sin(phase);
  let weight = 1;
  for (let i = 0; i < harmonics.length; i++) {
    weight += harmonics[i];
    value += harmonics[i] * Math.sin(phase * (i + 2));
  }
  return (value / weight) * amp * env;
}

/* ------------------------------------------------------------------ */
/* 三种音色：每个函数返回「一个循环」的采样数组                         */
/* ------------------------------------------------------------------ */

function makeClassic() {
  // 叮—咚，循环 1.2 秒
  const cycle = 1.2;
  const total = Math.round(cycle * SAMPLE_RATE);
  const samples = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = (i / SAMPLE_RATE) % cycle;
    samples[i] =
      tone(880, t, 0, 0.3, 0.7) +
      tone(1318.5, t, 0.34, 0.3, 0.55) +
      tone(880, t, 0.7, 0.18, 0.25);
  }
  return samples;
}

function makeSiren() {
  // 救护车式扫频，循环 1.5 秒
  const cycle = 1.5;
  const total = Math.round(cycle * SAMPLE_RATE);
  const samples = new Float32Array(total);
  let phase = 0;
  for (let i = 0; i < total; i++) {
    const t = i / SAMPLE_RATE;
    const sweep = 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / cycle); // 0 -> 1 -> 0
    const freq = 640 + sweep * 720;
    phase += (2 * Math.PI * freq) / SAMPLE_RATE;
    const tremolo = 0.65 + 0.35 * Math.sin(2 * Math.PI * 7 * t);
    samples[i] = Math.sin(phase) * 0.42 * tremolo;
  }
  return samples;
}

function makeBell() {
  // 金属铃，循环 2 秒
  const cycle = 2;
  const total = Math.round(cycle * SAMPLE_RATE);
  const samples = new Float32Array(total);
  const partials = [
    [1046.5, 1.0, 4.2],
    [2093, 0.5, 6.0],
    [3136, 0.22, 8.0],
    [523.25, 0.3, 3.2],
  ];
  for (let i = 0; i < total; i++) {
    const t = i / SAMPLE_RATE;
    let v = 0;
    for (const [freq, amp, decay] of partials) {
      // 两下敲击：0s 与 0.65s
      for (const strike of [0, 0.65]) {
        const dt = t - strike;
        if (dt >= 0 && dt < 1.2) {
          v += Math.sin(2 * Math.PI * freq * dt) * amp * Math.exp(-decay * dt) * 0.55;
        }
      }
    }
    samples[i] = clamp(v, -1, 1);
  }
  return samples;
}

const BUILDERS = {
  classic: makeClassic,
  siren: makeSiren,
  bell: makeBell,
};

function makeSilence(seconds = 1) {
  const total = Math.round(seconds * SAMPLE_RATE);
  const samples = new Float32Array(total);
  // 不是完全 0：部分浏览器会把纯静音轨道判为空轨道而停掉
  for (let i = 0; i < total; i++) samples[i] = Math.sin((2 * Math.PI * 60 * i) / SAMPLE_RATE) * 0.0008;
  return samples;
}

/* ------------------------------------------------------------------ */

export class AlarmSound {
  constructor(options = {}) {
    this.kind = SOUND_KINDS.includes(options.kind) ? options.kind : 'classic';
    this.ctx = null;
    this.urls = new Map();
    this.element = null;
    this.elementKind = '';
    this.stopTimer = null;
    this.fallbackNodes = [];
    this.playing = false;
    this.endsAt = 0;
    this.unlocked = false;
    this.keepAliveEl = null;
    this.keepAliveWanted = options.keepAlive !== false;
    this.useElement = true;
  }

  static get kinds() {
    return [...SOUND_KINDS];
  }

  setKind(kind) {
    if (SOUND_KINDS.includes(kind)) this.kind = kind;
  }

  /** 必须在一次真实的用户手势里调用（点击 / 触摸） */
  async unlock() {
    if (this.unlocked) return true;
    let audioElementPlayed = false;
    let ctxRunning = false;
    try {
      // 1) Web Audio 解锁
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx && !this.ctx) this.ctx = new Ctx();
      if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume();
      ctxRunning = !!this.ctx && this.ctx.state === 'running';
      if (this.ctx) {
        const buffer = this.ctx.createBuffer(1, 1, 22050);
        const src = this.ctx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.ctx.destination);
        src.start(0);
      }
      // 2) <audio> 解锁（iOS 需要同一元素先在手势中 play 过）
      const el = this.ensureElement(this.kind);
      el.volume = 0.0001;
      el.muted = true;
      try {
        await el.play();
        audioElementPlayed = true;
      } catch {
        audioElementPlayed = false;
      }
      el.pause();
      el.currentTime = 0;
      el.muted = false;
      el.volume = 1;
      this.unlocked = audioElementPlayed || ctxRunning;
      if (this.unlocked && this.keepAliveWanted) this.startKeepAlive();
      return this.unlocked;
    } catch (err) {
      console.warn('[audio] 解锁失败', err);
      return false;
    }
  }

  /**
   * 开始响铃。transport 会在 durationMs 后自动停止（引擎不依赖它的定时）。
   * @param {{durationMs?:number, kind?:string}} [options]
   */
  async ring(options = {}) {
    const durationMs = Math.max(1000, Number(options.durationMs) || 10000);
    const kind = SOUND_KINDS.includes(options.kind) ? options.kind : this.kind;
    this.stop();
    this.playing = true;
    this.endsAt = Date.now() + durationMs;

    const el = this.ensureElement(kind);
    let started = false;
    try {
      el.currentTime = 0;
      el.muted = false;
      el.volume = 1;
      await el.play();
      started = true;
    } catch (err) {
      console.warn('[audio] <audio> 播放失败，改用 Web Audio 兜底', err);
    }
    if (!started) this.fallbackRing(durationMs, kind);

    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => this.stop(), durationMs);
    return true;
  }

  stop() {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    this.playing = false;
    this.endsAt = 0;
    if (this.element) {
      try {
        this.element.pause();
        this.element.currentTime = 0;
      } catch {
        /* ignore */
      }
    }
    this.stopFallback();
  }

  isPlaying() {
    return this.playing && Date.now() < this.endsAt;
  }

  /** 试听（设置页用） */
  async preview({ durationMs = 10000, kind = this.kind } = {}) {
    await this.unlock();
    return this.ring({ durationMs, kind });
  }

  /** 后台保活：循环播放一条几乎无声的轨道，降低页面被系统挂起的概率 */
  startKeepAlive() {
    if (!this.keepAliveWanted || this.keepAliveEl) return;
    try {
      if (!this.silenceUrl) {
        this.silenceUrl = URL.createObjectURL(encodeWav(makeSilence(1)));
      }
      const el = new Audio(this.silenceUrl);
      el.loop = true;
      el.volume = 0.02;
      el.setAttribute('playsinline', '');
      const p = el.play();
      if (p && p.catch) p.catch(() => {});
      this.keepAliveEl = el;
    } catch (err) {
      console.warn('[audio] 后台保活启动失败', err);
    }
  }

  stopKeepAlive() {
    if (this.keepAliveEl) {
      try {
        this.keepAliveEl.pause();
      } catch {
        /* ignore */
      }
      this.keepAliveEl = null;
    }
  }

  setKeepAlive(enabled) {
    this.keepAliveWanted = !!enabled;
    if (!enabled) this.stopKeepAlive();
    else if (this.unlocked) this.startKeepAlive();
  }

  /* ---------------------------------------------------------------- */

  ensureElement(kind) {
    if (this.element && this.elementKind === kind) return this.element;
    if (this.element) {
      try {
        this.element.pause();
      } catch {
        /* ignore */
      }
    }
    const url = this.urlFor(kind);
    const el = new Audio(url);
    el.loop = true;
    el.preload = 'auto';
    el.volume = 1;
    el.setAttribute('playsinline', '');
    el.addEventListener('error', () => {
      console.warn('[audio] 音频元素错误，尝试兜底');
      if (this.playing) this.fallbackRing(Math.max(1000, this.endsAt - Date.now()), this.kind);
    });
    this.element = el;
    this.elementKind = kind;
    return el;
  }

  urlFor(kind) {
    if (this.urls.has(kind)) return this.urls.get(kind);
    const builder = BUILDERS[kind] || BUILDERS.classic;
    const wav = encodeWav(builder());
    const url = URL.createObjectURL(wav);
    this.urls.set(kind, url);
    return url;
  }

  fallbackRing(durationMs, kind) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    try {
      if (!this.ctx) this.ctx = new Ctx();
      const ctx = this.ctx;
      if (ctx.state === 'suspended') ctx.resume();
      const end = ctx.currentTime + durationMs / 1000;
      const gain = ctx.createGain();
      gain.gain.value = 0.25;
      gain.connect(ctx.destination);
      const pattern = kind === 'siren' ? 'siren' : 'beep';
      let t = ctx.currentTime;
      while (t < end) {
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = 'square';
        osc.frequency.setValueAtTime(pattern === 'siren' ? 660 : 880, t);
        if (pattern === 'siren') {
          osc.frequency.linearRampToValueAtTime(1400, t + 0.25);
          osc.frequency.linearRampToValueAtTime(660, t + 0.5);
        }
        env.gain.setValueAtTime(0.0001, t);
        env.gain.exponentialRampToValueAtTime(0.35, t + 0.02);
        env.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
        osc.connect(env);
        env.connect(gain);
        osc.start(t);
        osc.stop(t + 0.4);
        this.fallbackNodes.push(osc);
        t += 0.5;
      }
    } catch (err) {
      console.warn('[audio] Web Audio 兜底失败', err);
    }
  }

  stopFallback() {
    for (const node of this.fallbackNodes) {
      try {
        node.stop();
      } catch {
        /* ignore */
      }
    }
    this.fallbackNodes = [];
  }

  dispose() {
    this.stop();
    this.stopKeepAlive();
    for (const url of this.urls.values()) URL.revokeObjectURL(url);
    this.urls.clear();
    if (this.silenceUrl) URL.revokeObjectURL(this.silenceUrl);
    if (this.ctx && this.ctx.close) this.ctx.close().catch(() => {});
  }
}
