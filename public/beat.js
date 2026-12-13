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
      this.master = null;      // 全ビート音の出口
      this.outputEl = null;    // MediaStreamDestination を再生する <audio>
      this.timer = null;
      this.scheduleKey = null;
      this.lastResumeAt = 0;
    }

    /**
     * AudioContext と出力経路を用意する。
     * iOS Safari では ctx.destination 直結だと、マイク許可後（通話用
     * オーディオセッション）に音が極小・無音になることがあるため、
     * MediaStreamDestination 経由で <audio> 要素から再生する。
     * 相手の声（WebRTC）と同じ再生経路になるので聞こえ方が揃う。
     */
    ensureContext() {
      if (!this.ctx) {
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        this.master = this.ctx.createGain();
        this.master.gain.value = 1;
        if (typeof this.ctx.createMediaStreamDestination === 'function') {
          const dest = this.ctx.createMediaStreamDestination();
          this.master.connect(dest);
          const el = document.createElement('audio');
          el.autoplay = true;
          el.playsInline = true;
          el.srcObject = dest.stream;
          el.style.display = 'none';
          document.body.appendChild(el);
          this.outputEl = el;
        } else {
          this.master.connect(this.ctx.destination);
        }
        // iOS は割り込み（マイク許可・着信等）で state が 'interrupted' になる。
        // 'suspended' だけでなく running 以外すべてから復帰を試みる。
        this.ctx.addEventListener('statechange', () => {
          if (this.ctx.state !== 'running') this.resume();
        });
      }
      this.resume();
      return this.ctx;
    }

    /** running でなければ resume と <audio> 再生を試みる（連打防止に間引く） */
    resume() {
      if (!this.ctx) return Promise.resolve();
      const now = Date.now();
      if (now - this.lastResumeAt < 300) return Promise.resolve();
      this.lastResumeAt = now;
      const jobs = [];
      if (this.ctx.state !== 'running') jobs.push(this.ctx.resume().catch(() => {}));
      if (this.outputEl && this.outputEl.paused) jobs.push(this.outputEl.play().catch(() => {}));
      return Promise.all(jobs);
    }

    /**
     * ユーザー操作（タップ）のタイミングで呼ぶアンロック。
     * resume に加え無音バッファを1回鳴らして iOS の再生許可を確定させる。
     */
    unlock() {
      const ctx = this.ensureContext();
      try {
        const src = ctx.createBufferSource();
        src.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
        src.connect(this.master);
        src.start(0);
      } catch { /* 無音バッファ失敗は致命的ではない */ }
      return this.resume();
    }

    /** 切り分け用: 短い確認音（キック→スネア→ハット）を鳴らし、状態を返す */
    async testTone() {
      const ctx = this.ensureContext();
      await this.unlock();
      const pattern = PATTERNS['boom-bap'];
      const t = ctx.currentTime + 0.05;
      this.playStep(pattern, 0, t);          // キック+ハット
      this.playStep(pattern, 4, t + 0.25);   // スネア+ハット
      this.playStep(pattern, 8, t + 0.5);    // キック+ハット
      return ctx.state;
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
        // 割り込みで止まっていたら定期的に復帰を試みる
        if (ctx.state !== 'running') this.resume();
        let guard = 0;
        while (nextStepTime < ctx.currentTime + 0.15 && guard < 64) {
          if (nextStepTime >= ctx.currentTime - 0.05) this.playStep(pattern, step % 16, nextStepTime);
          nextStepTime += stepSec;
          step += 1;
          guard += 1;
        }
        // 大きく遅れていたら現在ステップへ再合流（無音のまま置いていかれない）
        if (nextStepTime < ctx.currentTime - stepSec) {
          const skip = Math.floor((ctx.currentTime - nextStepTime) / stepSec);
          step += skip;
          nextStepTime += skip * stepSec;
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
      const out = this.master;
      if (pattern.kick[i]) {
        const osc = ctx.createOscillator(); const gain = ctx.createGain();
        osc.frequency.setValueAtTime(150, t);
        osc.frequency.exponentialRampToValueAtTime(45, t + 0.12);
        gain.gain.setValueAtTime(0.9, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
        osc.connect(gain).connect(out); osc.start(t); osc.stop(t + 0.2);
      }
      if (pattern.snare[i]) this.noise(t, 0.12, 1800, 0.5);
      if (pattern.hat[i]) this.noise(t, 0.04, 7000, i % 4 === 2 ? 0.25 : 0.15);
      const bassFreq = pattern.bass[i];
      if (bassFreq) {
        const osc = ctx.createOscillator(); const gain = ctx.createGain();
        osc.type = 'sine'; osc.frequency.value = bassFreq;
        gain.gain.setValueAtTime(0.55, t);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
        osc.connect(gain).connect(out); osc.start(t); osc.stop(t + 0.4);
      }
    }
    /**
     * 合いの手（ガヤ）の効果音。ビートと同じ master 経由
     * （MediaStreamDestination→<audio>）で鳴らすので iPhone でも聞こえる。
     * MC の声を邪魔しないよう音量は控えめ（最大でも 0.3 程度）。
     */
    playCheer(kind) {
      const ctx = this.ensureContext();
      this.resume();
      const t = ctx.currentTime + 0.02;
      switch (kind) {
        case 'clap': // 拍手: 短いノイズを3連打
          [0, 0.13, 0.26].forEach((d, i) => this.noiseBurst(t + d, 0.07, 1500, 0.22 - i * 0.03));
          break;
        case 'hands': // 歓声風: ノイズのうねり＋上昇シンセ
          this.noiseBurst(t, 0.5, 900, 0.16, 'bandpass');
          this.voiceShout(t, 320, 520, 0.45, 0.10);
          break;
        case 'gaya': // 「がやー！」風: フォルマントっぽい叫びを2声重ね
          this.voiceShout(t, 220, 180, 0.38, 0.20);
          this.voiceShout(t + 0.04, 275, 225, 0.34, 0.14);
          break;
        case 'ooh': // 「おおー！」風: 上がっていく合唱
          [196, 247, 294].forEach((f, i) => this.voiceShout(t + i * 0.03, f, f * 1.5, 0.55, 0.10, 'sine'));
          break;
        case 'yeah': // 「yeah!」風: 短く鋭い叫び
          this.voiceShout(t, 330, 440, 0.22, 0.20);
          this.noiseBurst(t, 0.08, 2500, 0.08);
          break;
        case 'fire':
        default: // 炎: ノイズの立ち上がり＋短い上昇音
          this.noiseBurst(t, 0.35, 1200, 0.15, 'bandpass');
          this.voiceShout(t, 440, 880, 0.25, 0.07, 'triangle');
          break;
      }
    }

    /** 声っぽい叫び: ノコギリ波＋フォルマント風バンドパスで母音っぽくする */
    voiceShout(t, freqFrom, freqTo, dur, volume, type = 'sawtooth') {
      const ctx = this.ctx;
      const osc = ctx.createOscillator();
      osc.type = type;
      osc.frequency.setValueAtTime(freqFrom, t);
      osc.frequency.exponentialRampToValueAtTime(Math.max(30, freqTo), t + dur);
      const formant = ctx.createBiquadFilter();
      formant.type = 'bandpass';
      formant.frequency.setValueAtTime(900, t);
      formant.frequency.exponentialRampToValueAtTime(1400, t + dur);
      formant.Q.value = 1.2;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.exponentialRampToValueAtTime(volume, t + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
      osc.connect(formant).connect(gain).connect(this.master);
      osc.start(t); osc.stop(t + dur + 0.05);
    }

    /** 拍手・歓声用のノイズバースト（減衰付き） */
    noiseBurst(t, dur, filterFreq, volume, filterType = 'highpass') {
      const ctx = this.ctx;
      const buffer = ctx.createBuffer(1, Math.max(1, ctx.sampleRate * dur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) {
        const env = Math.min(1, i / (ctx.sampleRate * 0.02)) * (1 - i / data.length);
        data[i] = (Math.random() * 2 - 1) * env;
      }
      const src = ctx.createBufferSource(); src.buffer = buffer;
      const filter = ctx.createBiquadFilter(); filter.type = filterType; filter.frequency.value = filterFreq;
      const gain = ctx.createGain(); gain.gain.value = volume;
      src.connect(filter).connect(gain).connect(this.master); src.start(t);
    }

    noise(t, dur, filterFreq, volume) {
      const ctx = this.ctx;
      const buffer = ctx.createBuffer(1, Math.max(1, ctx.sampleRate * dur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length);
      const src = ctx.createBufferSource(); src.buffer = buffer;
      const filter = ctx.createBiquadFilter(); filter.type = 'highpass'; filter.frequency.value = filterFreq;
      const gain = ctx.createGain(); gain.gain.value = volume;
      src.connect(filter).connect(gain).connect(this.master); src.start(t);
    }
  }
  window.BeatEngine = BeatEngine;
  window.BEAT_PATTERNS = PATTERNS;
})();
