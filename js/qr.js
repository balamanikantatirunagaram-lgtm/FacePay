/**
 * Minimalist, dependency-free QR Code generator (ISO/IEC 18004).
 * Supports Byte mode, ECC Level M, Versions 1-10 (up to 213 UTF-8 bytes).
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
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

// Version specs: [totalDataBytes, ecPerBlock, [[count, dataBytes], ...]]
const VERSION_SPECS = {
  M: [
    null,
    [16, 10, [[1, 16]]],
    [28, 16, [[1, 28]]],
    [44, 26, [[1, 44]]],
    [64, 18, [[2, 32]]],
    [86, 24, [[2, 43]]],
    [108, 16, [[4, 27]]],
    [124, 18, [[4, 31]]],
    [154, 22, [[2, 38], [2, 39]]],
    [182, 22, [[3, 36], [2, 37]]],
    [216, 26, [[4, 43], [1, 44]]],
  ],
  H: [
    null,
    [9, 17, [[1, 9]]],
    [16, 28, [[1, 16]]],
    [26, 22, [[2, 13]]],
    [36, 16, [[4, 9]]],
    [46, 22, [[2, 11], [2, 12]]],
    [60, 28, [[4, 15]]],
    [66, 26, [[4, 13], [1, 14]]],
    [86, 26, [[4, 14], [2, 15]]],
    [100, 24, [[4, 12], [4, 13]]],
    [122, 28, [[6, 15], [2, 16]]],
  ],
};

const ALIGNMENT_POSITIONS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function chooseVersion(byteLen, ecc = 'M') {
  const specs = VERSION_SPECS[ecc];
  for (let v = 1; v <= 10; v++) {
    const capBits = specs[v][0] * 8;
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= capBits) return v;
  }
  throw new Error(`Payload too long for QR Version 1-10 (${ecc}).`);
}

function encodeDataCodewords(bytes, version, ecc = 'M') {
  const [totalDataBytes] = VERSION_SPECS[ecc][version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode: Byte (0100)
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  // Data bytes
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalDataBytes * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalDataBytes);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | bits[i * 8 + b];
    }
    codewords[i] = byte;
  }

  let padToggle = 0;
  for (let i = bits.length / 8; i < totalDataBytes; i++) {
    codewords[i] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }

  return codewords;
}

function interleaveBlocks(dataCodewords, version, ecc = 'M') {
  const [, ecPerBlock, groups] = VERSION_SPECS[ecc][version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (const [count, dataLen] of groups) {
    for (let i = 0; i < count; i++) {
      const block = dataCodewords.slice(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(block);
      ecBlocks.push(rsComputeEc(block, ecPerBlock));
    }
  }

  const out = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      out.push(ec[i]);
    }
  }
  return new Uint8Array(out);
}

function formatBits(maskIdx, ecc = 'M') {
  // ECC M = 0b00, ECC H = 0b10
  const eccBits = ecc === 'H' ? 0b10 : 0b00;
  const data = (eccBits << 3) | maskIdx;
  let rem = data << 10;
  const gen = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version) {
  let rem = version << 12;
  const gen = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= gen << (i - 12);
  }
  return (version << 12) | rem;
}

function buildMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Int8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    modules[r][c] = val ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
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
  const alignPos = ALIGNMENT_POSITIONS[version];
  for (const r of alignPos) {
    for (const c of alignPos) {
      if (isFunc[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Dark module
  setFunc(size - 8, 8, 1);

  // Reserve format info areas
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFunc[8][size - 1 - i] = 1;
    isFunc[size - 1 - i][8] = 1;
  }

  // Version info for V7+
  if (version >= 7) {
    const vBits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunc };
}

function placeData(modules, isFunc, codewords) {
  const size = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let up = true;

  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          modules[r][c] = bit;
        }
      }
    }
    up = !up;
  }
}

function applyMaskAndFormat(modules, isFunc, maskIdx, ecc = 'M') {
  const size = modules.length;
  const fn = MASK_FNS[maskIdx];
  const out = modules.map((row) => new Int8Array(row));

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && fn(r, c)) {
        out[r][c] ^= 1;
      }
    }
  }

  const fmt = formatBits(maskIdx, ecc);
  for (let i = 0; i <= 5; i++) out[8][i] = (fmt >>> i) & 1;
  out[8][7] = (fmt >>> 6) & 1;
  out[8][8] = (fmt >>> 7) & 1;
  out[7][8] = (fmt >>> 8) & 1;
  for (let i = 9; i < 15; i++) out[14 - i][8] = (fmt >>> i) & 1;

  for (let i = 0; i < 8; i++) out[8][size - 1 - i] = (fmt >>> i) & 1;
  for (let i = 8; i < 15; i++) out[size - 15 + i][8] = (fmt >>> i) & 1;

  return out;
}

function penaltyScore(grid) {
  const n = grid.length;
  let score = 0;

  // Rule 1: 5+ consecutive same color
  for (let r = 0; r < n; r++) {
    let runRow = 1;
    let runCol = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === grid[r][c - 1]) {
        runRow++;
        if (runRow === 5) score += 3;
        else if (runRow > 5) score += 1;
      } else runRow = 1;

      if (grid[c][r] === grid[c - 1][r]) {
        runCol++;
        if (runCol === 5) score += 3;
        else if (runCol > 5) score += 1;
      } else runCol = 1;
    }
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 4: dark ratio
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) dark += grid[r][c];
  }
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return score;
}

/**
 * Generate a QR code boolean matrix for a UTF-8 string.
 * @param {string} text
 * @returns {{ size: number, matrix: Int8Array[], version: number }}
 */
export function generateQrMatrix(text, ecc = 'M') {
  const bytes = new TextEncoder().encode(text);
  const version = chooseVersion(bytes.length, ecc);
  const dataCodewords = encodeDataCodewords(bytes, version, ecc);
  const finalCodewords = interleaveBlocks(dataCodewords, version, ecc);
  const { size, modules, isFunc } = buildMatrix(version);
  placeData(modules, isFunc, finalCodewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let m = 0; m < 8; m++) {
    const masked = applyMaskAndFormat(modules, isFunc, m, ecc);
    const s = penaltyScore(masked);
    if (s < bestScore) {
      bestScore = s;
      bestMask = m;
      bestGrid = masked;
    }
  }

  return { size, matrix: bestGrid, version };
}

/**
 * Render a QR code matrix onto a <canvas>.
 * @param {HTMLCanvasElement} canvas
 * @param {string} text
 * @param {object} [opts]
 * @param {number} [opts.scale=4]
 * @param {number} [opts.margin=2]
 * @param {string} [opts.ecc='M']
 * @param {string} [opts.darkColor='#0a0a0b']
 * @param {string} [opts.lightColor='#ffffff']
 */
export function renderQrToCanvas(canvas, text, opts = {}) {
  const {
    scale = 4,
    margin = 2,
    ecc = 'M',
    darkColor = '#0a0a0b',
    lightColor = '#ffffff',
  } = opts;

  const { size, matrix } = generateQrMatrix(text, ecc);
  const total = (size + margin * 2) * scale;
  canvas.width = total;
  canvas.height = total;

  const ctx = canvas.getContext('2d');
  ctx.fillStyle = lightColor;
  ctx.fillRect(0, 0, total, total);

  ctx.fillStyle = darkColor;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) {
        ctx.fillRect((c + margin) * scale, (r + margin) * scale, scale, scale);
      }
    }
  }
}
