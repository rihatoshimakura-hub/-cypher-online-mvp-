/**
 * スモークテスト: サーバーを起動し、WebSocket クライアント2つで
 * ルーム作成→参加→キュー→ビート開始→自動交代→リアクション→手動交代 を検証する。
 * 実行: npm test
 * 注意: ブラウザ実機での WebRTC 音声通話はこのテストでは検証できない。
 */
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const PORT = 34567;
const base = `http://127.0.0.1:${PORT}`;
let failures = 0;
function check(label, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${label}`);
  if (!cond) failures += 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn('node', ['server.js'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: {
    ...process.env,
    PORT: String(PORT),
    CYPHER_BARS_PER_TURN: '1', // テスト用に1小節で交代
    BEAT_START_DELAY_MS: '200',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

function makeClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const client = { ws, messages: [], state: null, selfId: null, reactions: [], mcChanges: [] };
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    client.messages.push(msg);
    if (msg.type === 'state') client.state = msg.room;
    if (msg.type === 'joined') client.selfId = msg.selfId;
    if (msg.type === 'reaction') client.reactions.push(msg);
    if (msg.type === 'mc-change') client.mcChanges.push(msg);
  });
  client.send = (obj) => ws.send(JSON.stringify(obj));
  client.waitFor = async (pred, timeoutMs = 5000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred(client)) return true;
      await sleep(50);
    }
    return false;
  };
  return client;
}

try {
  // ヘルスチェック
  let health = null;
  for (let i = 0; i < 50 && !health; i++) {
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) health = await res.json();
    } catch { await sleep(100); }
  }
  check('ヘルスチェックが ok を返す', Boolean(health && health.ok));

  const indexRes = await fetch(`${base}/`);
  const indexHtml = await indexRes.text();
  check('トップページが配信される', indexRes.ok && indexHtml.includes('CYPHER'));
  check('ビート音チェックボタンがある', indexHtml.includes('id="beat-check"'));

  // iOS対策: ビートは MediaStreamDestination→<audio> 経由で、interrupted からも復帰する
  const beatJs = await (await fetch(`${base}/beat.js`)).text();
  check('ビート出力が<audio>要素経由になっている', beatJs.includes('createMediaStreamDestination'));
  check('AudioContextのinterrupted復帰処理がある', beatJs.includes("state !== 'running'"));

  // クライアントA: ルーム作成（ホスト）
  const a = makeClient();
  await new Promise((r) => a.ws.on('open', r));
  a.send({ type: 'join', create: true, name: 'ホストMC', hasMic: true });
  check('Aが入室し状態を受け取る', await a.waitFor((c) => c.selfId && c.state));
  const code = a.state.code;
  check('ルームコードが発行される', /^[A-Z0-9]{6}$/.test(code));
  check('Aがホストである', a.state.hostId === a.selfId);

  // ルーム情報API
  const info = await (await fetch(`${base}/api/rooms/${code}`)).json();
  check('ルーム情報APIが存在を返す', info.exists === true && info.participants === 1);

  // クライアントB: 招待コードで参加
  const b = makeClient();
  await new Promise((r) => b.ws.on('open', r));
  b.send({ type: 'join', roomCode: code, name: 'ゲストMC', hasMic: false });
  check('Bが同じルームに入る', await b.waitFor((c) => c.selfId && c.state && c.state.participants.length === 2));
  check('A側にも参加者2人が配信される', await a.waitFor((c) => c.state.participants.length === 2));

  check('マイク有無が参加者一覧に共有される',
    a.state.participants.find((p) => p.id === a.selfId)?.hasMic === true &&
    a.state.participants.find((p) => p.id === b.selfId)?.hasMic === false);

  // キュー参加
  a.send({ type: 'queue-join' });
  b.send({ type: 'queue-join' });
  check('両者のキューが共有される', await b.waitFor((c) => c.state.queue.length === 2));
  check('最初のMCがAである', b.state.currentMcId === a.selfId);
  check('次のMCがBである', b.state.nextMcId === b.selfId);

  // ビート開始（BPM240・1小節=1秒で自動交代を待つ）
  a.send({ type: 'beat-config', pattern: 'trap', bpm: 240 });
  await a.waitFor((c) => c.state.beat.pattern === 'trap' && c.state.beat.bpm === 240);
  a.send({ type: 'beat-start' });
  check('ビート開始が全員に配信される（未来予約）',
    await b.waitFor((c) => c.state.beat.playing && c.state.beat.startedAt > Date.now() - 1000));
  check('ビート開始で開始スクラッチ通知が全員に届く',
    await b.waitFor((c) => c.mcChanges.some((m) => m.reason === 'start' && m.fromId === null
      && m.toId === a.selfId && Math.abs(m.at - c.state.beat.startedAt) < 1000))
    && a.mcChanges.some((m) => m.reason === 'start'));

  // 自動交代: 1小節（1秒）+開始遅延0.2秒で B の番になる
  check('8小節相当（テストでは1小節）で自動交代する',
    await b.waitFor((c) => c.state.currentMcId === b.selfId, 4000));
  check('A側でも交代が見える', await a.waitFor((c) => c.state.currentMcId === b.selfId));
  check('自動交代でmc-change通知が全員に届く（スクラッチ用）',
    await b.waitFor((c) => c.mcChanges.some((m) => m.reason === 'auto' && m.fromId === a.selfId && m.toId === b.selfId))
    && a.mcChanges.some((m) => m.reason === 'auto'));

  // リアクション
  b.send({ type: 'reaction', emoji: '🔥' });
  check('リアクションが相手に届く', await a.waitFor((c) => c.reactions.some((r) => r.emoji === '🔥')));

  // 合いの手（ガヤ）: kind 付きで全員に届き、連打はクールダウンで無視される
  check('合いの手ボタンがある（スクラッチボタンは無し）', indexHtml.includes('data-kind="woo"') && indexHtml.includes('フォー！')
    && indexHtml.includes('data-kind="skrrr"') && !indexHtml.includes('data-kind="scratch"'));
  check('合いの手は音声合成＋フォルマント合成', beatJs.includes('speechSynthesis') && beatJs.includes('formantVoice'));
  check('スクラッチ音生成がある', beatJs.includes('scratchSound'));
  check('スクラッチはフル版約1.7秒・短い往復8回＋最後の長めの擦り',
    beatJs.includes('SCRATCH_FULL_DUR = 1.7') && beatJs.includes('strokeCount = full ? 8')
    && beatJs.includes('finalDur = full ? 0.45'));
  check('スクラッチは低く太いフォルマント＋針擦れ・レコードノイズ合成',
    beatJs.includes('210') && beatJs.includes('520') && beatJs.includes('クロスフェーダー・ゲート')
    && beatJs.includes('レコードノイズ') && beatJs.includes('out.connect(this.master)'));
  // MC交代スクラッチ: トグルUI・先読み予約・mc-change通知
  const appJs = await (await fetch(`${base}/app.js`)).text();
  check('交代スクラッチのトグルがある', indexHtml.includes('id="auto-scratch-toggle"'));
  check('交代スクラッチの先読み予約がある', appJs.includes('scheduleAutoScratch') && appJs.includes('mc-change'));
  check('開始スクラッチの再生処理がある', appJs.includes("msg.reason === 'start'"));
  check('開始・交代スクラッチは1拍の短縮版（durSec指定）',
    (appJs.match(/playCheer\('scratch', \{[^}]*durSec/g) || []).length >= 3);
  await sleep(800); // 直前のリアクションのクールダウン明けを待つ
  const before = a.reactions.length;
  b.send({ type: 'reaction', kind: 'gaya' });
  b.send({ type: 'reaction', kind: 'yeah' }); // 連打 → 無視されるはず
  check('合いの手が相手に届く', await a.waitFor((c) => c.reactions.some((r) => r.kind === 'gaya' && r.label === 'がやー！')));
  await sleep(300);
  check('合いの手の連打はクールダウンで無視される',
    a.reactions.length === before + 1 && !a.reactions.some((r) => r.kind === 'yeah'));

  // ホスト権限: B（非ホスト）のビート停止は拒否される
  b.send({ type: 'beat-stop' });
  await sleep(300);
  check('非ホストはビートを止められない', a.state.beat.playing === true);

  // ホストの手動交代とミュート
  a.send({ type: 'next-mc' });
  check('ホストの手動交代が効く', await b.waitFor((c) => c.state.currentMcId === a.selfId));
  check('手動交代でもmc-change通知が届く（未来時刻指定）',
    await b.waitFor((c) => c.mcChanges.some((m) => m.reason === 'manual' && m.at > Date.now() - 1000)));
  // 交代スクラッチOFF: 自動交代が起きても通知が来ない／非ホストは切り替えられない
  a.send({ type: 'auto-scratch-config', enabled: false });
  check('ホストが交代スクラッチをOFFにできる', await b.waitFor((c) => c.state.autoScratch === false));
  b.send({ type: 'auto-scratch-config', enabled: true });
  await sleep(300);
  check('非ホストは交代スクラッチを切り替えられない', b.state.autoScratch === false);
  const mcChangeCountOff = b.mcChanges.length;
  await sleep(1300); // 1小節=1秒なので自動交代が起きるはず
  check('OFF中は交代してもmc-change通知が来ない', b.mcChanges.length === mcChangeCountOff);
  // OFF中はビート開始でも開始スクラッチ通知が来ない
  const mcChangeCountOffStart = b.mcChanges.length;
  a.send({ type: 'beat-stop' });
  await b.waitFor((c) => c.state.beat.playing === false);
  a.send({ type: 'beat-start' });
  await b.waitFor((c) => c.state.beat.playing === true);
  await sleep(300);
  check('OFF中はビート開始しても開始スクラッチ通知が来ない', b.mcChanges.length === mcChangeCountOffStart);
  a.send({ type: 'auto-scratch-config', enabled: true });
  check('ホストが交代スクラッチをONに戻せる', await b.waitFor((c) => c.state.autoScratch === true));
  a.send({ type: 'mute', targetId: b.selfId, muted: true });
  check('ホストのミュートが反映される',
    await b.waitFor((c) => c.state.participants.find((p) => p.id === b.selfId)?.mutedByHost === true));

  // 録音（手動ボタン）: UI・ミックス経路・録音中状態の共有
  check('録音ボタンと注意表示がある', indexHtml.includes('id="record-toggle"')
    && indexHtml.includes('録音はボタンを押したときだけ')
    && indexHtml.includes('参加者の声も録音'));
  check('録音ミックスの実装がある', appJs.includes('MediaRecorder')
    && appJs.includes('createMediaStreamDestination') && appJs.includes('getRemoteStreams')
    && appJs.includes('getRecordTap') && beatJs.includes('setRecordingMode'));
  const voiceJs = await (await fetch(`${base}/voice.js`)).text();
  check('相手の声ストリーム取得インターフェースがある', voiceJs.includes('getRemoteStreams'));
  a.send({ type: 'recording', recording: true });
  check('録音中であることが全員に共有される',
    await b.waitFor((c) => c.state.participants.find((p) => p.id === a.selfId)?.recording === true));
  a.send({ type: 'recording', recording: false });
  check('録音停止も全員に共有される',
    await b.waitFor((c) => c.state.participants.find((p) => p.id === a.selfId)?.recording === false));

  // カメラ（各自自由・デフォルトOFF）: UI・映像トラック切替・状態共有
  check('カメラボタンと映像ステージがある', indexHtml.includes('id="camera-toggle"')
    && indexHtml.includes('📷 カメラON') && indexHtml.includes('id="main-video-slot"')
    && indexHtml.includes('id="video-thumbs"'));
  check('カメラは控えめ画質（640x360・15fps）で取得する', appJs.includes('frameRate: { ideal: 15, max: 15 }')
    && appJs.includes('width: { ideal: 640, max: 640 }') && appJs.includes('playsInline'));
  check('映像トラックはreplaceTrackで切り替える（再ネゴシエーション不要）',
    voiceJs.includes('setCameraTrack') && voiceJs.includes('replaceTrack')
    && voiceJs.includes("addTransceiver('video'") && voiceJs.includes('getRemoteVideoStream'));
  check('カメラ初期状態はOFFで全員に共有される',
    b.state.participants.every((p) => p.cameraOn === false));
  b.send({ type: 'camera', cameraOn: true }); // 観覧参加（マイクなし）でもカメラは使える
  check('カメラONが全員に共有される',
    await a.waitFor((c) => c.state.participants.find((p) => p.id === b.selfId)?.cameraOn === true));
  b.send({ type: 'camera', cameraOn: false });
  check('カメラOFFも全員に共有される',
    await a.waitFor((c) => c.state.participants.find((p) => p.id === b.selfId)?.cameraOn === false));
  // ローカルプレビュー表示バグの再発防止:
  // プレースホルダーのdisplay:flexがhidden属性を上書きすると映像が覆われる
  const stylesCss = await (await fetch(`${base}/styles.css`)).text();
  check('hidden属性がCSSのdisplay指定に上書きされない',
    stylesCss.includes('[hidden]') && stylesCss.includes('display:none !important'));
  check('自分の映像はcameraStreamをタイルに接続して再生する',
    appJs.includes('cameraOn ? cameraStream : null')
    && appJs.includes("setAttribute('playsinline'")
    && appJs.includes('loadedmetadata'));

  // シグナリング中継
  a.send({ type: 'signal', to: b.selfId, data: { kind: 'offer', sdp: 'dummy' } });
  check('WebRTCシグナリングが中継される',
    await b.waitFor((c) => c.messages.some((m) => m.type === 'signal' && m.from === a.selfId)));

  // ビート停止と退室・ホスト移譲
  a.send({ type: 'beat-stop' });
  check('ホストがビートを停止できる', await b.waitFor((c) => c.state.beat.playing === false));
  a.ws.close();
  check('ホスト退室でBに権限が移る', await b.waitFor((c) => c.state.hostId === b.selfId));
  b.ws.close();
} finally {
  server.kill();
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
