'use strict';
(function () {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const inviteCode = (params.get('room') || '').toUpperCase();

  let ws = null;
  let selfId = null;
  let state = null;
  let localStream = null;
  let voice = null;
  let serverOffsetMs = 0; // serverTime - clientTime の推定
  const beatEngine = new BeatEngine();
  let lastAnnouncedMc = null;
  const blockedAudioPeers = new Set();

  const serverNow = () => Date.now() + serverOffsetMs;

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
        ${state.currentMcId === p.id && !p.hasMic ? '<span class="badge no-mic">マイクなし</span>' : ''}`;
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

    beatEngine.sync(state.beat, serverNow);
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

  $('join-with-mic').onclick = () => join({ create: false, withMic: true });
  $('join-watch').onclick = () => join({ create: false, withMic: false });
  $('create-room').onclick = () => join({ create: true, withMic: true });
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
  $('beat-pattern').onchange = (e) => send({ type: 'beat-config', pattern: e.target.value });
  $('bpm').oninput = (e) => { $('bpm-value').textContent = e.target.value; };
  $('bpm').onchange = (e) => send({ type: 'beat-config', bpm: Number(e.target.value) });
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
  const retryAudio = () => { if (voice) voice.retryRemoteAudio(); beatEngine.unlock(); };
  document.addEventListener('pointerdown', retryAudio);
  document.addEventListener('touchend', retryAudio);
  $('audio-unlock').onclick = retryAudio;
  $('leave').onclick = () => {
    if (voice) voice.close();
    if (ws) ws.close();
    location.href = '/';
  };
})();
