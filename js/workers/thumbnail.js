/**
 * PeerDrop v2.0 — Off-Main-Thread Thumbnail Worker (createImageBitmap + OffscreenCanvas WebP)
 */
const ALLOWED = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

self.addEventListener('message', async event => {
  const { id, file, maxWidth = 200 } = event.data || {};
  try {
    if (!file || !ALLOWED.has(file.type)) {
      self.postMessage({ id, ok: true, dataUrl: null });
      return;
    }
    if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') {
      self.postMessage({ id, ok: true, dataUrl: null });
      return;
    }
    const bitmap = await createImageBitmap(file, {
      resizeWidth: maxWidth,
      resizeQuality: 'medium'
    });
    const w = Math.max(1, Math.round(bitmap.width));
    const h = Math.max(1, Math.round(bitmap.height));
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();

    let blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.62 });
    if (blob.type !== 'image/webp') {
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.62 });
    }
    if (blob.size > 48 * 1024) {
      self.postMessage({ id, ok: true, dataUrl: null });
      return;
    }
    const reader = new FileReaderSync();
    const dataUrl = reader.readAsDataURL(blob);
    self.postMessage({ id, ok: true, dataUrl });
  } catch {
    self.postMessage({ id, ok: true, dataUrl: null });
  }
});
