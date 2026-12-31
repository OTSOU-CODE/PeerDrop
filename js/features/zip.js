/**
 * PeerDrop v2.0 — Store-Mode Streaming ZIP Builder (Zero Dependencies)
 * Creates standards-compliant uncompressed ZIP archives using CRC32.
 */
import { crc32Update } from './crypto.js';
import { sanitizeFilename } from '../utils/sanitize.js';

function u16(v) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v & 0xFFFF, true); return b; }
function u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); return b; }

export async function buildStoreZipBlob(entries) {
  const parts = [];
  const central = [];
  const enc = new TextEncoder();
  let offset = 0;
  const usedNames = new Set();

  for (const entry of entries) {
    let name = sanitizeFilename(entry.name);
    if (usedNames.has(name)) {
      const dot = name.lastIndexOf('.');
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : '';
      let n = 2;
      while (usedNames.has(`${base} (${n})${ext}`)) n++;
      name = `${base} (${n})${ext}`;
    }
    usedNames.add(name);

    const nameBytes = enc.encode(name);
    const data = new Uint8Array(await entry.file.arrayBuffer());
    const crc = crc32Update(0, data);

    // Local file header (30 bytes + name)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    localHeader.set([0x50, 0x4B, 0x03, 0x04], 0); // sig
    localHeader.set(u16(20), 4);                  // version needed
    localHeader.set(u16(0x0800), 6);              // UTF-8 flag
    localHeader.set(u16(0), 8);                   // STORE method
    localHeader.set(u16(0), 10);                  // mod time
    localHeader.set(u16(0x5421), 12);             // mod date
    localHeader.set(u32(crc), 14);
    localHeader.set(u32(data.length), 18);        // compressed size
    localHeader.set(u32(data.length), 22);        // uncompressed size
    localHeader.set(u16(nameBytes.length), 26);
    localHeader.set(u16(0), 28);                  // extra len
    localHeader.set(nameBytes, 30);

    parts.push(localHeader, data);

    // Central directory header (46 bytes + name)
    const cd = new Uint8Array(46 + nameBytes.length);
    cd.set([0x50, 0x4B, 0x01, 0x02], 0);
    cd.set(u16(20), 4);
    cd.set(u16(20), 6);
    cd.set(u16(0x0800), 8);
    cd.set(u16(0), 10);
    cd.set(u16(0), 12);
    cd.set(u16(0x5421), 14);
    cd.set(u32(crc), 16);
    cd.set(u32(data.length), 20);
    cd.set(u32(data.length), 24);
    cd.set(u16(nameBytes.length), 28);
    cd.set(u16(0), 30);
    cd.set(u16(0), 32);
    cd.set(u16(0), 34);
    cd.set(u16(0), 36);
    cd.set(u32(0), 38);
    cd.set(u32(offset), 42);
    cd.set(nameBytes, 46);
    central.push(cd);

    offset += localHeader.length + data.length;
  }

  let cdSize = 0;
  for (const c of central) { parts.push(c); cdSize += c.length; }

  const eocd = new Uint8Array(22);
  eocd.set([0x50, 0x4B, 0x05, 0x06], 0);
  eocd.set(u16(0), 4);
  eocd.set(u16(0), 6);
  eocd.set(u16(central.length), 8);
  eocd.set(u16(central.length), 10);
  eocd.set(u32(cdSize), 12);
  eocd.set(u32(offset), 16);
  eocd.set(u16(0), 20);
  parts.push(eocd);

  return new Blob(parts, { type: 'application/zip' });
}
