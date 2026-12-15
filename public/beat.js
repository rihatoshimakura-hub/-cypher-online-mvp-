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
      // 自分のビート（ホストがアップロードした音源）
      this.customBuffer = null;   // デコード済み AudioBuffer
      this.customBeatId = null;   // customBuffer に対応するビートid
      this.customLoadingId = null;
      this.customLoadPromise = null;
      this.customSource = null;   // 再生中の AudioBufferSourceNode
      this.customStatus = null;   // 'loading' | 'ready' | 'error'（UI表示用）
      this.onCustomStatus = null; // (status, id) => void。app.js が表示に使う
      this.customRetryTimer = null;
      this.customRetryCount = 0;
      this.lastSyncBeat = null;   // デコード完了後に再同期するための控え
      this.lastSyncServerNow = null;
      // 本人の声の合いの手サンプル（フォー！/Yeah!/skrrr）
      this.cheerBuffers = {};     // kind -> AudioBuffer
      this.cheerLoading = null;   // 読み込み中 Promise（多重読み込み防止）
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
      this.preloadCheerSamples();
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

    /** カスタムビートの読み込み状態をUIへ知らせる（無音のまま始まらないように） */
    setCustomStatus(status, id) {
      this.customStatus = status;
      if (typeof this.onCustomStatus === 'function') {
        try { this.onCustomStatus(status, id); } catch { /* 表示側の失敗で止めない */ }
      }
    }

    /**
     * decodeAudioData の互換ラッパー。
     * 古い Safari は Promise を返さずコールバック形式だけの場合があるため両対応し、
     * 結果が空なら失敗として扱う（空のまま「読み込み済み」になると無音になる）。
     */
    decodeAudioDataCompat(data) {
      const ctx = this.ensureContext();
      return new Promise((resolve, reject) => {
        let settled = false;
        const ok = (buffer) => {
          if (settled) return;
          settled = true;
          if (buffer && buffer.duration > 0) resolve(buffer);
          else reject(new Error('custom beat decode returned empty buffer'));
        };
        const ng = (err) => { if (!settled) { settled = true; reject(err || new Error('decode failed')); } };
        try {
          // decodeAudioData は渡したバッファを detach するのでコピーを渡す
          const ret = ctx.decodeAudioData(data.slice(0), ok, ng);
          if (ret && typeof ret.then === 'function') ret.then(ok, ng);
        } catch (err) { ng(err); }
      });
    }

    /**
     * ID3v2タグ（カバーアート画像など）を除いた音声本体を返す。
     * iOS Safari の decodeAudioData は、カバーアート付きmp3など
     * ID3タグの内容によってはデコードに失敗することがあるため、
     * 失敗時の再試行用にタグを外したデータも用意する。タグが無ければ null。
     */
    stripId3v2(data) {
      const bytes = new Uint8Array(data);
      if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return null; // 'ID3'
      const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14)
        | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
      let offset = 10 + size;
      if (bytes[5] & 0x10) offset += 10; // フッター付き
      if (offset <= 0 || offset >= bytes.length) return null;
      return data.slice(offset);
    }

    /**
     * 自分のビートをダウンロードしてデコードする（事前読み込み用）。
     * 同じidなら再取得しない。失敗したら例外を投げる（呼び出し側で表示）。
     * デコード失敗時はID3タグを外して再試行する（カバーアート付きmp3対策）。
     */
    loadCustomBeat(url, id) {
      if (this.customBeatId === id && this.customBuffer) return Promise.resolve(this.customBuffer);
      if (this.customLoadingId === id && this.customLoadPromise) return this.customLoadPromise;
      this.ensureContext();
      this.customLoadingId = id;
      this.setCustomStatus('loading', id);
      this.customLoadPromise = (async () => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`custom beat download failed: ${res.status}`);
        const data = await res.arrayBuffer();
        let buffer;
        try {
          buffer = await this.decodeAudioDataCompat(data);
        } catch (err) {
          const stripped = this.stripId3v2(data);
          if (!stripped) throw err;
          buffer = await this.decodeAudioDataCompat(stripped);
        }
        this.customBuffer = buffer;
        this.customBeatId = id;
        this.customRetryCount = 0;
        this.setCustomStatus('ready', id);
        return buffer;
      })();
      // 失敗時は次回また試せるように状態を戻し、UIにも失敗を知らせる
      this.customLoadPromise.catch(() => {
        if (this.customLoadingId === id) { this.customLoadingId = null; this.customLoadPromise = null; }
        this.setCustomStatus('error', id);
      });
      return this.customLoadPromise;
    }

    /**
     * @param {object} beat {pattern,bpm,playing,startedAt,custom} startedAt はサーバー時刻(ms)
     * @param {() => number} serverNow 推定サーバー現在時刻(ms)
     */
    sync(beat, serverNow) {
      this.lastSyncBeat = beat;
      this.lastSyncServerNow = serverNow;
      const customId = beat.pattern === 'custom' && beat.custom ? beat.custom.id : '';
      const key = beat.playing ? [beat.pattern, beat.bpm, beat.startedAt, customId].join(':') : 'stopped';
      if (key === this.scheduleKey) return;
      // 強制再スケジュール（scheduleKey=null）では数え直さない。
      // 開始時刻やビート自体が変わったときだけ再試行回数をリセットする
      if (key !== this.lastRealScheduleKey) this.customRetryCount = 0;
      this.lastRealScheduleKey = key;
      this.scheduleKey = key;
      this.stopScheduler();
      if (!beat.playing || !beat.startedAt) return;
      if (beat.pattern === 'custom') { this.syncCustomBeat(beat, serverNow); return; }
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
    /**
     * 自分のビートの同期ループ再生。
     * 内蔵ビートと同じくサーバー時刻基準の開始時刻に合わせて各自ローカル再生する。
     * 開始時刻が既に過ぎていたら、経過分だけ進めた位置から合流する。
     * 出力は master 経由なので録音ミックスにも入り、合いの手・スクラッチとも重なる。
     */
    syncCustomBeat(beat, serverNow) {
      const ctx = this.ensureContext();
      const custom = beat.custom;
      if (!custom) return;
      if (this.customBeatId !== custom.id || !this.customBuffer) {
        // まだダウンロード/デコードできていない。終わったら現在の状態で再同期し、
        // 開始時刻を過ぎていても途中位置から合流して鳴らす（無音のままにしない）。
        // 失敗したら少し待って再試行する（回線の一時的な失敗・デコード失敗対策）。
        this.loadCustomBeat(custom.url, custom.id).then(() => {
          if (this.lastSyncBeat && this.lastSyncBeat.playing
            && this.lastSyncBeat.pattern === 'custom'
            && this.lastSyncBeat.custom && this.lastSyncBeat.custom.id === custom.id) {
            this.scheduleKey = null; // 強制再スケジュール
            this.sync(this.lastSyncBeat, this.lastSyncServerNow);
          }
        }).catch(() => {
          if (this.customRetryCount >= 5) return; // 諦める。失敗表示はUI側に出ている
          this.customRetryCount += 1;
          if (this.customRetryTimer) clearTimeout(this.customRetryTimer);
          this.customRetryTimer = setTimeout(() => {
            this.customRetryTimer = null;
            if (this.lastSyncBeat && this.lastSyncBeat.playing
              && this.lastSyncBeat.pattern === 'custom'
              && this.lastSyncBeat.custom && this.lastSyncBeat.custom.id === custom.id) {
              this.scheduleKey = null;
              this.sync(this.lastSyncBeat, this.lastSyncServerNow);
            }
          }, 2500);
        });
        return;
      }
      this.resume(); // 割り込みで止まっていたら再生経路も起こす
      const buffer = this.customBuffer;
      const barSec = (4 * 60) / beat.bpm;
      // ループ長が小節の整数倍に近ければ、そこへ揃えてグリッドからずれないようにする
      // （mp3のエンコード遅延・無音パディング対策。大きく違う場合はファイル通り）
      let loopDur = buffer.duration;
      const bars = Math.round(buffer.duration / barSec);
      if (bars >= 1 && Math.abs(bars * barSec - buffer.duration) <= 0.3) loopDur = bars * barSec;

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.loopStart = 0;
      src.loopEnd = loopDur;
      const gain = ctx.createGain();
      gain.gain.value = 0.9;
      src.connect(gain).connect(this.master);

      const startCtxTime = ctx.currentTime + (beat.startedAt - serverNow()) / 1000;
      if (startCtxTime >= ctx.currentTime) {
        src.start(startCtxTime, 0); // 未来予約: 全員で頭から合わせる
      } else {
        const offset = (ctx.currentTime - startCtxTime) % loopDur;
        src.start(ctx.currentTime + 0.05, offset); // 途中合流
      }
      this.customSource = src;
      // 割り込み（interrupted）からの復帰を定期的に試みる
      this.timer = setInterval(() => { if (ctx.state !== 'running') this.resume(); }, 1000);
    }

    stopScheduler() {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      if (this.customRetryTimer) clearTimeout(this.customRetryTimer);
      this.customRetryTimer = null;
      if (this.customSource) {
        try { this.customSource.stop(); } catch { /* 既に止まっている */ }
        try { this.customSource.disconnect(); } catch { /* noop */ }
        this.customSource = null;
      }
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
    static SCRATCH_FULL_DUR = 1.7; // 合いの手ボタンのフルスクラッチ（約1.7秒）

    // 本人の声サンプルで鳴らす合いの手（音声合成は使わない）。
    // 実データは cheers.js の window.CHEER_SAMPLES_B64（mp3のbase64埋め込み）。
    // GitHub snapshot pushがバイナリを受け付けないためテキストで公開する。
    static CHEER_SAMPLES = {
      woo: true,     // 「フォー！」（本人の声）
      yeah: true,    // 「Yeah!」（本人の声）
      skrrr: true,   // 「skrrr」（本人の声）
      // 自動スクラッチ用CC0音源:
      // "DJ Scratching a record" by florianreichelt
      // https://freesound.org/people/florianreichelt/sounds/683321/
      // License: CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/)
      scratch: true,
    };

    static CHEER_SPEECH = {
      gaya: { text: 'がやー！', lang: 'ja-JP', pitch: 1.3, rate: 1.1 },
      ooh:  { text: 'おおー！', lang: 'ja-JP', pitch: 1.1, rate: 0.9 },
    };

    /** base64文字列をArrayBufferに戻す */
    static base64ToArrayBuffer(b64) {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer;
    }

    /** 声サンプル（cheers.jsのbase64埋め込み）を事前にデコードしておく（遅延最小化） */
    preloadCheerSamples() {
      if (this.cheerLoading) return this.cheerLoading;
      this.ensureContext();
      const embedded = (typeof window !== 'undefined' && window.CHEER_SAMPLES_B64) || {};
      this.cheerLoading = Promise.all(Object.keys(BeatEngine.CHEER_SAMPLES).map(async (kind) => {
        if (this.cheerBuffers[kind]) return;
        try {
          const b64 = embedded[kind];
          if (!b64) throw new Error(`cheer sample missing: ${kind}`);
          this.cheerBuffers[kind] = await this.decodeAudioDataCompat(BeatEngine.base64ToArrayBuffer(b64));
        } catch { /* 失敗時は合成音にフォールバックする */ }
      })).finally(() => { this.cheerLoading = null; });
      return this.cheerLoading;
    }

    /** 声サンプルを master 経由で再生（録音ミックスにも入る）。鳴らせたら true */
    playCheerSample(kind, delaySec = 0) {
      const buffer = this.cheerBuffers[kind];
      if (!buffer) { this.preloadCheerSamples(); return false; }
      const ctx = this.ensureContext();
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const gain = ctx.createGain();
      gain.gain.value = 0.45; // ピーク-1dBの素材をMCの邪魔にならない音量に
      src.connect(gain).connect(this.master);
      src.start(ctx.currentTime + 0.02 + Math.max(0, delaySec));
      return true;
    }

    /**
     * CC0スクラッチサンプルを master 経由で再生（録音ミックスにも入る）。
     * 素材は約0.6秒。durSec（1拍）に合わせて再生速度を変え、
     * 開始・MC交代の頭に収める。鳴らせたら true。
     */
    playScratchSample(delaySec = 0, durSec = null) {
      const buffer = this.cheerBuffers.scratch;
      if (!buffer) { this.preloadCheerSamples(); return false; }
      const ctx = this.ensureContext();
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      if (durSec && durSec > 0) {
        // 極端な速度変更で音が壊れないよう 0.7〜1.8倍に制限
        src.playbackRate.value = Math.min(1.8, Math.max(0.7, buffer.duration / durSec));
      }
      const gain = ctx.createGain();
      gain.gain.value = 0.5;
      src.connect(gain).connect(this.master);
      src.start(ctx.currentTime + 0.02 + Math.max(0, delaySec));
      return true;
    }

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
      // 自動スクラッチはCC0サンプルを優先（読み込み失敗時は合成スクラッチ）
      if (kind === 'scratch' && this.playScratchSample(delaySec, durSec)) return;
      // 本人の声サンプルがある合いの手はそれを優先（読み込み失敗時は合成）
      if (BeatEngine.CHEER_SAMPLES[kind] && this.playCheerSample(kind, delaySec)) return;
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
        case 'scratch': // DJスクラッチ: ボタンはフル、自動交代は durSec 指定の短縮版
          this.scratchSound(t, durSec || BeatEngine.SCRATCH_FULL_DUR);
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

    /**
     * DJスクラッチ（チャープ／ベビースクラッチ系）。
     * 参考音源は使わず、太く低い声サンプルを擦る感じを Web Audio 合成で真似る。
     * ピッチは約210↔520Hzの往復（以前の560↔1240Hzより約1オクターブ低く）、
     * クロスフェーダーで切るような鋭いゲート、レコードノイズ
     * （低域のゴロゴロ＋針擦れ）、往復ごとの強弱・タイミングの揺れを入れる。
     * フル版（ボタン、約1.7秒）は短い往復約8回→最後にピッチが落ちる擦り、
     * 短縮版（開始・MC交代、1拍）も同じ音色。すべて master 経由。
     */
    scratchSound(t, dur = BeatEngine.SCRATCH_FULL_DUR) {
      const ctx = this.ctx;
      const total = Math.min(1.8, Math.max(0.2, dur));
      const full = total >= 1.2;
      const strokeCount = full ? 8 : Math.max(2, Math.round(total / 0.16));
      const finalDur = full ? 0.45 : total * 0.3;
      const shortSection = total - finalDur;
      const slot = shortSection / strokeCount;
      const strokeDur = full ? Math.min(0.105, slot * 0.75) : slot * 0.78;

      // ノイズバッファ（針擦れ・レコードノイズ共用）
      const noiseBuffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * total), ctx.sampleRate);
      const noiseData = noiseBuffer.getChannelData(0);
      let brown = 0;
      for (let i = 0; i < noiseData.length; i++) {
        const white = Math.random() * 2 - 1;
        brown = (brown + 0.02 * white) / 1.02; // ブラウンノイズ寄り
        noiseData[i] = white * 0.7 + brown * 2.2;
      }
      // レコードノイズ: 低域のゴロゴロを全体に薄く敷く
      const rumble = ctx.createBufferSource(); rumble.buffer = noiseBuffer; rumble.loop = true;
      const rumbleLp = ctx.createBiquadFilter(); rumbleLp.type = 'lowpass'; rumbleLp.frequency.value = 240;
      const rumbleGain = ctx.createGain();
      rumbleGain.gain.setValueAtTime(0.001, t);
      rumbleGain.gain.exponentialRampToValueAtTime(0.05, t + 0.03);
      rumbleGain.gain.setValueAtTime(0.05, t + total - 0.06);
      rumbleGain.gain.exponentialRampToValueAtTime(0.001, t + total);
      rumble.connect(rumbleLp).connect(rumbleGain).connect(this.master);
      rumble.start(t); rumble.stop(t + total + 0.02);

      const shaperCurve = () => {
        const curve = new Float32Array(256);
        for (let i = 0; i < curve.length; i++) {
          const x = (i / (curve.length - 1)) * 2 - 1;
          curve[i] = Math.tanh(2.6 * x);
        }
        return curve;
      };

      // 擦り1回。forward でピッチ・フォルマント上昇、false で下降。
      const stroke = (start, length, forward, pitchScale, peak) => {
        const end = start + length;
        const out = ctx.createGain();
        // クロスフェーダー・ゲート: 3msで開き、途中で一度切って、6msで閉じる
        const g = out.gain;
        g.setValueAtTime(0.001, start);
        g.exponentialRampToValueAtTime(peak, start + 0.003);
        const chop = start + length * 0.55;
        g.setValueAtTime(peak, chop);
        g.exponentialRampToValueAtTime(peak * 0.12, chop + 0.004);
        g.exponentialRampToValueAtTime(peak * 0.85, chop + 0.012);
        g.setValueAtTime(peak * 0.85, Math.max(chop + 0.012, end - 0.006));
        g.exponentialRampToValueAtTime(0.001, end);
        out.connect(this.master);

        // 太く低い声帯: のこぎり波 210↔520Hz ＋1オクターブ下のサインで厚み
        const low = 210 * pitchScale;
        const high = 520 * pitchScale;
        const osc = ctx.createOscillator(); osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(forward ? low : high, start);
        osc.frequency.exponentialRampToValueAtTime(forward ? high : low, end);
        const sub = ctx.createOscillator(); sub.type = 'sine';
        sub.frequency.setValueAtTime((forward ? low : high) / 2, start);
        sub.frequency.exponentialRampToValueAtTime((forward ? high : low) / 2, end);
        const subGain = ctx.createGain(); subGain.gain.value = 0.5;
        sub.connect(subGain);
        const shaper = ctx.createWaveShaper(); shaper.curve = shaperCurve();
        osc.connect(shaper); subGain.connect(shaper);
        // 低めの母音フォルマント3段、ピッチと連動
        const formants = [
          { low: 380, high: 760, q: 5, gain: 1.0 },
          { low: 950, high: 1900, q: 7, gain: 0.6 },
          { low: 1800, high: 3400, q: 9, gain: 0.32 },
        ];
        for (const f of formants) {
          const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = f.q;
          bp.frequency.setValueAtTime(forward ? f.low : f.high, start);
          bp.frequency.exponentialRampToValueAtTime(forward ? f.high : f.low, end);
          const fg = ctx.createGain(); fg.gain.value = f.gain;
          shaper.connect(bp).connect(fg).connect(out);
        }
        // 針擦れノイズ（中高域、往復に連動）
        const noise = ctx.createBufferSource(); noise.buffer = noiseBuffer;
        const noiseBp = ctx.createBiquadFilter(); noiseBp.type = 'bandpass'; noiseBp.Q.value = 1.0;
        noiseBp.frequency.setValueAtTime(forward ? 2200 : 5600, start);
        noiseBp.frequency.exponentialRampToValueAtTime(forward ? 5600 : 2200, end);
        const noiseGain = ctx.createGain(); noiseGain.gain.value = 0.13;
        noise.connect(noiseBp).connect(noiseGain).connect(out);
        osc.start(start); osc.stop(end + 0.02);
        sub.start(start); sub.stop(end + 0.02);
        noise.start(start); noise.stop(end + 0.02);
      };

      // 往復: 音程・強弱・タイミングを少しずつ揺らしてDJの手つき感を出す
      const pitchPattern = [1, 0.92, 1.05, 0.97, 1.08, 0.99, 1.03, 0.94];
      const accentPattern = [1, 0.72, 0.92, 0.66, 1.05, 0.75, 0.95, 0.8];
      const timingPattern = [0, 0.008, -0.006, 0.01, -0.004, 0.007, -0.008, 0.005];
      for (let i = 0; i < strokeCount; i++) {
        stroke(t + i * slot + timingPattern[i % timingPattern.length], strokeDur, i % 2 === 0,
          pitchPattern[i % pitchPattern.length], 0.19 * accentPattern[i % accentPattern.length]);
      }

      // 最後の擦り: レコードを止める/戻すようにピッチが落ちていく
      const finalStart = t + shortSection;
      const finalEnd = finalStart + finalDur;
      const finalOut = ctx.createGain();
      finalOut.gain.setValueAtTime(0.001, finalStart);
      finalOut.gain.exponentialRampToValueAtTime(0.2, finalStart + 0.004);
      finalOut.gain.setValueAtTime(0.2, finalStart + finalDur * 0.55);
      finalOut.gain.exponentialRampToValueAtTime(0.001, finalEnd);
      finalOut.connect(this.master);
      const finalOsc = ctx.createOscillator(); finalOsc.type = 'sawtooth';
      finalOsc.frequency.setValueAtTime(500, finalStart);
      finalOsc.frequency.exponentialRampToValueAtTime(560, finalStart + finalDur * 0.25);
      finalOsc.frequency.exponentialRampToValueAtTime(140, finalEnd);
      const finalSub = ctx.createOscillator(); finalSub.type = 'sine';
      finalSub.frequency.setValueAtTime(250, finalStart);
      finalSub.frequency.exponentialRampToValueAtTime(70, finalEnd);
      const finalSubGain = ctx.createGain(); finalSubGain.gain.value = 0.5;
      finalSub.connect(finalSubGain);
      const finalShaper = ctx.createWaveShaper(); finalShaper.curve = shaperCurve();
      finalOsc.connect(finalShaper); finalSubGain.connect(finalShaper);
      const finalFormants = [
        { from: 720, to: 300, q: 5, gain: 1.0 },
        { from: 1800, to: 700, q: 7, gain: 0.6 },
        { from: 3200, to: 1200, q: 9, gain: 0.32 },
      ];
      for (const f of finalFormants) {
        const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = f.q;
        bp.frequency.setValueAtTime(f.from, finalStart);
        bp.frequency.exponentialRampToValueAtTime(f.to, finalEnd);
        const fg = ctx.createGain(); fg.gain.value = f.gain;
        finalShaper.connect(bp).connect(fg).connect(finalOut);
      }
      const finalNoise = ctx.createBufferSource(); finalNoise.buffer = noiseBuffer;
      const finalNoiseBp = ctx.createBiquadFilter(); finalNoiseBp.type = 'bandpass'; finalNoiseBp.Q.value = 1.0;
      finalNoiseBp.frequency.setValueAtTime(5400, finalStart);
      finalNoiseBp.frequency.exponentialRampToValueAtTime(1200, finalEnd);
      const finalNoiseGain = ctx.createGain(); finalNoiseGain.gain.value = 0.12;
      finalNoise.connect(finalNoiseBp).connect(finalNoiseGain).connect(finalOut);
      finalOsc.start(finalStart); finalOsc.stop(finalEnd + 0.02);
      finalSub.start(finalStart); finalSub.stop(finalEnd + 0.02);
      finalNoise.start(finalStart); finalNoise.stop(finalEnd + 0.02);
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
