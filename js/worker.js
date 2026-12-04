import { detect } from './wm.js';

self.onmessage = (e) => {
  const { id, buf, w, h } = e.data;
  try {
    const gray = new Float32Array(buf);
    const r = detect(gray, w, h);
    self.postMessage({ id, text: r.text, score: r.score });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
