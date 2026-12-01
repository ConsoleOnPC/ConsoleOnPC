'use strict';

// MediaRecorder timeslice blobs are pieces of one WebM stream. Keep encoded blocks
// with their timestamps, then write a new WebM beginning at a retained video keyframe.
// Element IDs and layout: https://www.matroska.org/technical/elements.html
(() => {
  const defaultWindowSeconds = 30;
  const maxBytes = 48 * 1024 * 1024;
  const maxPiece = 8 * 1024 * 1024;
  const maxBlocks = 6000;
  const id = {
    ebml: 0x1a45dfa3, segment: 0x18538067, info: 0x1549a966, scale: 0x2ad7b1,
    duration: 0x4489, muxingApp: 0x4d80, writingApp: 0x5741,
    tracks: 0x1654ae6b, track: 0xae, trackNumber: 0xd7, trackType: 0x83,
    cluster: 0x1f43b675, timestamp: 0xe7, simple: 0xa3, group: 0xa0, block: 0xa1,
    reference: 0xfb, cues: 0x1c53bb6b, cue: 0xbb, cueTime: 0xb3,
    cuePositions: 0xb7, cueTrack: 0xf7, cueOffset: 0xf1
  };
  const clusterChildren = new Set([
    id.timestamp, id.simple, id.group, 0xa7, 0xab, 0x5854, 0xaf, 0xec, 0xbf
  ]);

  function vint(bytes, offset, asId = false) {
    if (offset >= bytes.length) return null;
    const first = bytes[offset];
    let mask = 128;
    let length = 1;
    while (mask && !(first & mask)) {
      mask >>= 1;
      length++;
    }
    if (!mask || (asId && length > 4)) throw Error('Invalid WebM marker');
    if (offset + length > bytes.length) return null;
    let value = asId ? first : first & (mask - 1);
    let unknown = !asId && value === mask - 1;
    for (let i = 1; i < length; i++) {
      const next = bytes[offset + i];
      value = value * 256 + next;
      unknown &&= next === 255;
    }
    if (!unknown && !Number.isSafeInteger(value)) throw Error('WebM length is out of range');
    return { length, value: unknown ? Infinity : value };
  }

  function element(bytes, offset) {
    const marker = vint(bytes, offset, true);
    if (!marker) return null;
    const size = vint(bytes, offset + marker.length);
    if (!size) return null;
    const start = offset + marker.length + size.length;
    return { type: marker.value, start, end: start + size.value };
  }

  function children(bytes, start, end) {
    const list = [];
    while (start < end) {
      const child = element(bytes, start);
      if (!child || child.end > end) throw Error('Incomplete WebM element');
      list.push(child);
      start = child.end;
    }
    return list;
  }

  function uint(bytes, start, end) {
    let value = 0;
    for (let i = start; i < end; i++) value = value * 256 + bytes[i];
    if (!Number.isSafeInteger(value)) throw Error('WebM timestamp is out of range');
    return value;
  }

  class ReplayBuffer {
    pending = new Uint8Array();
    segment = false;
    inCluster = false;
    clusterTime = null;
    header = null;
    tracks = null;
    scale = 1000000;
    video = 0;
    audio = 0;
    blocks = [];
    head = 0;
    size = 0;
    lastVideo = -1;
    frameStep = 33;

    constructor(windowSeconds) {
      this.windowSeconds = windowSeconds;
    }

    get ticksPerSecond() {
      return 1000000000 / this.scale;
    }

    push(piece) {
      if (piece.length > maxPiece || this.pending.length > maxPiece) throw Error('Replay encoder exceeded its buffer limit');
      let bytes = piece;
      if (this.pending.length) {
        bytes = new Uint8Array(this.pending.length + piece.length);
        bytes.set(this.pending);
        bytes.set(piece, this.pending.length);
      }
      let offset = 0;
      while (offset < bytes.length) {
        const item = element(bytes, offset);
        if (!item) break;
        if (this.inCluster && !clusterChildren.has(item.type)) this.inCluster = false;
        if (item.type === id.segment || item.type === id.cluster) {
          if (item.type === id.cluster) {
            this.inCluster = true;
            this.clusterTime = null;
          } else this.segment = true;
          offset = item.start;
          continue;
        }
        if (item.end === Infinity || item.end - item.start > maxPiece) throw Error('Unsupported replay WebM structure');
        if (item.end > bytes.length) break;
        if (this.inCluster) this.readClusterChild(bytes, offset, item);
        else if (!this.segment && item.type === id.ebml) this.header = bytes.slice(offset, item.end);
        else if (item.type === id.info) {
          const scale = children(bytes, item.start, item.end).find(child => child.type === id.scale);
          if (scale) this.scale = uint(bytes, scale.start, scale.end);
          if (this.scale <= 0 || this.scale > 100000000) throw Error('Unsupported replay timestamp scale');
        } else if (item.type === id.tracks) this.readTracks(bytes, offset, item);
        offset = item.end;
      }
      this.pending = bytes.slice(offset);
    }

    readTracks(bytes, offset, item) {
      this.tracks = bytes.slice(offset, item.end);
      for (const track of children(bytes, item.start, item.end).filter(child => child.type === id.track)) {
        const fields = children(bytes, track.start, track.end);
        const number = fields.find(child => child.type === id.trackNumber);
        const type = fields.find(child => child.type === id.trackType);
        if (!number || !type) continue;
        const trackType = uint(bytes, type.start, type.end);
        if (trackType === 1) this.video = uint(bytes, number.start, number.end);
        if (trackType === 2) this.audio = uint(bytes, number.start, number.end);
      }
      if (!this.video) throw Error('Replay video track is missing');
    }

    readClusterChild(bytes, offset, item) {
      if (item.type === id.timestamp) {
        this.clusterTime = uint(bytes, item.start, item.end);
        return;
      }
      if (item.type !== id.simple && item.type !== id.group) return;
      if (this.clusterTime === null) throw Error('Replay block has no cluster timestamp');
      const fields = item.type === id.group ? children(bytes, item.start, item.end) : [];
      const block = item.type === id.simple ? item : fields.find(child => child.type === id.block);
      if (!block) throw Error('Replay block is missing');
      const track = vint(bytes, block.start);
      if (!track || block.start + track.length + 3 > block.end) throw Error('Incomplete replay block');
      const trackNumber = track.value;
      if (trackNumber !== this.video && trackNumber !== this.audio) return;
      const position = block.start + track.length;
      const relative = (bytes[position] << 24 >> 16) | bytes[position + 1];
      const timestamp = this.clusterTime + relative;
      if (trackNumber === this.video && timestamp > this.lastVideo) {
        if (this.lastVideo >= 0 && timestamp - this.lastVideo <= this.ticksPerSecond / 10) {
          this.frameStep = timestamp - this.lastVideo;
        } else this.frameStep = Math.max(1, Math.round(this.ticksPerSecond / 30));
        this.lastVideo = timestamp;
      }
      const key = trackNumber === this.video && (item.type === id.simple
        ? (bytes[position + 2] & 128) !== 0
        : !fields.some(child => child.type === id.reference));
      const data = bytes.slice(offset, item.end);
      this.blocks.push({ timestamp, trackNumber, key, position: position - offset, data });
      this.size += data.length;
      const cutoff = this.lastVideo - this.ticksPerSecond * this.windowSeconds;
      while (this.head < this.blocks.length &&
          (this.size > maxBytes || this.blocks.length - this.head > maxBlocks || this.blocks[this.head].timestamp < cutoff)) {
        this.size -= this.blocks[this.head].data.length;
        this.blocks[this.head++] = null;
      }
      if (this.head >= 256) {
        this.blocks = this.blocks.slice(this.head);
        this.head = 0;
      }
    }

    window() {
      if (!this.header || !this.tracks || this.lastVideo < 0) return null;
      const end = this.lastVideo + this.frameStep;
      const cutoff = end - this.ticksPerSecond * this.windowSeconds;
      const first = this.blocks.find((block, index) => index >= this.head && block.key && block.timestamp >= cutoff);
      if (!first) return null;
      const start = first.timestamp;
      return { first, start, end, seconds: (end - start) / this.ticksPerSecond };
    }

    clip(range) {
      const { start, end } = range;
      const blocks = this.blocks.slice(this.head).filter(block =>
        block.timestamp >= start && block.timestamp < end &&
        // Leave the final partial Opus frame out of the bounded A/V window.
        (block.trackNumber !== this.audio || block.timestamp + this.ticksPerSecond / 50 <= end));
      blocks.sort((a, b) => a.timestamp - b.timestamp || Number(b.key) - Number(a.key));
      return muxReplay(this, range, blocks);
    }
  }

  function uintBytes(value) {
    const bytes = [];
    do {
      bytes.unshift(value % 256);
      value = Math.floor(value / 256);
    } while (value);
    return Uint8Array.from(bytes);
  }

  function sizeBytes(size) {
    let length = 1;
    while (size >= 2 ** (length * 7) - 1) length++;
    const bytes = new Uint8Array(length);
    bytes.set(uintBytes(size + 2 ** (length * 7)));
    return bytes;
  }

  function joined(parts) {
    const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }

  function container(type, parts) {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    return [uintBytes(type), sizeBytes(length), ...parts];
  }

  function field(type, value) {
    return joined(container(type, [uintBytes(value)]));
  }

  function muxReplay(buffer, range, blocks) {
    const duration = new Uint8Array(8);
    new DataView(duration.buffer).setFloat64(0, range.end - range.start);
    const app = new TextEncoder().encode('ConsoleOnPC');
    const header = joined(container(id.info, [
      field(id.scale, buffer.scale), ...container(id.duration, [duration]),
      ...container(id.muxingApp, [app]), ...container(id.writingApp, [app])
    ]));
    const parts = [header, buffer.tracks];
    const cues = [];
    let offset = header.length + buffer.tracks.length;
    let cluster = [];
    let clusterStart = -1;
    function flush() {
      if (!cluster.length) return;
      const encoded = container(id.cluster, cluster);
      parts.push(...encoded);
      offset += encoded.reduce((sum, data) => sum + data.length, 0);
    }
    for (const block of blocks) {
      const time = block.timestamp - range.start;
      if (clusterStart < 0 || block.key || time - clusterStart >= Math.min(buffer.ticksPerSecond, 30000)) {
        flush();
        clusterStart = time;
        cluster = [field(id.timestamp, time)];
        if (block.key) cues.push(joined(container(id.cue, [
          field(id.cueTime, time),
          ...container(id.cuePositions, [field(id.cueTrack, buffer.video), field(id.cueOffset, offset)])
        ])));
      }
      const data = block.data.slice();
      const relative = time - clusterStart;
      data[block.position] = relative >> 8;
      data[block.position + 1] = relative & 255;
      cluster.push(data);
    }
    flush();
    parts.push(...container(id.cues, cues));
    return new Blob([buffer.header, ...container(id.segment, parts)], { type: 'video/webm' });
  }

  globalThis.createInstantReplay = ({ onState, save }) => {
    let session = null;
    let nextWindowSeconds = defaultWindowSeconds;
    let savedState = null;
    let saving = false;
    const draining = new Set();
    let drainFailed = false;
    let revision = 0;

    function publish(status, message, seconds = 0, hasAudio = false) {
      const next = { status, message, seconds, hasAudio, windowSeconds: session?.buffer.windowSeconds ?? null };
      if (savedState && Object.keys(next).every(key => next[key] === savedState[key])) return;
      savedState = next;
      onState(next);
    }

    function release() {
      if (!session) return;
      const old = session;
      session = null;
      clearInterval(old.watchdog);
      for (const track of old.tracks) track.removeEventListener('ended', old.handleEnded);
      old.recorder.ondataavailable = old.recorder.onerror = old.recorder.onstop = null;
      if (old.started && !old.stopped) {
        const drain = new Promise(resolve => {
          function finish(success) {
            clearTimeout(timeout);
            old.recorder.removeEventListener('stop', stopped);
            if (!success) drainFailed = true;
            resolve(success);
          }
          function stopped() { finish(true); }
          const timeout = setTimeout(() => finish(false), 2500);
          old.recorder.addEventListener('stop', stopped);
          try { if (old.recorder.state !== 'inactive') old.recorder.stop(); }
          catch { finish(false); }
        });
        draining.add(drain);
        drain.then(() => draining.delete(drain));
      }
      old.buffer = null;
    }

    function fail(current) {
      if (session !== current) return;
      release();
      publish('unavailable', 'Replay is unavailable. Turn it off and back on to retry.');
    }

    function statusFor(current) {
      if (!current || session !== current || saving) return;
      const range = current.buffer.window();
      const seconds = range?.seconds || 0;
      const hasAudio = Boolean(current.buffer.audio);
      if (seconds < 1) publish('buffering', 'Buffering replay. Play for a moment before saving.', 0, hasAudio);
      else publish('ready', 'Replay is ready to save.', seconds, hasAudio);
    }

    function update({ enabled, videoTrack, audioTrack = null }) {
      const generation = ++revision;
      if (!enabled || videoTrack?.kind !== 'video' || videoTrack.readyState !== 'live') {
        release();
        publish(enabled ? 'waiting' : 'off', enabled ? 'Replay is waiting for the capture picture.' : 'Replay is off.');
        return;
      }
      if (audioTrack?.kind !== 'audio' || audioTrack.readyState !== 'live') audioTrack = null;
      if (session?.videoTrack === videoTrack && session.audioTrack === audioTrack) return;
      release();
      if (drainFailed) {
        publish('unavailable', 'Replay could not stop safely. Restart ConsoleOnPC.');
        return;
      }
      if (draining.size) {
        publish('waiting', 'Replay is waiting for the encoder.');
        Promise.all(draining).then(() => {
          if (revision === generation) update({ enabled, videoTrack, audioTrack });
        });
        return;
      }
      const tracks = audioTrack ? [videoTrack, audioTrack] : [videoTrack];
      const mimeType = audioTrack ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8';
      try {
        if (!globalThis.MediaRecorder?.isTypeSupported(mimeType)) throw Error('WebM recorder is unavailable');
        const recorder = new MediaRecorder(new MediaStream(tracks), {
          mimeType, videoBitsPerSecond: 6000000, audioBitsPerSecond: 128000, videoKeyFrameIntervalDuration: 1000
        });
        const current = {
          videoTrack, audioTrack, tracks, recorder, buffer: new ReplayBuffer(nextWindowSeconds), queued: 0,
          lastVideoAt: performance.now()
        };
        current.handleEnded = () => {
          if (session === current) update({ enabled: true, videoTrack, audioTrack });
        };
        for (const track of tracks) track.addEventListener('ended', current.handleEnded, { once: true });
        session = current;
        let pending = Promise.resolve();
        recorder.ondataavailable = ({ data }) => {
          if (!data.size || session !== current) return;
          current.queued += data.size;
          if (current.queued > maxPiece) {
            fail(current);
            return;
          }
          pending = pending.then(async () => {
            if (session !== current) return;
            const bytes = await data.arrayBuffer();
            if (session !== current) return;
            current.queued -= data.size;
            const previous = current.buffer.lastVideo;
            current.buffer.push(new Uint8Array(bytes));
            if (current.buffer.lastVideo > previous) current.lastVideoAt = performance.now();
            statusFor(current);
          }).catch(() => fail(current));
        };
        recorder.onerror = () => fail(current);
        recorder.onstop = () => {
          current.stopped = true;
          fail(current);
        };
        current.watchdog = setInterval(() => {
          if (performance.now() - current.lastVideoAt > 8000) fail(current);
        }, 1000);
        recorder.start(500);
        current.started = true;
        statusFor(current);
      } catch {
        release();
        publish('unavailable', 'This capture input could not start the WebM replay.');
      }
    }

    async function saveReplay() {
      const current = session;
      const range = current?.buffer.window();
      if (saving || !range || range.seconds < 1) return false;
      saving = true;
      publish('saving', 'Preparing your local replay…', range.seconds, Boolean(current.buffer.audio));
      let error = false;
      try {
        const blob = current.buffer.clip(range);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        return await save(blob, `ConsoleOnPC-replay-${stamp}.webm`) !== false;
      } catch {
        error = true;
        if (session === current) publish('ready', 'Could not save the replay. Try again.', range.seconds, Boolean(current.buffer.audio));
        return false;
      } finally {
        saving = false;
        if (!error) statusFor(session);
      }
    }

    async function suspend() {
      revision++;
      release();
      await Promise.all(draining);
      return !drainFailed;
    }

    function setLengthSeconds(seconds) {
      nextWindowSeconds = seconds === 15 ? 15 : defaultWindowSeconds;
    }

    return { update, saveReplay, suspend, setLengthSeconds, reset: () => update({ enabled: false }) };
  };
})();
