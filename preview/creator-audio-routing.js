'use strict';

const consoleOnPCCreatorAudio = (() => {
  const maximumDelayMs = 250;
  const buses = ['game', 'microphone', 'monitor', 'shared'];
  const outputNames = ['monitor', 'shared', 'recording'];
  const clamp = (value, maximum) => Math.max(0, Math.min(value, maximum));
  const hasUserActivation = () => globalThis.navigator?.userActivation?.isActive === true;

  function stopOutputs(outputs) {
    for (const stream of Object.values(outputs)) {
      for (const track of stream?.getTracks() ?? []) track.stop();
    }
  }

  // Inputs supplied by capture are borrowed. Output stream tracks belong to
  // this graph. The adapters also allow the same graph to run offline in tests.
  function createGraph(context, { createInput, createOutput, canEnableMicrophone = () => false }) {
    const gains = {};
    const meters = {};
    const nodes = [];
    const streams = {};
    const inputs = { game: null, microphone: null };
    const microphoneRoutes = { shared: false, recording: false };
    let delay;
    let delayMs = 0;
    let closed = false;

    function makeMeter(name) {
      const node = context.createAnalyser();
      nodes.push(node);
      node.fftSize = 256;
      meters[name] = { node, samples: new Float32Array(node.fftSize) };
    }

    try {
      for (const name of buses) {
        const gain = context.createGain();
        nodes.push(gain);
        gain.gain.value = name === 'monitor' ? 0 : 1;
        gains[name] = gain;
        makeMeter(name);
        gain.connect(meters[name].node);
      }
      if (typeof context.createDelay === 'function') {
        delay = context.createDelay(maximumDelayMs / 1000);
        nodes.push(delay);
        delay.delayTime.value = 0;
      }
      makeMeter('recording');
      for (const name of outputNames) {
        const output = createOutput(name);
        streams[name] = output.stream;
        meters[name].node.connect(output.node);
      }

      // The monitor stays off by default and feeds only its own stream.
      // The optional delay aligns game sound without delaying the monitor or mic.
      const game = meters.game.node;
      game.connect(gains.monitor);
      if (delay) game.connect(delay);
      const sharedGame = delay ?? game;
      sharedGame.connect(gains.shared);
      sharedGame.connect(meters.recording.node);
    } catch (error) {
      for (const node of nodes) node.disconnect();
      stopOutputs(streams);
      throw error;
    }

    function isLive(track) {
      return track?.kind === 'audio' && track.readyState === 'live';
    }

    function setMicrophoneRoute(name, enabled) {
      if (closed || !Object.hasOwn(microphoneRoutes, name) || typeof enabled !== 'boolean') return false;
      if (microphoneRoutes[name] === enabled) return true;
      if (enabled && (!canEnableMicrophone() || !isLive(inputs.microphone?.track))) return false;
      const microphone = meters.microphone.node;
      const target = name === 'shared' ? gains.shared : meters.recording.node;
      if (enabled) microphone.connect(target);
      else microphone.disconnect(target);
      microphoneRoutes[name] = enabled;
      return true;
    }

    function detach(name) {
      const previous = inputs[name];
      if (!previous) return;
      if (name === 'microphone') {
        setMicrophoneRoute('shared', false);
        setMicrophoneRoute('recording', false);
      }
      inputs[name] = null;
      previous.track.removeEventListener('ended', previous.ended);
      previous.node.disconnect();
    }

    function setTrack(name, track) {
      if (closed || !Object.hasOwn(inputs, name)) return false;
      const other = name === 'game' ? 'microphone' : 'game';
      if (track !== null && (!isLive(track) || inputs[other]?.track === track)) return false;
      if (inputs[name]?.track === track) return true;
      detach(name);
      if (track === null) return true;

      let node;
      const ended = () => {
        if (inputs[name]?.track === track) detach(name);
      };
      try {
        node = createInput(track);
        node.connect(gains[name]);
        track.addEventListener('ended', ended, { once: true });
        inputs[name] = { track, node, ended };
        return true;
      } catch {
        node?.disconnect();
        return false;
      }
    }

    function setGain(name, value) {
      if (closed || !Object.hasOwn(gains, name) || !Number.isFinite(value)) return false;
      gains[name].gain.value = clamp(value, 1);
      return true;
    }

    function setSyncDelay(value) {
      if (closed || !delay || !Number.isFinite(value)) return false;
      delayMs = clamp(value, maximumDelayMs);
      delay.delayTime.value = delayMs / 1000;
      return true;
    }

    function readMeter({ node, samples }) {
      if (closed) return { peak: 0, rms: 0 };
      node.getFloatTimeDomainData(samples);
      let peak = 0;
      let energy = 0;
      for (const sample of samples) {
        peak = Math.max(peak, Math.abs(sample));
        energy += sample * sample;
      }
      return { peak, rms: Math.sqrt(energy / samples.length) };
    }

    function snapshot() {
      const hasMic = isLive(inputs.microphone?.track);
      return {
        closed,
        contextState: context.state,
        inputs: { game: isLive(inputs.game?.track), microphone: hasMic },
        microphoneRoutes: {
          shared: hasMic && microphoneRoutes.shared,
          recording: hasMic && microphoneRoutes.recording
        },
        gains: Object.fromEntries(buses.map(name => [name, gains[name].gain.value])),
        syncDelayMs: delayMs,
        syncDelayAvailable: Boolean(delay),
        meters: Object.fromEntries(Object.entries(meters).map(([name, meter]) => [name, readMeter(meter)]))
      };
    }

    function close() {
      if (closed) return;
      detach('microphone');
      detach('game');
      closed = true;
      for (const node of nodes) node.disconnect();
      stopOutputs(streams);
    }

    return Object.freeze({
      streams: Object.freeze(streams), setTrack, setGain, setSyncDelay, setMicrophoneRoute, snapshot, close
    });
  }

  // Call directly from an intentional UI action. The graph neither acquires
  // inputs nor connects to AudioContext.destination. The caller chooses a sink
  // and starts playback if the user enables local monitoring. Supply only the
  // borrowed capture-card game track and a separately authorized mic track.
  async function start() {
    const { AudioContext, MediaStream } = globalThis;
    if (!AudioContext || !MediaStream) return { status: 'unavailable', reason: 'web-audio-unavailable' };
    if (!hasUserActivation()) return { status: 'unavailable', reason: 'user-action-required' };

    let graph;
    let context;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      try {
        graph?.close();
      } finally {
        try { await context?.close(); } catch { /* The browser may already have closed it. */ }
      }
    }

    try {
      context = new AudioContext({ latencyHint: 'interactive' });
      graph = createGraph(context, {
        createInput: track => context.createMediaStreamSource(new MediaStream([track])),
        createOutput: () => {
          const node = context.createMediaStreamDestination();
          return { node, stream: node.stream };
        },
        canEnableMicrophone: hasUserActivation
      });
    } catch {
      await close();
      return { status: 'unavailable', reason: 'web-audio-unavailable' };
    }

    if (context.state !== 'running') {
      let timer;
      try {
        const timeout = new Promise(resolve => { timer = setTimeout(resolve, 750); });
        await Promise.race([context.resume(), timeout]);
      } catch {
        // A rejected or blocked resume leaves the existing audio path in place.
      } finally {
        clearTimeout(timer);
      }
      if (context.state !== 'running') {
        await close();
        return { status: 'unavailable', reason: 'audio-context-blocked' };
      }
    }

    return { status: 'ready', graph: Object.freeze({ ...graph, close }) };
  }

  return Object.freeze({ createGraph, start });
})();
