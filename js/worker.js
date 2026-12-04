import { detect } from './wm.js';

self.onmessage = (e) => {
  const { id, buf, w, h } = e.data;
  const t0 = Date.now();
  try {
    const gray = new Float32Array(buf);
    const r = detect(gray, w, h);
    self.postMessage({ id, text: r.text, score: r.score, ms: Date.now() - t0 });
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err), ms: Date.now() - t0 });
  }
};
