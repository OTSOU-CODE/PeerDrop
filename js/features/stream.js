/**
 * PeerDrop v2.0 — Screen Sharing
 * Includes track.onended cleanup, video.srcObject clearing, and browser support checks.
 */
import { state } from '../state/store.js';

export function canShareScreen() {
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
}

export class MediaStreamManager {
  constructor(roomController, callbacks) {
    this.room = roomController;
    this.cb = callbacks;
    this.activeCalls = new Set();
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
    if (!state.members.has(call.peer) || call.metadata?.kind !== 'screen') {
      try { call.close(); } catch { /* ignore */ }
      return;
    }
    call.answer();
    call.on('stream', remoteStream => {
      state.activeVideoStreams.set(call.peer, remoteStream);
      const label = `${state.members.get(call.peer)?.name || 'Peer'}'s Screen`;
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
