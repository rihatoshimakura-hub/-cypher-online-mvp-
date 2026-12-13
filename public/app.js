'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const inviteCode = (params.get('room') || '').toUpperCase();

  let ws = null;
  let selfId = null;
  let hostToken = null; // 自分のビートのアップロード認証用（ホストにだけ渡される）
  let state = null;
  let localStream = null;
  let voice = null;
  let serverOffsetMs = 0; // serverTime - clientTime の推定
  const beatEngine = new BeatEngine();
  let lastAnnouncedMc = null;
  const blockedAudioPeers = new Set();
  // カメラ（各自自由・デフォルトOFF）
  let cameraStream = null;
  let cameraOn = false;
  const videoTiles = new Map(); // participantId -> タイル要素一式（再描画で作り直さない）
  // 自分のビート（ホストのアップロード状態）
  let customBeatBusy = false;
  let customBeatSelectedFile = null;
  let customBeatUploadedKey = null; // アップロード済みファイルの識別子（再送防止）
  let customBeatLoadState = null; // {status:'loading'|'ready'|'error', id} 自分の端末での読み込み状態
  // MC交代スクラッチの先読み予約（自動交代用）
  let scratchTimer = null;
  let scratchScheduleKey = null;
  let lastScratchPlayedAt = 0; // 二重再生防止（先読みとサーバー通知の重なり）

  const serverNow = () => Date.now() + serverOffsetMs;

  // 自分のビートの読み込み状態（読み込み中／失敗）を画面に出す。
  // 無音のまま始まって「聞こえない」とならないための表示。
  beatEngine.onCustomStatus = (status, id) => {
    customBeatLoadState = { status, id };
    if (!state || !state.beat.custom || state.beat.custom.id !== id) return;
    if (status === 'loading') {
      $('beat-source-label').textContent = '🎧 ビートを読み込んでいます…';
      if (!customBeatBusy) $('custom-beat-status').textContent = 'ビートを読み込んでいます…';
    } else if (status === 'error') {
      $('beat-source-label').textContent =
        '⚠ ビートの読み込みに失敗しました。画面をタップするか、もう一度「このビートで開始」を押してください';
      if (!customBeatBusy) {
        $('custom-beat-status').textContent =
          'ビートの読み込みに失敗しました。もう一度「このビートで開始」を押すか、別のファイルで試してください。';
      }
    } else if (status === 'ready' && state.beat.pattern === 'custom') {
      $('beat-source-label').textContent =
        `🎧 自分のビート: ${state.beat.custom.name}（BPM ${state.beat.bpm}）`;
    }
  };

  if (inviteCode) {
    $('code-input').value = inviteCode;
    $('code-field').hidden = true;
    fetch(`/api/rooms/${encodeURIComponent(inviteCode)}`)
      .then((r) => r.json())
      .then((info) => {
        const el = $('room-info');
        el.hidden = false;
        el.textContent = info.exists
          ? `ルーム ${info.code} に招待されています（参加者 ${info.participants}/${info.maxParticipants}人）`
          : 'この招待リンクのルームは見つかりませんでした。新しいルームを作るか、コードを確認してください。';
        if (!info.exists) $('code-field').hidden = false;
      })
      .catch(() => {});
  }

  function setError(text) { $('join-error').textContent = text || ''; }

  async function getMic() {
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  }

  async function join({ create, withMic }) {
    setError('');
    const name = $('name-input').value.trim();
    if (!name) return setError('MC名を入力してください。');
    const code = $('code-input').value.trim().toUpperCase();
    if (!create && !code) return setError('ルームコードを入力するか、新しいルームを作ってください。');
    beatEngine.unlock(); // ユーザー操作のタイミングで AudioContext を起こす
    if (withMic) {
      try {
        localStream = await getMic();
      } catch {
        setError('マイクを許可できませんでした。観覧だけで参加します。');
        localStream = null;
      }
    }
    connect({ create, code, name });
  }

  function connect({ create, code, name }) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'join', create, roomCode: code, name, hasMic: Boolean(localStream) }));
      syncClock();
    };
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'pong') {
        const t1 = Date.now();
        serverOffsetMs = msg.serverTime - (msg.t0 + t1) / 2;
      } else if (msg.type === 'joined') {
        selfId = msg.selfId;
        hostToken = msg.hostToken || null;
        voice = new VoiceMesh({
          selfId,
          localStream,
          sendSignal: (to, data) => send({ type: 'signal', to, data }),
          audioContainer: $('remote-audios'),
          onRemoteAudioState: (peerId, audioState) => {
            if (audioState === 'blocked') blockedAudioPeers.add(peerId);
            else blockedAudioPeers.delete(peerId);
            $('audio-unlock').hidden = blockedAudioPeers.size === 0;
          },
          // 録音中に相手が増減したら、録音ミックスへ足す/外す
          onRemoteStream: (peerId, stream) => {
            if (!recorder) return;
            if (stream) recorder.addRemote(peerId, stream);
            else recorder.removeRemote(peerId);
          },
          // 相手のカメラ映像が届いた/止まったら表示を更新する
          onRemoteVideo: () => renderVideos(),
        });
        $('join-screen').hidden = true;
        $('room-screen').hidden = false;
      } else if (msg.type === 'state') {
        state = msg.room;
        // サーバー時刻との差をゆるやかに補正
        serverOffsetMs = serverOffsetMs * 0.8 + (msg.serverTime - Date.now()) * 0.2;
        render();
      } else if (msg.type === 'signal') {
        if (voice) voice.handleSignal(msg.from, msg.data);
      } else if (msg.type === 'mc-change') {
        onMcChange(msg);
      } else if (msg.type === 'reaction') {
        showReaction(msg.label || msg.emoji);
        if (msg.kind) beatEngine.playCheer(msg.kind); // 全員の端末で合いの手の音を鳴らす
      } else if (msg.type === 'kicked') {
        alert('ホストにより退出させられました。');
        location.href = '/';
      } else if (msg.type === 'room-closed') {
        alert('ルームが終了しました。');
        location.href = '/';
      } else if (msg.type === 'host-transferred') {
        hostToken = msg.hostToken || hostToken;
        alert('ホスト権限があなたに移りました。');
      } else if (msg.type === 'error') {
        setError(msg.message || 'エラーが発生しました。');
        if (!selfId && ws) ws.close();
      }
    };
    ws.onclose = () => { $('conn-status').textContent = '切断されました。再読み込みしてください。'; };
  }

  function syncClock() {
    const ping = () => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping', t0: Date.now() })); };
    ping();
    setInterval(ping, 10000);
  }
  function send(obj) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }

  function nameOf(id) {
    const p = state && state.participants.find((x) => x.id === id);
    return p ? p.name : '—';
  }

  /**
   * MC交代スクラッチ（自動交代の先読み予約）。
   * DJが交代の合図で入れるスクラッチは、最後の1拍あたりから擦って
   * 次のMCの頭（小節頭）に繋ぐのが自然なので、交代時刻の少し前に
   * 鳴らし始める。交代時刻はサーバー時刻基準（beat.startedAt +
   * (turnStartBar + barsPerTurn) 小節）で全員が同じ値を計算できるため、
   * 全員の端末でほぼ同時に鳴る。
   */
  function scheduleAutoScratch() {
    const usable = state && state.beat.playing && state.beat.startedAt
      && state.autoScratch !== false && state.currentMcId && state.queue.length > 1;
    if (!usable) {
      if (scratchTimer) clearTimeout(scratchTimer);
      scratchTimer = null;
      scratchScheduleKey = null;
      return;
    }
    const barMs = (4 * 60 * 1000) / state.beat.bpm;
    const beatMs = barMs / 4;
    const switchAt = state.beat.startedAt + (state.turnStartBar + state.barsPerTurn) * barMs;
    const key = [state.beat.startedAt, state.turnStartBar, state.currentMcId].join(':');
    if (key === scratchScheduleKey) return; // 既に予約済み
    if (scratchTimer) clearTimeout(scratchTimer);
    scratchScheduleKey = key;
    // 最後の1拍ぶん擦って小節頭で終わる長さ（速いBPMでも短すぎないよう下限あり）
    const durSec = Math.min(0.7, Math.max(0.35, beatMs / 1000));
    const startAt = switchAt - durSec * 1000;
    const delayMs = startAt - serverNow();
    if (delayMs < -200) return; // 既に過ぎている（途中参加など）なら鳴らさない
    scratchTimer = setTimeout(() => {
      scratchTimer = null;
      // 予約後に状態が変わっていたら（手動交代・停止・OFF等）鳴らさない
      if (!state || !state.beat.playing || state.autoScratch === false) return;
      if ([state.beat.startedAt, state.turnStartBar, state.currentMcId].join(':') !== key) return;
      lastScratchPlayedAt = Date.now();
      beatEngine.playCheer('scratch', { durSec });
    }, Math.max(0, delayMs));
  }

  /**
   * サーバーからのMC交代通知。
   * 手動交代は予測できないので、指定された未来時刻（at）に合わせて鳴らす。
   * 自動交代は先読み予約で既に鳴らしているはずなので、
   * 直近に鳴らしていたら二重に鳴らさない（先読みが間に合わなかった場合の保険）。
   */
  function onMcChange(msg) {
    if (!state || !state.beat.playing || state.autoScratch === false) return;
    if (msg.reason === 'start') {
      // 開始の合図: 交代時と同じく、ビートの頭（at）で擦り終わるよう
      // 最後の1拍ぶん前から鳴らす。頭から鳴らすと最初のMCの出だしと
      // ぶつかるし、カウントイン代わりにもなる。
      const beatMs = (60 * 1000) / state.beat.bpm;
      let durSec = Math.min(0.7, Math.max(0.35, beatMs / 1000));
      const remainingMs = (msg.at || serverNow()) - serverNow();
      if (remainingMs < -1000) return; // 大きく遅れて届いた通知は鳴らさない
      if (remainingMs > 0) durSec = Math.min(durSec, Math.max(0.2, remainingMs / 1000));
      const delayMs = Math.max(0, remainingMs - durSec * 1000);
      lastScratchPlayedAt = Date.now() + delayMs;
      beatEngine.playCheer('scratch', { delaySec: delayMs / 1000, durSec });
      return;
    }
    if (Date.now() - lastScratchPlayedAt < 1500) return;
    const delayMs = (msg.at || serverNow()) - serverNow();
    if (delayMs < -1000) return; // 大きく遅れて届いた通知は鳴らさない
    // 手動交代もフル版ではなく、1拍に収まる短縮版を鳴らす。
    const beatMs = (60 * 1000) / state.beat.bpm;
    const durSec = Math.min(0.7, Math.max(0.35, beatMs / 1000));
    lastScratchPlayedAt = Date.now() + Math.max(0, delayMs);
    beatEngine.playCheer('scratch', { delaySec: Math.max(0, delayMs) / 1000, durSec });
  }

  /**
   * カメラON/OFF（各自自由・デフォルトOFF。観覧参加でも使える）。
   * 画質は控えめ（最大640x360・15fps）にして通信量とバッテリーに配慮する。
   * ON/OFFは VoiceMesh.setCameraTrack（replaceTrack）で切り替えるため
   * 再ネゴシエーションは起きない。状態はサーバー経由で全員に共有する。
   */
  async function setCamera(on) {
    const status = $('camera-status');
    if (on === cameraOn) return;
    if (!on) {
      cameraOn = false;
      if (voice) await voice.setCameraTrack(null);
      if (cameraStream) for (const t of cameraStream.getTracks()) t.stop();
      cameraStream = null;
      send({ type: 'camera', cameraOn: false });
      status.textContent = 'カメラはOFFです（各自自由）';
      updateCameraButton();
      renderVideos();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status.textContent = 'この端末のブラウザはカメラに対応していません';
      return;
    }
    status.textContent = 'カメラを起動しています…';
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: 'user',
          width: { ideal: 640, max: 640 },
          height: { ideal: 360, max: 360 },
          frameRate: { ideal: 15, max: 15 },
        },
      });
    } catch (err) {
      cameraStream = null;
      status.textContent = err && err.name === 'NotAllowedError'
        ? 'カメラを許可できませんでした。ブラウザの設定でカメラを許可してから、もう一度押してください'
        : 'カメラを起動できませんでした。他のアプリで使用中か確認して、もう一度押してください';
      return;
    }
    const track = cameraStream.getVideoTracks()[0];
    if (!track) {
      status.textContent = 'カメラを起動できませんでした';
      return;
    }
    // 端末側でカメラが止められたら（他アプリに奪われる等）OFFに戻す
    track.onended = () => { if (cameraOn) setCamera(false); };
    cameraOn = true;
    if (voice) await voice.setCameraTrack(track);
    send({ type: 'camera', cameraOn: true });
    status.textContent = 'カメラON中（あなたの映像が全員に届いています）';
    updateCameraButton();
    renderVideos();
  }
  function updateCameraButton() {
    const btn = $('camera-toggle');
    btn.textContent = cameraOn ? '📷 カメラOFF' : '📷 カメラON';
    btn.classList.toggle('camera-on', cameraOn);
  }

  /**
   * 映像表示: 今のMCが大きく映るメイン枠＋他の参加者は小さいサムネイル。
   * カメラOFFの人は名前/アイコンのプレースホルダー。自分の映像はミラー表示。
   * タイル要素は参加者ごとに使い回し、メイン/サムネイル間を移動させるだけ
   * なので、交代のたびに映像が途切れない。
   */
  function videoTileFor(p) {
    let tile = videoTiles.get(p.id);
    if (!tile) {
      const wrap = document.createElement('div');
      wrap.className = 'video-tile';
      const video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true; // iPhone Safariで全画面化せず再生する
      video.muted = true; // 音声は別経路（相手の声）で再生するので映像側は無音
      video.defaultMuted = true;
      // iOS Safariは属性でも指定しておく方が自動再生が安定する
      video.setAttribute('muted', '');
      video.setAttribute('playsinline', '');
      // ストリームが後から付いた/読み込みが終わったタイミングでも再生を試みる
      const tryPlayVideo = () => {
        if (video.srcObject && !video.hidden && video.paused) video.play().catch(() => {});
      };
      video.addEventListener('loadedmetadata', tryPlayVideo);
      video.addEventListener('canplay', tryPlayVideo);
      const placeholder = document.createElement('div');
      placeholder.className = 'video-placeholder';
      placeholder.innerHTML = '<div class="avatar">🎤</div><div class="ph-name"></div>';
      const label = document.createElement('div');
      label.className = 'video-label';
      wrap.append(video, placeholder, label);
      tile = { wrap, video, placeholder, label };
      videoTiles.set(p.id, tile);
    }
    return tile;
  }
  function renderVideos() {
    if (!state) return;
    const mainSlot = $('main-video-slot');
    const thumbs = $('video-thumbs');
    // メインは今のMC。いなければカメラONの人、それもいなければ自分
    const mainId = state.currentMcId
      || (state.participants.find((p) => p.cameraOn) || {}).id
      || selfId;
    const alive = new Set(state.participants.map((p) => p.id));
    for (const [id, tile] of [...videoTiles.entries()]) {
      if (!alive.has(id)) { tile.wrap.remove(); videoTiles.delete(id); }
    }
    for (const p of state.participants) {
      const tile = videoTileFor(p);
      const isSelf = p.id === selfId;
      const stream = isSelf
        ? (cameraOn ? cameraStream : null)
        : (p.cameraOn && voice ? voice.getRemoteVideoStream(p.id) : null);
      const showVideo = Boolean(stream);
      if (tile.video.srcObject !== (stream || null)) tile.video.srcObject = stream || null;
      tile.video.hidden = !showVideo;
      tile.video.classList.toggle('mirror', isSelf);
      tile.placeholder.hidden = showVideo;
      tile.placeholder.querySelector('.ph-name').textContent =
        p.cameraOn && !isSelf ? '映像を待っています…' : 'カメラOFF';
      tile.label.textContent = `${p.name}${isSelf ? '（あなた）' : ''}${state.currentMcId === p.id ? ' 🎤MC' : ''}`;
      tile.wrap.classList.toggle('mc', state.currentMcId === p.id);
      // メイン枠かサムネイル列へ（既にそこにあれば何もしない）
      const parent = p.id === mainId ? mainSlot : thumbs;
      if (tile.wrap.parentElement !== parent) parent.appendChild(tile.wrap);
    }
    // サムネイルは参加順に並べ直す（メインの人は除く）
    for (const p of state.participants) {
      if (p.id === mainId) continue;
      const tile = videoTiles.get(p.id);
      if (tile) thumbs.appendChild(tile.wrap);
    }
    // 配置（要素の移動）が終わってから再生を試みる。
    // iOS Safariは要素を移動すると再生が止まることがあるため、
    // 移動前にplay()しても止まったままになる場合がある。
    for (const tile of videoTiles.values()) {
      if (tile.video.srcObject && !tile.video.hidden && tile.video.paused) {
        tile.video.play().catch(() => {});
      }
    }
  }

  function render() {
    if (!state) return;
    const isHost = state.hostId === selfId;
    $('room-code').textContent = state.code;
    $('conn-status').textContent = `参加者 ${state.participants.length}/${state.maxParticipants}人`;
    history.replaceState(null, '', `?room=${state.code}`);

    const isMyTurn = state.currentMcId === selfId;
    $('now-mc-name').textContent = state.currentMcId ? nameOf(state.currentMcId) : 'キュー待ち';
    $('now-mc').classList.toggle('me', isMyTurn);
    $('next-mc').textContent = state.queue.length > 1 ? `次: ${nameOf(state.nextMcId)}` : '';
    const me = state.participants.find((p) => p.id === selfId);
    const mutedByHost = me && me.mutedByHost;
    const micOpen = isMyTurn && !mutedByHost && Boolean(localStream);
    if (voice) {
      voice.setPeers(state.participants.map((p) => p.id));
      voice.setMicEnabled(micOpen);
    }
    const currentMc = state.participants.find((p) => p.id === state.currentMcId);
    $('mic-state').textContent = isMyTurn
      ? (!localStream ? '⚠ あなたの番ですがマイクがありません（観覧参加中）'
        : mutedByHost ? 'ホストにミュートされています'
        : '🎤 あなたの番！マイクが開いています')
      : currentMc
        ? (!currentMc.hasMic ? `⚠ ${currentMc.name} はマイクなしで参加しています`
          : currentMc.mutedByHost ? `${currentMc.name} はホストにミュートされています`
          : `🎤 ${currentMc.name} のマイクが開いています`)
        : (!localStream ? '観覧参加中（マイクなし）' : 'マイクは自動ミュート中');
    $('mic-state').classList.toggle('open', micOpen);
    if (isMyTurn && lastAnnouncedMc !== selfId && navigator.vibrate) navigator.vibrate(120);
    lastAnnouncedMc = state.currentMcId;

    const inQueue = state.queue.includes(selfId);
    $('queue-toggle').textContent = inQueue ? 'キューから抜ける' : 'キューに入る（次に回る）';

    $('host-controls').hidden = !isHost;
    if (isHost) {
      $('beat-toggle').textContent = state.beat.playing ? 'ビート停止' : 'ビート開始';
      $('beat-pattern').value = state.beat.pattern;
      $('bpm').value = state.beat.bpm;
      $('bpm-value').textContent = state.beat.bpm;
      $('auto-scratch-toggle').checked = state.autoScratch !== false;
      // 自分のビート（機能フラグで丸ごと切り替え可能。将来は有料特典の判定に差し替え）
      $('custom-beat-box').hidden = !(state.features && state.features.customBeat);
      const customOpt = $('beat-pattern-custom');
      customOpt.disabled = !state.beat.custom;
      customOpt.textContent = state.beat.custom
        ? `自分のビート: ${state.beat.custom.name}`
        : '自分のビート（未設定）';
      if (state.beat.pattern === 'custom' && document.activeElement !== $('custom-beat-bpm')) {
        $('custom-beat-bpm').value = state.beat.bpm;
      }
      if (!customBeatBusy && state.beat.custom && !customBeatSelectedFile) {
        $('custom-beat-status').textContent =
          `入っているビート: ${state.beat.custom.name}（${(state.beat.custom.size / 1024 / 1024).toFixed(1)}MB）`;
      }
    }
    // 今鳴っている（鳴る予定の）ビート表示＋カスタムビートの事前読み込み。
    // 開始前に全員がダウンロード＋デコードしておくと、頭で揃って鳴りやすい
    const beatLabels = { 'boom-bap': 'BOOM BAP', trap: 'TRAP', lofi: 'LO-FI CHILL', drill: 'DRILL' };
    const loadState = (customBeatLoadState && state.beat.custom
      && customBeatLoadState.id === state.beat.custom.id) ? customBeatLoadState.status : null;
    if (state.beat.pattern === 'custom' && state.beat.custom && loadState === 'loading') {
      $('beat-source-label').textContent = '🎧 ビートを読み込んでいます…（読み込めたら途中から合流します）';
    } else if (state.beat.pattern === 'custom' && state.beat.custom && loadState === 'error') {
      $('beat-source-label').textContent =
        '⚠ ビートの読み込みに失敗しました。画面をタップするか、もう一度「このビートで開始」を押してください';
    } else if (state.beat.pattern === 'custom' && state.beat.custom) {
      $('beat-source-label').textContent = `🎧 自分のビート: ${state.beat.custom.name}（BPM ${state.beat.bpm}）`;
    } else if (state.beat.custom && loadState === 'loading') {
      $('beat-source-label').textContent =
        `ビート: ${beatLabels[state.beat.pattern] || state.beat.pattern}（自分のビートを読み込んでいます…）`;
    } else if (state.beat.custom) {
      $('beat-source-label').textContent =
        `ビート: ${beatLabels[state.beat.pattern] || state.beat.pattern}（自分のビート「${state.beat.custom.name}」も入っています）`;
    } else {
      $('beat-source-label').textContent = `ビート: ${beatLabels[state.beat.pattern] || state.beat.pattern}`;
    }
    if (state.beat.custom && beatEngine.customBeatId !== state.beat.custom.id
      && beatEngine.customLoadingId !== state.beat.custom.id) {
      const customId = state.beat.custom.id;
      beatEngine.loadCustomBeat(state.beat.custom.url, customId).then(() => {
        // 事前読み込みが終わった時点で既に再生中なら、途中位置から合流させる。
        // （これが無いと、読み込み失敗→再試行成功のときに無音のままになる）
        if (state && state.beat.playing && state.beat.pattern === 'custom'
          && state.beat.custom && state.beat.custom.id === customId) {
          beatEngine.scheduleKey = null;
          beatEngine.sync(state.beat, serverNow);
        }
      }).catch(() => { /* 失敗表示は onCustomStatus 側で行う */ });
    }

    const ul = $('participants');
    ul.innerHTML = '';
    for (const p of state.participants) {
      const li = document.createElement('li');
      const queuePos = state.queue.indexOf(p.id);
      li.innerHTML = `<span class="name"></span>
        ${p.isHost ? '<span class="badge">ホスト</span>' : ''}
        ${state.currentMcId === p.id ? '<span class="badge mc">MC</span>' : ''}
        ${queuePos >= 0 ? `<span class="badge">キュー${queuePos + 1}</span>` : ''}
        ${p.mutedByHost ? '<span class="badge">ミュート中</span>' : ''}
        ${state.currentMcId === p.id && p.hasMic && !p.mutedByHost ? '<span class="badge mic-open">🎤 マイク開いてます</span>' : ''}
        ${state.currentMcId === p.id && !p.hasMic ? '<span class="badge no-mic">マイクなし</span>' : ''}
        ${p.recording ? '<span class="badge recording">⏺ 録音中</span>' : ''}
        ${p.cameraOn ? '<span class="badge">📷 カメラON</span>' : ''}`;
      li.querySelector('.name').textContent = p.name + (p.id === selfId ? '（あなた）' : '');
      if (isHost && p.id !== selfId) {
        const muteBtn = document.createElement('button');
        muteBtn.textContent = p.mutedByHost ? 'ミュート解除' : 'ミュート';
        muteBtn.onclick = () => send({ type: 'mute', targetId: p.id, muted: !p.mutedByHost });
        const kickBtn = document.createElement('button');
        kickBtn.textContent = 'キック';
        kickBtn.onclick = () => { if (confirm(`${p.name} を退出させますか？`)) send({ type: 'kick', targetId: p.id }); };
        li.append(muteBtn, kickBtn);
      }
      ul.appendChild(li);
    }

    // 他の参加者が録音していたら知らせる（自分の録音はボタン表示で分かる）
    const othersRecording = state.participants.filter((p) => p.recording && p.id !== selfId);
    $('recording-banner').hidden = othersRecording.length === 0;
    if (othersRecording.length) {
      $('recording-banner').textContent =
        `⏺ ${othersRecording.map((p) => p.name).join('、')} が録音中です（あなたの声も録音されます）`;
    }

    renderVideos();
    beatEngine.sync(state.beat, serverNow);
    scheduleAutoScratch();
  }

  // 小節・拍カウント表示（サーバー時刻基準）
  function renderBar() {
    requestAnimationFrame(renderBar);
    if (!state || !state.beat.playing || !state.beat.startedAt) {
      $('bar-count').textContent = '小節 — / ' + (state ? state.barsPerTurn : 8);
      document.querySelectorAll('#beat-dots span').forEach((s) => s.classList.remove('on'));
      return;
    }
    const barMs = (4 * 60 * 1000) / state.beat.bpm;
    const elapsed = serverNow() - state.beat.startedAt;
    if (elapsed < 0) {
      $('bar-count').textContent = 'まもなく開始…';
      return;
    }
    const bar = Math.floor(elapsed / barMs);
    const beatInBar = Math.floor((elapsed % barMs) / (barMs / 4));
    const barInTurn = Math.min(state.barsPerTurn, Math.max(1, bar - state.turnStartBar + 1));
    $('bar-count').textContent = `小節 ${barInTurn} / ${state.barsPerTurn}`;
    document.querySelectorAll('#beat-dots span').forEach((s, i) => s.classList.toggle('on', i === beatInBar));
  }
  requestAnimationFrame(renderBar);

  function showReaction(emoji) {
    const el = $('reactions');
    el.textContent = emoji;
    clearTimeout(showReaction.timer);
    showReaction.timer = setTimeout(() => { el.textContent = ''; }, 1800);
  }

  /**
   * 録音（ボタンを押したときだけ、この端末で録る。自動録音はしない）。
   * ビート/スクラッチ/合いの手（BeatEngine master）＋相手の声
   * （VoiceMesh のリモートストリーム）＋自分の声（localStream）を
   * MediaStreamAudioDestinationNode にミックスして MediaRecorder で録る。
   * 自分の声はトラックを複製して常時有効にし、MCの番以外でも
   * 合いの手の声などが録音に入るようにする（相手への送信は従来どおり
   * 今のMCだけ）。音声合成の合いの手は録音に入らないため、録音中は
   * BeatEngine がフォルマント合成に切り替えてミックスへ入れる。
   */
  let recorder = null;
  let lastRecordUrl = null;
  let lastRecordFile = null;

  function pickRecordMime() {
    if (typeof MediaRecorder === 'undefined') return null;
    const candidates = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    for (const mime of candidates) {
      try { if (MediaRecorder.isTypeSupported(mime)) return mime; } catch { /* 次の候補へ */ }
    }
    return ''; // ブラウザ既定に任せる
  }
  function recordExt(mime) {
    if (mime.includes('mp4')) return 'm4a';
    if (mime.includes('ogg')) return 'ogg';
    return 'webm';
  }
  function recordStamp(d) {
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }
  function setRecordUi() {
    const btn = $('record-toggle');
    btn.textContent = recorder ? '⏹ 録音停止' : '⏺ 録音開始';
    btn.classList.toggle('recording', Boolean(recorder));
  }

  async function startRecording() {
    if (recorder) return;
    const mime = pickRecordMime();
    beatEngine.unlock();
    const ctx = beatEngine.ensureContext();
    await beatEngine.resume();
    if (mime === null || typeof ctx.createMediaStreamDestination !== 'function') {
      $('record-status').textContent = 'この端末のブラウザは録音に対応していません';
      return;
    }
    const dest = ctx.createMediaStreamDestination();
    const comp = ctx.createDynamicsCompressor(); // 音割れ防止
    const mix = ctx.createGain();
    mix.gain.value = 0.9;
    mix.connect(comp).connect(dest);
    const cleanups = [];
    const connectToMix = (node, gainValue) => {
      const g = ctx.createGain();
      g.gain.value = gainValue;
      node.connect(g).connect(mix);
      cleanups.push(() => { try { node.disconnect(g); } catch {} try { g.disconnect(); } catch {} });
      return g;
    };
    // ビート・スクラッチ・合いの手
    connectToMix(beatEngine.getRecordTap(), 0.9);
    // 自分の声（複製トラックを常時有効に。観覧参加なら入らない）
    let cloneTrack = null;
    if (localStream && localStream.getAudioTracks().length) {
      cloneTrack = localStream.getAudioTracks()[0].clone();
      cloneTrack.enabled = true;
      connectToMix(ctx.createMediaStreamSource(new MediaStream([cloneTrack])), 1);
    }
    const remoteNodes = new Map();
    const rec = {
      chunks: [],
      startedAt: Date.now(),
      timer: null,
      addRemote(peerId, stream) {
        if (remoteNodes.has(peerId) || !stream) return;
        try {
          const src = ctx.createMediaStreamSource(stream);
          const g = ctx.createGain();
          g.gain.value = 1;
          src.connect(g).connect(mix);
          remoteNodes.set(peerId, { src, g });
        } catch { /* つなげない相手は録音に入らない */ }
      },
      removeRemote(peerId) {
        const entry = remoteNodes.get(peerId);
        if (!entry) return;
        try { entry.src.disconnect(); } catch {}
        try { entry.g.disconnect(); } catch {}
        remoteNodes.delete(peerId);
      },
    };
    if (voice) for (const { peerId, stream } of voice.getRemoteStreams()) rec.addRemote(peerId, stream);

    let mr;
    try {
      mr = new MediaRecorder(dest.stream, mime ? { mimeType: mime } : undefined);
    } catch {
      cleanups.forEach((fn) => fn());
      if (cloneTrack) cloneTrack.stop();
      $('record-status').textContent = '録音を開始できませんでした';
      return;
    }
    rec.mr = mr;
    recorder = rec;
    mr.ondataavailable = (e) => { if (e.data && e.data.size) rec.chunks.push(e.data); };
    mr.onstop = () => {
      const durationSec = Math.round((Date.now() - rec.startedAt) / 1000);
      clearInterval(rec.timer);
      cleanups.forEach((fn) => fn());
      [...remoteNodes.keys()].forEach((peerId) => rec.removeRemote(peerId));
      if (cloneTrack) cloneTrack.stop();
      try { mix.disconnect(); comp.disconnect(); } catch {}
      beatEngine.setRecordingMode(false);
      recorder = null;
      send({ type: 'recording', recording: false });
      setRecordUi();
      const type = mr.mimeType || mime || 'audio/webm';
      const blob = new Blob(rec.chunks, { type });
      if (lastRecordUrl) URL.revokeObjectURL(lastRecordUrl);
      lastRecordUrl = URL.createObjectURL(blob);
      const filename = `cypher-${recordStamp(new Date(rec.startedAt))}.${recordExt(type)}`;
      try { lastRecordFile = new File([blob], filename, { type }); } catch { lastRecordFile = null; }
      const link = $('record-download');
      link.href = lastRecordUrl;
      link.download = filename;
      link.textContent = `⬇ 録音をダウンロード（${Math.floor(durationSec / 60)}分${durationSec % 60}秒・${(blob.size / 1024 / 1024).toFixed(1)}MB）`;
      $('record-share').hidden = !(lastRecordFile && navigator.canShare
        && navigator.canShare({ files: [lastRecordFile] }));
      $('record-result').hidden = false;
      $('record-status').textContent = '録音が終わりました。下から保存できます';
    };
    beatEngine.setRecordingMode(true);
    mr.start(1000);
    send({ type: 'recording', recording: true });
    setRecordUi();
    $('record-result').hidden = true;
    const tick = () => {
      const sec = Math.floor((Date.now() - rec.startedAt) / 1000);
      $('record-status').textContent =
        `⏺ 録音中 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}（参加者の声も録音されています）`;
    };
    tick();
    rec.timer = setInterval(tick, 500);
  }

  function stopRecording() {
    if (recorder && recorder.mr && recorder.mr.state !== 'inactive') recorder.mr.stop();
  }

  $('record-toggle').onclick = () => {
    if (recorder) stopRecording();
    else startRecording();
  };
  $('record-share').onclick = async () => {
    if (!lastRecordFile) return;
    try { await navigator.share({ files: [lastRecordFile], title: 'CYPHER 録音' }); } catch { /* キャンセル等 */ }
  };
  if (typeof MediaRecorder === 'undefined') {
    $('record-toggle').disabled = true;
    $('record-status').textContent = 'この端末のブラウザは録音に対応していません';
  }

  $('join-with-mic').onclick = () => join({ create: false, withMic: true });
  $('join-watch').onclick = () => join({ create: false, withMic: false });
  $('create-room').onclick = () => join({ create: true, withMic: true });
  $('camera-toggle').onclick = () => setCamera(!cameraOn);
  $('queue-toggle').onclick = () => {
    if (!state) return;
    send({ type: state.queue.includes(selfId) ? 'queue-leave' : 'queue-join' });
  };
  $('copy-link').onclick = async () => {
    const link = `${location.origin}${location.pathname}?room=${state ? state.code : ''}`;
    try { await navigator.clipboard.writeText(link); $('copy-link').textContent = 'コピーしました！'; }
    catch { prompt('招待リンクをコピーしてください', link); }
    setTimeout(() => { $('copy-link').textContent = '招待リンクをコピー'; }, 2000);
  };
  $('beat-toggle').onclick = () => { beatEngine.unlock(); send({ type: state && state.beat.playing ? 'beat-stop' : 'beat-start' }); };
  $('next-mc-btn').onclick = () => send({ type: 'next-mc' });
  $('auto-scratch-toggle').onchange = (e) => send({ type: 'auto-scratch-config', enabled: e.target.checked });
  $('beat-pattern').onchange = (e) => send({ type: 'beat-config', pattern: e.target.value });
  $('bpm').oninput = (e) => { $('bpm-value').textContent = e.target.value; };
  $('bpm').onchange = (e) => send({ type: 'beat-config', bpm: Number(e.target.value) });

  /**
   * 自分のビートを入れる（ホストのみ）。
   * ファイルを選んで「このビートで開始」を押すと、アップロードしてから
   * BPM付きで開始をサーバーへ送る。全員がダウンロード＋デコードする
   * 猶予として、開始は少し未来に予約される（サーバー側）。
   * 将来の有料化では、ここの入口とサーバー側の機能フラグで出し分ける。
   */
  const CUSTOM_BEAT_MAX_BYTES = 20 * 1024 * 1024;
  const CUSTOM_BEAT_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.flac', '.webm'];
  // iOSのファイル選択では名前から拡張子が取れない／形式が想定と違うことがあるため、
  // file.type からも拡張子を補う（最終判定はサーバーのマジックバイト検証）
  const CUSTOM_BEAT_TYPE_EXTS = {
    'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/x-mpeg': '.mp3',
    'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
    'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/m4a': '.m4a',
    'audio/aac': '.aac', 'audio/x-aac': '.aac',
    'audio/ogg': '.ogg', 'audio/flac': '.flac', 'audio/x-flac': '.flac',
    'audio/webm': '.webm',
  };
  function customBeatFileExt(file) {
    const ext = (file.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    if (CUSTOM_BEAT_EXTS.includes(ext)) return ext;
    return CUSTOM_BEAT_TYPE_EXTS[String(file.type || '').toLowerCase()] || ext;
  }
  function customBeatFileKey(file) { return `${file.name}:${file.size}:${file.lastModified}`; }
  function uploadCustomBeat(file) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/rooms/${encodeURIComponent(state.code)}/custom-beat`);
      xhr.setRequestHeader('X-Host-Token', hostToken || '');
      const ext = customBeatFileExt(file);
      const uploadName = file.name.toLowerCase().endsWith(ext) ? file.name : file.name + ext;
      xhr.setRequestHeader('X-File-Name', encodeURIComponent(uploadName));
      if (file.type) xhr.setRequestHeader('Content-Type', file.type);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          $('custom-beat-status').textContent =
            `アップロード中… ${Math.round((e.loaded / e.total) * 100)}%`;
        }
      };
      xhr.onload = () => {
        let body = null;
        try { body = JSON.parse(xhr.responseText); } catch { /* JSONでなければ下で扱う */ }
        if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) resolve(body);
        else reject(new Error((body && body.message) || `アップロードに失敗しました（${xhr.status}）`));
      };
      xhr.onerror = () => reject(new Error('アップロードに失敗しました。通信を確認してください。'));
      xhr.send(file);
    });
  }
  $('custom-beat-file').onchange = (e) => {
    const file = e.target.files && e.target.files[0];
    customBeatSelectedFile = file || null;
    if (!file) return;
    const ext = customBeatFileExt(file);
    if (!CUSTOM_BEAT_EXTS.includes(ext)) {
      $('custom-beat-status').textContent = '対応形式は mp3 / wav / m4a / aac / ogg / flac / webm です。';
      customBeatSelectedFile = null;
      e.target.value = '';
      return;
    }
    if (file.size > CUSTOM_BEAT_MAX_BYTES) {
      $('custom-beat-status').textContent =
        `ファイルが大きすぎます（${(file.size / 1024 / 1024).toFixed(1)}MB / 上限20MB）。`;
      customBeatSelectedFile = null;
      e.target.value = '';
      return;
    }
    $('custom-beat-status').textContent =
      `選択中: ${file.name}（${(file.size / 1024 / 1024).toFixed(1)}MB）。「このビートで開始」を押してください`;
  };
  $('custom-beat-start').onclick = async () => {
    if (customBeatBusy || !state) return;
    beatEngine.unlock();
    const bpm = Math.min(200, Math.max(50, Math.round(Number($('custom-beat-bpm').value)) || 90));
    $('custom-beat-bpm').value = bpm;
    const file = customBeatSelectedFile;
    const alreadyUploaded = file && customBeatUploadedKey === customBeatFileKey(file) && state.beat.custom;
    if (!file && !state.beat.custom) {
      $('custom-beat-status').textContent = '先にビートのファイルを選んでください。';
      return;
    }
    customBeatBusy = true;
    $('custom-beat-start').disabled = true;
    try {
      let custom = state.beat.custom;
      if (file && !alreadyUploaded) {
        $('custom-beat-status').textContent = 'アップロード中… 0%';
        const uploaded = await uploadCustomBeat(file);
        customBeatUploadedKey = customBeatFileKey(file);
        custom = uploaded.custom || custom;
      }
      // 開始を送る前に、まず自分の端末でダウンロード＋デコードできるか確かめる。
      // ここで失敗したら無音で始めず、失敗を表示して止める。
      // 他の参加者は開始までの猶予＋途中合流で追いつく。
      if (custom && custom.url && custom.id) {
        $('custom-beat-status').textContent = 'ビートを読み込んでいます…';
        try {
          await Promise.race([
            beatEngine.loadCustomBeat(custom.url, custom.id),
            new Promise((_, reject) => setTimeout(
              () => reject(new Error('読み込みに時間がかかっています。通信を確認してもう一度押してください。')), 30000)),
          ]);
        } catch (err) {
          $('custom-beat-status').textContent =
            `ビートの読み込みに失敗しました。${err && err.message ? err.message : ''} もう一度「このビートで開始」を押すか、別のファイルで試してください。`;
          return;
        }
      }
      $('custom-beat-status').textContent = '全員に配っています。まもなく始まります…';
      send({ type: 'custom-beat-start', bpm });
    } catch (err) {
      $('custom-beat-status').textContent = err.message || 'アップロードに失敗しました。';
    } finally {
      customBeatBusy = false;
      $('custom-beat-start').disabled = false;
    }
  };
  // 合いの手（ガヤ）: 連打対策にクライアント側でも短いクールダウンを入れる
  let lastCheerAt = 0;
  document.querySelectorAll('.reaction-buttons button').forEach((btn) => {
    btn.onclick = () => {
      const now = Date.now();
      if (now - lastCheerAt < 700) return;
      lastCheerAt = now;
      beatEngine.unlock(); // タップのタイミングで音声を起こしておく
      send({ type: 'reaction', kind: btn.dataset.kind });
      document.querySelectorAll('.reaction-buttons button').forEach((b) => { b.disabled = true; });
      setTimeout(() => {
        document.querySelectorAll('.reaction-buttons button').forEach((b) => { b.disabled = false; });
      }, 700);
    };
  });
  // ビート音チェック（切り分け用）: 確認音を鳴らして AudioContext の状態を表示
  $('beat-check').onclick = async () => {
    const status = await beatEngine.testTone();
    $('beat-check-status').textContent = status === 'running'
      ? '確認音を鳴らしました。聞こえましたか？'
      : `音声が止まっています（${status}）。画面をタップしてもう一度どうぞ`;
  };
  // iPhoneで止められた相手音声・ビートは、画面タップのタイミングで再試行する
  const retryAudio = () => {
    if (voice) voice.retryRemoteAudio();
    beatEngine.unlock();
    // 止まっている映像（自分のプレビュー含む）もタップのタイミングで再試行
    for (const tile of videoTiles.values()) {
      if (tile.video.srcObject && !tile.video.hidden && tile.video.paused) {
        tile.video.play().catch(() => {});
      }
    }
  };
  document.addEventListener('pointerdown', retryAudio);
  document.addEventListener('touchend', retryAudio);
  $('audio-unlock').onclick = retryAudio;
  $('leave').onclick = () => {
    if (recorder && !confirm('録音中です。退室すると録音ファイルは保存されません。退室しますか？')) return;
    if (recorder) send({ type: 'recording', recording: false });
    if (cameraStream) for (const t of cameraStream.getTracks()) t.stop();
    if (voice) voice.close();
    if (ws) ws.close();
    location.href = '/';
  };
})();
