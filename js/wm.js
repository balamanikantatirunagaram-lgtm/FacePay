// Hidden-payload engine: periodic spread-spectrum tile with self-synchronisation.
// Pure JS, no DOM. Works in Node, browsers and Web Workers.
export const N = 256;
const RMIN = 0.05, RMAX = 0.16;
export const NBITS = 224;
export const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789.@-_ |:';
export const MAX_CHARS = 30;

// ---------- deterministic params ----------
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const rnd = mulberry32(20261204);
const K = [];
for (let ky = 0; ky < N / 2; ky++) for (let kx = -N / 2; kx < N / 2; kx++) {
  if (ky === 0 && kx <= 0) continue;
  const r = Math.hypot(kx, ky) / N;
  if (r >= RMIN && r <= RMAX) K.push([kx, ky]);
}
const perm = K.map((_, i) => i);
for (let i = perm.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [perm[i], perm[j]] = [perm[j], perm[i]]; }
const NSYNC = Math.floor(K.length * 0.3);
const SYNC = perm.slice(0, NSYNC).map((i) => K[i]);
const DATA = perm.slice(NSYNC).map((i) => K[i]);
const PHI = SYNC.map(() => rnd() * 2 * Math.PI);
const PN = DATA.map(() => (rnd() < 0.5 ? 0 : 1));
const BITIDX = new Int32Array(DATA.length);
{ const a = DATA.map((_, i) => i % NBITS); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } a.forEach((v, i) => (BITIDX[i] = v)); }
const dph = (kx, ky) => ((kx * 0.37 + ky * 1.91) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
const idx = (kx, ky) => ((ky + N) % N) * N + ((kx + N) % N);
const SYNC_I = Int32Array.from(SYNC, ([x, y]) => idx(x, y));
const SYNC_IN = Int32Array.from(SYNC, ([x, y]) => idx(-x, -y));
const DATA_I = Int32Array.from(DATA, ([x, y]) => idx(x, y));
const DATA_IN = Int32Array.from(DATA, ([x, y]) => idx(-x, -y));
const SYNC_C = Float64Array.from(PHI, Math.cos), SYNC_S = Float64Array.from(PHI, Math.sin);
const DATA_P = Float64Array.from(DATA, ([x, y]) => dph(x, y));
// bins used for the periodicity-energy score
const SET_I = new Int32Array([...K.map(([x, y]) => idx(x, y)), ...K.map(([x, y]) => idx(-x, -y))]);
const NOISE_I = (() => { const a = []; for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const fy = (y < N / 2 ? y : y - N) / N, fx = (x < N / 2 ? x : x - N) / N; const r = Math.hypot(fx, fy); if (r > 0.22 && r < 0.42) a.push(y * N + x); } return Int32Array.from(a); })();

// ---------- FFT ----------
const twCache = new Map();
function tw(n) { let t = twCache.get(n); if (!t) { const c = new Float64Array(n / 2), s = new Float64Array(n / 2); for (let i = 0; i < n / 2; i++) { c[i] = Math.cos((2 * Math.PI * i) / n); s[i] = Math.sin((2 * Math.PI * i) / n); } const rev = new Uint32Array(n); const bits = Math.log2(n); for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; } t = { c, s, rev }; twCache.set(n, t); } return t; }
function fft1(re, im, n, inv) {
  const { c, s, rev } = tw(n);
  for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  const sg = inv ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, step = n / len;
    for (let i = 0; i < n; i += len) for (let j = 0, k = 0; j < half; j++, k += step) {
      const wr = c[k], wi = sg * s[k];
      const a = i + j, b = a + half;
      const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
      re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
    }
  }
}
export function fft2(re, im, H, W, inv) {
  const rr = new Float64Array(W), ri = new Float64Array(W);
  for (let y = 0; y < H; y++) { const o = y * W; rr.set(re.subarray(o, o + W)); ri.set(im.subarray(o, o + W)); fft1(rr, ri, W, inv); re.set(rr, o); im.set(ri, o); }
  const cr = new Float64Array(H), ci = new Float64Array(H);
  for (let x = 0; x < W; x++) { for (let y = 0; y < H; y++) { cr[y] = re[y * W + x]; ci[y] = im[y * W + x]; } fft1(cr, ci, H, inv); for (let y = 0; y < H; y++) { re[y * W + x] = cr[y]; im[y * W + x] = ci[y]; } }
  if (inv) { const k = 1 / (H * W); for (let i = 0; i < re.length; i++) { re[i] *= k; im[i] *= k; } }
}

// ---------- blur helpers ----------
function boxBlurH(src, dst, w, h, r) { const iarr = 1 / (r + r + 1); for (let y = 0; y < h; y++) { let ti = y * w, li = ti, ri = ti + r; const fv = src[ti], lv = src[ti + w - 1]; let val = (r + 1) * fv; for (let j = 0; j < r; j++) val += src[ti + Math.min(j, w - 1)]; for (let j = 0; j <= r; j++) { val += (ri < ti + w ? src[ri] : lv) - fv; ri++; dst[ti++] = val * iarr; } for (let j = r + 1; j < w - r; j++) { val += src[ri++] - src[li++]; dst[ti++] = val * iarr; } for (let j = w - r; j < w; j++) { val += lv - src[li++]; dst[ti++] = val * iarr; } } }
function boxBlurT(src, dst, w, h, r) { const iarr = 1 / (r + r + 1); for (let x = 0; x < w; x++) { let ti = x, li = ti, ri = ti + r * w; const fv = src[ti], lv = src[ti + w * (h - 1)]; let val = (r + 1) * fv; for (let j = 0; j < r; j++) val += src[ti + Math.min(j, h - 1) * w]; for (let j = 0; j <= r; j++) { val += (ri < ti + h * w ? src[ri] : lv) - fv; ri += w; dst[ti] = val * iarr; ti += w; } for (let j = r + 1; j < h - r; j++) { val += src[ri] - src[li]; ri += w; li += w; dst[ti] = val * iarr; ti += w; } for (let j = h - r; j < h; j++) { val += lv - src[li]; li += w; dst[ti] = val * iarr; ti += w; } } }
export function gaussBlur(a, w, h, sigma) {
  const n = 3, wi = Math.sqrt((12 * sigma * sigma) / n + 1); let wl = Math.floor(wi); if (wl % 2 === 0) wl--; const wu = wl + 2; const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
  let src = Float32Array.from(a); let dst = new Float32Array(a.length);
  for (let i = 0; i < n; i++) { const r = ((i < m ? wl : wu) - 1) / 2 | 0; if (r < 1) continue; if (Math.min(w, h) <= 2 * r + 1) continue; boxBlurH(src, dst, w, h, r); boxBlurT(dst, src, w, h, r); }
  return src;
}

// ---------- payload ----------
function crc16(bits) { let crc = 0xffff; for (const b of bits) { crc ^= b << 15; crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff; } return crc; }
export function packText(text) {
  text = text.toLowerCase();
  if (text.length > MAX_CHARS) throw new Error('Too long: max ' + MAX_CHARS + ' characters');
  const sym = [...text].map((c) => { const i = ALPHABET.indexOf(c); if (i < 0) throw new Error('Unsupported character: ' + c); return i; });
  const bits = [];
  for (let i = 4; i >= 0; i--) bits.push((sym.length >> i) & 1);
  for (const s of sym) for (let i = 5; i >= 0; i--) bits.push((s >> i) & 1);
  while (bits.length < NBITS - 16) bits.push(0);
  const c = crc16(bits); for (let i = 15; i >= 0; i--) bits.push((c >> i) & 1);
  return Uint8Array.from(bits);
}
export function unpackBits(bits) {
  const body = Array.from(bits.slice(0, NBITS - 16)); let c = 0; for (let i = NBITS - 16; i < NBITS; i++) c = (c << 1) | bits[i];
  if (crc16(body) !== c) return null;
  let n = 0; for (let i = 0; i < 5; i++) n = (n << 1) | body[i];
  let out = ''; for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < 6; j++) s = (s << 1) | body[5 + 6 * i + j]; if (s >= ALPHABET.length) return null; out += ALPHABET[s]; }
  return out;
}

// ---------- embed ----------
function makeTile(bits, alpha) {
  const re = new Float64Array(N * N), im = new Float64Array(N * N);
  for (let i = 0; i < SYNC.length; i++) { re[SYNC_I[i]] = SYNC_C[i]; im[SYNC_I[i]] = SYNC_S[i]; re[SYNC_IN[i]] = SYNC_C[i]; im[SYNC_IN[i]] = -SYNC_S[i]; }
  for (let i = 0; i < DATA.length; i++) { const sg = (bits[BITIDX[i]] ^ PN[i]) ? -1 : 1; const c = Math.cos(DATA_P[i]) * sg, s = Math.sin(DATA_P[i]) * sg; re[DATA_I[i]] = c; im[DATA_I[i]] = s; re[DATA_IN[i]] = c; im[DATA_IN[i]] = -s; }
  fft2(re, im, N, N, true);
  let m = 0, v = 0; for (let i = 0; i < re.length; i++) m += re[i]; m /= re.length; for (let i = 0; i < re.length; i++) v += (re[i] - m) ** 2; const sd = Math.sqrt(v / re.length);
  const t = new Float32Array(N * N); for (let i = 0; i < t.length; i++) t[i] = (re[i] * alpha) / sd; return t;
}
/** rgba: Uint8ClampedArray (w*h*4), modified copy returned. */
export function embed(rgba, w, h, text, alpha = 3, mask = true) {
  const tile = makeTile(packText(text), alpha);
  const out = new Uint8ClampedArray(rgba);
  let m = null;
  if (mask) {
    const g = new Float32Array(w * h); for (let i = 0; i < w * h; i++) g[i] = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3;
    const gm = gaussBlur(g, w, h, 2); const d2 = new Float32Array(w * h); for (let i = 0; i < d2.length; i++) d2[i] = (g[i] - gm[i]) ** 2;
    const loc = gaussBlur(d2, w, h, 6); m = new Float32Array(w * h);
    for (let i = 0; i < m.length; i++) m[i] = 0.55 + Math.min(1, Math.sqrt(Math.max(loc[i], 0)) / 10) * 0.9;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; const d = tile[(y % N) * N + (x % N)] * (m ? m[i] : 1); const o = i * 4; out[o] = Math.round(rgba[o] + d); out[o + 1] = Math.round(rgba[o + 1] + d); out[o + 2] = Math.round(rgba[o + 2] + d); }
  return out;
}

// ---------- detect ----------
export function toGray(rgba, w, h) { const g = new Float32Array(w * h); for (let i = 0; i < w * h; i++) g[i] = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3; return g; }
function fold(hp, w, h, B, st) {
  // B = [[a,b],[c,d]] columns are tile axes in frame px; c0 = frame centre
  const det = B[0][0] * B[1][1] - B[0][1] * B[1][0];
  const i00 = (N * B[1][1]) / det, i01 = (-N * B[0][1]) / det, i10 = (-N * B[1][0]) / det, i11 = (N * B[0][0]) / det;
  const cx = w / 2, cy = h / 2;
  const acc = new Float64Array(N * N), cnt = new Float64Array(N * N);
  for (let y = 0; y < h; y += st) for (let x = 0; x < w; x += st) {
    const px = x - cx, py = y - cy;
    let tx = (i00 * px + i01 * py) % N; if (tx < 0) tx += N; let ty = (i10 * px + i11 * py) % N; if (ty < 0) ty += N;
    const x0 = Math.floor(tx), y0 = Math.floor(ty), fx = tx - x0, fy = ty - y0, v = hp[y * w + x];
    const xa = x0, xb = (x0 + 1) % N, ya = y0, yb = (y0 + 1) % N;
    let wgt = (1 - fx) * (1 - fy); acc[ya * N + xa] += wgt * v; cnt[ya * N + xa] += wgt;
    wgt = fx * (1 - fy); acc[ya * N + xb] += wgt * v; cnt[ya * N + xb] += wgt;
    wgt = (1 - fx) * fy; acc[yb * N + xa] += wgt * v; cnt[yb * N + xa] += wgt;
    wgt = fx * fy; acc[yb * N + xb] += wgt * v; cnt[yb * N + xb] += wgt;
  }
  const t = new Float64Array(N * N); for (let i = 0; i < t.length; i++) t[i] = acc[i] / Math.max(cnt[i], 1e-6); return t;
}
function powerScore(tile) {
  const re = Float64Array.from(tile), im = new Float64Array(N * N); fft2(re, im, N, N, false);
  let s = 0; for (let i = 0; i < SET_I.length; i++) { const j = SET_I[i]; s += re[j] * re[j] + im[j] * im[j]; } s /= SET_I.length;
  let n = 0; for (let i = 0; i < NOISE_I.length; i++) { const j = NOISE_I[i]; n += re[j] * re[j] + im[j] * im[j]; } n /= NOISE_I.length;
  return s / (n + 1e-12);
}
function rot90(t, r) { if (r === 0) return t; const o = new Float64Array(N * N); for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { let sx = x, sy = y; for (let k = 0; k < r; k++) { const nx = sy, ny = N - 1 - sx; sx = nx; sy = ny; } o[y * N + x] = t[sy * N + sx]; } return o; }
function syncCorr(tile) {
  const re = Float64Array.from(tile), im = new Float64Array(N * N); fft2(re, im, N, N, false);
  const gr = new Float64Array(N * N), gi = new Float64Array(N * N);
  for (let i = 0; i < SYNC.length; i++) {
    const a = SYNC_I[i], c = SYNC_C[i], s = SYNC_S[i];
    gr[a] = re[a] * c + im[a] * s; gi[a] = im[a] * c - re[a] * s; // F * conj(S)
    const b = SYNC_IN[i]; gr[b] = re[b] * c - im[b] * s; gi[b] = im[b] * c + re[b] * s; // F * S
  }
  fft2(gr, gi, N, N, true);
  return { c: gr, F: { re, im } };
}
function peakStats(c) { let mx = -Infinity, ai = 0, m = 0; for (let i = 0; i < c.length; i++) { m += c[i]; if (c[i] > mx) { mx = c[i]; ai = i; } } m /= c.length; let v = 0; for (let i = 0; i < c.length; i++) v += (c[i] - m) ** 2; return { i: ai, z: (mx - m) / (Math.sqrt(v / c.length) + 1e-12) }; }
function bestRot(tile) { let best = null; for (let r = 0; r < 4; r++) { const t = rot90(tile, r); const sc = syncCorr(t); const p = peakStats(sc.c); if (!best || p.z > best.z) best = { z: p.z, r, i: p.i, c: sc.c, F: sc.F }; } return best; }
const par = (m, c, p) => { const d = m - 2 * c + p; return d === 0 ? 0 : (0.5 * (m - p)) / d; };
function readBits(tile) {
  const b = bestRot(tile); const { c, F } = b; const dy = Math.floor(b.i / N), dx = b.i % N;
  const sx = par(c[dy * N + ((dx - 1 + N) % N)], c[b.i], c[dy * N + ((dx + 1) % N)]);
  const sy = par(c[((dy - 1 + N) % N) * N + dx], c[b.i], c[((dy + 1) % N) * N + dx]);
  const dxf = dx + sx, dyf = dy + sy;
  const nd = DATA.length, rv = new Float64Array(nd), iv = new Float64Array(nd);
  for (let i = 0; i < nd; i++) {
    const [kx, ky] = DATA[i]; const a = DATA_I[i];
    const ph = (2 * Math.PI * (kx * dxf + ky * dyf)) / N; const pc = Math.cos(ph), ps = Math.sin(ph);
    let fr = F.re[a] * pc - F.im[a] * ps, fi = F.re[a] * ps + F.im[a] * pc; // *e^{i ph}
    const dc = Math.cos(DATA_P[i]), ds = Math.sin(DATA_P[i]);
    const zr = fr * dc + fi * ds, zi = fi * dc - fr * ds; // * conj(DPHASE)
    rv[i] = PN[i] ? -zr : zr; iv[i] = zi;
  }
  // noise power from imaginary parts, smoothed over nearby frequencies
  const nz = new Float32Array(N * N), wm = new Float32Array(N * N);
  for (let i = 0; i < nd; i++) { nz[DATA_I[i]] = iv[i] * iv[i]; wm[DATA_I[i]] = 1; }
  const nzs = gaussBlur(nz, N, N, 3), wms = gaussBlur(wm, N, N, 3);
  const soft = new Float64Array(NBITS);
  for (let i = 0; i < nd; i++) { const v = nzs[DATA_I[i]] / Math.max(wms[DATA_I[i]], 1e-9); soft[BITIDX[i]] += rv[i] / (v + 1e-12); }
  const sa = Array.from(soft, Math.abs).sort((a, b) => a - b); const med = sa[sa.length >> 1] || 1;
  for (let i = 0; i < NBITS; i++) soft[i] /= med;
  return { bits: Uint8Array.from(soft, (v) => (v < 0 ? 1 : 0)), soft, z: b.z };
}
function decodeEcc(bits, soft, maxFlip = 3, pool = 14) {
  let t = unpackBits(bits); if (t !== null) return t;
  const order = Array.from(soft, (v, i) => [Math.abs(v), i]).sort((a, b) => a[0] - b[0]).slice(0, pool).map((x) => x[1]);
  const b = Uint8Array.from(bits);
  const rec = (start, k) => { if (k === 0) return unpackBits(b); for (let i = start; i < order.length; i++) { b[order[i]] ^= 1; const r = rec(i + 1, k - 1); b[order[i]] ^= 1; if (r !== null) return r; } return null; };
  for (let k = 1; k <= maxFlip; k++) { const r = rec(0, k); if (r !== null) return r; }
  return null;
}
function findCandidates(hp0, w0, h0, nc, d = 1) {
  // centre crop (<=560 px after decimation): d=1 keeps the high band for small camera scales,
  // d=2 sees more repeats when the picture is zoomed in
  const cw = Math.min(w0, 560 * d), ch = Math.min(h0, 560 * d), ox = (w0 - cw) >> 1, oy = (h0 - ch) >> 1;
  const w = Math.floor(cw / d), h = Math.floor(ch / d);
  const hp = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let j = 0; j < d; j++) for (let i = 0; i < d; i++) s += hp0[(oy + y * d + j) * w0 + ox + x * d + i]; hp[y * w + x] = s / (d * d); }
  const dw = w, dh = h;
  const sm = hp;
  const need = Math.max(dw, dh) + Math.ceil((1.7 * N) / d);
  let P = 1; while (P < need) P <<= 1;
  const re = new Float64Array(P * P), im = new Float64Array(P * P);
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) re[y * P + x] = sm[y * dw + x];
  fft2(re, im, P, P, false);
  const pw = new Float32Array(P * P); for (let i = 0; i < pw.length; i++) pw[i] = re[i] * re[i] + im[i] * im[i];
  const bl = gaussBlur(pw, P, P, 2);
  for (let i = 0; i < pw.length; i++) { re[i] = Math.min(pw[i] / (bl[i] + 1e-9), 40); im[i] = 0; }
  fft2(re, im, P, P, true);
  const ac = (dy, dx) => re[((dy + P) % P) * P + ((dx + P) % P)];
  const lo = (0.55 * N) / d, hi = (1.62 * N) / d; const cands = []; const taken = [];
  const norm = (dy, dx) => Math.max((dh - Math.abs(dy)) * (dw - Math.abs(dx)), 0.08 * dh * dw);
  for (let k = 0; k < nc; k++) {
    let best = -Infinity, by = 0, bx = 0;
    for (let dy = 0; dy <= hi; dy++) for (let dx = -Math.ceil(hi); dx <= hi; dx++) {
      if (dy === 0 && dx <= 0) continue; const r = Math.hypot(dx, dy); if (r < lo || r > hi) continue;
      if (taken.some(([ty, tx]) => Math.abs(ty - dy) <= 6 && Math.abs(tx - dx) <= 6)) continue;
      const v = ac(dy, dx) / norm(dy, dx); if (v > best) { best = v; by = dy; bx = dx; }
    }
    if (best === -Infinity) break; taken.push([by, bx]);
    const sx = par(ac(by, bx - 1), ac(by, bx), ac(by, bx + 1)), sy = par(ac(by - 1, bx), ac(by, bx), ac(by + 1, bx));
    cands.push([(bx + sx) * d, (by + sy) * d]);
  }
  return cands;
}
// The strongest autocorrelation peak is often a diagonal (sqrt2*N), a double (2N) or a half; derive the axis vector from each.
function expandCands(list) {
  const R = (c) => [-c[1], c[0]], out = [];
  const same = (u, w) => { let x = w; for (let k = 0; k < 4; k++) { if (Math.hypot(u[0] - x[0], u[1] - x[1]) < 0.04 * Math.hypot(u[0], u[1])) return true; x = R(x); } return false; };
  for (const c of list) {
    const rc = R(c);
    for (const v of [c, [c[0] / 2, c[1] / 2], [(c[0] - rc[0]) / 2, (c[1] - rc[1]) / 2], [(c[0] + rc[0]) / 2, (c[1] + rc[1]) / 2]]) {
      const r = Math.hypot(v[0], v[1]); if (r < 0.62 * N || r > 1.45 * N) continue;
      if (!out.some((u) => same(u, v))) out.push(v);
    }
  }
  return out;
}
const mkB = (v) => [[v[0], -v[1]], [v[1], v[0]]];
const rotScale = (B, ds, da) => { const c = Math.cos(da), s = Math.sin(da); return [[ds * (c * B[0][0] - s * B[1][0]), ds * (c * B[0][1] - s * B[1][1])], [ds * (s * B[0][0] + c * B[1][0]), ds * (s * B[0][1] + c * B[1][1])]]; };
/** gray: Float32Array(w*h). Returns {text, score} (text null when nothing verified). */
export function detect(gray, w, h, onProgress) {
  const bl = gaussBlur(gray, w, h, 7); const hp = new Float32Array(w * h); for (let i = 0; i < hp.length; i++) hp[i] = gray[i] - bl[i];
  const c1 = findCandidates(hp, w, h, 6, 1), c2 = findCandidates(hp, w, h, 6, 2); const cands = expandCands([c1[0], c2[0], c1[1], c2[1], c1[2], c2[2]].filter(Boolean));
  let best = null, n = 0;
  for (const v of cands) {
    for (let f = 0.93; f < 1.075; f += 0.01) {
      const B = mkB([v[0] * f, v[1] * f]); const sc = bestRot(fold(hp, w, h, B, 2)).z;
      if (!best || sc > best.sc) best = { sc, B }; n++;
    }
    if (best && best.sc > 18) break; // clear lock: stop scanning other candidates
  }
  if (!best) return { text: null, score: 0 };
  onProgress && onProgress(0.5);
  let stepS = 0.006, stepA = 0.006;
  for (let it = 0; it < 4; it++) {
    let improved = true, guard = 0;
    while (improved && guard++ < 12) {
      improved = false;
      for (const [ds, da] of [[1 + stepS, 0], [1 - stepS, 0], [1, stepA], [1, -stepA]]) {
        const Bn = rotScale(best.B, ds, da); const sc = bestRot(fold(hp, w, h, Bn, 2)).z;
        if (sc > best.sc + 1e-6) { best = { sc, B: Bn }; improved = true; }
      }
    }
    stepS /= 2; stepA /= 2;
  }
  onProgress && onProgress(0.85);
  const r = readBits(fold(hp, w, h, best.B, 1));
  return { text: decodeEcc(r.bits, r.soft), score: r.z };
}
