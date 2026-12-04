import { buildUpiUri, parseUpiUri } from './upi.js';
import { renderQrToCanvas } from './qr.js';
import { embed, toGray, ALPHABET, MAX_CHARS } from './wm.js';

// Hidden-payload settings. The payload is a periodic, invisible texture that survives
// the shift, scale, rotation, blur and noise of a live camera frame (the old 8x8 DCT
// scheme only decoded pixel-exact files, so uploads worked and phone scans did not).
const EMBED_STRENGTH = 4;
const MAX_SIDE = 1024;
const MIN_SIDE = 512;

function computeWorkingDimensions(width, height) {
  let w = width;
  let h = height;
  const minSide = Math.min(w, h);
  if (minSide < MIN_SIDE) {
    const k = MIN_SIDE / minSide;
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  const maxSide = Math.max(w, h);
  if (maxSide > MAX_SIDE) {
    const k = MAX_SIDE / maxSide;
    w = Math.round(w * k);
    h = Math.round(h * k);
  }
  return { width: Math.max(8, w), height: Math.max(8, h) };
}

// Reader runs in a worker so a 3-5 s decode never freezes the page.
let worker = null;
let workerSeq = 0;
const workerWaiters = new Map();
function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const w = workerWaiters.get(e.data.id);
      if (w) {
        workerWaiters.delete(e.data.id);
        e.data.error ? w.reject(new Error(e.data.error)) : w.resolve(e.data);
      }
    };
    worker.onerror = (e) => {
      for (const w of workerWaiters.values()) w.reject(new Error(e.message || 'Reader failed'));
      workerWaiters.clear();
      worker = null;
    };
  }
  return worker;
}
const READ_TIMEOUT_MS = 45000;
function resetWorker() {
  if (worker) worker.terminate();
  worker = null;
  for (const w of workerWaiters.values()) w.reject(new Error('Reader restarted'));
  workerWaiters.clear();
}
function detectInWorker(imageData) {
  const gray = toGray(imageData.data, imageData.width, imageData.height);
  const id = ++workerSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (workerWaiters.has(id)) {
        resetWorker();
        reject(new Error('Read took over 45 s and was stopped'));
      }
    }, READ_TIMEOUT_MS);
    workerWaiters.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      getWorker().postMessage({ id, buf: gray.buffer, w: imageData.width, h: imageData.height }, [gray.buffer]);
    } catch (err) {
      clearTimeout(timer);
      workerWaiters.delete(id);
      reject(err);
    }
  });
}

// Payload = "upi-id|name" in a small lowercase alphabet, max MAX_CHARS characters.
function buildHiddenText(pa, pn) {
  const id = String(pa).trim().toLowerCase();
  for (const c of id) {
    if (ALPHABET.indexOf(c) < 0) throw new Error(`UPI ID has a character that cannot be hidden: "${c}"`);
  }
  if (id.length > MAX_CHARS) throw new Error(`UPI ID is too long to hide (max ${MAX_CHARS} characters).`);
  let name = String(pn || '').trim().toLowerCase().replace(/[^a-z0-9.@\-_ ]/g, '');
  const room = MAX_CHARS - id.length - 1;
  let trimmedName = false;
  if (name.length > room) {
    name = name.slice(0, Math.max(room, 0)).trim();
    trimmedName = true;
  }
  return { text: name ? `${id}|${name}` : id, trimmedName, name };
}

const $ = (id) => document.getElementById(id);

const state = {
  sourceImage: null,
  sourceObjectUrl: null,
  scanObjectUrl: null,
  watermarkedCanvas: null,
  lastFileName: 'facepay-portrait.png',
  decodedUpi: null,
  deferredInstallPrompt: null,
  cameraStream: null,
  cameraTimer: null,
  cameraFacing: 'environment',
};

// --- Tab Switching ---
const tabCreate = $('tab-create');
const tabScan = $('tab-scan');
const panelCreate = $('panel-create');
const panelScan = $('panel-scan');

function switchMode(mode, { autoCamera = true } = {}) {
  const isCreate = mode === 'create';
  if (isCreate && typeof stopCamera === 'function') {
    stopCamera();
  }
  tabCreate.classList.toggle('is-active', isCreate);
  tabScan.classList.toggle('is-active', !isCreate);
  tabCreate.setAttribute('aria-selected', String(isCreate));
  tabScan.setAttribute('aria-selected', String(!isCreate));
  panelCreate.hidden = !isCreate;
  panelScan.hidden = isCreate;
  panelCreate.classList.toggle('is-active', isCreate);
  panelScan.classList.toggle('is-active', !isCreate);

  if (!isCreate && autoCamera && typeof startCamera === 'function') {
    startCamera();
  }
}

tabCreate.addEventListener('click', () => switchMode('create'));
tabScan.addEventListener('click', () => switchMode('scan'));

// --- Helpers ---
function showAlert(el, message, type = 'error') {
  el.textContent = message;
  el.classList.remove('hidden', 'alert-error', 'alert-success');
  el.classList.add(type === 'success' ? 'alert-success' : 'alert-error');
}

function hideAlert(el) {
  el.classList.add('hidden');
  el.textContent = '';
}

function loadImageFromFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || (file.type && !file.type.startsWith('image/'))) {
      reject(new Error('Please select a valid image file (PNG, JPG, or WebP).'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode the selected image.'));
    };
    img.src = url;
  });
}

function bindDropzone({ dropzone, input, onFile }) {
  const openPicker = () => input.click();

  dropzone.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    openPicker();
  });

  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openPicker();
    }
  });

  input.addEventListener('change', () => {
    if (input.files && input.files[0]) {
      onFile(input.files[0]);
      input.value = '';
    }
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('is-dragover');
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    const file = e.dataTransfer?.files?.[0];
    if (file) onFile(file);
  });
}

// --- Create Flow ---
const createError = $('create-error');
const createResult = $('create-result');

async function handleCreateFile(file) {
  hideAlert(createError);
  try {
    const { img, url } = await loadImageFromFile(file);
    if (state.sourceObjectUrl) URL.revokeObjectURL(state.sourceObjectUrl);
    state.sourceImage = img;
    state.sourceObjectUrl = url;

    const baseName = file.name.replace(/\.[^.]+$/, '') || 'portrait';
    state.lastFileName = `${baseName}-facepay.png`;

    $('create-thumb').src = url;
    $('create-drop-empty').classList.add('hidden');
    $('create-drop-preview').classList.remove('hidden');
  } catch (err) {
    showAlert(createError, err.message);
  }
}

bindDropzone({
  dropzone: $('create-dropzone'),
  input: $('create-file-input'),
  onFile: handleCreateFile,
});

$('create-change-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('create-file-input').click();
});

$('create-form').addEventListener('submit', (e) => {
  e.preventDefault();
  hideAlert(createError);

  if (!state.sourceImage) {
    showAlert(createError, 'Please upload a portrait photograph first.');
    return;
  }

  let upiUri;
  try {
    upiUri = buildUpiUri({
      pa: $('upi-id').value,
      pn: $('recipient-name').value,
      cu: 'INR',
    });
  } catch (err) {
    showAlert(createError, err.message);
    return;
  }

  const { width, height } = computeWorkingDimensions(
    state.sourceImage.naturalWidth,
    state.sourceImage.naturalHeight
  );

  const origCanvas = $('canvas-original');
  origCanvas.width = width;
  origCanvas.height = height;
  const origCtx = origCanvas.getContext('2d', { willReadFrequently: true });
  origCtx.drawImage(state.sourceImage, 0, 0, width, height);
  const origData = origCtx.getImageData(0, 0, width, height);

  try {
    const hidden = buildHiddenText(upiUri && $('upi-id').value, $('recipient-name').value);
    const out = embed(origData.data, width, height, hidden.text, EMBED_STRENGTH);

    const wmCanvas = $('canvas-watermarked');
    wmCanvas.width = width;
    wmCanvas.height = height;
    wmCanvas.getContext('2d').putImageData(new ImageData(out, width, height), 0, 0);
    state.watermarkedCanvas = wmCanvas;

    $('upi-uri-display').textContent = hidden.text;
    $('embed-metrics').textContent =
      `${width}\u00d7${height}px \u00b7 hidden text: ${hidden.text.length}/${MAX_CHARS} characters` +
      (hidden.trimmedName ? ' \u00b7 name shortened to fit' : '') +
      ' \u00b7 not yet tested on a real phone camera';

    createResult.classList.remove('hidden');
    createResult.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    showAlert(createError, err.message);
  }
});

$('download-btn').addEventListener('click', () => {
  if (!state.watermarkedCanvas) return;
  state.watermarkedCanvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = state.lastFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
});

$('test-scan-btn').addEventListener('click', () => {
  if (!state.watermarkedCanvas) return;
  state.watermarkedCanvas.toBlob((blob) => {
    if (!blob) return;
    const file = new File([blob], state.lastFileName, { type: 'image/png' });
    switchMode('scan', { autoCamera: false });
    handleScanFile(file);
  }, 'image/png');
});

// --- Scan & Pay Flow ---
const scanStatus = $('scan-status');
const scanResultCard = $('scan-result-card');
const payAmountInput = $('pay-amount');
const confirmCheckbox = $('confirm-checkbox');
const proceedPayBtn = $('proceed-pay-btn');
const payError = $('pay-error');

function resetScanResult() {
  state.decodedUpi = null;
  scanResultCard.classList.add('hidden');
  payAmountInput.value = '';
  confirmCheckbox.checked = false;
  $('pay-qr-wrap').classList.add('hidden');
  setPayLinksEnabled(false);
  hideAlert(payError);
}

function setPayLinksEnabled(enabled, params = null) {
  const appPills = document.querySelectorAll('.app-pill');
  const allLinks = [proceedPayBtn, ...appPills];

  for (const link of allLinks) {
    link.classList.toggle('is-disabled', !enabled);
    link.setAttribute('aria-disabled', String(!enabled));
    if (enabled && params) {
      const scheme = link.dataset.scheme || 'upi://pay';
      link.href = buildUpiUri({ ...params, scheme });
    } else {
      link.href = '#';
    }
  }
}

function updatePayButtonState() {
  const amt = Number(payAmountInput.value);
  const validAmt = Number.isFinite(amt) && amt > 0;
  const ready = Boolean(state.decodedUpi && validAmt && confirmCheckbox.checked);

  if (ready) {
    const params = {
      pa: state.decodedUpi.pa,
      pn: state.decodedUpi.pn,
      am: payAmountInput.value,
      cu: state.decodedUpi.cu || 'INR',
      tn: state.decodedUpi.tn,
    };
    setPayLinksEnabled(true, params);
    renderQrToCanvas($('canvas-pay-qr'), buildUpiUri(params), { scale: 3, margin: 2 });
    $('pay-qr-wrap').classList.remove('hidden');
  } else {
    setPayLinksEnabled(false);
    $('pay-qr-wrap').classList.add('hidden');
  }
}

payAmountInput.addEventListener('input', () => {
  hideAlert(payError);
  updatePayButtonState();
});

confirmCheckbox.addEventListener('change', () => {
  hideAlert(payError);
  updatePayButtonState();
});

// Camera frames: cycle the reading size (1x, 1.6x, 0.7x) so both small and large
// pictures in the frame get searched. Uploads use 1x.
async function extractFromSource(source, width, height, zoom = 1, cap = 1000) {
  const base = Math.min(1, cap / Math.max(width, height));
  const k = base * zoom;
  const target = { width: Math.max(64, Math.round(width * k)), height: Math.max(64, Math.round(height * k)) };
  const offscreen = document.createElement('canvas');
  offscreen.width = target.width;
  offscreen.height = target.height;
  const ctx = offscreen.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, target.width, target.height);
  const r = await detectInWorker(ctx.getImageData(0, 0, target.width, target.height));
  return {
    found: Boolean(r.text),
    payload: r.text,
    score: r.score,
    ms: r.ms,
    size: `${target.width}x${target.height}`,
  };
}

function applyDecodedPayload(payload) {
  // payload is "upi-id|name" (name optional)
  const [pa, ...rest] = String(payload).split('|');
  const pn = rest.join('|').trim() || pa;
  let parsed = null;
  try {
    parsed = parseUpiUri(buildUpiUri({ pa, pn, cu: 'INR' }));
  } catch (err) {
    parsed = null;
  }
  if (!parsed || !parsed.valid) {
    showAlert(scanStatus, 'The hidden text was read but is not a valid UPI ID.');
    return false;
  }

  state.decodedUpi = parsed;
  $('decoded-name').textContent = parsed.pn;
  $('decoded-upi').textContent = parsed.pa;

  showAlert(
    scanStatus,
    'Payment details read from the image. Not verified: confirm the recipient name in your UPI app before paying.',
    'success'
  );
  scanResultCard.classList.remove('hidden');
  updatePayButtonState();
  return true;
}

async function handleScanFile(file) {
  stopCamera();
  hideAlert(scanStatus);
  resetScanResult();

  try {
    const { img, url } = await loadImageFromFile(file);
    if (state.scanObjectUrl) URL.revokeObjectURL(state.scanObjectUrl);
    state.scanObjectUrl = url;

    $('scan-thumb').src = url;
    $('scan-drop-empty').classList.add('hidden');
    $('scan-drop-preview').classList.remove('hidden');

    showAlert(scanStatus, 'Reading image\u2026 this takes a few seconds.', 'success');
    const extraction = await extractFromSource(img, img.naturalWidth, img.naturalHeight, 1, 1280);
    hideAlert(scanStatus);
    if (!extraction.found) {
      showAlert(
        scanStatus,
        'No FacePay data found in this image. Use a picture made with this app (resizing and light compression are fine).'
      );
      return;
    }

    applyDecodedPayload(extraction.payload);
  } catch (err) {
    showAlert(scanStatus, err.message);
  }
}

// --- Live Camera Auto-Scanning ---
const scanVideo = $('scan-video');
const cameraBadge = $('camera-badge');
let isScanningFrame = false;

function stopCamera() {
  if (state.cameraTimer) {
    clearInterval(state.cameraTimer);
    state.cameraTimer = null;
  }
  if (state.cameraStream) {
    for (const track of state.cameraStream.getTracks()) {
      track.stop();
    }
    state.cameraStream = null;
  }
  scanVideo.srcObject = null;
  isScanningFrame = false;
}

const ZOOMS = [1, 1.6, 0.7];
let readCount = 0;
let bestScore = 0;
const camDiag = document.createElement('p');
camDiag.id = 'camera-diag';
camDiag.className = 'notice-text';
camDiag.style.fontFamily = 'ui-monospace, monospace';
camDiag.style.fontSize = '12px';
camDiag.style.overflowWrap = 'anywhere';
cameraBadge.closest('.camera-wrap')?.appendChild(camDiag);

function setDiag(text) {
  camDiag.textContent = text;
}

async function scanCurrentVideoFrame() {
  if (isScanningFrame || !state.cameraStream || scanVideo.readyState < 2) return;
  const vw = scanVideo.videoWidth;
  const vh = scanVideo.videoHeight;
  if (!vw || !vh) return;

  isScanningFrame = true;
  const stream = state.cameraStream;
  const zoom = ZOOMS[readCount % ZOOMS.length];
  readCount += 1;
  const t0 = Date.now();
  try {
    cameraBadge.textContent = 'Reading\u2026 hold steady';
    setDiag(`camera ${vw}x${vh} | read #${readCount} at ${zoom}x | working\u2026`);
    const ex = await extractFromSource(scanVideo, vw, vh, zoom);
    if (state.cameraStream !== stream) return;
    bestScore = Math.max(bestScore, ex.score || 0);
    const lock = ex.score >= 8 ? 'pattern found' : 'no pattern';
    setDiag(
      `camera ${vw}x${vh} | read #${readCount} at ${zoom}x (${ex.size}) | ${(ex.ms / 1000).toFixed(1)} s | score ${ex.score.toFixed(1)} (${lock}) | best ${bestScore.toFixed(1)} | ${ex.found ? 'decoded' : 'not decoded'}`
    );
    if (ex.found && applyDecodedPayload(ex.payload)) {
      cameraBadge.textContent = 'Decoded!';
      stopCamera();
    } else if (ex.score >= 8) {
      cameraBadge.textContent = 'Pattern seen, unreadable. Hold steady, avoid glare';
    } else {
      cameraBadge.textContent = 'No pattern. Move closer so the picture fills the frame';
    }
  } catch (err) {
    cameraBadge.textContent = 'Reader problem, retrying';
    setDiag(`camera ${vw}x${vh} | read #${readCount} | error: ${err.message} | ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  } finally {
    isScanningFrame = false;
  }
}

async function startCamera() {
  hideAlert(scanStatus);
  resetScanResult();
  stopCamera();

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    cameraBadge.textContent = 'Camera unavailable';
    showAlert(
      scanStatus,
      'Live camera requires HTTPS or localhost. You can still upload a FacePay image below.'
    );
    return;
  }

  cameraBadge.textContent = 'Starting camera…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: state.cameraFacing },
        width: { ideal: 1280 },
        height: { ideal: 1280 },
      },
      audio: false,
    });
    state.cameraStream = stream;
    scanVideo.srcObject = stream;
    await scanVideo.play();
    cameraBadge.textContent = 'Auto-scanning…';
    readCount = 0;
    bestScore = 0;
    setDiag('camera started, waiting for first frame');

    state.cameraTimer = setInterval(scanCurrentVideoFrame, 700);
  } catch (err) {
    const msg =
      err.name === 'NotAllowedError'
        ? 'Camera permission denied. Allow camera access or upload a FacePay image below.'
        : 'Could not start camera. You can upload a FacePay image below.';
    showAlert(scanStatus, msg);
    cameraBadge.textContent = 'Camera unavailable';
  }
}

bindDropzone({
  dropzone: $('scan-dropzone'),
  input: $('scan-file-input'),
  onFile: handleScanFile,
});

$('scan-change-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('scan-file-input').click();
});

for (const link of [proceedPayBtn, ...document.querySelectorAll('.app-pill')]) {
  link.addEventListener('click', (e) => {
    hideAlert(payError);
    if (link.classList.contains('is-disabled') || !state.decodedUpi) {
      e.preventDefault();
      showAlert(payError, 'Please enter a valid amount and confirm the details above before proceeding.');
    }
  });
}

// --- Installable PWA Support ---
const installBtn = $('install-btn');

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  installBtn.classList.remove('hidden');
});

installBtn.addEventListener('click', async () => {
  if (!state.deferredInstallPrompt) return;
  state.deferredInstallPrompt.prompt();
  await state.deferredInstallPrompt.userChoice;
  state.deferredInstallPrompt = null;
  installBtn.classList.add('hidden');
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  installBtn.classList.add('hidden');
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Service worker requires HTTP(S) or localhost; ignore on file://
    });
  });
}
