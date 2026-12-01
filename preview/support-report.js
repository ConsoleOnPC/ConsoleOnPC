'use strict';

(() => {
  const maximumTextLength = 4096;
  const file = {
    filename: 'ConsoleOnPC-Support.txt',
    mimeType: 'text/plain;charset=utf-8'
  };
  const inputModes = { automatic: 'automatic', manual: 'manual' };
  const builds = { public: 'public', private: 'private preview' };
  const videoStates = {
    idle: 'idle', pending: 'waiting for the capture adapter', connecting: 'opening',
    connected: 'connected', playing: 'connected', recovering: 'reconnecting',
    unavailable: 'unavailable', failed: 'failed'
  };
  const pictureStates = {
    idle: 'not confirmed', pending: 'waiting for picture', received: 'frames received',
    missing: 'no picture detected', failed: 'no picture detected'
  };
  const audioStates = {
    idle: 'not checked', pending: 'waiting for audio', connecting: 'opening',
    missing: 'track unavailable', recovering: 'reconnecting', muted: 'preview muted',
    quiet: 'quiet input', signal: 'input signal', meterUnavailable: 'meter unavailable',
    failed: 'unavailable'
  };
  const errors = {
    none: 'none', 'no-adapter': 'no capture adapter', 'adapter-busy': 'capture adapter unreadable or busy',
    'permission-denied': 'capture permission denied', 'no-picture': 'no picture detected',
    'unsupported-mode': 'unsupported capture format', 'selection-required': 'input selection needed',
    disconnected: 'capture adapter disconnected', 'audio-unavailable': 'capture audio unavailable',
    'processing-unavailable': 'preview processing unavailable', other: 'other capture error'
  };
  const presets = { 'lowest-delay': 'Lowest Delay', balanced: 'Balanced', 'best-picture': 'Best Picture', custom: 'Custom' };
  const pictureModes = { bilinear: 'Original (bilinear)', 'edge-sharpen': 'bounded edge', 'catmull-rom': 'Catmull–Rom' };
  const audioSampleRates = new Set([8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000]);
  const audioSampleSizes = new Set([8, 16, 24, 32]);
  const unavailable = 'unavailable';

  function label(choices, value) {
    return typeof value === 'string' && Object.hasOwn(choices, value) ? choices[value] : unavailable;
  }

  function whole(value, minimum, maximum) {
    return Number.isInteger(value) && value >= minimum && value <= maximum;
  }

  function bounded(value, minimum, maximum) {
    return Number.isFinite(value) && value >= minimum && value <= maximum;
  }

  function processing(value) {
    return value === true ? 'active' : value === false ? 'off' : unavailable;
  }

  function relative(milliseconds) {
    return bounded(milliseconds, 0, 3600000) ? (milliseconds / 1000).toFixed(1) + ' s after Play' : unavailable;
  }

  function captureFormat(snapshot) {
    if (!whole(snapshot.width, 16, 8192) || !whole(snapshot.height, 16, 8192)) return unavailable;
    const size = snapshot.width + 'x' + snapshot.height;
    return bounded(snapshot.fps, 1, 240) ? size + ' at ' + Math.round(snapshot.fps * 10) / 10 + ' FPS' : size;
  }

  function audioFormat(snapshot) {
    const parts = [];
    if (audioSampleRates.has(snapshot.audioSampleRate)) parts.push(snapshot.audioSampleRate + ' Hz');
    if (whole(snapshot.audioChannels, 1, 8)) parts.push(snapshot.audioChannels + (snapshot.audioChannels === 1 ? ' channel' : ' channels'));
    if (audioSampleSizes.has(snapshot.audioSampleSize)) parts.push(snapshot.audioSampleSize + '-bit');
    return parts.length ? parts.join(', ') : unavailable;
  }

  function format(snapshot) {
    const data = snapshot && typeof snapshot === 'object' ? snapshot : {};
    // Keep the expected app-release version. Additional suffixes can carry build
    // or workstation identifiers, so they never enter the default report.
    const version = typeof data.appVersion === 'string' && data.appVersion.trim() === data.appVersion &&
      /^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(data.appVersion)
      ? data.appVersion : unavailable;
    const build = label(builds, data.build);
    const activePicture = label(pictureModes, data.activePicture);
    return [
      'ConsoleOnPC setup report',
      'App version: ' + version,
      ...(build === unavailable ? [] : ['Build: ' + build]),
      'Video input: ' + label(inputModes, data.videoMode) + ', ' + label(videoStates, data.videoState),
      'Picture: ' + label(pictureStates, data.pictureState),
      'Capture mode: ' + captureFormat(data),
      'Audio input: ' + label(inputModes, data.audioMode) + ', ' + label(audioStates, data.audioState),
      'Capture audio format: ' + audioFormat(data),
      'Error category: ' + label(errors, data.errorCategory),
      'Preset: ' + label(presets, data.preset),
      ...(activePicture === unavailable ? [] : ['Active picture scaling: ' + activePicture]),
      'Sharpening: ' + processing(data.sharpening),
      'Motion smoothing: ' + processing(data.smoothing),
      'First picture: ' + relative(data.firstPictureMs),
      'First audio signal: ' + relative(data.firstAudioSignalMs),
      'Elapsed: ' + relative(data.elapsedMs)
    ].join('\n');
  }

  function createExport({ readSnapshot, show, readText, copyText }) {
    let open = false;

    function exportText() {
      if (!open) return null;
      const text = readText();
      if (typeof text !== 'string' || !text.trim() || text.length > maximumTextLength) return null;
      return { text, ...file };
    }

    return {
      open() {
        if (open) return;
        show(format(readSnapshot()));
        open = true;
      },
      close() { open = false; },
      async copy() {
        const report = exportText();
        if (!report) return false;
        return await copyText(report.text) !== false;
      },
      exportText
    };
  }

  globalThis.ConsoleOnPcSupportReport = Object.freeze({ format, createExport });
})();
