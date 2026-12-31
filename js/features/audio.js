/**
 * PeerDrop v2.0 — Subtle Muted-by-Default Web Audio Cues
 */
import { state } from '../state/store.js';

let ctx = null;

function getCtx() {
  if (!state.soundEnabled) return null;
  if (typeof AudioContext !== 'function' && typeof webkitAudioContext !== 'function') return null;
  try {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC();
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  } catch {
    return null;
  }
}

export function playCue(kind) {
  const ac = getCtx();
  if (!ac) return;
  const now = ac.currentTime;
  const patterns = {
    join: [{ f: 440, d: 0.06, g: 0.03 }, { f: 554, d: 0.08, g: 0.03, t: 0.07 }],
    chat: [{ f: 587, d: 0.05, g: 0.025 }],
    file: [{ f: 523, d: 0.06, g: 0.03 }, { f: 659, d: 0.09, g: 0.03, t: 0.06 }],
    done: [{ f: 523, d: 0.07, g: 0.035 }, { f: 659, d: 0.07, g: 0.035, t: 0.07 }, { f: 784, d: 0.12, g: 0.035, t: 0.14 }]
  };
  const notes = patterns[kind];
  if (!notes) return;

  for (const n of notes) {
    try {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.f, now + (n.t || 0));
      gain.gain.setValueAtTime(0.0001, now + (n.t || 0));
      gain.gain.exponentialRampToValueAtTime(n.g, now + (n.t || 0) + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + (n.t || 0) + n.d);
      osc.connect(gain);
      gain.connect(ac.destination);
      osc.start(now + (n.t || 0));
      osc.stop(now + (n.t || 0) + n.d + 0.02);
    } catch {
      // ignore autoplay blocks
    }
  }
}
