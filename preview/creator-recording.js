'use strict';

(() => {
  const maximumDuration = 60000;
  const mebibyte = 1024 * 1024;
  const maximumBytes = 64 * mebibyte;
  const flushTimeout = 4000;

  function selected(track, kind) {
    return track?.kind === kind && track.readyState === 'live' && !track.muted && track.enabled !== false ? track : null;
  }

  function limit(value, fallback) {
    return Number.isSafeInteger(value) && value > 0 ? Math.min(value, fallback) : fallback;
  }

  // Chromium commonly emits an unknown-size WebM Segment without duration.
  // Preserve every completed MediaRecorder chunk. Add Info.Duration only when
  // it is safe to extend its header without invalidating offsets in a SeekHead.
  async function withDuration(blob, milliseconds) {
    const prefix = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
    function element(offset) {
      function vint(at, id) {
        const first = prefix[at];
        let mask = 128;
        let length = 1;
        while (mask && !(first & mask)) { mask >>= 1; length++; }
        if (!mask || at + length > prefix.length) return null;
        let value = id ? first : first & (mask - 1);
        let unknown = !id && value === mask - 1;
        for (let i = 1; i < length; i++) {
          const byte = prefix[at + i];
          unknown &&= byte === 255;
          value = value * 256 + byte;
        }
        return { length, value: unknown ? Infinity : value };
      }
      const id = vint(offset, true);
      if (!id) return null;
      const size = vint(offset + id.length, false);
      if (!size) return null;
      const start = offset + id.length + size.length;
      return { id: id.value, start, end: start + size.value };
    }
    function sizeBytes(size) {
      let length = 1;
      while (size >= 2 ** (length * 7) - 1) length++;
      const bytes = new Uint8Array(length);
      let encoded = size + 2 ** (length * 7);
      for (let i = length - 1; i >= 0; i--) {
        bytes[i] = encoded % 256;
        encoded = Math.floor(encoded / 256);
      }
      return bytes;
    }
    const header = element(0);
    const segment = header && element(header.end);
    if (header?.id !== 0x1a45dfa3 || segment?.id !== 0x18538067) return null;
    let hasSeekHead = false;
    for (let offset = segment.start; offset < prefix.length;) {
      const item = element(offset);
      if (!item || item.end > prefix.length) return null;
      hasSeekHead ||= item.id === 0x114d9b74;
      if (item.id === 0x1549a966) {
        let scale = 1000000;
        let hasChecksum = false;
        for (let at = item.start; at < item.end;) {
          const field = element(at);
          if (!field || field.end > item.end) return null;
          if (field.id === 0x4489) return blob;
          hasChecksum ||= field.id === 0xbf;
          if (field.id === 0x2ad7b1) {
            scale = 0;
            for (let i = field.start; i < field.end; i++) scale = scale * 256 + prefix[i];
          }
          at = field.end;
        }
        if (!Number.isSafeInteger(scale) || scale < 1 || hasSeekHead || hasChecksum || segment.end !== Infinity) return null;
        const duration = new Uint8Array([0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0]);
        new DataView(duration.buffer).setFloat64(3, milliseconds * 1000000 / scale);
        return new Blob([
          blob.slice(0, offset + 4), sizeBytes(item.end - item.start + duration.length),
          blob.slice(item.start, item.end), duration, blob.slice(item.end)
        ], { type: 'video/webm' });
      }
      if (item.id === 0x1f43b675) return null;
      offset = item.end;
    }
    return null;
  }

  globalThis.createCreatorRecording = ({
    onState, onBusy, save, maxDurationMs = maximumDuration, maxBytes = maximumBytes
  }) => {
    const durationLimit = limit(maxDurationMs, maximumDuration);
    const byteLimit = limit(maxBytes, maximumBytes);
    let source = { videoTrack: null, audioTrack: null };
    let session = null;
    let clip = null;
    let saving = false;
    let busy = false;
    let encoderUnconfirmed = false;
    let previous = null;

    function limitsFor(value) {
      const preset = value === 'short' ? 'short' : 'standard';
      return Object.freeze({
        preset,
        maxDurationMs: preset === 'short' ? Math.min(durationLimit, 30000) : durationLimit,
        maxBytes: preset === 'short' ? Math.min(byteLimit, 16 * mebibyte) : byteLimit
      });
    }

    function setBusy(value) {
      if (busy === value) return;
      busy = value;
      onBusy(value);
    }

    function render(status, message) {
      const current = session || clip;
      const state = {
        status, message,
        seconds: current ? current.elapsed / 1000 : 0,
        bytes: current?.bytes || 0,
        limits: current?.limits ?? null,
        hasAudio: Boolean(current?.audioTrack || current?.hasAudio),
        audioLabel: current?.audioLabel ?? null,
        canStart: !session && !saving && !encoderUnconfirmed && Boolean(selected(source.videoTrack, 'video')) && (!clip || clip.saved),
        canStop: Boolean(session && !session.stopping),
        canSave: Boolean(clip && !saving),
        canDiscard: Boolean(clip && !saving)
      };
      if (previous && Object.keys(state).every(key => previous[key] === state[key])) return;
      previous = state;
      onState(state);
    }

    function idle(message) {
      if (encoderUnconfirmed) {
        render('unavailable', 'The encoder did not confirm it stopped. Restart ConsoleOnPC to resume recording or replay.');
      } else if (clip) {
        render(saving ? 'saving' : 'ready', message || 'Recording ready. Save or discard it.');
      } else if (selected(source.videoTrack, 'video')) {
        render('idle', message || 'Ready to record locally.');
      } else {
        render('waiting', message || 'Recording is waiting for the capture picture.');
      }
    }

    function settle(current, message) {
      if (session !== current) return;
      clearTimeout(current.deadline);
      clearInterval(current.clock);
      clearTimeout(current.flush);
      for (const track of current.tracks) {
        track.removeEventListener('ended', current.sourceLost);
        track.removeEventListener('mute', current.sourceLost);
      }
      if (current.recorder) {
        current.recorder.ondataavailable = current.recorder.onstop = current.recorder.onerror = null;
      }
      current.chunks.length = 0;
      session = null;
      if (!encoderUnconfirmed) setBusy(false);
      if (encoderUnconfirmed) idle();
      else if (current.failure) render('unavailable', current.failure);
      else idle(message);
    }

    function elapsed(current) {
      return Math.max(0, performance.now() - current.startedAt);
    }

    function requestStop(current, message) {
      if (session !== current || current.stopping) return false;
      current.stopping = true;
      current.message = message;
      current.elapsed = elapsed(current);
      clearTimeout(current.deadline);
      clearInterval(current.clock);
      render('finalizing', 'Finalizing the local recording…');
      current.flush = setTimeout(() => {
        encoderUnconfirmed = true;
        settle(current);
      }, flushTimeout);
      try {
        if (current.recorder?.state !== 'inactive') current.recorder?.stop();
      } catch {
        // The recorder may still dispatch Stop. Keep the lease until then or
        // until the timeout leaves it locked for this preview session.
      }
      return true;
    }

    async function finish(current) {
      if (session !== current) return;
      if (!current.stopping) requestStop(current, 'The capture input ended.');
      clearTimeout(current.flush);
      if (current.discarded || current.failure) {
        settle(current);
        return;
      }
      if (current.elapsed > current.limits.maxDurationMs || current.elapsed < 150 || !current.bytes) {
        current.failure = current.elapsed > current.limits.maxDurationMs ? 'Recording exceeded its time limit. Try again.' :
          'The recording was too short. Let the capture play before stopping.';
        settle(current);
        return;
      }
      try {
        const raw = new Blob(current.chunks, { type: 'video/webm' });
        const blob = await withDuration(raw, current.elapsed);
        if (session !== current) return;
        if (!current.discarded && !current.failure) {
          if (!blob) current.failure = 'The capture recording could not be finalized as a playable WebM.';
          else if (blob.size > current.limits.maxBytes) current.failure = 'Recording reached its size limit before it could finish.';
          else clip = {
            blob, bytes: blob.size, elapsed: current.elapsed, limits: current.limits, hasAudio: Boolean(current.audioTrack),
            audioLabel: current.audioLabel, saved: false
          };
        }
      } catch {
        current.failure = 'Recording could not finish. Try again.';
      }
      settle(current, current.message ? current.message + ' Save or discard it.' : undefined);
    }

    function sourceChanged(videoTrack, audioTrack) {
      if (session && (session.videoTrack !== videoTrack || session.audioTrack !== audioTrack)) {
        requestStop(session, 'The capture input changed and the recording ended.');
      }
    }

    function updateSource({ videoTrack, audioTrack }) {
      const video = selected(videoTrack, 'video');
      const audio = video ? selected(audioTrack, 'audio') : null;
      if (source.videoTrack === video && source.audioTrack === audio) return;
      source = { videoTrack: video, audioTrack: audio };
      sourceChanged(video, audio);
      if (!session) idle();
    }

    function start(audioLabel = 'game audio', preset = 'standard') {
      const videoTrack = selected(source.videoTrack, 'video');
      const audioTrack = selected(source.audioTrack, 'audio');
      if (session || saving || encoderUnconfirmed || !videoTrack || (clip && !clip.saved)) return false;
      const tracks = audioTrack ? [videoTrack, audioTrack] : [videoTrack];
      const mimeType = audioTrack ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8';
      const limits = limitsFor(preset);
      const byteWarning = limits.maxBytes - Math.min(mebibyte, Math.floor(limits.maxBytes / 4));
      const current = {
        tracks, videoTrack, audioTrack, audioLabel, limits, recorder: null, chunks: [],
        bytes: 0, elapsed: 0, startedAt: performance.now()
      };
      session = current;
      current.sourceLost = () => requestStop(current, 'The capture input became unavailable and the recording ended.');
      try {
        setBusy(true);
        if (current.stopping) {
          settle(current);
          return false;
        }
        if (!globalThis.MediaRecorder?.isTypeSupported(mimeType)) throw Error('Unsupported recorder');
        for (const track of tracks) {
          track.addEventListener('ended', current.sourceLost);
          track.addEventListener('mute', current.sourceLost);
        }
        const recorder = new MediaRecorder(new MediaStream(tracks), {
          mimeType, videoBitsPerSecond: 5000000, audioBitsPerSecond: 128000
        });
        current.recorder = recorder;
        recorder.ondataavailable = ({ data }) => {
          if (session !== current || !data.size || current.discarded || current.failure) return;
          if (current.bytes + data.size > limits.maxBytes) {
            current.failure = 'Recording reached its size limit before it could finish.';
            current.chunks.length = 0;
            requestStop(current);
            return;
          }
          current.chunks.push(data);
          current.bytes += data.size;
          if (current.bytes >= byteWarning) requestStop(current, 'The recording reached its size limit.');
        };
        recorder.onstop = () => { void finish(current); };
        recorder.onerror = () => {
          current.failure = 'Recording failed. Try again.';
          current.chunks.length = 0;
          requestStop(current);
        };
        current.startedAt = performance.now();
        recorder.start(500);
        clip = null;
        // Leave one frame of headroom so a normally scheduled stop stays
        // within the announced bound. A substantially delayed stop is rejected.
        current.deadline = setTimeout(() => requestStop(current, 'The recording reached its time limit.'),
          Math.max(0, limits.maxDurationMs - 40));
        current.clock = setInterval(() => {
          if (session !== current || current.stopping) return;
          current.elapsed = elapsed(current);
          render('recording', audioTrack ? 'Recording picture and capture audio locally.' : 'Recording picture only.');
        }, 250);
        render('recording', audioTrack ? 'Recording picture and capture audio locally.' : 'Recording picture only.');
        return true;
      } catch {
        current.failure = 'This capture input could not start a local WebM recording.';
        if (current.recorder && current.recorder.state !== 'inactive') requestStop(current);
        else settle(current);
        return false;
      }
    }

    function stop(message) {
      return session ? requestStop(session, message) : false;
    }

    async function saveClip() {
      if (!clip || saving) return false;
      const current = clip;
      saving = true;
      render('saving', 'Preparing your local recording…');
      let message;
      try {
        const saved = await save(current.blob, 'ConsoleOnPC-Recording.webm') !== false;
        if (saved) {
          current.saved = true;
          message = 'Recording saved locally.';
        }
        return saved;
      } catch {
        message = 'Could not save the recording. Try again.';
        return false;
      } finally {
        saving = false;
        if (!session) idle(clip === current ? message : undefined);
      }
    }

    function discard() {
      if (!clip || saving) return false;
      clip = null;
      idle();
      return true;
    }

    function reset() {
      source = { videoTrack: null, audioTrack: null };
      clip = null;
      if (!session) { idle(); return; }
      session.discarded = true;
      session.chunks.length = 0;
      requestStop(session);
    }

    return { updateSource, limitsFor, start, stop, save: saveClip, discard, reset };
  };
})();
