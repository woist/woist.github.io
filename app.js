import { parseIntelHex, flashNano } from './stk500.js';

const browserWarningEl = document.getElementById('browser-warning');
const refreshBtn = document.getElementById('refresh-btn');
const firmwareListEl = document.getElementById('firmware-list');
const firmwareEmptyEl = document.getElementById('firmware-empty');
const localFileInput = document.getElementById('local-file');
const localFileInfoEl = document.getElementById('local-file-info');
const selectedNameEl = document.getElementById('selected-name');
const baudSelect = document.getElementById('baud-select');
const verifyCheckbox = document.getElementById('verify-checkbox');
const flashBtn = document.getElementById('flash-btn');
const progressLabelEl = document.getElementById('progress-label');
const progressPercentEl = document.getElementById('progress-percent');
const progressEl = document.getElementById('flash-progress');
const statusMessageEl = document.getElementById('status-message');
const logEl = document.getElementById('flash-log');

const webSerialSupported = 'serial' in navigator && window.isSecureContext;

let hostedFiles = [];
let selectedHosted = null;
let selectedLocal = null; // { name, hexText, size, pages }
let isFlashing = false;

function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function setStatus(message, tone = 'neutral') {
  statusMessageEl.textContent = message;
  statusMessageEl.classList.remove('is-ok', 'is-error');
  if (tone === 'ok') {
    statusMessageEl.classList.add('is-ok');
  } else if (tone === 'error') {
    statusMessageEl.classList.add('is-error');
  }
}

function setProgressIndeterminate(labelText) {
  progressLabelEl.textContent = labelText;
  progressEl.removeAttribute('value');
  progressPercentEl.textContent = '…';
}

function setProgressValue(percent, labelText) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  if (labelText) {
    progressLabelEl.textContent = labelText;
  }
  progressEl.value = clamped;
  progressPercentEl.textContent = `${clamped}%`;
}

function clearLog() {
  logEl.textContent = '';
  logEl.hidden = true;
}

function appendLog(line) {
  logEl.hidden = false;
  const now = new Date().toTimeString().slice(0, 8);
  logEl.textContent += `[${now}] ${line}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function updateSelectionUI() {
  if (selectedLocal) {
    selectedNameEl.textContent = `${selectedLocal.name} (local, ${formatBytes(selectedLocal.size)})`;
  } else if (selectedHosted) {
    const sizeText = selectedHosted.size != null ? ` (${formatBytes(selectedHosted.size)})` : '';
    selectedNameEl.textContent = `${selectedHosted.name}${sizeText}`;
  } else {
    selectedNameEl.textContent = 'None';
  }

  const hasSelection = Boolean(selectedLocal || selectedHosted);
  flashBtn.disabled = !webSerialSupported || !hasSelection || isFlashing;
}

function setControlsLocked(locked) {
  isFlashing = locked;
  refreshBtn.disabled = locked;
  localFileInput.disabled = locked;
  baudSelect.disabled = locked;
  verifyCheckbox.disabled = locked;

  const radios = firmwareListEl.querySelectorAll('input[type="radio"]');
  for (const radio of radios) {
    radio.disabled = locked;
  }

  updateSelectionUI();
}

function isFlashableHex(name) {
  const lower = name.toLowerCase();
  return lower.endsWith('.hex') && !lower.endsWith('.with_bootloader.hex');
}

function normalizeManifestEntry(entry) {
  if (typeof entry === 'string') {
    const name = entry.split('/').pop();
    if (!name || !isFlashableHex(name)) {
      return null;
    }
    return {
      name,
      path: `./firmware/${encodeURIComponent(name)}`,
      size: null,
    };
  }

  if (entry && typeof entry === 'object' && typeof entry.name === 'string') {
    if (!isFlashableHex(entry.name)) {
      return null;
    }
    const rawPath =
      typeof entry.path === 'string' && entry.path.length > 0
        ? entry.path
        : `./firmware/${encodeURIComponent(entry.name)}`;
    return {
      name: entry.name,
      path: rawPath,
      size: typeof entry.size === 'number' ? entry.size : null,
    };
  }

  return null;
}

async function tryFetchManifest() {
  const response = await fetch('./firmware/manifest.json', { cache: 'no-store' });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`manifest.json request failed (${response.status}).`);
  }

  const data = await response.json();
  const rawList = Array.isArray(data) ? data : Array.isArray(data?.files) ? data.files : null;
  if (!rawList) {
    return [];
  }

  return rawList
    .map(normalizeManifestEntry)
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function tryFetchGitHubApi() {
  const host = window.location.hostname;
  if (!host.endsWith('.github.io')) {
    return null;
  }

  const owner = host.slice(0, -'.github.io'.length);
  const pathParts = window.location.pathname.split('/').filter(Boolean);
  if (pathParts.length > 0 && pathParts[pathParts.length - 1].includes('.')) {
    pathParts.pop();
  }

  const candidates = [];
  if (pathParts.length > 0) {
    const repo = pathParts[0];
    const subpath = pathParts.slice(1).concat('firmware').join('/');
    candidates.push({ owner, repo, apiPath: subpath });
  }
  candidates.push({
    owner,
    repo: `${owner}.github.io`,
    apiPath: pathParts.concat('firmware').join('/'),
  });

  for (const candidate of candidates) {
    const url = `https://api.github.com/repos/${encodeURIComponent(candidate.owner)}/${encodeURIComponent(candidate.repo)}/contents/${candidate.apiPath}`;
    const response = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json' },
      cache: 'no-store',
    });

    if (response.status === 404) {
      continue;
    }
    if (!response.ok) {
      throw new Error(`GitHub API request failed (${response.status}).`);
    }

    const items = await response.json();
    if (!Array.isArray(items)) {
      return [];
    }

    return items
      .filter((item) => item && item.type === 'file' && isFlashableHex(item.name))
      .map((item) => ({
        name: item.name,
        path: `./firmware/${encodeURIComponent(item.name)}`,
        size: typeof item.size === 'number' ? item.size : null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  return [];
}

async function tryFetchDirectoryListing() {
  const response = await fetch('./firmware/', { cache: 'no-store' });
  if (!response.ok) {
    return [];
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/html')) {
    return [];
  }

  const html = await response.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const seen = new Set();
  const files = [];

  for (const anchor of doc.querySelectorAll('a[href]')) {
    const href = anchor.getAttribute('href');
    if (!href) {
      continue;
    }
    const cleanHref = href.split(/[?#]/)[0];
    if (!cleanHref.toLowerCase().endsWith('.hex')) {
      continue;
    }
    const rawName = cleanHref.split('/').filter(Boolean).pop();
    if (!rawName) {
      continue;
    }
    const name = decodeURIComponent(rawName);
    if (!isFlashableHex(name) || seen.has(name)) {
      continue;
    }
    seen.add(name);
    files.push({
      name,
      path: `./firmware/${encodeURIComponent(name)}`,
      size: null,
    });
  }

  return files.sort((a, b) => a.name.localeCompare(b.name));
}

async function discoverFirmwareFiles() {
  const fromManifest = await tryFetchManifest();
  if (fromManifest !== null) {
    return fromManifest;
  }

  const fromGitHub = await tryFetchGitHubApi();
  if (fromGitHub !== null) {
    return fromGitHub;
  }

  return tryFetchDirectoryListing();
}

function renderFirmwareList(files) {
  firmwareListEl.innerHTML = '';

  if (files.length === 0) {
    firmwareEmptyEl.textContent =
      'No .hex files found in firmware/. Drop an exported .ino.hex file there or pick a local file below.';
    firmwareListEl.appendChild(firmwareEmptyEl);
    return;
  }

  files.forEach((file, index) => {
    const row = document.createElement('div');
    row.className = 'firmware-item';

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'firmware';
    radio.id = `fw-${index}`;
    radio.value = file.path;
    radio.checked = selectedHosted ? selectedHosted.path === file.path : false;

    radio.addEventListener('change', () => {
      if (radio.checked) {
        selectedHosted = file;
        selectedLocal = null;
        localFileInput.value = '';
        localFileInfoEl.hidden = true;
        localFileInfoEl.classList.remove('is-error');
        updateSelectionUI();
        setStatus('Ready.');
      }
    });

    const label = document.createElement('label');
    label.htmlFor = radio.id;

    const nameSpan = document.createElement('span');
    nameSpan.className = 'firmware-name mono';
    nameSpan.textContent = file.name;
    label.appendChild(nameSpan);

    if (file.size != null) {
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'firmware-size mono';
      sizeSpan.textContent = formatBytes(file.size);
      label.appendChild(sizeSpan);
    }

    const downloadLink = document.createElement('a');
    downloadLink.className = 'firmware-download';
    downloadLink.href = file.path;
    downloadLink.download = file.name;
    downloadLink.textContent = 'Download';

    row.appendChild(radio);
    row.appendChild(label);
    row.appendChild(downloadLink);
    firmwareListEl.appendChild(row);
  });
}

async function loadFirmwareList() {
  refreshBtn.disabled = true;
  if (hostedFiles.length === 0) {
    firmwareEmptyEl.textContent = 'Loading firmware list…';
    if (!firmwareEmptyEl.parentElement) {
      firmwareListEl.innerHTML = '';
      firmwareListEl.appendChild(firmwareEmptyEl);
    }
  }

  try {
    const files = await discoverFirmwareFiles();
    hostedFiles = files;

    if (selectedHosted) {
      const stillExists = files.find((file) => file.path === selectedHosted.path);
      selectedHosted = stillExists || null;
    }

    renderFirmwareList(files);
  } catch (err) {
    hostedFiles = [];
    selectedHosted = null;
    firmwareListEl.innerHTML = '';
    firmwareEmptyEl.textContent = `Could not load firmware list: ${err.message}`;
    firmwareListEl.appendChild(firmwareEmptyEl);
  } finally {
    refreshBtn.disabled = isFlashing;
    updateSelectionUI();
  }
}

localFileInput.addEventListener('change', async () => {
  const file = localFileInput.files && localFileInput.files[0];
  if (!file) {
    selectedLocal = null;
    localFileInfoEl.hidden = true;
    localFileInfoEl.classList.remove('is-error');
    updateSelectionUI();
    return;
  }

  try {
    const hexText = await file.text();
    const parsed = parseIntelHex(hexText);

    selectedLocal = {
      name: file.name,
      hexText,
      size: parsed.totalBytes,
      pages: parsed.pages.length,
    };
    selectedHosted = null;

    const radios = firmwareListEl.querySelectorAll('input[type="radio"]');
    for (const radio of radios) {
      radio.checked = false;
    }

    localFileInfoEl.textContent = `Valid Intel HEX: ${formatBytes(parsed.totalBytes)} across ${parsed.pages.length} page(s).`;
    localFileInfoEl.classList.remove('is-error');
    localFileInfoEl.hidden = false;
    setStatus('Ready.');
  } catch (err) {
    selectedLocal = null;
    localFileInfoEl.textContent = err.message;
    localFileInfoEl.classList.add('is-error');
    localFileInfoEl.hidden = false;
    setStatus('Selected file is invalid.', 'error');
  }

  updateSelectionUI();
});

refreshBtn.addEventListener('click', () => {
  loadFirmwareList();
});

flashBtn.addEventListener('click', async () => {
  if (isFlashing || !webSerialSupported) {
    return;
  }

  const targetLocal = selectedLocal;
  const targetHosted = selectedHosted;
  if (!targetLocal && !targetHosted) {
    return;
  }

  const baudRate = Number(baudSelect.value);
  const verify = verifyCheckbox.checked;

  clearLog();
  setControlsLocked(true);

  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch (err) {
    if (err && err.name === 'NotFoundError') {
      setStatus('No port selected.');
    } else {
      setStatus(`Could not select serial port: ${err.message}`, 'error');
    }
    setControlsLocked(false);
    return;
  }

  try {
    let hexText;
    let label;

    if (targetLocal) {
      hexText = targetLocal.hexText;
      label = targetLocal.name;
    } else {
      label = targetHosted.name;
      setProgressIndeterminate('Loading firmware…');
      setStatus(`Downloading ${label}…`);
      appendLog(`Fetching ${targetHosted.path}...`);

      const response = await fetch(targetHosted.path, { cache: 'no-store' });
      if (!response.ok) {
        throw new Error(`Failed to load ${label} (HTTP ${response.status}).`);
      }
      hexText = await response.text();
    }

    setProgressIndeterminate('Connecting…');
    setStatus(`Flashing ${label}…`);

    const writeShare = verify ? 65 : 100;
    const result = await flashNano({
      port,
      hexText,
      baudRate,
      verify,
      onLog: appendLog,
      onProgress: ({ phase, current, total }) => {
        if (phase === 'connect') {
          setProgressIndeterminate('Opening port…');
        } else if (phase === 'sync') {
          setProgressIndeterminate('Syncing with bootloader…');
        } else if (phase === 'write') {
          const pct = (current / total) * writeShare;
          setProgressValue(pct, `Writing page ${current} of ${total}…`);
        } else if (phase === 'verify') {
          const pct = writeShare + (current / total) * (100 - writeShare);
          setProgressValue(pct, `Verifying page ${current} of ${total}…`);
        }
      },
    });

    setProgressValue(100, 'Complete');
    const summary = result.verified ? 'written and verified' : 'written';
    setStatus(
      `Done. ${formatBytes(result.totalBytes)} ${summary} (${label}).`,
      'ok'
    );
  } catch (err) {
    setProgressValue(0, 'Failed');
    appendLog(`Error: ${err.message}`);
    setStatus(err.message, 'error');
  } finally {
    setControlsLocked(false);
  }
});

if (!webSerialSupported) {
  browserWarningEl.hidden = false;
  setStatus('Web Serial is unavailable in this browser.', 'error');
}

updateSelectionUI();
loadFirmwareList();
