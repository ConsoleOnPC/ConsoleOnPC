'use strict';

(() => {
  const enabled = document.getElementById('replay-enabled');
  const saveButton = document.getElementById('replay-save');
  const status = document.getElementById('replay-status');
  const detail = document.getElementById('replay-detail');
  const notice = document.getElementById('replay-notice');
  const summary = document.getElementById('replay-summary');
  const length = document.getElementById('replay-length');
  const limits = document.getElementById('replay-limits');
  if (!enabled || !saveButton) return;
  const tools = document.getElementById('replay-tools');
  if (typeof createInstantReplay !== 'function') {
    enabled.disabled = true;
    length.disabled = true;
    status.textContent = 'Replay is unavailable in this build.';
    return;
  }

  let source = { videoTrack: null, audioTrack: null };
  let state = 'off';
  let saving = false;
  let canSave = false;
  let creatorLease = false;
  let shuttingDown = false;
  let encoderBlocked = false;
  const bridge = window.chrome?.webview;
  const lengthKey = 'creator-replay-seconds-v1';
  let requestedLength = 30;
  let activeLength = null;
  try { if (localStorage.getItem(lengthKey) === '15') requestedLength = 15; }
  catch { /* Replay still works without stored preferences. */ }
  length.value = String(requestedLength);

  function renderLimits() {
    const current = activeLength ?? requestedLength;
    const text = activeLength !== null && activeLength !== requestedLength
      ? `Current buffer: up to ${current} seconds. Next buffer: up to ${requestedLength} seconds. Turning Replay off clears the current buffer.`
      : `Replay buffer: up to ${current} seconds.`;
    if (limits.textContent !== text) limits.textContent = text;
    const action = `Save last ${current} seconds`;
    if (saveButton.textContent !== action) saveButton.textContent = action;
  }

  function render(next) {
    if (creatorLease && enabled.checked) next = { status: 'paused', message: 'Replay is paused for recording.', canSave: false };
    const messages = {
      off: 'Replay is off.',
      waiting: 'Waiting for a recognized capture-card picture.',
      buffering: 'Buffering replay.',
      ready: 'Replay is ready.',
      saving: 'Preparing your replay…',
      paused: next.message,
      unavailable: next.message || 'Replay is unavailable.'
    };
    if (state !== next.status || !status.textContent) status.textContent = messages[next.status] || '';
    state = next.status;
    activeLength = next.windowSeconds ?? null;
    renderLimits();
    const seconds = (Math.floor(Math.min(next.seconds || 0, activeLength ?? requestedLength) * 10) / 10).toFixed(1);
    summary.textContent = 'Replay · ' + (state === 'off' ? 'Off' : state === 'ready' ? seconds + 's' :
      state === 'unavailable' ? 'Unavailable' : state === 'saving' ? 'Saving' : state === 'paused' ? 'Paused' : 'On');
    detail.textContent = ['buffering', 'ready'].includes(state)
      ? seconds + ' seconds available · ' + (next.hasAudio ? 'capture audio' : 'video only') : '';
    canSave = next.canSave ?? (state === 'ready' || state === 'buffering' && seconds > 0);
    saveButton.disabled = saving || !canSave;
  }


  async function saveLocal(blob, filename) {
    const saved = await savePreviewMedia(blob, filename, 'replay');
    notice.textContent = !bridge ? 'Replay sent to your browser downloads.' : saved ? 'Replay saved.' : 'Save cancelled.';
    return saved;
  }

  const replay = createInstantReplay({ onState: render, save: saveLocal });
  replay.setLengthSeconds(requestedLength);
  length.onchange = () => {
    requestedLength = length.value === '15' ? 15 : 30;
    length.value = String(requestedLength);
    replay.setLengthSeconds(requestedLength);
    try { localStorage.setItem(lengthKey, length.value); }
    catch { /* The selection still applies to this app session. */ }
    renderLimits();
  };
  function updateSource() {
    replay.update({ enabled: enabled.checked && !creatorLease && !shuttingDown, ...source });
    if (creatorLease) render({ status: 'off', canSave: false });
  }
  globalThis.consoleOnPcReplayGate = {
    get blocked() { return encoderBlocked; },
    async acquire() {
      if (saving || creatorLease || shuttingDown || encoderBlocked) return false;
      creatorLease = true;
      render({ status: 'off', canSave: false });
      const drained = await replay.suspend();
      if (drained && !shuttingDown) return true;
      encoderBlocked = !drained;
      creatorLease = false;
      updateSource();
      return false;
    },
    release() {
      if (!creatorLease) return;
      creatorLease = false;
      updateSource();
    }
  };
  document.addEventListener('consoleonpc:replay-source', event => {
    source = event.detail;
    updateSource();
  });
  enabled.addEventListener('change', () => {
    notice.textContent = '';
    updateSource();
  });
  tools.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !tools.open) return;
    event.preventDefault();
    tools.open = false;
    summary.focus();
  });

  async function saveReplay() {
    if (!canSave || saving || creatorLease) return;
    saving = true;
    saveButton.disabled = true;
    notice.textContent = '';
    try {
      const saved = await replay.saveReplay();
      if (!saved && !notice.textContent) notice.textContent = 'Could not save the replay. Try again.';
    }
    catch (error) { notice.textContent = error.message || 'The replay could not be saved.'; }
    finally {
      saving = false;
      saveButton.disabled = !canSave;
    }
  }
  saveButton.addEventListener('click', saveReplay);
  document.addEventListener('keydown', event => {
    if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.repeat || event.code !== 'KeyR') return;
    if (!canSave || saving || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    saveReplay();
  });
  window.addEventListener('pagehide', () => {
    shuttingDown = true;
    replay.reset();
  });
  updateSource();
})();
