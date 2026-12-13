'use strict';
/**
 * フリースタイル・サイファー オンラインMVP サーバー
 *
 * 役割:
 *  - 静的ファイル配信（public/）
 *  - WebSocket でルーム状態の「正本」を管理し、全参加者へ配信
 *  - WebRTC シグナリング（offer/answer/ICE）の中継
 * 音声そのものはブラウザ同士の WebRTC メッシュで流れる（サーバーは通らない）。
 * 将来 Daily / LiveKit へ移行する場合は、シグナリング中継と
 * クライアント側 public/voice.js を差し替える。ルーム状態管理はそのまま使える。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_PARTICIPANTS = Number(process.env.MAX_PARTICIPANTS || 12);
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 24 * 60 * 60 * 1000);
const EMPTY_ROOM_TTL_MS = Number(process.env.EMPTY_ROOM_TTL_MS || 30 * 60 * 1000);
const BARS_PER_TURN = Number(process.env.CYPHER_BARS_PER_TURN || 8);
const BEAT_START_DELAY_MS = Number(process.env.BEAT_START_DELAY_MS || 2000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const BEAT_PATTERNS = ['boom-bap', 'trap', 'lofi', 'drill'];
/**
 * 機能フラグ。将来「自分のビート」はホスト向け有料特典にする予定なので、
 * 環境変数 CUSTOM_BEAT=false で丸ごと無効化できる構造にしておく。
 * 有料化時はここを「ホストが有料プランかどうか」の判定に差し替える。
 */
const FEATURES = {
  customBeat: process.env.CUSTOM_BEAT !== 'false',
};
const CUSTOM_BEAT_MAX_BYTES = Number(process.env.CUSTOM_BEAT_MAX_BYTES || 20 * 1024 * 1024); // 20MB
// カスタムビートは全員がダウンロード＋デコードしてから鳴らすため、
// 内蔵ビートより開始までの猶予を長めに取る
const CUSTOM_BEAT_START_DELAY_MS = Number(process.env.CUSTOM_BEAT_START_DELAY_MS || 4000);
// 許可する音声形式（拡張子 -> Content-Type候補）。中身はマジックバイトでも検証する
const CUSTOM_BEAT_TYPES = {
  '.mp3': ['audio/mpeg', 'audio/mp3', 'audio/x-mpeg', 'audio/x-mp3'],
  '.wav': ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  '.m4a': ['audio/mp4', 'audio/x-m4a', 'audio/m4a'],
  '.aac': ['audio/aac', 'audio/x-aac'],
  '.ogg': ['audio/ogg'],
  '.oga': ['audio/ogg'],
  '.flac': ['audio/flac', 'audio/x-flac'],
  '.webm': ['audio/webm'],
};
// 合いの手（ガヤ）: kind -> 表示。音はクライアント側で kind ごとに生成する
const REACTIONS = {
  woo: { emoji: '🙌', label: 'フォー！' },
  yeah: { emoji: '🎤', label: 'Yeah!' },
  skrrr: { emoji: '💨', label: 'skrrr' },
  gaya: { emoji: '📣', label: 'がやー！' },
  ooh: { emoji: '😮', label: 'おおー！' },
  clap: { emoji: '👏', label: '👏' },
};
const REACTION_COOLDOWN_MS = 700; // 連打対策（参加者ごと）

const rooms = new Map(); // code -> room

function newId() { return crypto.randomBytes(8).toString('hex'); }
function newRoomCode() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 紛らわしい文字を除外
  let code;
  do {
    code = Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
  } while (rooms.has(code));
  return code;
}
function clampBpm(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(200, Math.max(50, n)) : 90;
}
function barDurationMs(bpm) { return (4 * 60 * 1000) / bpm; }

function createRoom() {
  const now = Date.now();
  const room = {
    code: newRoomCode(),
    createdAt: now,
    expiresAt: now + ROOM_TTL_MS,
    emptySince: now,
    hostId: null,
    // アップロード認証用トークン（ホスト本人にだけWSで渡す。ホスト交代でも同じ値）
    hostToken: crypto.randomBytes(24).toString('hex'),
    participants: new Map(), // id -> {id,name,joinedAt,mutedByHost,ws}
    queue: [],               // participant ids（入った順）
    currentMcId: null,
    turnStartBar: 0,
    turnSeq: 0,              // MC交代の通し番号（スクラッチ二重再生防止）
    autoScratch: true,       // MC交代時の自動スクラッチ（ホストが切替可）
    beat: { pattern: 'boom-bap', bpm: 90, playing: false, startedAt: null },
    // 自分のビート（ホストがアップロード）。ルーム単位でメモリに一時保存し、
    // ルーム終了・期限切れ・全員退室で削除する。1ルーム1ファイル（差し替え式）
    customBeat: null, // {id,name,size,contentType,data:Buffer,uploadedAt}
    customBeatUploading: false,
  };
  rooms.set(room.code, room);
  return room;
}

function currentBar(room, now = Date.now()) {
  if (!room.beat.playing || !room.beat.startedAt) return 0;
  const elapsed = now - room.beat.startedAt;
  if (elapsed < 0) return 0;
  return Math.floor(elapsed / barDurationMs(room.beat.bpm));
}
function nextMcId(room) {
  if (room.queue.length === 0) return null;
  const idx = room.queue.indexOf(room.currentMcId);
  if (idx === -1) return room.queue[0];
  return room.queue[(idx + 1) % room.queue.length];
}

function publicState(room) {
  return {
    type: 'state',
    serverTime: Date.now(),
    room: {
      code: room.code,
      expiresAt: room.expiresAt,
      hostId: room.hostId,
      maxParticipants: MAX_PARTICIPANTS,
      barsPerTurn: BARS_PER_TURN,
      participants: [...room.participants.values()].map((p) => ({
        id: p.id, name: p.name, joinedAt: p.joinedAt, mutedByHost: p.mutedByHost, hasMic: Boolean(p.hasMic),
        recording: Boolean(p.recording),
        cameraOn: Boolean(p.cameraOn),
        isHost: p.id === room.hostId,
      })),
      queue: [...room.queue],
      currentMcId: room.currentMcId,
      nextMcId: nextMcId(room),
      turnStartBar: room.turnStartBar,
      turnSeq: room.turnSeq,
      autoScratch: room.autoScratch,
      features: { ...FEATURES },
      beat: {
        ...room.beat,
        // カスタムビートのメタ情報（音声データ自体はHTTPで配る）。
        // id は推測困難なランダム値で、参加者だけが state 経由で知る
        custom: room.customBeat ? {
          id: room.customBeat.id,
          name: room.customBeat.name,
          size: room.customBeat.size,
          contentType: room.customBeat.contentType,
          url: `/api/rooms/${room.code}/custom-beat/${room.customBeat.id}`,
        } : null,
      },
    },
  };
}
function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}
function broadcast(room, obj) {
  const text = JSON.stringify(obj);
  for (const p of room.participants.values()) {
    if (p.ws.readyState === p.ws.OPEN) p.ws.send(text);
  }
}
function broadcastState(room) { broadcast(room, publicState(room)); }

/**
 * MC交代・ビート開始を全員へ通知する。クライアントは at（サーバー時刻）に
 * 合わせてスクラッチを鳴らすので、全員の端末でほぼ同時に聞こえる。
 * ビート停止中・自動スクラッチOFF・同一MCのままでは通知しない。
 * reason 'start'（ビート開始の合図）は fromId/toId が null でも通知する。
 */
function notifyMcChange(room, { fromId, toId, at, reason }) {
  if (!room.autoScratch || !room.beat.playing) return;
  if (reason !== 'start' && (!fromId || !toId || fromId === toId)) return;
  room.turnSeq += 1;
  broadcast(room, { type: 'mc-change', fromId, toId, at, reason, turnSeq: room.turnSeq });
}

function advanceMc(room, { resetTurnBar = true } = {}) {
  const next = nextMcId(room);
  room.currentMcId = next;
  if (resetTurnBar) room.turnStartBar = currentBar(room);
}

/** 8小節経過の自動交代（サーバー権威） */
function tickRooms() {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.beat.playing || room.queue.length === 0) continue;
    const bar = currentBar(room, now);
    if (room.currentMcId === null) {
      room.currentMcId = room.queue[0];
      room.turnStartBar = bar;
      broadcastState(room);
    } else if (bar >= room.turnStartBar + BARS_PER_TURN) {
      // 遅延で複数ターン分進んでいたら、その分だけ回す
      const fromId = room.currentMcId;
      const turns = Math.floor((bar - room.turnStartBar) / BARS_PER_TURN);
      for (let i = 0; i < turns; i++) room.currentMcId = nextMcId(room);
      room.turnStartBar += turns * BARS_PER_TURN;
      // 交代した小節頭のサーバー時刻（クライアントは少し前から先読み再生する）
      const boundaryAt = room.beat.startedAt + room.turnStartBar * barDurationMs(room.beat.bpm);
      broadcastState(room);
      notifyMcChange(room, { fromId, toId: room.currentMcId, at: boundaryAt, reason: 'auto' });
    }
  }
}
setInterval(tickRooms, 100).unref();

/** カスタムビートの削除（ルーム終了・期限切れ・全員退室時） */
function deleteCustomBeat(room) {
  room.customBeat = null;
  if (room.beat.pattern === 'custom') room.beat.pattern = 'boom-bap';
}

/** 有効期限切れ・空ルームの掃除 */
function cleanupRooms() {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const expired = now > room.expiresAt;
    const emptyTooLong = room.participants.size === 0 &&
      room.emptySince && now - room.emptySince > EMPTY_ROOM_TTL_MS;
    if (expired || emptyTooLong) {
      for (const p of room.participants.values()) {
        send(p.ws, { type: 'room-closed', reason: expired ? 'expired' : 'empty' });
        try { p.ws.close(); } catch { /* noop */ }
      }
      deleteCustomBeat(room);
      rooms.delete(code);
    }
  }
}
setInterval(cleanupRooms, 60 * 1000).unref();

function removeParticipant(room, participantId) {
  const wasCurrent = room.currentMcId === participantId;
  const queueIdx = room.queue.indexOf(participantId);
  let successor = null;
  if (wasCurrent && room.queue.length > 1 && queueIdx !== -1) {
    successor = room.queue[(queueIdx + 1) % room.queue.length];
  }
  room.participants.delete(participantId);
  room.queue = room.queue.filter((id) => id !== participantId);
  if (wasCurrent) {
    room.currentMcId = successor && successor !== participantId ? successor : (room.queue[0] || null);
    room.turnStartBar = currentBar(room);
  }
  if (room.hostId === participantId) {
    const rest = [...room.participants.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    room.hostId = rest.length ? rest[0].id : null;
    if (rest.length) send(rest[0].ws, { type: 'host-transferred', hostToken: room.hostToken });
  }
  if (room.participants.size === 0) {
    room.emptySince = Date.now();
    room.beat.playing = false;
    room.beat.startedAt = null;
    room.currentMcId = null;
    deleteCustomBeat(room); // 全員退室したらアップロードされた音源は残さない
  }
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
/** 音声ファイルのマジックバイト検証（拡張子・Content-Typeの詐称対策） */
function sniffAudioType(buf) {
  if (buf.length < 12) return null;
  const ascii = (start, len) => buf.toString('ascii', start, start + len);
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return '.wav';
  if (ascii(0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return '.mp3'; // ID3 / MP3フレーム同期
  if (ascii(4, 4) === 'ftyp') return '.m4a'; // M4A/MP4コンテナ
  if (ascii(0, 4) === 'OggS') return '.ogg';
  if (ascii(0, 4) === 'fLaC') return '.flac';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return '.webm'; // EBML
  if (ascii(0, 4) === 'ADIF') return '.aac';
  return null;
}

function jsonError(res, status, code, message) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: code, message }));
}

/**
 * 自分のビートのアップロード。
 * ホストだけ（X-Host-Token 認証）、形式・サイズ検証つき、ルーム単位で
 * メモリに一時保存する。差し替え時は古いファイルを捨てる。
 */
function handleCustomBeatUpload(req, res, code) {
  if (!FEATURES.customBeat) return jsonError(res, 403, 'feature-disabled', 'この機能は現在使えません。');
  const room = rooms.get(code);
  if (!room || Date.now() > room.expiresAt) return jsonError(res, 404, 'room-not-found', 'ルームが見つかりません。');
  const token = String(req.headers['x-host-token'] || '');
  const tokenOk = token.length === room.hostToken.length
    && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(room.hostToken));
  if (!tokenOk) return jsonError(res, 403, 'host-only', 'ホストだけがビートを入れられます。');
  if (room.customBeatUploading) return jsonError(res, 409, 'uploading', 'アップロード中です。少し待ってください。');

  let rawName = '';
  try { rawName = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { rawName = ''; }
  let name = path.basename(rawName).replace(/[ -]/g, '').slice(0, 100) || 'custom-beat';
  let ext = path.extname(name).toLowerCase();
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!CUSTOM_BEAT_TYPES[ext]) {
    // 拡張子が取れない場合はContent-Typeから補う（iOSのファイル選択対策）
    const byType = Object.keys(CUSTOM_BEAT_TYPES)
      .find((e) => CUSTOM_BEAT_TYPES[e].includes(contentType));
    if (byType) { ext = byType; name += ext; }
  }
  const allowedTypes = CUSTOM_BEAT_TYPES[ext];
  if (!allowedTypes) {
    return jsonError(res, 415, 'bad-type', '対応形式は mp3 / wav / m4a / aac / ogg / flac / webm です。');
  }
  // Content-Typeは端末・ブラウザで食い違うことがある（iOSでaudio/x-mpegや
  // video/mp4等になる）ため、ここでは弾かず、受信後の中身（マジックバイト）
  // 検証を正とする。中身が音声でなければそちらで拒否される。
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > CUSTOM_BEAT_MAX_BYTES) {
    return jsonError(res, 413, 'too-large', `ファイルが大きすぎます（上限${Math.round(CUSTOM_BEAT_MAX_BYTES / 1024 / 1024)}MB）。`);
  }

  room.customBeatUploading = true;
  const chunks = [];
  let total = 0;
  let rejected = false;
  req.on('data', (chunk) => {
    if (rejected) return;
    total += chunk.length;
    if (total > CUSTOM_BEAT_MAX_BYTES) {
      rejected = true;
      room.customBeatUploading = false;
      jsonError(res, 413, 'too-large', `ファイルが大きすぎます（上限${Math.round(CUSTOM_BEAT_MAX_BYTES / 1024 / 1024)}MB）。`);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    room.customBeatUploading = false;
    if (rejected) return;
    const data = Buffer.concat(chunks);
    if (data.length === 0) return jsonError(res, 400, 'empty', 'ファイルが空です。');
    const sniffed = sniffAudioType(data);
    // mp3/aac はフレーム同期が似るため同系統として許容する
    const family = (e) => (e === '.mp3' || e === '.aac' ? 'mpeg-audio' : e === '.oga' ? '.ogg' : e);
    if (!sniffed || family(sniffed) !== family(ext)) {
      return jsonError(res, 415, 'bad-type', '音声ファイルとして読み取れませんでした。形式を確認してください。');
    }
    if (!rooms.has(code)) return jsonError(res, 404, 'room-not-found', 'ルームが終了しました。');
    room.customBeat = {
      id: crypto.randomBytes(16).toString('hex'),
      name,
      size: data.length,
      contentType: allowedTypes[0],
      data,
      uploadedAt: Date.now(),
    };
    broadcastState(room); // 全員が事前にダウンロード・デコードできるように知らせる
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ok: true,
      custom: {
        id: room.customBeat.id, name, size: data.length,
        url: `/api/rooms/${room.code}/custom-beat/${room.customBeat.id}`,
      },
    }));
  });
  req.on('error', () => { room.customBeatUploading = false; });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz' || url.pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, serverTime: Date.now() }));
  }
  const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})$/);
  if (roomMatch) {
    const room = rooms.get(roomMatch[1].toUpperCase());
    res.writeHead(room ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(room
      ? { exists: true, code: room.code, participants: room.participants.size, maxParticipants: MAX_PARTICIPANTS, expiresAt: room.expiresAt }
      : { exists: false }));
  }
  // 自分のビート: ダウンロード（参加者だけが state 経由で知るランダムid必須）
  const customBeatGet = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})\/custom-beat\/([a-f0-9]{16,64})$/);
  if (customBeatGet && req.method === 'GET') {
    const room = rooms.get(customBeatGet[1].toUpperCase());
    const beat = room && room.customBeat;
    if (!beat || beat.id !== customBeatGet[2] || Date.now() > room.expiresAt) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not-found' }));
    }
    res.writeHead(200, {
      'Content-Type': beat.contentType,
      'Content-Length': beat.data.length,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(beat.name)}`,
      'Cache-Control': 'private, no-store',
    });
    return res.end(beat.data);
  }
  // 自分のビート: アップロード（ホストのみ。X-Host-Token で認証）
  const customBeatPost = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{4,12})\/custom-beat$/);
  if (customBeatPost && req.method === 'POST') {
    return handleCustomBeatUpload(req, res, customBeatPost[1].toUpperCase());
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  let me = null;   // {id, room}
  const joinTimeout = setTimeout(() => { if (!me) try { ws.close(); } catch {} }, 15000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    // 時刻同期（ビート同期のオフセット推定用）
    if (msg.type === 'ping') {
      return send(ws, { type: 'pong', t0: msg.t0, serverTime: Date.now() });
    }

    if (msg.type === 'join') {
      if (me) return;
      const name = String(msg.name || '').trim().slice(0, 24) || 'ゲスト';
      let room;
      if (msg.create) {
        room = createRoom();
      } else {
        room = rooms.get(String(msg.roomCode || '').trim().toUpperCase());
        if (!room) return send(ws, { type: 'error', code: 'room-not-found', message: 'ルームが見つかりません。コードを確認してください。' });
        if (Date.now() > room.expiresAt) return send(ws, { type: 'error', code: 'room-expired', message: 'このルームは有効期限が切れています。' });
        if (room.participants.size >= MAX_PARTICIPANTS) return send(ws, { type: 'error', code: 'room-full', message: `満員です（最大${MAX_PARTICIPANTS}人）。` });
      }
      const participant = { id: newId(), name, joinedAt: Date.now(), mutedByHost: false, hasMic: Boolean(msg.hasMic), recording: false, cameraOn: false, ws };
      room.participants.set(participant.id, participant);
      room.emptySince = null;
      if (!room.hostId) room.hostId = participant.id;
      me = { id: participant.id, room };
      clearTimeout(joinTimeout);
      send(ws, {
        type: 'joined', selfId: participant.id, isHost: room.hostId === participant.id,
        // アップロード認証用。ホスト本人にだけ渡す
        hostToken: room.hostId === participant.id ? room.hostToken : null,
      });
      broadcastState(room);
      return;
    }

    if (!me) return;
    const { room } = me;
    const isHost = room.hostId === me.id;
    const hostOnly = () => {
      if (!isHost) send(ws, { type: 'error', code: 'host-only', message: 'ホストだけが操作できます。' });
      return isHost;
    };

    switch (msg.type) {
      case 'queue-join':
        if (!room.queue.includes(me.id)) {
          room.queue.push(me.id);
          if (!room.currentMcId) { room.currentMcId = me.id; room.turnStartBar = currentBar(room); }
        }
        broadcastState(room);
        break;
      case 'queue-leave': {
        const wasCurrent = room.currentMcId === me.id;
        const idx = room.queue.indexOf(me.id);
        const successor = wasCurrent && room.queue.length > 1 ? room.queue[(idx + 1) % room.queue.length] : null;
        room.queue = room.queue.filter((id) => id !== me.id);
        if (wasCurrent) {
          room.currentMcId = successor || room.queue[0] || null;
          room.turnStartBar = currentBar(room);
        }
        broadcastState(room);
        break;
      }
      case 'beat-start':
        if (!hostOnly()) break;
        if (room.beat.pattern === 'custom' && (!FEATURES.customBeat || !room.customBeat)) {
          room.beat.pattern = 'boom-bap'; // 音源が無いまま無音で始まらないように
        }
        room.beat.playing = true;
        room.beat.startedAt = Date.now() // 未来に予約して全員で合わせる
          + (room.beat.pattern === 'custom' ? CUSTOM_BEAT_START_DELAY_MS : BEAT_START_DELAY_MS);
        room.turnStartBar = 0;
        if (room.queue.length && !room.queue.includes(room.currentMcId)) room.currentMcId = room.queue[0];
        broadcastState(room);
        // 開始の合図スクラッチ（クライアントはビートの頭で擦り終わるよう合わせる）
        notifyMcChange(room, { fromId: null, toId: room.currentMcId, at: room.beat.startedAt, reason: 'start' });
        break;
      case 'beat-stop':
        if (!hostOnly()) break;
        room.beat.playing = false;
        room.beat.startedAt = null;
        broadcastState(room);
        break;
      case 'beat-config': {
        if (!hostOnly()) break;
        if (BEAT_PATTERNS.includes(msg.pattern)) room.beat.pattern = msg.pattern;
        else if (msg.pattern === 'custom' && FEATURES.customBeat && room.customBeat) room.beat.pattern = 'custom';
        if (msg.bpm !== undefined) room.beat.bpm = clampBpm(msg.bpm);
        if (room.beat.playing) { // 変更は少し未来の小節頭から全員で再開
          room.beat.startedAt = Date.now()
            + (room.beat.pattern === 'custom' ? CUSTOM_BEAT_START_DELAY_MS : BEAT_START_DELAY_MS);
          room.turnStartBar = 0;
        }
        broadcastState(room);
        break;
      }
      case 'custom-beat-start': {
        // 「このビートで開始」: 自分のビート＋入力BPMで、未来予約して全員で合わせる
        if (!hostOnly()) break;
        if (!FEATURES.customBeat || !room.customBeat) {
          send(ws, { type: 'error', code: 'no-custom-beat', message: '先に自分のビートを入れてください。' });
          break;
        }
        room.beat.pattern = 'custom';
        if (msg.bpm !== undefined) room.beat.bpm = clampBpm(msg.bpm);
        room.beat.playing = true;
        // 全員のダウンロード＋デコード猶予のため内蔵ビートより長めに未来予約
        room.beat.startedAt = Date.now() + CUSTOM_BEAT_START_DELAY_MS;
        room.turnStartBar = 0;
        if (room.queue.length && !room.queue.includes(room.currentMcId)) room.currentMcId = room.queue[0];
        broadcastState(room);
        notifyMcChange(room, { fromId: null, toId: room.currentMcId, at: room.beat.startedAt, reason: 'start' });
        break;
      }
      case 'next-mc': {
        if (!hostOnly()) break;
        const fromId = room.currentMcId;
        if (room.queue.length > 1) advanceMc(room);
        broadcastState(room);
        // 手動交代は予測できないので、少し未来の時刻を指定して全員で合わせる
        notifyMcChange(room, { fromId, toId: room.currentMcId, at: Date.now() + 250, reason: 'manual' });
        break;
      }
      case 'auto-scratch-config':
        if (!hostOnly()) break;
        room.autoScratch = Boolean(msg.enabled);
        broadcastState(room);
        break;
      case 'mute': {
        if (!hostOnly()) break;
        const target = room.participants.get(String(msg.targetId || ''));
        if (target && target.id !== room.hostId) {
          target.mutedByHost = Boolean(msg.muted);
          broadcastState(room);
        }
        break;
      }
      case 'kick': {
        if (!hostOnly()) break;
        const target = room.participants.get(String(msg.targetId || ''));
        if (target && target.id !== room.hostId) {
          send(target.ws, { type: 'kicked' });
          removeParticipant(room, target.id);
          try { target.ws.close(); } catch { /* noop */ }
          broadcastState(room);
        }
        break;
      }
      case 'reaction': {
        const now = Date.now();
        if (now - (me.lastReactionAt || 0) < REACTION_COOLDOWN_MS) break; // 連打は無視
        const kind = String(msg.kind || '');
        const preset = REACTIONS[kind];
        if (preset) {
          me.lastReactionAt = now;
          broadcast(room, { type: 'reaction', kind, emoji: preset.emoji, label: preset.label, fromId: me.id });
        } else {
          // 旧クライアント互換: 絵文字だけのリアクション
          const emoji = String(msg.emoji || '').slice(0, 8);
          if (emoji) {
            me.lastReactionAt = now;
            broadcast(room, { type: 'reaction', emoji, label: emoji, fromId: me.id });
          }
        }
        break;
      }
      case 'recording': {
        // 録音中であることを全員に表示するための状態共有（音声自体は各端末で録る）
        const self = room.participants.get(me.id);
        if (self) {
          self.recording = Boolean(msg.recording);
          broadcastState(room);
        }
        break;
      }
      case 'camera': {
        // カメラON/OFFの状態共有（映像自体はWebRTCで直接流れる）。各自自由・デフォルトOFF
        const self = room.participants.get(me.id);
        if (self) {
          self.cameraOn = Boolean(msg.cameraOn);
          broadcastState(room);
        }
        break;
      }
      case 'signal': {
        // WebRTC シグナリング中継（Daily/LiveKit 移行時はここが不要になる）
        const target = room.participants.get(String(msg.to || ''));
        if (target) send(target.ws, { type: 'signal', from: me.id, data: msg.data });
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(joinTimeout);
    if (me && me.room.participants.has(me.id)) {
      removeParticipant(me.room, me.id);
      broadcastState(me.room);
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`cypher-online-mvp listening on http://${HOST}:${PORT}`);
});
