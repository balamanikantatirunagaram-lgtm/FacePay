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
function detectInWorker(imageData) {
  const gray = toGray(imageData.data, imageData.width, imageData.height);
  const id = ++workerSeq;
  return new Promise((resolve, reject) => {
    workerWaiters.set(id, { resolve, reject });
    getWorker().postMessage({ id, buf: gray.buffer, w: imageData.width, h: imageData.height }, [gray.buffer]);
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
  embeddedImageData: null,
  lastUpiUri: '',
  outputMode: 'invisible',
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

function renderOutputCanvas() {
  if (!state.embeddedImageData) return;
  const wmCanvas = $('canvas-watermarked');
  const isQrMode = state.outputMode === 'qr-portrait';

  $('mode-invisible-btn').classList.toggle('is-active', !isQrMode);
  $('mode-qr-portrait-btn').classList.toggle('is-active', isQrMode);
  $('output-caption').textContent = isQrMode ? 'QR Portrait (GPay / PhonePe)' : 'FacePay Portrait';
  $('output-badge').textContent = isQrMode ? 'ECC-H Scannable' : 'Hidden data';

  const { width, height } = state.embeddedImageData;
  if (!isQrMode) {
    wmCanvas.width = width;
    wmCanvas.height = height;
    wmCanvas.getContext('2d').putImageData(state.embeddedImageData, 0, 0);
    state.watermarkedCanvas = wmCanvas;
    return;
  }

  // Render high-redundancy (ECC Level H) QR background with centered circular portrait
  const qrOff = document.createElement('canvas');
  renderQrToCanvas(qrOff, state.lastUpiUri, { scale: 12, margin: 4, ecc: 'H' });
  const size = qrOff.width;

  wmCanvas.width = size;
  wmCanvas.height = size;
  const ctx = wmCanvas.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(qrOff, 0, 0);
  ctx.imageSmoothingEnabled = true;

  // Draw centered circular portrait (radius ~16.5% of size -> ~8.5% area, well within ECC-H 30%)
  const portraitOff = document.createElement('canvas');
  portraitOff.width = width;
  portraitOff.height = height;
  portraitOff.getContext('2d').putImageData(state.embeddedImageData, 0, 0);

  const cx = size / 2;
  const cy = size / 2;
  const radius = Math.round(size * 0.165);
  const ring = Math.max(8, Math.round(size * 0.015));

  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(cx, cy, radius + ring, 0, Math.PI * 2);
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.clip();

  const srcSide = Math.min(width, height);
  const sx = Math.round((width - srcSide) / 2);
  const sy = Math.round((height - srcSide) / 2);
  ctx.drawImage(portraitOff, sx, sy, srcSide, srcSide, cx - radius, cy - radius, radius * 2, radius * 2);
  ctx.restore();

  state.watermarkedCanvas = wmCanvas;
}

$('mode-invisible-btn').addEventListener('click', () => {
  state.outputMode = 'invisible';
  renderOutputCanvas();
});

$('mode-qr-portrait-btn').addEventListener('click', () => {
  state.outputMode = 'qr-portrait';
  renderOutputCanvas();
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

    state.embeddedImageData = new ImageData(out, width, height);
    state.lastUpiUri = upiUri;
    renderOutputCanvas();

    $('upi-uri-display').textContent = hidden.text;
    $('embed-metrics').textContent =
      `${width}\u00d7${height}px \u00b7 hidden text: ${hidden.text.length}/${MAX_CHARS} characters` +
      (hidden.trimmedName ? ' \u00b7 name shortened to fit' : '') +
      ' \u00b7 invisible + GPay QR portrait ready';

    createResult.classList.remove('hidden');
    createResult.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    showAlert(createError, err.message);
  }
});

$('download-btn').addEventListener('click', () => {
  if (!state.watermarkedCanvas) return;
  const suffix = state.outputMode === 'qr-portrait' ? '-qr-portrait.png' : '-facepay.png';
  const fileName = state.lastFileName.replace(/-facepay\.png$/, suffix);
  state.watermarkedCanvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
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
  const rawAmt = payAmountInput.value.trim();
  const amt = Number(rawAmt);
  const validAmt = rawAmt === '' || (Number.isFinite(amt) && amt > 0);
  const ready = Boolean(state.decodedUpi && validAmt && confirmCheckbox.checked);

  if (ready) {
    const params = {
      pa: state.decodedUpi.pa,
      pn: state.decodedUpi.pn,
      am: rawAmt === '' ? undefined : rawAmt,
      cu: state.decodedUpi.cu || 'INR',
      tn: state.decodedUpi.tn,
    };
    setPayLinksEnabled(true, params);
  } else {
    setPayLinksEnabled(false);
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

async function extractFromSource(source, width, height) {
  const target = computeWorkingDimensionsForScan(width, height);
  const offscreen = document.createElement('canvas');
  offscreen.width = target.width;
  offscreen.height = target.height;
  const ctx = offscreen.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, target.width, target.height);
  const r = await detectInWorker(ctx.getImageData(0, 0, target.width, target.height));
  return r.text ? { found: true, payload: r.text } : { found: false };
}

// Never upscale a scan; shrink only very large frames to keep decoding fast.
function computeWorkingDimensionsForScan(w, h) {
  const k = Math.min(1, 1280 / Math.max(w, h));
  return { width: Math.round(w * k), height: Math.round(h * k) };
}

const qrDetector =
  typeof window !== 'undefined' && 'BarcodeDetector' in window
    ? new window.BarcodeDetector({ formats: ['qr_code'] })
    : null;

async function detectQrFromSource(source) {
  if (!qrDetector) return null;
  try {
    const codes = await qrDetector.detect(source);
    for (const code of codes) {
      if (code.rawValue && parseUpiUri(code.rawValue).valid) {
        return code.rawValue;
      }
    }
  } catch {
    // Ignore transient frame decode errors
  }
  return null;
}

function applyDecodedPayload(payload) {
  const raw = String(payload || '').trim();
  let parsed = null;
  if (raw.toLowerCase().startsWith('upi://pay?')) {
    parsed = parseUpiUri(raw);
  } else {
    // payload is "upi-id|name" (name optional)
    const [pa, ...rest] = raw.split('|');
    const pn = rest.join('|').trim() || pa;
    try {
      parsed = parseUpiUri(buildUpiUri({ pa, pn, cu: 'INR' }));
    } catch (err) {
      parsed = null;
    }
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

    const qrPayload = await detectQrFromSource(img);
    if (qrPayload) {
      applyDecodedPayload(qrPayload);
      return;
    }

    showAlert(scanStatus, 'Reading image\u2026 this takes a few seconds.', 'success');
    const extraction = await extractFromSource(img, img.naturalWidth, img.naturalHeight);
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

async function scanCurrentVideoFrame() {
  if (isScanningFrame || !state.cameraStream || scanVideo.readyState < 2) return;
  const vw = scanVideo.videoWidth;
  const vh = scanVideo.videoHeight;
  if (!vw || !vh) return;

  isScanningFrame = true;
  const stream = state.cameraStream;
  try {
    const qrPayload = await detectQrFromSource(scanVideo);
    if (state.cameraStream !== stream) return;
    if (qrPayload && applyDecodedPayload(qrPayload)) {
      cameraBadge.textContent = 'Decoded!';
      stopCamera();
      return;
    }

    cameraBadge.textContent = 'Reading\u2026 hold steady';
    const extraction = await extractFromSource(scanVideo, vw, vh);
    if (state.cameraStream !== stream) return;
    if (extraction.found && applyDecodedPayload(extraction.payload)) {
      cameraBadge.textContent = 'Decoded!';
      stopCamera();
    } else {
      cameraBadge.textContent = 'Scanning\u2026 hold flat, fill the frame';
    }
  } catch (err) {
    cameraBadge.textContent = 'Scanning\u2026';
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
