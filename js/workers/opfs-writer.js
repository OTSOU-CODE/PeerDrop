/**
 * PeerDrop v2.0 — Dedicated OPFS Writer Worker (Zero RAM, No COOP/COEP Needed)
 */
let fileHandle = null;
let accessHandle = null;
let tempFileName = null;
let offset = 0;

self.addEventListener('message', async event => {
  const { id, type } = event.data || {};
  try {
    if (type === 'init') {
      tempFileName = event.data.fileName;
      const root = await navigator.storage.getDirectory();
      fileHandle = await root.getFileHandle(tempFileName, { create: true });
      accessHandle = await fileHandle.createSyncAccessHandle();
      accessHandle.truncate(0);
      offset = 0;
      self.postMessage({ id, ok: true });
    } else if (type === 'write') {
      if (!accessHandle) throw new Error('OPFS handle not initialized');
      const chunk = event.data.chunk;
      const written = accessHandle.write(chunk, { at: offset });
      offset += written;
      self.postMessage({ id, ok: true, offset });
    } else if (type === 'finish') {
      if (accessHandle) {
        accessHandle.flush();
        accessHandle.close();
        accessHandle = null;
      }
      self.postMessage({ id, ok: true, size: offset });
    } else if (type === 'abort') {
      if (accessHandle) {
        try { accessHandle.close(); } catch { /* ignore */ }
        accessHandle = null;
      }
      if (tempFileName) {
        const root = await navigator.storage.getDirectory();
        try { await root.removeEntry(tempFileName); } catch { /* ignore */ }
      }
      self.postMessage({ id, ok: true });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
