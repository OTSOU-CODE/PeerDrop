/**
 * PeerDrop v2.0 — Consented Video Streaming & Screen Sharing
 * Includes track.onended cleanup, video.srcObject clearing, and Safari/iOS fallback messaging.
 */
import { state } from '../state/store.js';

export function canCaptureVideoElement() {
  const v = document.createElement('video');
  return typeof v.captureStream === 'function' || typeof v.mozCaptureStream === 'function';
}

export function canShareScreen() {
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
}

export class MediaStreamManager {
  constructor(roomController, callbacks) {
    this.room = roomController;
    this.cb = callbacks;
    this.activeCalls = new Set();
    this.hiddenVideos = new Map();
  }

  requestVideoStream(fileMeta) {
    if (state.role === 'host') {
      const owner = state.guestConns.get(fileMeta.ownerId);
      if (owner?.conn?.open) {
        this.room.sendTo(owner.conn, { type: 'peer_wants_stream', fileId: fileMeta.id, requesterId: state.myId });
      }
    } else if (state.hostConn?.open) {
      this.room.sendTo(state.hostConn, { type: 'request_stream', fileId: fileMeta.id });
    }
    this.cb.onToast?.(`Requesting video stream for ${fileMeta.name}…`, 'info');
  }

  async sendVideoStreamToPeer(requesterId, fileId) {
    const file = state.mySharedFiles.get(fileId);
    if (!file || !state.peer || !state.members.has(requesterId)) return;
    if (!canCaptureVideoElement()) {
      this.cb.onToast?.('Your browser does not support video captureStream(). Ask the peer to download instead.', 'error');
      return;
    }
    try {
      const video = document.createElement('video');
      const url = URL.createObjectURL(file);
      video.src = url;
      video.muted = true;
      video.playsInline = true;
      await video.play();
      const stream = typeof video.captureStream === 'function' ? video.captureStream() : video.mozCaptureStream();
      const call = state.peer.call(requesterId, stream, { metadata: { kind: 'video', fileId, name: file.name } });
      this.activeCalls.add(call);
      this.hiddenVideos.set(call, { video, url, stream });

      const cleanup = () => {
        this.activeCalls.delete(call);
        const rec = this.hiddenVideos.get(call);
        if (rec) {
          this.hiddenVideos.delete(call);
          rec.stream.getTracks().forEach(t => t.stop());
          rec.video.pause();
          rec.video.src = '';
          URL.revokeObjectURL(rec.url);
        }
      };
      call.on('close', cleanup);
      call.on('error', cleanup);
      video.addEventListener('ended', () => { try { call.close(); } catch { /* ignore */ } cleanup(); });
    } catch {
      this.cb.onToast?.('Could not start video stream.', 'error');
    }
  }

  async toggleScreenShare() {
    if (state.screenStream) {
      this.stopScreenShare();
      return false;
    }
    if (!canShareScreen()) {
      this.cb.onToast?.('Screen sharing is not supported in this browser.', 'error');
      return false;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      state.screenStream = stream;
      this.cb.onScreenShareState?.(true);
      this.cb.onToast?.('Screen sharing started — OS notifications may be visible.', 'info');

      for (const [peerId] of state.members) {
        if (peerId === state.myId) continue;
        const call = state.peer.call(peerId, stream, { metadata: { kind: 'screen', name: 'Screen Share' } });
        this.activeCalls.add(call);
        call.on('close', () => this.activeCalls.delete(call));
      }

      const [videoTrack] = stream.getVideoTracks();
      if (videoTrack) {
        videoTrack.addEventListener('ended', () => this.stopScreenShare());
      }
      return true;
    } catch (err) {
      if (err?.name !== 'AbortError' && err?.name !== 'NotAllowedError') {
        this.cb.onToast?.('Could not start screen sharing.', 'error');
      }
      return false;
    }
  }

  stopScreenShare() {
    if (!state.screenStream) return;
    state.screenStream.getTracks().forEach(t => t.stop());
    state.screenStream = null;
    for (const call of Array.from(this.activeCalls)) {
      if (call.metadata?.kind === 'screen') {
        try { call.close(); } catch { /* ignore */ }
        this.activeCalls.delete(call);
      }
    }
    this.cb.onScreenShareState?.(false);
  }

  handleIncomingCall(call) {
    if (!state.members.has(call.peer)) {
      try { call.close(); } catch { /* ignore */ }
      return;
    }
    call.answer();
    call.on('stream', remoteStream => {
      state.activeVideoStreams.set(call.peer, remoteStream);
      const label = call.metadata?.kind === 'screen'
        ? `${state.members.get(call.peer)?.name || 'Peer'}'s Screen`
        : (call.metadata?.name || 'Video Stream');
      this.cb.onRemoteStream?.(label, remoteStream, call);
    });
    const cleanup = () => {
      state.activeVideoStreams.delete(call.peer);
      this.cb.onRemoteStreamClosed?.(call);
    };
    call.on('close', cleanup);
    call.on('error', cleanup);
  }

  stopAll() {
    this.stopScreenShare();
    for (const call of Array.from(this.activeCalls)) {
      try { call.close(); } catch { /* ignore */ }
    }
    this.activeCalls.clear();
  }
}
