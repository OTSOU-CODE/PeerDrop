/**
 * PeerDrop v2.0 — Offline Zero-Dependency QR Code SVG Generator (ISO 18004 Byte Mode, ECC-L)
 * Keeps private room invite URLs & #E2EE keys strictly on-device (never sent to external APIs).
 * Supports Versions 1–8 (up to 192 UTF-8 bytes).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) {
      res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

// [version, size, totalDataBytes, ecPerBlock, blocks: [count, dataPerBlock][], alignCoords]
const SPECS = [
  null,
  [1, 21, 19,  7,  [[1, 19]],           []],
  [2, 25, 34,  10, [[1, 34]],           [6, 18]],
  [3, 29, 55,  15, [[1, 55]],           [6, 22]],
  [4, 33, 80,  20, [[1, 80]],           [6, 26]],
  [5, 37, 108, 26, [[1, 108]],          [6, 30]],
  [6, 41, 136, 18, [[2, 68]],           [6, 34]],
  [7, 45, 156, 20, [[2, 78]],           [6, 22, 38]],
  [8, 49, 194, 24, [[2, 97]],           [6, 24, 42]]
];

function bchFormat(bits5) {
  let d = bits5 << 10;
  for (let i = 14; i >= 10; i--) {
    if ((d >> i) & 1) d ^= 0x537 << (i - 10);
  }
  return ((bits5 << 10) | d) ^ 0x5412;
}

function bchVersion(ver) {
  let d = ver << 12;
  for (let i = 17; i >= 12; i--) {
    if ((d >> i) & 1) d ^= 0x1f25 << (i - 12);
  }
  return (ver << 12) | d;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const spec = SPECS.find(s => s && bytes.length + 2 <= s[2]);
  if (!spec) return null;

  const [ver, size, totalData, ecPerBlock, blockGroups, align] = spec;
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };

  // Byte mode indicator (0100) + 8-bit length (valid for versions 1–9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let cw = 0;
    for (let j = 0; j < 8; j++) cw = (cw << 1) | bits[i + j];
    codewords.push(cw);
  }
  const padBytes = [0xec, 0x11];
  let pi = 0;
  while (codewords.length < totalData) codewords.push(padBytes[pi++ % 2]);

  // Split blocks & compute RS ECC
  const dataBlocks = [];
  const ecBlocks = [];
  let cursor = 0;
  for (const [count, dLen] of blockGroups) {
    for (let i = 0; i < count; i++) {
      const blk = codewords.slice(cursor, cursor + dLen);
      cursor += dLen;
      dataBlocks.push(blk);
      ecBlocks.push(rsRemainder(blk, ecPerBlock));
    }
  }

  // Interleave
  const finalBytes = [];
  const maxData = Math.max(...dataBlocks.map(b => b.length));
  for (let i = 0; i < maxData; i++) {
    for (const b of dataBlocks) if (i < b.length) finalBytes.push(b[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const e of ecBlocks) finalBytes.push(e[i]);
  }

  // Build matrix & function-pattern mask
  const mat = Array.from({ length: size }, () => new Int8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (r, c, v) => {
    if (r >= 0 && c >= 0 && r < size && c < size) {
      mat[r][c] = v ? 1 : 0;
      reserved[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        const inPattern = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        setFunc(r, c, inPattern && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of align) {
    for (const ac of align) {
      if (reserved[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Dark module + format reservation
  setFunc(size - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) setFunc(8, i, false);
    if (!reserved[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) setFunc(8, size - 1 - i, false);
  for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, false);

  // Version info (v >= 7)
  if (ver >= 7) {
    const vb = bchVersion(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  // Place data bits (zigzag) + mask 0 ((r + c) % 2 === 0)
  const bitStream = [];
  for (const byte of finalBytes) {
    for (let i = 7; i >= 0; i--) bitStream.push((byte >> i) & 1);
  }
  let bi = 0;
  let up = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (reserved[r][c]) continue;
        const bit = bi < bitStream.length ? bitStream[bi++] : 0;
        mat[r][c] = bit ^ ((r + c) % 2 === 0 ? 1 : 0);
      }
    }
    up = !up;
  }

  // Write format info (ISO 18004: MSB bit 14 -> LSB bit 0; ECC L = 01, Mask 0 = 000)
  const fmt = bchFormat((0b01 << 3) | 0);
  const getBit = idx => (fmt >> idx) & 1;
  // Copy 1 (around top-left finder): bits 14..9 -> (8,0..5), 8 -> (8,7), 7 -> (8,8), 6 -> (7,8), 5..0 -> (5..0,8)
  for (let c = 0; c <= 5; c++) mat[8][c] = getBit(14 - c);
  mat[8][7] = getBit(8);
  mat[8][8] = getBit(7);
  mat[7][8] = getBit(6);
  for (let r = 5; r >= 0; r--) mat[r][8] = getBit(r);
  // Copy 2 (bottom-left vertical + top-right horizontal): 14..8 -> (size-1..size-7, 8), 7..0 -> (8, size-8..size-1)
  for (let i = 0; i < 7; i++) mat[size - 1 - i][8] = getBit(14 - i);
  for (let i = 0; i < 8; i++) mat[8][size - 8 + i] = getBit(7 - i);

  return { size, matrix: mat };
}

export function renderQrSvg(text) {
  const qr = encodeQrMatrix(text);
  if (!qr) return null;
  const quiet = 4;
  const total = qr.size + quiet * 2;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Room invite QR code');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('fill', '#FFFFFF');
  svg.appendChild(bg);

  let d = '';
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.matrix[r][c]) {
        d += `M${c + quiet},${r + quiet}h1v1h-1z`;
      }
    }
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#0A0A0B');
  svg.appendChild(path);
  return svg;
}
