'use strict';
/**
 * 音声層（WebRTC メッシュ）。
 * Daily / LiveKit へ移行する場合は、このファイルの VoiceMesh を
 * 各 SDK を使う実装に差し替える。app.js からは同じインターフェース
 * (setPeers / handleSignal / setMicEnabled / close) で呼ぶ。
 *
 * 注意: メッシュは参加者全員と直接つなぐ方式。12人だと1人あたり11接続になり
 * 端末・回線の負担が大きい。検証はまず8人程度までを推奨。
 * STUN のみでは繋がらない環境（厳しいNAT等）がある。本番では TURN が必要。
 */
(function () {
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    // TURN を用意したらここに追加する（資格情報はサーバーから短期発行するのが望ましい）
  ];

  class VoiceMesh {
    /**
     * @param {object} opts
     * @param {string} opts.selfId
     * @param {MediaStream|null} opts.localStream マイクなし観覧なら null
     * @param {(to:string, data:object)=>void} opts.sendSignal
     * @param {HTMLElement} opts.audioContainer リモート音声要素の置き場
     */
    constructor({ selfId, localStream, sendSignal, audioContainer, onRemoteAudioState, onRemoteStream }) {
      this.selfId = selfId;
      this.localStream = localStream;
      this.sendSignal = sendSignal;
      this.audioContainer = audioContainer;
      this.onRemoteAudioState = onRemoteAudioState || (() => {});
      this.onRemoteStream = onRemoteStream || (() => {}); // 録音ミックス用
      this.peers = new Map(); // peerId -> RTCPeerConnection
      this.remoteStreams = new Map(); // peerId -> MediaStream（録音用）
    }

    /** 録音ミックス用: 現在つながっている相手の音声ストリーム一覧 */
    getRemoteStreams() {
      return [...this.remoteStreams.entries()].map(([peerId, stream]) => ({ peerId, stream }));
    }

    /** 参加者一覧に合わせて接続を張る/切る。IDが小さい側が offer を出す（衝突回避） */
    setPeers(participantIds) {
      const wanted = new Set(participantIds.filter((id) => id !== this.selfId));
      for (const id of [...this.peers.keys()]) {
        if (!wanted.has(id)) this.closePeer(id);
      }
      for (const id of wanted) {
        if (!this.peers.has(id)) {
          const pc = this.createPeer(id);
          if (this.selfId < id) this.makeOffer(id, pc);
        }
      }
    }

    createPeer(peerId) {
      const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      this.peers.set(peerId, pc);
      if (this.localStream) {
        for (const track of this.localStream.getAudioTracks()) pc.addTrack(track, this.localStream);
      } else {
        // 観覧参加でも音声を受信できるよう受信専用トランシーバーを追加
        pc.addTransceiver('audio', { direction: 'recvonly' });
      }
      pc.onicecandidate = (e) => {
        if (e.candidate) this.sendSignal(peerId, { kind: 'ice', candidate: e.candidate });
      };
      pc.ontrack = (e) => {
        let el = this.audioContainer.querySelector(`[data-peer="${peerId}"]`);
        if (!el) {
          el = document.createElement('audio');
          el.autoplay = true;
          el.playsInline = true;
          el.dataset.peer = peerId;
          this.audioContainer.appendChild(el);
        }
        el.muted = false;
        el.volume = 1;
        const stream = e.streams[0] || (e.track ? new MediaStream([e.track]) : null);
        el.srcObject = stream;
        if (stream) {
          this.remoteStreams.set(peerId, stream);
          this.onRemoteStream(peerId, stream);
        }
        // iPhone Safari は自動再生を止めることがある。失敗したら画面側に知らせ、
        // タップ（ユーザー操作）のタイミングで retryRemoteAudio() から再試行する。
        this.tryPlay(peerId, el);
        if (e.track) {
          e.track.onunmute = () => this.tryPlay(peerId, el);
          e.track.onmute = () => this.onRemoteAudioState(peerId, 'muted');
        }
      };
      pc.onconnectionstatechange = () => {
        if (['failed', 'closed'].includes(pc.connectionState)) this.closePeer(peerId);
      };
      return pc;
    }

    async makeOffer(peerId, pc) {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this.sendSignal(peerId, { kind: 'offer', sdp: pc.localDescription });
      } catch (err) { console.warn('offer failed', err); }
    }

    async handleSignal(fromId, data) {
      if (!data) return;
      let pc = this.peers.get(fromId);
      if (!pc) pc = this.createPeer(fromId);
      try {
        if (data.kind === 'offer') {
          await pc.setRemoteDescription(data.sdp);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          this.sendSignal(fromId, { kind: 'answer', sdp: pc.localDescription });
        } else if (data.kind === 'answer') {
          await pc.setRemoteDescription(data.sdp);
        } else if (data.kind === 'ice' && data.candidate) {
          await pc.addIceCandidate(data.candidate).catch(() => {});
        }
      } catch (err) { console.warn('signal handling failed', err); }
    }

    tryPlay(peerId, el) {
      const p = el.play();
      if (p && p.catch) {
        p.then(() => this.onRemoteAudioState(peerId, 'playing'))
         .catch(() => this.onRemoteAudioState(peerId, 'blocked'));
      }
    }

    /** 画面タップ等のユーザー操作時に呼ぶ。止められた相手音声をまとめて再試行する */
    retryRemoteAudio() {
      this.audioContainer.querySelectorAll('audio[data-peer]').forEach((el) => {
        if (el.paused) this.tryPlay(el.dataset.peer, el);
      });
    }

    /** 今のMCのときだけ true。それ以外はトラック無効＝声が送られない */
    setMicEnabled(enabled) {
      if (!this.localStream) return;
      for (const track of this.localStream.getAudioTracks()) track.enabled = enabled;
    }

    closePeer(peerId) {
      const pc = this.peers.get(peerId);
      if (pc) { try { pc.close(); } catch {} this.peers.delete(peerId); }
      const el = this.audioContainer.querySelector(`[data-peer="${peerId}"]`);
      if (el) el.remove();
      if (this.remoteStreams.delete(peerId)) this.onRemoteStream(peerId, null);
      this.onRemoteAudioState(peerId, 'gone');
    }

    close() {
      for (const id of [...this.peers.keys()]) this.closePeer(id);
      if (this.localStream) for (const t of this.localStream.getTracks()) t.stop();
    }
  }
  window.VoiceMesh = VoiceMesh;
})();
