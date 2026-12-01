'use strict';

(() => {
  const byId = id => document.getElementById(id);
  const control = name => byId('creator-audio-' + name);
  if (!control('enable') || typeof consoleOnPCCreatorAudio === 'undefined') return;

  const direct = byId('audio');
  const enable = control('enable');
  const routeSelect = control('route');
  const sinkSelect = control('sink');
  const micSelect = control('mic-device');
  const micButton = control('mic-connect');
  const sharedMic = control('shared-mic');
  const recordingMic = control('recording-mic');
  const processed = control('processed-recording');
  const delay = control('delay');
  const levels = ['game', 'microphone', 'monitor', 'shared'];
  const routeNames = { direct: 'Direct preview', monitor: 'Headphone monitor', shared: 'Shared app audio' };
  const microphoneName = /(?:microphone|headset|\bmic\b)/i;
  const excludedName = /capture|cam link|elgato|avermedia|hdmi|(?:stereo|system) mix|loopback|virtual|discord|output|speaker|cable|what.{0,7}hear|wave out/i;
  let source = {};
  let graph, meterTimer, micTrack, micDevice;
  let micOptions = new Map();
  let route = 'direct', sink = '', pendingOutput, savedDirectMute;
  let output = control('output');
  let generation = 0, deviceQuery = 0, busy = false, recordingLocked = false;
  const microphoneRoutes = { shared: false, recording: false };
  let processedRecording = false;
  let message = '';

  const live = track => track?.readyState === 'live' && !track.muted;

  function render() {
    const available = live(source.audioTrack);
    const locked = busy || recordingLocked;
    const ready = Boolean(graph);
    enable.disabled = locked || (!ready && !available);
    enable.textContent = ready ? 'Turn off mixer' : 'Enable mixer';
    routeSelect.disabled = sinkSelect.disabled = locked || !ready;
    routeSelect.value = route;
    sinkSelect.value = sink;
    for (const level of levels) control(level).disabled = locked || !ready;
    delay.disabled = locked || !ready;
    micSelect.disabled = locked || !ready || Boolean(micTrack);
    micButton.disabled = !micTrack && (locked || !ready || !micOptions.has(micSelect.value));
    micButton.textContent = micTrack ? 'Disconnect microphone' : 'Connect microphone';
    sharedMic.checked = microphoneRoutes.shared;
    recordingMic.checked = microphoneRoutes.recording;
    processed.checked = processedRecording;
    sharedMic.disabled = locked || route !== 'shared' || !live(micTrack);
    processed.disabled = locked || !ready;
    recordingMic.disabled = locked || !processedRecording || !live(micTrack);
    control('delay-value').value = delay.value + ' ms';
    control('status').textContent = message || (ready ? routeNames[route] + ' active.'
      : available ? 'Direct preview active. Enable the mixer to choose another route.'
      : 'Play with paired capture-card audio to enable the mixer.');
    const shared = route === 'shared' ? 'Shared playback includes game audio'
      + (microphoneRoutes.shared ? ' and microphone.' : '. Microphone off.') : 'Shared playback off.';
    const record = processedRecording
      ? microphoneRoutes.recording ? 'Processed recording includes game audio and microphone.'
        : 'Processed recording includes game audio. Microphone off.'
      : 'Recording uses paired game audio when available.';
    control('inclusion').textContent = shared + ' ' + record;
  }

  function announce(text) {
    message = text;
    render();
  }

  function recordSourceChanged() {
    document.dispatchEvent(new Event('consoleonpc:creator-audio-change'));
  }

  function releaseOutput(element) {
    if (!element) return;
    element.muted = true;
    element.pause();
    element.srcObject = null;
    element.onerror = null;
  }

  function restoreDirect() {
    releaseOutput(pendingOutput);
    pendingOutput = null;
    releaseOutput(output);
    if (savedDirectMute !== undefined) direct.muted = savedDirectMute;
    savedDirectMute = undefined;
    route = 'direct';
  }

  function detachMic() {
    microphoneRoutes.shared = microphoneRoutes.recording = false;
    graph?.setTrack('microphone', null);
    if (micTrack) {
      micTrack.removeEventListener('ended', micLost);
      micTrack.removeEventListener('mute', micLost);
      micTrack.stop();
    }
    micTrack = micDevice = null;
  }

  function micLost() {
    if (recordingLocked && microphoneRoutes.recording) {
      document.dispatchEvent(new Event('consoleonpc:creator-audio-mic-lost'));
    }
    detachMic();
    recordSourceChanged();
    announce('The microphone disconnected. Its shared and recording routes are off.');
  }

  function reset() {
    generation++;
    busy = false;
    restoreDirect();
    detachMic();
    processedRecording = false;
    clearInterval(meterTimer);
    const previous = graph;
    graph = null;
    if (previous) void previous.close();
    sink = '';
    micOptions.clear();
    fillSelect(micSelect, [], '', 'Choose an input');
    fillSelect(sinkSelect, [], '', 'Windows default');
    delay.value = '0';
    for (const name of levels) {
      control(name).value = '100';
      control(name + '-meter').value = 0;
    }
  }

  function fallback(reason) {
    reset();
    announce(reason + ' The app restored the direct preview audio path.');
    recordSourceChanged();
  }

  function fillSelect(select, devices, chosen, blank) {
    select.replaceChildren(new Option(blank, ''),
      ...devices.map(device => new Option(device.label, device.deviceId)));
    if (chosen && !Array.from(select.options).some(option => option.value === chosen)) {
      select.append(new Option('Previous device unavailable', chosen));
    }
    select.value = chosen;
  }

  function isMicrophone(device) {
    const game = source.audioTrack?.getSettings?.();
    const picture = source.videoTrack?.getSettings?.();
    return device.kind === 'audioinput' && device.deviceId && !['default', 'communications'].includes(device.deviceId)
      && device.deviceId !== game?.deviceId && (!device.groupId || device.groupId !== game?.groupId && device.groupId !== picture?.groupId)
      && microphoneName.test(device.label) && !excludedName.test(device.label);
  }

  async function refreshDevices(reveal = false) {
    const current = generation;
    const query = ++deviceQuery;
    const stillCurrent = () => current === generation && query === deviceQuery && graph;
    try {
      const media = navigator.mediaDevices;
      let devices = await media.enumerateDevices();
      if (!stillCurrent()) return;
      if (reveal && typeof inspectDesktopInputs === 'function' && devices.some(device => !device.label)) {
        devices = await inspectDesktopInputs(media, devices);
      }
      if (!stillCurrent()) return;
      if (micDevice && !devices.some(device => device.kind === 'audioinput' && device.deviceId === micDevice)) micLost();
      if (sink && route !== 'direct' && !devices.some(device => device.kind === 'audiooutput' && device.deviceId === sink)) {
        fallback('The selected playback output disconnected.');
        return;
      }
      const mics = devices.filter(isMicrophone);
      micOptions = new Map(mics.map(device => [device.deviceId, device]));
      fillSelect(micSelect, mics, micDevice || micSelect.value, 'Choose an input');
      fillSelect(sinkSelect, devices.filter(device => device.kind === 'audiooutput' && device.label
        && device.deviceId && !['default', 'communications'].includes(device.deviceId)), sink, 'Windows default');
      render();
    } catch {
      if (stillCurrent()) announce('Could not list optional audio devices. Current playback stays available.');
    }
  }

  function trackMeters() {
    const snapshot = graph?.snapshot();
    if (!snapshot) return;
    if (snapshot.contextState !== 'running') {
      fallback('The mixer could not keep its audio graph running.');
      return;
    }
    for (const name of levels) control(name + '-meter').value = Math.min(1, snapshot.meters[name].peak);
  }

  function syncLevels() {
    for (const name of levels) graph.setGain(name, Number(control(name).value) / 100);
    graph.setSyncDelay(Number(delay.value));
  }

  enable.onclick = async () => {
    if (busy || recordingLocked) return;
    if (graph) {
      reset();
      announce('Mixer off. Direct preview restored.');
      recordSourceChanged();
      return;
    }
    if (!live(source.audioTrack)) return;
    const current = generation;
    busy = true;
    announce('Opening the mixer…');
    const result = await consoleOnPCCreatorAudio.start();
    if (current !== generation) {
      if (result.graph) void result.graph.close();
      return;
    }
    busy = false;
    if (result.status !== 'ready' || !result.graph.setTrack('game', source.audioTrack)) {
      if (result.graph) void result.graph.close();
      announce('The mixer could not start. Direct preview stays active.');
      return;
    }
    graph = result.graph;
    syncLevels();
    meterTimer = setInterval(trackMeters, 150);
    announce('Mixer on. Direct preview stays active until you choose another route.');
    void refreshDevices(true);
  };

  async function chooseOutput(nextRoute, nextSink) {
    if (!graph || busy || recordingLocked || !Object.hasOwn(routeNames, nextRoute)) return;
    if (nextRoute === 'direct') {
      restoreDirect();
      microphoneRoutes.shared = false;
      graph.setMicrophoneRoute('shared', false);
      sink = nextSink;
      announce('Direct preview active.');
      return;
    }

    const current = generation;
    const candidate = document.createElement('audio');
    pendingOutput = candidate;
    candidate.hidden = true;
    candidate.muted = true;
    candidate.srcObject = graph.streams[nextRoute];
    document.body.append(candidate);
    busy = true;
    announce('Opening ' + routeNames[nextRoute].toLowerCase() + '…');
    let timeout;
    try {
      await Promise.race([
        (async () => {
          if (nextSink) {
            if (typeof candidate.setSinkId !== 'function') throw Error('Output selection unavailable');
            await candidate.setSinkId(nextSink);
          }
          if (generation !== current || pendingOutput !== candidate) return;
          await candidate.play();
        })(),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('Playback did not start')), 2500); })
      ]);
      if (generation !== current) return;
      if (!live(source.audioTrack) || candidate.paused) throw Error('Playback unavailable');
      if (nextRoute !== 'shared') {
        microphoneRoutes.shared = false;
        graph.setMicrophoneRoute('shared', false);
      }
      savedDirectMute ??= direct.muted;
      direct.muted = true;
      releaseOutput(output);
      output.remove();
      candidate.id = 'creator-audio-output';
      candidate.onerror = () => { if (output === candidate && route !== 'direct') fallback('The selected playback output stopped.'); };
      output = candidate;
      candidate.muted = false;
      route = nextRoute;
      sink = nextSink;
      announce(routeNames[route] + ' active.');
    } catch {
      if (generation === current) announce('Could not use that playback output. ' + routeNames[route] + ' stays active.');
    } finally {
      clearTimeout(timeout);
      if (output !== candidate) {
        releaseOutput(candidate);
        candidate.remove();
      }
      if (pendingOutput === candidate) pendingOutput = null;
      if (generation === current) {
        busy = false;
        render();
      }
    }
  }

  routeSelect.onchange = () => chooseOutput(routeSelect.value, sink);
  sinkSelect.onchange = () => chooseOutput(route, sinkSelect.value);
  micSelect.onchange = render;
  for (const name of levels) control(name).oninput = () => {
    if (graph && !recordingLocked) graph.setGain(name, Number(control(name).value) / 100);
  };
  delay.oninput = () => {
    if (!graph || recordingLocked) return;
    if (!graph.setSyncDelay(Number(delay.value))) {
      delay.value = '0';
      announce('Game delay is unavailable in this audio runtime.');
    } else render();
  };

  micButton.onclick = async event => {
    if (micTrack) {
      micLost();
      return;
    }
    if (!graph || busy || recordingLocked) return;
    const id = micSelect.value;
    if (!micOptions.has(id) || !event.isTrusted || navigator.userActivation?.isActive !== true) {
      announce('Select Connect microphone directly to authorize the chosen input.');
      return;
    }
    const current = generation;
    busy = true;
    announce('Opening the selected microphone…');
    let opened;
    try {
      opened = await navigator.mediaDevices.getUserMedia({
        video: false, audio: { deviceId: { exact: id }, echoCancellation: true }
      });
      if (current !== generation || !graph) return;
      const [track] = opened.getAudioTracks();
      const resolved = track?.getSettings?.().deviceId;
      if (!live(track) || resolved && resolved !== id || !micOptions.has(id)
        || !graph.setTrack('microphone', track)) throw Error('Selected microphone unavailable');
      micTrack = track;
      micDevice = id;
      track.addEventListener('ended', micLost, { once: true });
      track.addEventListener('mute', micLost, { once: true });
      announce('Microphone connected. Choose whether to include it in either mix.');
    } catch {
      if (current === generation) announce('Could not open the selected microphone. Shared and recording mic stay off.');
    } finally {
      for (const track of opened?.getTracks() || []) if (track !== micTrack) track.stop();
      if (current === generation) { busy = false; render(); }
    }
  };

  function updateMicRoute(name, checkbox, allowed, trusted) {
    if (recordingLocked) { render(); return; }
    if (!graph || !live(micTrack) || !allowed
      || (checkbox.checked && !trusted)
      || !graph.setMicrophoneRoute(name, checkbox.checked)) {
      graph?.setMicrophoneRoute(name, false);
      microphoneRoutes[name] = false;
      announce('Microphone inclusion is unavailable. Select the route and try again.');
      return;
    }
    microphoneRoutes[name] = checkbox.checked;
    render();
  }

  function requireConsentClick(event) {
    if (!event.currentTarget.checked || (event.isTrusted && navigator.userActivation?.isActive === true)) return;
    // A scripted click can still produce a trusted change event. Cancel
    // enabling at the original click, before the browser commits the toggle.
    event.preventDefault();
    queueMicrotask(() => announce('Choose this option directly to authorize it.'));
  }
  for (const checkbox of [sharedMic, recordingMic, processed]) checkbox.addEventListener('click', requireConsentClick);

  sharedMic.onchange = event => updateMicRoute('shared', sharedMic, route === 'shared', event.isTrusted);
  recordingMic.onchange = event => updateMicRoute('recording', recordingMic, processedRecording, event.isTrusted);
  processed.onchange = event => {
    if (!graph || recordingLocked) { render(); return; }
    const denied = processed.checked && !event.isTrusted;
    processedRecording = processed.checked && !denied;
    if (!processedRecording) {
      microphoneRoutes.recording = false;
      graph.setMicrophoneRoute('recording', false);
    }
    if (denied) announce('Choose processed recording directly to authorize it.');
    else render();
    recordSourceChanged();
  };

  document.addEventListener('consoleonpc:replay-source', ({ detail }) => {
    const active = graph || busy;
    const changed = detail.videoTrack !== source.videoTrack || detail.audioTrack !== source.audioTrack;
    source = detail;
    if (changed && active) {
      reset();
      announce('Capture audio changed. The mixer and microphone routes are off. Direct preview restored.');
    } else if (changed) announce('');
  });

  navigator.mediaDevices?.addEventListener('devicechange', () => { if (graph) void refreshDevices(); });
  window.addEventListener('pagehide', reset);
  window.consoleOnPCCreatorAudioController = Object.freeze({
    recordingSource(detail) {
      const mixed = graph?.streams.recording.getAudioTracks()[0];
      return processedRecording && detail.audioTrack === source.audioTrack && live(detail.audioTrack) && live(mixed)
        ? { ...detail, audioTrack: mixed } : detail;
    },
    recordingLabel() {
      return processedRecording ? microphoneRoutes.recording ? 'processed game and mic audio' : 'processed game audio' : 'game audio';
    },
    setRecordingLocked(locked) {
      if (locked && busy) return false;
      recordingLocked = locked;
      render();
      return true;
    }
  });

  render();
})();
