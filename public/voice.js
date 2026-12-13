'use strict';
/**
 * 音声・映像層（WebRTC メッシュ）。
 * Daily / LiveKit へ移行する場合は、このファイルの VoiceMesh を
 * 各 SDK を使う実装に差し替える。app.js からは同じインターフェース
 * (setPeers / handleSignal / setMicEnabled / setCameraTrack / close) で呼ぶ。
 *
 * カメラ: 接続作成時にビデオ用トランシーバー（sendrecv）を先に用意し、
 * カメラON/OFFは sender.replaceTrack() で切り替える。トラックの
 * 追加/削除のたびに再ネゴシエーション（offer/answerのやり直し）や
 * グレア（同時offer衝突）が起きないので、後からON/OFFしても安定する。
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
    constructor({ selfId, localStream, sendSignal, audioContainer, onRemoteAudioState, onRemoteStream, onRemoteVideo }) {
      this.selfId = selfId;
      this.localStream = localStream;
      this.sendSignal = sendSignal;
      this.audioContainer = audioContainer;
      this.onRemoteAudioState = onRemoteAudioState || (() => {});
      this.onRemoteStream = onRemoteStream || (() => {}); // 録音ミックス用
      this.onRemoteVideo = onRemoteVideo || (() => {}); // カメラ映像が届いた/止まった通知
      this.peers = new Map(); // peerId -> RTCPeerConnection
      this.remoteStreams = new Map(); // peerId -> 音声のみのMediaStream（録音用）
      this.remoteVideoStreams = new Map(); // peerId -> 映像のみのMediaStream（表示用）
      this.localVideoTrack = null; // カメラONのときだけ入る
    }

    /** 録音ミックス用: 現在つながっている相手の音声ストリーム一覧 */
    getRemoteStreams() {
      return [...this.remoteStreams.entries()].map(([peerId, stream]) => ({ peerId, stream }));
    }

    /** 表示用: 相手の映像ストリーム（届いていなければ null） */
    getRemoteVideoStream(peerId) {
      return this.remoteVideoStreams.get(peerId) || null;
    }

    /**
     * カメラのON/OFF。track を渡すと全員へ映像を送り、null で止める。
     * 事前に用意したビデオ用トランシーバーの sender を差し替えるだけなので
     * 再ネゴシエーションは不要。後から参加した相手にも createPeer で付く。
     */
    async setCameraTrack(track) {
      this.localVideoTrack = track || null;
      await Promise.all([...this.peers.values()].map((pc) => this.applyVideoTrack(pc)));
    }

    async applyVideoTrack(pc) {
      const transceiver = pc.getTransceivers().find((t) => t.receiver.track && t.receiver.track.kind === 'video')
        || pc.getTransceivers().find((t) => t.sender.track && t.sender.track.kind === 'video');
      if (!transceiver) return;
      try {
        await transceiver.sender.replaceTrack(this.localVideoTrack);
        if (this.localVideoTrack) {
          // 通信量・バッテリー配慮: 控えめなビットレート/フレームレートに制限
          const params = transceiver.sender.getParameters();
          if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
          params.encodings[0].maxBitrate = 300000; // 300kbps
          params.encodings[0].maxFramerate = 15;
          await transceiver.sender.setParameters(params).catch(() => {});
        }
      } catch (err) { console.warn('camera track switch failed', err); }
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
      // カメラ用トランシーバーを先に用意（デフォルトOFF＝トラックなし）。
      // 観覧参加でもカメラは使える。ON/OFFは replaceTrack で切り替える。
      const videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
      if (this.localVideoTrack) {
        videoTransceiver.sender.replaceTrack(this.localVideoTrack).catch(() => {});
      }
      pc.onicecandidate = (e) => {
        if (e.candidate) this.sendSignal(peerId, { kind: 'ice', candidate: e.candidate });
      };
      pc.ontrack = (e) => {
        if (!e.track) return;
        if (e.track.kind === 'video') {
          // 映像は表示用に映像のみのストリームとして保持する。
          // 相手がカメラOFFにするとトラックが mute になるので画面側へ知らせる
          // （表示/非表示の最終判断はサーバー状態の cameraOn で行う）。
          const stream = new MediaStream([e.track]);
          this.remoteVideoStreams.set(peerId, stream);
          this.onRemoteVideo(peerId, stream);
          e.track.onunmute = () => this.onRemoteVideo(peerId, stream);
          e.track.onmute = () => this.onRemoteVideo(peerId, stream);
          e.track.onended = () => {
            this.remoteVideoStreams.delete(peerId);
            this.onRemoteVideo(peerId, null);
          };
          return;
        }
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
        // 録音ミックスへ映像が混ざらないよう、音声のみのストリームにする
        const stream = new MediaStream([e.track]);
        el.srcObject = stream;
        this.remoteStreams.set(peerId, stream);
        this.onRemoteStream(peerId, stream);
        // iPhone Safari は自動再生を止めることがある。失敗したら画面側に知らせ、
        // タップ（ユーザー操作）のタイミングで retryRemoteAudio() から再試行する。
        this.tryPlay(peerId, el);
        e.track.onunmute = () => this.tryPlay(peerId, el);
        e.track.onmute = () => this.onRemoteAudioState(peerId, 'muted');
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
      if (this.remoteVideoStreams.delete(peerId)) this.onRemoteVideo(peerId, null);
      this.onRemoteAudioState(peerId, 'gone');
    }

    close() {
      for (const id of [...this.peers.keys()]) this.closePeer(id);
      if (this.localStream) for (const t of this.localStream.getTracks()) t.stop();
      if (this.localVideoTrack) { try { this.localVideoTrack.stop(); } catch {} this.localVideoTrack = null; }
    }
  }
  window.VoiceMesh = VoiceMesh;
})();
