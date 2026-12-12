'use strict';

// Phone Cam: stream one phone's camera to another, peer-to-peer over WebRTC.
// PeerJS's free public server only introduces the two phones to each other;
// the video itself goes directly between them.
//
// Pairing: both phones turn the passphrase into the same ID (SHA-256 hash).
// The camera registers under that ID; the viewer connects to it, and the
// camera then calls the viewer with its video.

const $ = (id) => document.getElementById(id);
const ID_PREFIX = 'phonecam-v1-';
const RETRY_MS = 3000;
const CONNECT_TIMEOUT_MS = 15000;
const RETRYABLE = new Set(['network', 'server-error', 'socket-error', 'socket-closed', 'unavailable-id']);

const state = {
  mode: null,          // 'camera' | 'viewer'
  stopped: true,
  peer: null,
  stream: null,        // camera: the local camera stream
  calls: new Set(),    // camera: one call per connected viewer
  call: null,          // viewer: the current call from the camera
  wakeLock: null,
  retryTimer: null,
  watchdog: null,
  statsTimer: null,
};

// ---------------------------------------------------------------- settings

const SETTINGS = ['pass', 'res', 'facing'];

function loadSettings() {
  for (const id of SETTINGS) {
    const v = localStorage.getItem('pc-' + id);
    if (v !== null) $(id).value = v;
  }
  $('audio').checked = localStorage.getItem('pc-audio') === '1';
}

function saveSettings() {
  for (const id of SETTINGS) localStorage.setItem('pc-' + id, $(id).value);
  localStorage.setItem('pc-audio', $('audio').checked ? '1' : '0');
}

async function cameraIdFor(pass) {
  const bytes = new TextEncoder().encode('phone-cam:' + pass);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return ID_PREFIX + Array.from(hash.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------- UI helpers

const setStatus = (text) => { $('status').textContent = text; };
const setInfo = (text) => { $('info').textContent = text; };

function showLive(on) {
  $('setup').classList.toggle('hidden', on);
  $('live').classList.toggle('hidden', !on);
  $('live').classList.remove('bar-hidden');
  $('dim').classList.add('hidden');
}

function showButtons(ids) {
  for (const id of ['flip', 'dimBtn', 'mute', 'full']) $(id).classList.toggle('hidden', !ids.includes(id));
}

function updateMuteButton() {
  $('mute').textContent = $('video').muted ? 'Unmute' : 'Mute';
}

// ---------------------------------------------------------------- keep screen on

async function keepAwake() {
  if (state.stopped || !('wakeLock' in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) {
    console.warn('Wake lock not granted', e);
  }
}

// The wake lock is dropped whenever the page is hidden; take it again on return.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') keepAwake();
});

// ---------------------------------------------------------------- shared plumbing

function destroyPeer() {
  const p = state.peer;
  state.peer = null;     // clear first so close events from p are ignored
  if (p && !p.destroyed) p.destroy();
}

function scheduleRestart(fn, message) {
  if (state.stopped) return;
  if (message) setStatus(message);
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(() => { if (!state.stopped) fn(); }, RETRY_MS);
}

function reconnectSignalling(peer) {
  // Lost touch with the PeerJS server. Streams already running keep going;
  // we only need the server for new connections, so quietly rejoin it.
  if (state.stopped || peer !== state.peer) return;
  setTimeout(() => {
    if (!state.stopped && peer === state.peer && !peer.destroyed && peer.disconnected) peer.reconnect();
  }, RETRY_MS);
}

function readPass() {
  const pass = $('pass').value.trim();
  if (!pass) {
    alert('Enter a passphrase first (the same one on both phones).');
    return null;
  }
  saveSettings();
  return pass;
}

// ---------------------------------------------------------------- camera (iPhone)

function videoConstraints() {
  const h = Number($('res').value);
  return {
    facingMode: { ideal: $('facing').value },
    width: { ideal: h === 1080 ? 1920 : 1280 },
    height: { ideal: h },
    frameRate: { ideal: 30 },
  };
}

function prepareVideoTrack() {
  const t = state.stream.getVideoTracks()[0];
  // 'detail' asks the encoder to keep sharpness rather than frame rate.
  if (t && 'contentHint' in t) t.contentHint = 'detail';
}

function attachPreview() {
  const v = $('video');
  v.srcObject = state.stream;
  v.muted = true;
  v.classList.toggle('mirror', $('facing').value === 'user');
  v.play().catch(() => {});
  const s = state.stream.getVideoTracks()[0]?.getSettings() || {};
  setInfo(s.width ? `${s.width}×${s.height} @ ${Math.round(s.frameRate || 0)}fps` : '');
}

async function startCamera() {
  const pass = readPass();
  if (!pass) return;

  state.mode = 'camera';
  state.stopped = false;
  showLive(true);
  showButtons(['flip', 'dimBtn']);
  setStatus('Opening camera…');
  setInfo('');

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio: $('audio').checked });
  } catch (e) {
    setStatus('Camera not available: ' + (e.message || e.name));
    return;
  }
  if (state.stopped) { stream.getTracks().forEach((t) => t.stop()); return; }

  state.stream = stream;
  prepareVideoTrack();
  attachPreview();
  keepAwake();
  openCameraPeer(await cameraIdFor(pass));
}

function updateCameraStatus() {
  if (state.mode !== 'camera' || state.stopped) return;
  const n = state.calls.size;
  setStatus(n ? `Live · ${n} viewer${n > 1 ? 's' : ''}` : 'Online · waiting for viewer');
}

function openCameraPeer(id) {
  destroyPeer();
  state.calls.clear();
  setStatus('Going online…');

  const peer = new Peer(id, { debug: 1 });
  state.peer = peer;

  peer.on('open', updateCameraStatus);

  // A viewer says hello over a data connection; we answer by calling it with the video.
  peer.on('connection', (conn) => {
    conn.on('open', () => {
      if (peer !== state.peer || !state.stream) return;
      watchCameraCall(peer.call(conn.peer, state.stream));
    });
  });

  peer.on('disconnected', () => reconnectSignalling(peer));

  peer.on('error', (err) => {
    console.warn('peer error', err.type, err);
    if (peer !== state.peer || !RETRYABLE.has(err.type)) return;
    scheduleRestart(() => openCameraPeer(id),
      err.type === 'unavailable-id'
        ? 'Passphrase busy (camera restarting or already open elsewhere) · retrying…'
        : `Connection problem (${err.type}) · retrying…`);
  });
}

function watchCameraCall(call) {
  state.calls.add(call);
  updateCameraStatus();

  const done = () => { if (state.calls.delete(call)) updateCameraStatus(); };
  call.on('close', done);
  call.on('error', done);

  const pc = call.peerConnection;
  pc?.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'connected') tuneSenders(pc);
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      call.close();
      done();
    }
  });
}

// Raise the bitrate cap so 1080p actually looks like 1080p, and prefer
// dropping frames over dropping resolution when the network is tight.
async function tuneSenders(pc) {
  const maxBitrate = Number($('res').value) === 1080 ? 6_000_000 : 3_000_000;
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== 'video') continue;
    const params = sender.getParameters();
    if (!params.encodings?.length) continue;
    params.encodings[0].maxBitrate = maxBitrate;
    try {
      await sender.setParameters({ ...params, degradationPreference: 'maintain-resolution' });
    } catch {
      try { await sender.setParameters(params); } catch (e) { console.warn('Could not set bitrate', e); }
    }
  }
}

async function flipCamera() {
  if (state.mode !== 'camera' || !state.stream) return;
  $('facing').value = $('facing').value === 'user' ? 'environment' : 'user';
  saveSettings();

  // iPhones can only open one camera at a time, so release the old one first.
  for (const t of state.stream.getVideoTracks()) {
    t.stop();
    state.stream.removeTrack(t);
  }

  let track;
  try {
    track = (await navigator.mediaDevices.getUserMedia({ video: videoConstraints() })).getVideoTracks()[0];
  } catch (e) {
    setStatus('Could not switch camera: ' + (e.message || e.name));
    return;
  }
  state.stream.addTrack(track);
  prepareVideoTrack();

  for (const call of state.calls) {
    const sender = call.peerConnection?.getSenders().find((s) => s.track?.kind === 'video');
    try { await sender?.replaceTrack(track); } catch (e) { console.warn('replaceTrack failed', e); }
  }
  attachPreview();
}

// ---------------------------------------------------------------- viewer (Android)

async function startViewer() {
  const pass = readPass();
  if (!pass) return;

  state.mode = 'viewer';
  state.stopped = false;
  showLive(true);
  showButtons(['mute', 'full']);
  setInfo('');

  const v = $('video');
  v.classList.remove('mirror');
  v.muted = true;            // browsers only autoplay muted video; Unmute is one tap
  updateMuteButton();
  keepAwake();

  openViewerPeer(await cameraIdFor(pass));
}

function openViewerPeer(camId) {
  destroyPeer();
  clearTimeout(state.watchdog);
  clearInterval(state.statsTimer);
  state.call = null;
  if (state.stopped) return;
  setStatus('Looking for camera…');

  const peer = new Peer({ debug: 1 });
  state.peer = peer;

  const retry = (message) => {
    if (peer === state.peer) scheduleRestart(() => openViewerPeer(camId), message);
  };

  state.watchdog = setTimeout(() => retry('Camera not responding · retrying…'), CONNECT_TIMEOUT_MS);

  peer.on('open', () => peer.connect(camId, { reliable: true }));

  peer.on('call', (call) => {
    if (peer !== state.peer) { call.close(); return; }
    state.call?.close();
    state.call = call;
    call.answer();     // receive only; we send nothing back

    call.on('stream', (stream) => {
      clearTimeout(state.watchdog);
      const v = $('video');
      v.srcObject = stream;
      v.play().catch(() => {});
      setStatus('Live');
      startViewerStats(call);
    });

    const lost = () => retry('Stream lost · reconnecting…');
    call.on('close', lost);
    call.on('error', lost);

    const pc = call.peerConnection;
    pc?.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') lost();
    });
  });

  peer.on('disconnected', () => reconnectSignalling(peer));

  peer.on('error', (err) => {
    console.warn('peer error', err.type, err);
    retry(err.type === 'peer-unavailable'
      ? 'Camera is not online · retrying…'
      : `Connection problem (${err.type}) · retrying…`);
  });
}

function startViewerStats(call) {
  clearInterval(state.statsTimer);
  let lastBytes = 0;
  let lastTime = 0;

  state.statsTimer = setInterval(async () => {
    const pc = call.peerConnection;
    const v = $('video');
    if (!pc) return;
    let fps = 0;
    let mbps = 0;
    try {
      const stats = await pc.getStats();
      stats.forEach((r) => {
        if (r.type !== 'inbound-rtp' || r.kind !== 'video') return;
        fps = r.framesPerSecond || 0;
        if (lastTime) mbps = ((r.bytesReceived - lastBytes) * 8) / (r.timestamp - lastTime) / 1000;
        lastBytes = r.bytesReceived;
        lastTime = r.timestamp;
      });
    } catch { /* stats are best-effort */ }
    if (v.videoWidth) setInfo(`${v.videoWidth}×${v.videoHeight} · ${Math.round(fps)}fps · ${mbps.toFixed(1)} Mbps`);
  }, 2000);
}

// ---------------------------------------------------------------- stop

function stopAll() {
  state.stopped = true;
  clearTimeout(state.retryTimer);
  clearTimeout(state.watchdog);
  clearInterval(state.statsTimer);

  for (const c of state.calls) c.close();
  state.calls.clear();
  state.call?.close();
  state.call = null;
  destroyPeer();

  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = null;
  state.wakeLock?.release().catch(() => {});
  state.wakeLock = null;

  $('video').srcObject = null;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  showLive(false);
}

// ---------------------------------------------------------------- wire up

loadSettings();

$('startCam').addEventListener('click', startCamera);
$('startView').addEventListener('click', startViewer);
$('stop').addEventListener('click', stopAll);
$('flip').addEventListener('click', flipCamera);

$('dimBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('dim').classList.remove('hidden');
});
$('dim').addEventListener('click', () => $('dim').classList.add('hidden'));

$('mute').addEventListener('click', (e) => {
  e.stopPropagation();
  const v = $('video');
  v.muted = !v.muted;
  v.play().catch(() => {});
  updateMuteButton();
});

$('full').addEventListener('click', async (e) => {
  e.stopPropagation();
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await $('live').requestFullscreen();
      await screen.orientation?.lock?.('landscape').catch(() => {});
    }
  } catch (err) {
    console.warn('Full screen not available', err);
  }
});

// Tap the video to hide or show the control bar.
$('video').addEventListener('click', () => $('live').classList.toggle('bar-hidden'));

// Tell the user early if something basic is missing.
(function checkEnvironment() {
  const problems = [];
  if (typeof Peer === 'undefined') problems.push('Could not load PeerJS. Check the internet connection and reload.');
  if (!window.isSecureContext) problems.push('This page must be opened over https:// for the camera to work.');
  else if (!navigator.mediaDevices?.getUserMedia) problems.push('This browser cannot use the camera.');
  if (problems.length) {
    $('warn').textContent = problems.join(' ');
    $('warn').classList.remove('hidden');
  }
})();
