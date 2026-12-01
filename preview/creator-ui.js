'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const tools = byId('creator-tools');
  const summary = byId('creator-summary');
  const screenshot = byId('creator-screenshot');
  const picture = byId('creator-pip');
  const start = byId('creator-start');
  const stop = byId('creator-stop');
  const save = byId('creator-save');
  const discard = byId('creator-discard');
  const status = byId('creator-record-status');
  const time = byId('creator-record-time');
  const limitChoice = byId('creator-record-limit');
  const limitsStatus = byId('creator-record-limits');
  const limitKey = 'creator-record-limit-v1';
  const gate = globalThis.consoleOnPcReplayGate;
  const mixer = globalThis.consoleOnPCCreatorAudioController;
  let recordState, checkingEncoder = false, closing = false, encoderBusy = false;
  let sourceRevision = 0;
  let rawSource = {};
  let recorder, startingPreset = null;
  let nextPreset = 'standard';

  if (typeof createCreatorView !== 'function' || typeof createCreatorRecording !== 'function') {
    status.textContent = 'Creator tools are unavailable in this build.';
    return;
  }

  try { if (localStorage.getItem(limitKey) === 'short') nextPreset = 'short'; }
  catch { /* The default applies when storage is unavailable. */ }
  if (limitChoice) limitChoice.value = nextPreset;

  function describeLimits(limits) {
    const name = limits.preset === 'short' ? 'Short' : 'Standard';
    return name + ' (' + limits.maxDurationMs / 1000 + ' s / ' + limits.maxBytes / (1024 * 1024) + ' MiB)';
  }

  function renderLimits() {
    if (!recorder || !limitsStatus) return;
    const current = recordState?.limits;
    const next = recorder.limitsFor(startingPreset ?? nextPreset);
    let text = current ? `This recording uses the ${describeLimits(current)} limit.` : '';
    if (current?.preset !== next.preset) {
      if (text) text += ' ';
      text += `The next recording will use the ${describeLimits(next)} limit.`;
    }
    if (limitsStatus.textContent !== text) limitsStatus.textContent = text;
  }

  if (limitChoice) limitChoice.onchange = () => {
    nextPreset = limitChoice.value === 'short' ? 'short' : 'standard';
    limitChoice.value = nextPreset;
    try { localStorage.setItem(limitKey, nextPreset); }
    catch { /* The choice remains available for this page. */ }
    renderLimits();
  };

  function renderRecord(state) {
    recordState = state;
    const active = document.activeElement;
    const recording = state.status === 'recording';
    const finishing = state.status === 'finalizing';
    start.hidden = recording || finishing;
    start.disabled = checkingEncoder || !state.canStart;
    if (limitChoice) limitChoice.disabled = checkingEncoder;
    stop.hidden = !state.canStop;
    save.hidden = !state.canSave && state.status !== 'saving';
    save.disabled = !state.canSave;
    discard.hidden = !state.canDiscard;
    status.textContent = checkingEncoder ? 'Pausing replay…' : state.message;
    summary.textContent = recording ? 'Creator tools · Recording' : finishing ? 'Creator tools · Finishing' : 'Creator tools';
    time.textContent = state.limits && (recording || finishing || state.canSave || state.status === 'saving')
      ? state.seconds.toFixed(1) + ' s · ' + state.bytes.toLocaleString() + ' B / ' + state.limits.maxBytes / (1024 * 1024)
        + ' MiB · ' + (state.hasAudio ? state.audioLabel : 'video only') : '';
    renderLimits();
    if (active === start && state.canStop) stop.focus();
    if (active === stop && stop.hidden) status.focus();
    if (active === status && state.canSave) save.focus();
    if ((active === save || active === discard) && start.disabled === false && save.hidden) start.focus();
  }

  status.tabIndex = -1;
  const view = createCreatorView({
    video: byId('capture'),
    save: (blob, filename) => savePreviewMedia(blob, filename, 'screenshot'),
    onState(state) {
      screenshot.disabled = !state.screenshotAvailable || state.screenshotBusy;
      picture.disabled = !state.pictureAvailable || state.pictureBusy;
      picture.setAttribute('aria-pressed', String(state.pictureActive));
      picture.textContent = state.pictureActive ? 'Close clean picture' : 'Clean picture (PiP)';
      byId('creator-screenshot-status').textContent = state.screenshotStatus;
      byId('creator-picture-status').textContent = state.pictureStatus;
    }
  });
  recorder = createCreatorRecording({
    onState: renderRecord,
    onBusy: active => {
      encoderBusy = active;
      if (!active) {
        mixer?.setRecordingLocked(false);
        gate?.release();
      }
    },
    save: (blob, filename) => savePreviewMedia(blob, filename, 'recording')
  });
  renderLimits();
  function updateRecordingSource() {
    sourceRevision++;
    recorder.updateSource(mixer?.recordingSource(rawSource) ?? rawSource);
  }
  document.addEventListener('consoleonpc:replay-source', ({ detail }) => {
    rawSource = detail;
    view.updateSource(detail);
    updateRecordingSource();
  });
  document.addEventListener('consoleonpc:creator-audio-change', updateRecordingSource);
  document.addEventListener('consoleonpc:creator-audio-mic-lost', () => {
    if (encoderBusy) recorder.stop('The recording microphone disconnected and the recording ended.');
  });
  screenshot.onclick = () => view.screenshot();
  picture.onclick = () => view.togglePictureInPicture();
  start.onclick = async () => {
    if (checkingEncoder || !recordState?.canStart) return;
    if (mixer?.setRecordingLocked(true) === false) {
      status.textContent = 'Wait for the current mixer change, then select Start recording again.';
      status.focus();
      return;
    }
    const startingRevision = sourceRevision;
    const preset = nextPreset;
    startingPreset = preset;
    checkingEncoder = true;
    renderRecord(recordState);
    const acquired = gate ? await gate.acquire() : true;
    checkingEncoder = false;
    startingPreset = null;
    if (closing || !acquired || startingRevision !== sourceRevision || !recorder.start(mixer?.recordingLabel(), preset)) {
      if (!encoderBusy) {
        mixer?.setRecordingLocked(false);
        if (acquired) gate?.release();
      }
      renderRecord(recordState);
      if (!closing && !acquired) {
        status.textContent = gate?.blocked ? 'Replay could not stop safely. Restart ConsoleOnPC.' :
          'Replay could not pause. Finish any replay save and try again.';
        status.focus();
      } else if (!closing && startingRevision !== sourceRevision) {
        status.textContent = 'The capture changed. Select Start recording again.';
        status.focus();
      }
      return;
    }
    if (recordState.canStop) stop.focus();
  };
  stop.onclick = () => recorder.stop();
  save.onclick = () => recorder.save();
  discard.onclick = () => recorder.discard();
  tools.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !tools.open || event.defaultPrevented) return;
    event.preventDefault();
    tools.open = false;
    summary.focus();
  });
  window.addEventListener('pagehide', () => {
    closing = true;
    recorder.reset();
    view.reset();
  });
})();
