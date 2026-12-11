'use strict';
/**
 * Web Audio 生成ビート。音源ファイル不要。
 * サーバー時刻基準で「未来の開始時刻」に合わせて各自ローカル再生することで同期する。
 * パターンは 1小節 = 16ステップ（16分音符）。
 */
(function () {
  const PATTERNS = {
    'boom-bap': {
      kick:  [1,0,0,0, 0,0,0,1, 0,0,1,0, 0,0,0,0],
      snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,0],
      hat:   [1,0,1,0, 1,0,1,0, 1,0,1,0, 1,0,1,1],
      bass:  [55,0,0,0, 0,0,55,0, 0,0,65.4,0, 0,0,49,0],
    },
    'trap': {
      kick:  [1,0,0,0, 0,0,0,0, 0,0,1,0, 0,0,0,0],
      snare: [0,0,0,0, 0,0,0,0, 1,0,0,0, 0,0,0,0], // ハーフタイム
      hat:   [1,1,1,1, 1,1,1,0, 1,1,1,1, 1,0,1,1],
      bass:  [43.65,0,0,0, 0,0,0,0, 43.65,0,0,0, 0,0,41.2,0],
    },
    'lofi': {
      kick:  [1,0,0,0, 0,0,1,0, 0,0,0,0, 0,0,0,0],
      snare: [0,0,0,0, 1,0,0,0, 0,0,0,0, 1,0,0,1],
      hat:   [1,0,0,1, 0,0,1,0, 0,1,0,0, 1,0,0,0],
      bass:  [65.4,0,0,0, 0,0,0,0, 58.27,0,0,0, 0,0,0,0],
    },
    'drill': {
      kick:  [1,0,0,0, 0,0,0,1, 0,0,0,0, 0,1,0,0],
      snare: [0,0,0,0, 0,0,1,0, 0,0,0,0, 0,0,1,0],
      hat:   [1,0,1,1, 0,1,0,1, 1,0,1,0, 1,1,0,1],
      bass:  [36.71,0,0,0, 0,0,36.71,0, 0,0,34.65,0, 0,0,0,0],
    },
  };

  class BeatEngine {
    constructor() {
      this.ctx = null;
      this.timer = null;
      this.scheduleKey = null;
    }
    ensureContext() {
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return this.ctx;
    }
    /**
     * @param {object} beat {pattern,bpm,playing,startedAt} startedAt はサーバー時刻(ms)
     * @param {() => number} serverNow 推定サーバー現在時刻(ms)
     */
    sync(beat, serverNow) {
      const key = beat.playing ? [beat.pattern, beat.bpm, beat.startedAt].join(':') : 'stopped';
      if (key === this.scheduleKey) return;
      this.scheduleKey = key;
      this.stopScheduler();
      if (!beat.playing || !beat.startedAt) return;
      const ctx = this.ensureContext();
      const pattern = PATTERNS[beat.pattern] || PATTERNS['boom-bap'];
      const stepSec = 60 / beat.bpm / 4;
      // 開始時刻を AudioContext 時刻へ変換。既に過ぎていたら現在のステップから合流。
      let startCtxTime = ctx.currentTime + (beat.startedAt - serverNow()) / 1000;
      let step = 0;
      if (startCtxTime < ctx.currentTime) {
        const elapsedSteps = Math.floor((ctx.currentTime - startCtxTime) / stepSec);
        step = elapsedSteps;
        startCtxTime += elapsedSteps * stepSec;
      }
      let nextStepTime = startCtxTime;
      const tick = () => {
        while (nextStepTime < ctx.currentTime + 0.15) {
          if (nextStepTime >= ctx.currentTime - 0.05) this.playStep(pattern, step % 16, nextStepTime);
          nextStepTime += stepSec;
          step += 1;
        }
      };
      tick();
      this.timer = setInterval(tick, 40);
    }
    stopScheduler() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
    }
    playStep(pattern, i, t) {
      const ctx = this.ctx;
      if (pattern.kick[i]) {
        const osc = ctx.createOscillator(); const gain = ctx.createGain();
        osc.frequency.setValueAtTime(150, t);
        osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
        gain.gain.setValueAtTime(0.9, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
        osc.connect(gain).connect(ctx.destination); osc.start(t); osc.stop(t + 0.2);
      }
      if (pattern.snare[i]) this.noise(t, 0.12, 1800, 0.5);
      if (pattern.hat[i]) this.noise(t, 0.04, 7000, i % 4 === 2 ? 0.25 : 0.15);
      const bassFreq = pattern.bass[i];
      if (bassFreq) {
        const osc = ctx.createOscillator(); const gain = ctx.createGain();
        osc.type = 'sine'; osc.frequency.value = bassFreq;
        gain.gain.setValueAtTime(0.55, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
        osc.connect(gain).connect(ctx.destination); osc.start(t); osc.stop(t + 0.4);
      }
    }
    noise(t, dur, filterFreq, volume) {
      const ctx = this.ctx;
      const buffer = ctx.createBuffer(1, Math.max(1, ctx.sampleRate * dur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
      const src = ctx.createBufferSource(); src.buffer = buffer;
      const filter = ctx.createBiquadFilter(); filter.type = 'highpass'; filter.frequency.value = filterFreq;
      const gain = ctx.createGain(); gain.gain.value = volume;
      src.connect(filter).connect(gain).connect(ctx.destination); src.start(t);
    }
  }
  window.BeatEngine = BeatEngine;
  window.BEAT_PATTERNS = PATTERNS;
})();
