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
      this.recordingMode = false; // 録音中は合いの手を合成音にして録音ミックスへ入れる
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

    /**
     * 録音ミックス用のタップ。ビート・スクラッチ・合成合いの手は
     * すべて master を通るので、ここから分岐すれば録音に入る。
     */
    getRecordTap() {
      this.ensureContext();
      return this.master;
    }

    /**
     * 録音モード中は、音声合成（speechSynthesis）の合いの手を使わない。
     * 音声合成は Web Audio の外で鳴るため録音ミックスに入らないので、
     * 代わりにフォルマント合成（master 経由）で鳴らして録音に含める。
     */
    setRecordingMode(on) { this.recordingMode = Boolean(on); }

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
      this.primeSpeech();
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
     * 合いの手（ガヤ）。機械音ではなく「声」に聞こえるよう、
     * まず端末内蔵の音声合成（speechSynthesis）で実際に喋らせる。
     * iOS Safari はユーザー操作なしの発話を止めることがあるため、
     * unlock() のタップ時に無音発話で許可を取り、発話が始まらなければ
     * 250ms で打ち切ってフォルマント合成（声帯＋母音フィルタ）に切り替える。
     * skrrr / スクラッチ / 拍手は音声合成が苦手なので最初から合成音。
     * 音声合成はビートの master 経路を通らない別経路（端末のメディア音量・
     * マナーモードの影響を受ける）点に注意。合成音側は master 経由。
     */
    static CHEER_SPEECH = {
      woo:  { text: 'Woo!',   lang: 'en-US', pitch: 1.4, rate: 0.9 },
      yeah: { text: 'Yeah!',  lang: 'en-US', pitch: 1.2, rate: 1.0 },
      gaya: { text: 'がやー！', lang: 'ja-JP', pitch: 1.3, rate: 1.1 },
      ooh:  { text: 'おおー！', lang: 'ja-JP', pitch: 1.1, rate: 0.9 },
    };

    /** タップ時に呼ぶ: 音声合成の許可を無音発話で取っておく */
    primeSpeech() {
      if (this.speechPrimed || typeof speechSynthesis === 'undefined') return;
      this.speechPrimed = true;
      try {
        speechSynthesis.getVoices(); // ボイス一覧の読み込みを促す
        const u = new SpeechSynthesisUtterance(' ');
        u.volume = 0;
        speechSynthesis.speak(u);
      } catch { /* 使えなくてもフォルマント合成で鳴る */ }
    }

    pickVoice(lang) {
      try {
        const voices = speechSynthesis.getVoices() || [];
        const same = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith(lang.slice(0, 2)));
        // 英語は男性っぽい名前のボイスを優先（合いの手らしく）
        return same.find((v) => /male|david|daniel|alex|fred|aaron|arthur/i.test(v.name))
          || same.find((v) => v.default) || same[0] || null;
      } catch { return null; }
    }

    /** 音声合成で喋らせる。始まらなければ fallback() を呼ぶ */
    speakCheer(kind, fallback) {
      const spec = BeatEngine.CHEER_SPEECH[kind];
      if (!spec || typeof speechSynthesis === 'undefined' || !this.speechPrimed) { fallback(); return; }
      let started = false;
      try {
        speechSynthesis.cancel(); // 前の合いの手が残っていたら止める
        const u = new SpeechSynthesisUtterance(spec.text);
        u.lang = spec.lang;
        u.pitch = spec.pitch;
        u.rate = spec.rate;
        u.volume = 0.8; // MC の声を邪魔しない程度
        const voice = this.pickVoice(spec.lang);
        if (voice) u.voice = voice;
        u.onstart = () => { started = true; };
        u.onerror = () => { if (!started) { started = true; fallback(); } };
        speechSynthesis.speak(u);
        setTimeout(() => {
          if (!started) { started = true; try { speechSynthesis.cancel(); } catch {} fallback(); }
        }, 250);
      } catch { fallback(); }
    }

    /**
     * @param {string} kind
     * @param {object} [opts] delaySec: 何秒後に鳴らすか / durSec: スクラッチの長さ
     */
    playCheer(kind, { delaySec = 0, durSec = null } = {}) {
      const ctx = this.ensureContext();
      this.resume();
      const synth = () => this.synthCheer(kind, { delaySec, durSec });
      if (BeatEngine.CHEER_SPEECH[kind] && delaySec <= 0 && !this.recordingMode) this.speakCheer(kind, synth);
      else synth();
    }

    /** フォルマント合成による声っぽい合いの手（音声合成の代替・専用音） */
    synthCheer(kind, { delaySec = 0, durSec = null } = {}) {
      const ctx = this.ensureContext();
      const t = ctx.currentTime + 0.02 + Math.max(0, delaySec);
      switch (kind) {
        case 'woo': // 「フォー！」: 高く跳ね上がる母音 u→o
          this.formantVoice(t, { f0: [420, 760, 620], dur: 0.5, vol: 0.22,
            vowels: [[320, 800, 2300], [450, 900, 2500]] });
          this.formantVoice(t + 0.03, { f0: [330, 600, 500], dur: 0.46, vol: 0.13,
            vowels: [[320, 800, 2300], [450, 900, 2500]] });
          break;
        case 'yeah': // 「Yeah!」: e→a の母音遷移で短く鋭く
          this.formantVoice(t, { f0: [300, 430, 360], dur: 0.32, vol: 0.22,
            vowels: [[530, 1840, 2480], [730, 1090, 2440]] });
          this.formantVoice(t + 0.02, { f0: [240, 350, 290], dur: 0.3, vol: 0.12,
            vowels: [[530, 1840, 2480], [730, 1090, 2440]] });
          break;
        case 'skrrr': // 巻き舌: 高速トレモロ（AM）＋フォルマント
          this.formantVoice(t, { f0: [260, 300, 240], dur: 0.55, vol: 0.22, tremolo: 28,
            vowels: [[500, 1500, 2500], [400, 1200, 2400]] });
          this.noiseBurst(t, 0.5, 3500, 0.05);
          break;
        case 'gaya': // 「がやー！」: a の母音で2声
          this.formantVoice(t, { f0: [240, 300, 210], dur: 0.45, vol: 0.2,
            vowels: [[730, 1090, 2440], [660, 1000, 2400]] });
          this.formantVoice(t + 0.04, { f0: [300, 370, 260], dur: 0.42, vol: 0.12,
            vowels: [[730, 1090, 2440], [660, 1000, 2400]] });
          break;
        case 'ooh': // 「おおー！」: o の母音で合唱風に上がる
          [196, 247, 294].forEach((f, i) => this.formantVoice(t + i * 0.03,
            { f0: [f, f * 1.45, f * 1.35], dur: 0.6, vol: 0.1,
              vowels: [[450, 900, 2500], [500, 950, 2500]] }));
          break;
        case 'scratch': // DJスクラッチ: ノイズ＋バンドパスを高速で上下
          this.scratchSound(t, durSec || 0.7);
          break;
        case 'clap':
        default: // 拍手: 短いノイズを3連打
          [0, 0.13, 0.26].forEach((d, i) => this.noiseBurst(t + d, 0.07, 1500, 0.22 - i * 0.03));
          break;
      }
    }

    /**
     * 声帯モデル: のこぎり波（倍音豊富）＋ビブラートを、
     * 母音のフォルマント（F1/F2/F3 のバンドパス3段）へ通し、
     * 息ノイズを薄く混ぜる。f0 は [開始, ピーク, 終了] のピッチ推移、
     * vowels は [開始母音, 終了母音] のフォルマント周波数遷移。
     */
    formantVoice(t, { f0, dur, vol, vowels, tremolo = 0 }) {
      const ctx = this.ctx;
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f0[0], t);
      osc.frequency.exponentialRampToValueAtTime(f0[1], t + dur * 0.35);
      osc.frequency.exponentialRampToValueAtTime(Math.max(40, f0[2]), t + dur);
      // ビブラート（声の震え）
      const vib = ctx.createOscillator();
      vib.frequency.value = 5.5;
      const vibGain = ctx.createGain();
      vibGain.gain.setValueAtTime(0, t);
      vibGain.gain.linearRampToValueAtTime(f0[1] * 0.02, t + dur * 0.6);
      vib.connect(vibGain).connect(osc.frequency);
      vib.start(t); vib.stop(t + dur + 0.05);
      // 声の張り（ローパスで高域の機械っぽさを削る）
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = 3800;
      const amp = ctx.createGain();
      amp.gain.setValueAtTime(0.001, t);
      amp.gain.exponentialRampToValueAtTime(vol, t + 0.05);
      amp.gain.setValueAtTime(vol, t + dur * 0.7);
      amp.gain.exponentialRampToValueAtTime(0.001, t + dur);
      let head = amp;
      if (tremolo) { // 巻き舌用トレモロ（AM変調）
        const am = ctx.createGain(); am.gain.value = 0.55;
        const lfo = ctx.createOscillator();
        lfo.type = 'square'; lfo.frequency.value = tremolo;
        const lfoGain = ctx.createGain(); lfoGain.gain.value = 0.45;
        lfo.connect(lfoGain).connect(am.gain);
        lfo.start(t); lfo.stop(t + dur + 0.05);
        amp.connect(am); head = am;
      }
      head.connect(this.master);
      // フォルマント3段を並列に
      const gains = [1, 0.55, 0.22];
      for (let i = 0; i < 3; i++) {
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass'; bp.Q.value = i === 0 ? 4 : 7;
        bp.frequency.setValueAtTime(vowels[0][i], t);
        bp.frequency.exponentialRampToValueAtTime(vowels[1][i], t + dur);
        const g = ctx.createGain(); g.gain.value = gains[i];
        osc.connect(bp).connect(g).connect(lp);
      }
      lp.connect(amp);
      osc.start(t); osc.stop(t + dur + 0.05);
      // 息のノイズを薄く
      this.noiseBurst(t, dur * 0.8, 4000, vol * 0.12);
    }

    /** DJスクラッチ: レコードを擦る「キュッキュッ」 */
    scratchSound(t, dur = 0.7) {
      const ctx = this.ctx;
      // 擦る音の本体: ノイズをバンドパスで絞り、周波数を往復させる
      const buffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * dur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      const src = ctx.createBufferSource(); src.buffer = buffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.Q.value = 6;
      // 前後2往復半ぶん、速く上下（キュッキュッキュッ）
      const sweeps = [[500, 2600], [2600, 600], [600, 2800], [2800, 700], [700, 2000]];
      const seg = dur / sweeps.length;
      sweeps.forEach(([from, to], i) => {
        bp.frequency.setValueAtTime(from, t + i * seg);
        bp.frequency.exponentialRampToValueAtTime(to, t + (i + 1) * seg);
      });
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.001, t);
      gain.gain.exponentialRampToValueAtTime(0.2, t + 0.03);
      gain.gain.setValueAtTime(0.2, t + dur - 0.08);
      gain.gain.exponentialRampToValueAtTime(0.001, t + dur);
      src.connect(bp).connect(gain).connect(this.master);
      src.start(t); src.stop(t + dur + 0.02);
      // 針の擦れ感を足す高域ノイズ
      this.noiseBurst(t, dur * 0.9, 6000, 0.04);
    }

    /** 拍手・息用のノイズバースト（減衰付き） */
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
