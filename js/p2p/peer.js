/**
 * PeerDrop v2.0 — PeerJS Lifecycle, ICE Monitoring, Reconnect & Duplicate-Tab Detection
 */
import {
  DEFAULT_ICE_SERVERS,
  MAX_ID_RETRIES,
  MAX_RECONNECT_ATTEMPTS
} from '../config.js';
import { getCustomTurnServer, loadConnectionSettings } from '../state/storage.js';
import { state } from '../state/store.js';
import { generateRoomCode } from '../utils/format.js';
import { classifyPeerError } from './protocol.js';

export function buildPeerConfig() {
  const settings = loadConnectionSettings();
  const iceServers = [...DEFAULT_ICE_SERVERS];
  const customTurn = getCustomTurnServer(settings);
  if (customTurn) iceServers.push(customTurn);

  const debugMode = new URLSearchParams(window.location.search).get('debug') === '1' ? 2 : 0;

  const cfg = {
    debug: debugMode,
    config: {
      iceServers,
      iceCandidatePoolSize: 2 // lean — avoid NAT pinhole exhaustion
    }
  };

  if (settings.brokerHost) {
    cfg.host = settings.brokerHost;
    cfg.path = settings.brokerPath || '/peerjs';
    cfg.secure = settings.brokerSecure;
    cfg.key = settings.brokerKey || 'peerjs';
    const portNum = parseInt(settings.brokerPort, 10);
    if (Number.isInteger(portNum) && portNum > 0 && portNum <= 65535) {
      cfg.port = portNum;
    }
  }

  return cfg;
}

/**
 * Monitor RTCPeerConnection ICE health, auto-attempt one restartIce(), and sample RTT/relay stats.
 */
export function attachIceMonitor(conn, peerId, { onStatus, onStats } = {}) {
  const pc = conn?.peerConnection;
  if (!pc || typeof pc.addEventListener !== 'function') return () => {};

  let restarted = false;
  let statsTimer = null;

  const onIceChange = () => {
    const s = pc.iceConnectionState;
    if (s === 'disconnected' || s === 'failed') {
      if (!restarted && typeof pc.restartIce === 'function') {
        restarted = true;
        try { pc.restartIce(); } catch { /* ignore */ }
      }
      onStatus?.(s);
    } else if (s === 'connected' || s === 'completed') {
      restarted = false;
      onStatus?.('connected');
    }
  };

  const pollStats = async () => {
    if (!conn.open || pc.connectionState === 'closed') return;
    try {
      const report = await pc.getStats();
      let selectedPair = null;
      const localCands = new Map();
      report.forEach(stat => {
        if (stat.type === 'local-candidate') localCands.set(stat.id, stat);
        if (stat.type === 'candidate-pair' && (stat.nominated || stat.selected) && stat.state === 'succeeded') {
          selectedPair = stat;
        }
      });
      if (selectedPair) {
        const local = localCands.get(selectedPair.localCandidateId);
        const relayed = local?.candidateType === 'relay';
        const rttMs = Number.isFinite(selectedPair.currentRoundTripTime)
          ? Math.round(selectedPair.currentRoundTripTime * 1000)
          : null;
        state.peerStats.set(peerId, { rttMs, relayed });
        onStats?.(peerId, { rttMs, relayed });
      }
    } catch {
      // stats unavailable on some browsers
    }
  };

  pc.addEventListener('iceconnectionstatechange', onIceChange);
  statsTimer = setInterval(pollStats, 5000);
  setTimeout(pollStats, 1200);

  return () => {
    pc.removeEventListener('iceconnectionstatechange', onIceChange);
    if (statsTimer) clearInterval(statsTimer);
  };
}

/**
 * Create a PeerJS instance with unavailable-id retries, open-init guard, and reconnect backoff.
 */
export function createManagedPeer(requestedId, handlers) {
  if (typeof globalThis.Peer !== 'function') {
    throw new Error('PeerJS library failed to load.');
  }

  let attempts = 0;
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let initialized = false;
  let activePeer = null;

  const stopTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const boot = idToUse => {
    const peer = new globalThis.Peer(idToUse, buildPeerConfig());
    activePeer = peer;
    state.peer = peer;

    peer.on('open', assignedId => {
      reconnectAttempts = 0;
      stopTimers();
      if (initialized) {
        handlers.onReconnected?.(assignedId);
        return;
      }
      initialized = true;
      state.myId = assignedId;
      handlers.onOpen?.(assignedId);
    });

    peer.on('connection', conn => {
      handlers.onConnection?.(conn);
    });

    peer.on('call', call => {
      handlers.onCall?.(call);
    });

    peer.on('disconnected', () => {
      if (state.leaveInProgress || peer.destroyed) return;
      handlers.onDisconnected?.();
      if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        handlers.onReconnectExhausted?.();
        return;
      }
      const delay = Math.min(16000, 1000 * Math.pow(2, reconnectAttempts)) + Math.floor(Math.random() * 500);
      reconnectAttempts++;
      stopTimers();
      reconnectTimer = setTimeout(() => {
        if (state.leaveInProgress || peer.destroyed) return;
        try { peer.reconnect(); } catch { /* ignore */ }
      }, delay);
    });

    peer.on('error', err => {
      if (state.leaveInProgress) return;
      const info = classifyPeerError(err);

      if (info.retryId && requestedId !== undefined && attempts < MAX_ID_RETRIES) {
        attempts++;
        try { peer.destroy(); } catch { /* ignore */ }
        const freshId = generateRoomCode();
        handlers.onRetryingId?.(freshId, attempts);
        boot(freshId);
        return;
      }

      handlers.onError?.(info, err);
    });

    peer.on('close', () => {
      stopTimers();
      if (!state.leaveInProgress) handlers.onClose?.();
    });
  };

  boot(requestedId);

  return {
    destroy() {
      stopTimers();
      try { activePeer?.destroy(); } catch { /* ignore */ }
      if (state.peer === activePeer) state.peer = null;
    },
    reconnectNow() {
      reconnectAttempts = 0;
      stopTimers();
      if (activePeer && !activePeer.destroyed && activePeer.disconnected) {
        try { activePeer.reconnect(); } catch { /* ignore */ }
      }
    }
  };
}

/**
 * Warn if the same room is already open in another tab of this browser.
 */
export function watchDuplicateTab(roomCode, onDuplicate) {
  if (typeof BroadcastChannel !== 'function' || !roomCode) return () => {};
  const tabId = Math.random().toString(36).slice(2);
  let bc;
  try {
    bc = new BroadcastChannel(`peerdrop-room-${roomCode}`);
  } catch {
    return () => {};
  }
  bc.onmessage = ev => {
    if (ev.data?.type === 'probe' && ev.data.tabId !== tabId) {
      bc.postMessage({ type: 'present', tabId });
    } else if (ev.data?.type === 'present' && ev.data.tabId !== tabId) {
      onDuplicate?.();
    }
  };
  bc.postMessage({ type: 'probe', tabId });
  return () => {
    try { bc.close(); } catch { /* ignore */ }
  };
}
