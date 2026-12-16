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
    CUSTOM_BEAT_START_DELAY_MS: '300',
    CUSTOM_BEAT_MAX_BYTES: '1048576', // テスト用に上限1MB
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

function makeClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  const client = { ws, messages: [], state: null, selfId: null, hostToken: null, reactions: [], mcChanges: [] };
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    client.messages.push(msg);
    if (msg.type === 'state') client.state = msg.room;
    if (msg.type === 'joined') { client.selfId = msg.selfId; client.hostToken = msg.hostToken; }
    if (msg.type === 'host-transferred' && msg.hostToken) client.hostToken = msg.hostToken;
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
  check('フォー！/Yeah!/skrrrは本人の声サンプル（base64埋め込み・音声合成なし・master経由）',
    beatJs.includes('CHEER_SAMPLES_B64') && beatJs.includes('base64ToArrayBuffer')
    && beatJs.includes('preloadCheerSamples') && !beatJs.includes('cheers/woo.mp3')
    && beatJs.includes('src.connect(gain).connect(this.master)')
    && !beatJs.includes("text: 'Woo!'") && !beatJs.includes("text: 'Yeah!'"));
  check('index.htmlがbeat.jsより前にcheers.jsを読み込む',
    indexHtml.indexOf('/cheers.js') >= 0
    && indexHtml.indexOf('/cheers.js') < indexHtml.indexOf('/beat.js'));
  {
    // cheers.js（テキスト）が配信され、base64がmp3としてデコードできる
    const res = await fetch(`${base}/cheers.js`);
    const cheersJs = await res.text();
    check('声サンプル cheers.js が配信される', res.ok && cheersJs.includes('CHEER_SAMPLES_B64'));
    for (const name of ['woo', 'yeah', 'skrrr']) {
      const m = cheersJs.match(new RegExp(`${name}:((?:\\s*'[^']*'\\s*\\+?)+),`));
      const b64 = m ? [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]).join('') : '';
      const buf = Buffer.from(b64, 'base64');
      check(`声サンプル ${name} のbase64がmp3にデコードできる`,
        buf.length > 5000 && buf.length < 100000 && buf.slice(0, 3).toString('latin1') === 'ID3');
    }
  }
  check('自動スクラッチは合成スクラッチを直接鳴らす（サンプル再生なし）',
    !beatJs.includes('playScratchSample') && !beatJs.includes('683321')
    && beatJs.includes('自動スクラッチは合成スクラッチ（scratchSound）を直接鳴らす'));
  check('スクラッチ音生成がある', beatJs.includes('scratchSound'));
  check('スクラッチはフル版約1.7秒・短い往復8回＋最後の長めの擦り',
    beatJs.includes('SCRATCH_FULL_DUR = 1.7') && beatJs.includes('strokeCount = full ? 8')
    && beatJs.includes('finalDur = full ? 0.45'));
  check('スクラッチは低音寄り（120↔300Hz）フォルマント＋針擦れ・レコードノイズ合成',
    beatJs.includes('const low = 120') && beatJs.includes('const high = 300')
    && beatJs.includes('クロスフェーダー・ゲート')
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
  check('DJ風背景はCSSのみで操作を邪魔しない',
    stylesCss.includes('body::before') && stylesCss.includes('repeating-radial-gradient')
    && stylesCss.includes('body::after') && stylesCss.includes('clip-path:polygon')
    && stylesCss.includes('pointer-events:none')
    && stylesCss.includes('prefers-reduced-motion')
    && !stylesCss.includes('url('));
  check('自分の映像はcameraStreamをタイルに接続して再生する',
    appJs.includes('cameraOn ? cameraStream : null')
    && appJs.includes("setAttribute('playsinline'")
    && appJs.includes('loadedmetadata'));

  // 自分のビート（ホストのアップロード→全員へ配信→同期ループ再生）
  check('自分のビートのUIと注意表示がある', indexHtml.includes('id="custom-beat-file"')
    && indexHtml.includes('id="custom-beat-bpm"') && indexHtml.includes('このビートで開始')
    && indexHtml.includes('自分のビートか、許可のある音源だけ入れてください'));
  check('カスタムビートはデコードしてループ再生し録音経路(master)を通る',
    beatJs.includes('loadCustomBeat') && beatJs.includes('decodeAudioData')
    && beatJs.includes('src.loop = true') && beatJs.includes('syncCustomBeat')
    && appJs.includes('uploadCustomBeat') && appJs.includes('custom-beat-start'));
  check('読み込み中・失敗が表示され、失敗時はID3除去で再試行する（無音で始めない）',
    beatJs.includes('stripId3v2') && beatJs.includes('decodeAudioDataCompat')
    && beatJs.includes('onCustomStatus') && beatJs.includes('customRetryCount')
    && appJs.includes('ビートを読み込んでいます') && appJs.includes('読み込みに失敗しました')
    && appJs.includes('途中位置から合流'));
  check('機能フラグがstateで共有される（有料化の土台）',
    b.state.features && b.state.features.customBeat === true);
  check('ホストにだけアップロード用トークンが渡る', Boolean(a.hostToken) && !b.hostToken);
  // 最小のWAV（無音0.1秒）を生成
  const makeWav = () => {
    const sampleRate = 8000; const samples = 800;
    const buf = Buffer.alloc(44 + samples * 2);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write('WAVE', 8);
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(samples * 2, 40);
    return buf;
  };
  const wav = makeWav();
  const uploadBeat = (token, filename, body, contentType) => fetch(`${base}/api/rooms/${code}/custom-beat`, {
    method: 'POST',
    headers: {
      'X-Host-Token': token || '',
      'X-File-Name': encodeURIComponent(filename),
      'Content-Type': contentType,
    },
    body,
  });
  const badTokenRes = await uploadBeat('wrong-token', 'beat.wav', wav, 'audio/wav');
  check('ホスト以外（トークン不一致）はアップロードできない', badTokenRes.status === 403);
  const badTypeRes = await uploadBeat(a.hostToken, 'beat.txt', wav, 'text/plain');
  check('対応外の形式は拒否される', badTypeRes.status === 415);
  const fakeRes = await uploadBeat(a.hostToken, 'beat.mp3', Buffer.from('not audio at all........'), 'audio/mpeg');
  check('中身が音声でないファイルは拒否される（マジックバイト検証）', fakeRes.status === 415);
  const bigRes = await uploadBeat(a.hostToken, 'beat.wav', Buffer.alloc(1048577), 'audio/wav');
  check('サイズ上限を超えたら拒否される', bigRes.status === 413);
  // iOSではContent-Typeが食い違うことがあるため、中身が正しければ受け付ける
  const oddCtRes = await uploadBeat(a.hostToken, 'beat.wav', wav, 'audio/x-mpeg');
  check('Content-Typeが食い違っても中身が音声なら受け付ける', oddCtRes.ok);
  const noExtRes = await uploadBeat(a.hostToken, 'beat', wav, 'audio/wav');
  const noExtBody = await noExtRes.json();
  check('拡張子が無くてもContent-Typeから補って受け付ける',
    noExtRes.ok && noExtBody.custom.name === 'beat.wav');
  const upRes = await uploadBeat(a.hostToken, 'my beat.wav', wav, 'audio/wav');
  const upBody = await upRes.json();
  check('ホストが自分のビートをアップロードできる', upRes.ok && upBody.ok && upBody.custom.size === wav.length);
  check('アップロードが全員に共有される（事前読み込み用）',
    await b.waitFor((c) => c.state.beat.custom && c.state.beat.custom.name === 'my beat.wav'
      && c.state.beat.custom.url.includes('/custom-beat/')));
  const dlRes = await fetch(`${base}${b.state.beat.custom.url}`);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  check('参加者がカスタムビートをダウンロードできる', dlRes.ok && dlBuf.equals(wav));
  const dlBadRes = await fetch(`${base}/api/rooms/${code}/custom-beat/${'0'.repeat(32)}`);
  check('推測したidではダウンロードできない', dlBadRes.status === 404);
  // このビートで開始（BPM入力が8小節交代の計算に使われる）
  const mcStartBefore = b.mcChanges.filter((m) => m.reason === 'start').length;
  a.send({ type: 'custom-beat-start', bpm: 120 });
  check('自分のビートで開始できBPMが反映される',
    await b.waitFor((c) => c.state.beat.pattern === 'custom' && c.state.beat.playing
      && c.state.beat.bpm === 120 && c.state.beat.startedAt > Date.now() - 1000));
  check('カスタムビート開始でも開始スクラッチ通知が届く',
    await b.waitFor((c) => c.mcChanges.filter((m) => m.reason === 'start').length > mcStartBefore));
  // 内蔵ビートへ切り替え戻し
  a.send({ type: 'beat-config', pattern: 'lofi', bpm: 80 });
  check('内蔵ビートへ切り替え戻せる',
    await b.waitFor((c) => c.state.beat.pattern === 'lofi' && c.state.beat.bpm === 80
      && c.state.beat.custom && c.state.beat.custom.name === 'my beat.wav'));
  a.send({ type: 'beat-config', pattern: 'custom', bpm: 120 });
  check('ビート選択から自分のビートへ切り替えられる',
    await b.waitFor((c) => c.state.beat.pattern === 'custom' && c.state.beat.bpm === 120));

  // シグナリング中継
  a.send({ type: 'signal', to: b.selfId, data: { kind: 'offer', sdp: 'dummy' } });
  check('WebRTCシグナリングが中継される',
    await b.waitFor((c) => c.messages.some((m) => m.type === 'signal' && m.from === a.selfId)));

  // ビート停止と退室・ホスト移譲
  a.send({ type: 'beat-stop' });
  check('ホストがビートを停止できる', await b.waitFor((c) => c.state.beat.playing === false));
  a.ws.close();
  check('ホスト退室でBに権限が移る', await b.waitFor((c) => c.state.hostId === b.selfId));
  check('ホスト交代でアップロード用トークンも移る', await b.waitFor((c) => Boolean(c.hostToken)));
  b.ws.close();
} finally {
  server.kill();
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
