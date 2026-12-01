'use strict';

function imagesMatch(a, b, exact = false) {
  if (!a || !b) return false;
  let changed = 0, total = 0;
  for (let i = 0; i < a.length; i += 4) {
    const difference = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
    if (exact && difference) return false;
    total += difference;
    if (difference >= 8 && ++changed >= 2) return false;
  }
  return total < a.length / 2;
}

function isSceneCut(earlier, later) {
  if (!earlier || !later || earlier.length !== later.length || later.length < 64) return false;
  let changes = 0, total = 0;
  const pixels = later.length / 4;
  for (let i = 0; i < later.length; i += 4) {
    const difference = Math.max(Math.abs(earlier[i] - later[i]),
      Math.abs(earlier[i + 1] - later[i + 1]), Math.abs(earlier[i + 2] - later[i + 2]));
    if (difference >= 40) changes++;
    total += difference;
  }
  return changes >= pixels * .7 && total >= pixels * 45;
}

class SourceCadence {
  constructor() { this.reset(); }

  reset() {
    this.lastMedia = this.lastArrival = this.lastCallback = this.offset = undefined;
    this.lastSample = this.distinctSample = this.lastDistinct = undefined;
    this.capturePeriod = this.distinctPeriod = 0;
    this.activity = [];
  }

  accept(media, arrival, callbackNumber, sample, force30) {
    const delta = media - this.lastMedia;
    const discontinuity = this.lastMedia !== undefined &&
      (delta <= 0 || delta > 100 || arrival - this.lastArrival > 150);
    if (discontinuity) this.reset();
    const callbacks = callbackNumber - this.lastCallback;
    if (!discontinuity && delta >= 5 && delta <= 100) {
      const period = callbacks > 1 ? delta / callbacks : delta;
      if (period >= 5) this.capturePeriod = this.capturePeriod ? this.capturePeriod * .9 + period * .1 : period;
    }
    if (!sample) this.activity.length = 0;
    if (sample && this.lastSample) {
      this.activity.push(callbacks > 1 ? null : !imagesMatch(sample, this.lastSample));
      if (this.activity.length > 24) this.activity.shift();
    }
    this.lastSample = sample;
    this.lastCallback = callbackNumber;
    this.lastMedia = media;
    this.lastArrival = arrival;
    const offset = arrival - media;
    this.offset = this.offset === undefined ? offset : this.offset * .9 + offset * .1;
    const sinceDistinct = media - this.lastDistinct;
    if ((force30 && sinceDistinct < 25) || imagesMatch(sample, this.distinctSample, force30)) {
      return { accepted: false, discontinuity };
    }
    if (sinceDistinct >= 5 && sinceDistinct <= 100) {
      this.distinctPeriod = this.distinctPeriod ? this.distinctPeriod * .8 + sinceDistinct * .2 : sinceDistinct;
    } else if (sinceDistinct > 100) this.distinctPeriod = 0;
    const cut = sinceDistinct <= 100 && isSceneCut(this.distinctSample, sample);
    this.lastDistinct = media;
    this.distinctSample = sample;
    return { accepted: true, discontinuity, cut };
  }

  get repeated() {
    const changes = this.activity;
    if (changes.length < 24 || !this.capturePeriod || this.capturePeriod > 24) return false;
    const known = changes.filter(change => change !== null);
    const moving = known.filter(Boolean).length;
    if (known.length < 16 || moving < known.length * .35 || moving > known.length * .65) return false;
    let neighbors = 0, alternations = 0;
    for (let i = 1; i < changes.length; i++) {
      if (changes[i] === null || changes[i - 1] === null) continue;
      neighbors++;
      if (changes[i] !== changes[i - 1]) alternations++;
    }
    return neighbors >= 12 && alternations >= neighbors * .9;
  }

  period(force30) {
    if (force30) return 1000 / 30;
    const capture = this.capturePeriod || 1000 / 60;
    if (this.repeated) return capture * 2;
    return Math.min(capture * 2, Math.max(capture, this.distinctPeriod));
  }
}

class PresentationClock {
  reset() {
    this.nextAt = this.rate = undefined;
    this.skipped = 0;
  }

  tick(now, rate, refreshPeriod) {
    this.skipped = 0;
    if (rate !== this.rate) {
      this.rate = rate;
      this.nextAt = now;
    }
    const interval = 1000 / rate;
    const dueBy = now + Math.min(refreshPeriod / 2, interval * .45);
    if (dueBy < this.nextAt) return null;
    this.skipped = Math.floor((dueBy - this.nextAt) / interval);
    const at = this.nextAt + this.skipped * interval;
    this.nextAt = at + interval;
    return at;
  }
}

function frameAt(frames, media, maxGap) {
  const latest = frames.at(-1);
  if (!latest || media < frames[0].media) return null;
  for (let i = 1; i < frames.length; i++) {
    const earlier = frames[i - 1], later = frames[i];
    if (media >= later.media) continue;
    if (media === earlier.media || later.media - earlier.media > maxGap) {
      return { earlier, later: earlier, phase: 1, media: earlier.media };
    }
    if (later.cutFromPrevious) return { earlier, later: earlier, phase: 1, media: earlier.media, heldCut: later };
    return { earlier, later, phase: (media - earlier.media) / (later.media - earlier.media), media };
  }
  return { earlier: latest, later: latest, phase: 1, media: latest.media };
}

const byId = id => document.getElementById(id);
const screen = byId('screen');
const fullscreen = byId('fullscreen');
const canvas = byId('picture');
const video = byId('capture');
const audio = byId('audio');
const status = byId('status');
const pictureStatus = byId('picture-status');
const fullscreenPictureStatus = byId('fullscreen-picture-status');
const pictureMode = byId('scaling');
const sharpenStatus = byId('sharpen-status');
const fullscreenSharpenStatus = byId('fullscreen-sharpen-status');
const settingsPanel = byId('troubleshooting');
const sound = byId('sound');
const mute = byId('mute');
const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, powerPreference: 'high-performance' });
const vertex = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const flow = `#version 300 es
precision highp float;
uniform sampler2D oldFrame, newFrame;
uniform vec2 pixel;
in vec2 uv;
out vec4 result;
float luma(vec3 c) { return dot(c, vec3(.2126, .7152, .0722)); }
float a(vec2 p) { return luma(texture(oldFrame, p).rgb); }
float b(vec2 p) { return luma(texture(newFrame, p).rgb); }
float cost(vec2 d, vec2 x, vec2 y, vec4 target, float centerLuma) {
  vec2 p = uv + d * pixel;
  vec4 sampleLuma = vec4(a(p+x+y), a(p+x-y), a(p-x+y), a(p-x-y));
  return dot(abs(sampleLuma-target), vec4(.2)) + .2*abs(a(p)-centerLuma)
       + .00045*length(d);
}
void main() {
  vec2 x = vec2(5.0 * pixel.x, 0.0), y = vec2(0.0, 5.0 * pixel.y);
  vec4 target = vec4(b(uv+x+y), b(uv+x-y), b(uv-x+y), b(uv-x-y));
  vec2 best = vec2(0.0);
  float centerLuma = b(uv);
  float error = cost(best,x,y,target,centerLuma);
  float staticError = error;
  for (int pass=0; pass<3; ++pass) {
    float stepSize = pass == 0 ? 12.0 : (pass == 1 ? 4.0 : 1.0);
    vec2 center = best;
    for (int j=-1; j<=1; ++j) {
      for (int i=-1; i<=1; ++i) {
        vec2 candidate = center + vec2(i,j)*stepSize;
        float e = cost(candidate,x,y,target,centerLuma);
        if (e < error) { error = e; best = candidate; }
      }
    }
  }
  float confidence = smoothstep(.012,.055,staticError-error) * (1.0-smoothstep(.08,.20,error));
  result = vec4(best/40.0+.5, confidence, smoothstep(.12,.28,error));
}`;
const present = `#version 300 es
precision highp float;
uniform sampler2D oldFrame, newFrame, vectors;
uniform vec2 pixel;
uniform float phase;
in vec2 uv;
out vec4 result;
/* SCALING_KERNEL */
void main() {
  if (phase >= 1.0) {
    result = vec4(scaleSample(newFrame,uv),1.0);
    return;
  }
  if (phase <= 0.0) {
    result = vec4(scaleSample(oldFrame,uv),1.0);
    return;
  }
  vec4 field = texture(vectors,uv);
  vec2 d = (field.rg-.5)*40.0*pixel*field.b;
  vec3 latest = scaleSample(newFrame,uv-d*(1.0-phase));
  vec3 earlier = scaleSample(oldFrame,uv+d*phase);
  result = vec4(mix(earlier,latest,max(phase,field.a)),1.0);
}`;

function program(fragment) {
  const output = gl.createProgram();
  const shaders = [];
  try {
    for (const [type, src] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const shader = gl.createShader(type);
      shaders.push(shader);
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(output, shader);
    }
    gl.linkProgram(output);
    if (!gl.getProgramParameter(output, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(output));
  } catch (error) {
    gl.deleteProgram(output);
    throw error;
  } finally {
    for (const shader of shaders) gl.deleteShader(shader);
  }
  const uniforms = {};
  for (let i = 0; i < gl.getProgramParameter(output, gl.ACTIVE_UNIFORMS); i++) {
    const { name } = gl.getActiveUniform(output, i);
    uniforms[name] = gl.getUniformLocation(output, name);
  }
  return { output, uniforms };
}

function texture() {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

const scalerModeByValue = { '0': 'bilinear', '1': 'edge-sharpen', '2': 'catmull-rom' };

function createRenderer() {
  const motion = program(flow);
  const compileComposite = source => program(present.replace('/* SCALING_KERNEL */', source));
  const baseline = compileComposite('vec3 scaleSample(sampler2D image, vec2 uv) { return texture(image, uv).rgb; }');
  const scaling = typeof consoleOnPCScaling !== 'undefined'
    ? consoleOnPCScaling.prepare((_mode, source) => compileComposite(source), baseline) : null;
  const slots = Array.from({ length: 4 }, () => ({ texture: texture() }));
  let previous, latest, sequence = 0, activeFlow;
  const vectors = texture();
  const target = gl.createFramebuffer();
  let width = 0, height = 0;
  let gridWidth = 0, gridHeight = 0;
  let selection;
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

  function configure(w, h) {
    width = w;
    height = h;
    for (const slot of slots) slot.frame = undefined;
    previous = latest = activeFlow = undefined;
    gridWidth = Math.ceil(width / 16);
    gridHeight = Math.ceil(height / 16);
    gl.bindTexture(gl.TEXTURE_2D, vectors);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gridWidth, gridHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vectors, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Cannot allocate motion buffer');
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  function use(pass) {
    gl.useProgram(pass.output);
    for (const [index, name, tex] of [[0, 'oldFrame', previous.slot.texture], [1, 'newFrame', latest.slot.texture], [2, 'vectors', vectors]]) {
      if (!(name in pass.uniforms)) continue;
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(pass.uniforms[name], index);
    }
    gl.uniform2f(pass.uniforms.pixel, 1 / width, 1 / height);
  }

  function select(earlier, later, interpolate) {
    if (earlier.slot.frame !== earlier || later.slot.frame !== later) return false;
    previous = earlier;
    latest = later;
    if (interpolate && earlier !== later && (activeFlow?.earlier !== earlier || activeFlow?.later !== later)) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.viewport(0, 0, gridWidth, gridHeight);
      use(motion);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      activeFlow = { earlier, later };
    }
    return true;
  }

  function store(source, w, h, capacity) {
    if (w !== width || h !== height) configure(w, h);
    const slot = slots[sequence++ % capacity];
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, slot.texture);
    if (slot.width !== w || slot.height !== h) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
    slot.width = w;
    slot.height = h;
    return slot.frame = { slot };
  }

  return {
    store,
    select,
    upload(source, w, h, interpolate) {
      const before = latest;
      const frame = store(source, w, h, 2);
      select(before && before.slot.frame === before ? before : frame, frame, interpolate);
    },
    draw(phase, mode) {
      if (!latest) return;
      // Native self-test and the existing 4K benchmark pass boolean picture values.
      const requested = mode === true ? 'edge-sharpen' : mode || 'bilinear';
      selection = scaling?.select(requested, width, height, canvas.width, canvas.height)
        ?? { mode: 'bilinear', program: baseline, reason: requested === 'bilinear' ? 'requested' : 'unavailable' };
      const composite = selection.program;
      gl.viewport(0, 0, canvas.width, canvas.height);
      use(composite);
      gl.uniform1f(composite.uniforms.phase, previous !== latest ? phase : 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    scalingSelection() { return selection; },
    supportsScaling(mode) { return !!scaling && !Object.hasOwn(scaling.unavailable, mode); },
    countMotion(dx, dy) {
      const values = new Uint8Array(gridWidth * gridHeight * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target);
      gl.readPixels(0, 0, gridWidth, gridHeight, gl.RGBA, gl.UNSIGNED_BYTE, values);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      let matches = 0;
      for (let i = 0; i < values.length; i += 4) {
        const x = (values[i] / 255 - .5) * 40;
        const y = (values[i + 1] / 255 - .5) * 40;
        if (Math.abs(x - dx) < 2 && Math.abs(y - dy) < 2 && values[i + 2] > 102) matches++;
      }
      return matches;
    },
    clear() {
      previous = latest = activeFlow = undefined;
      selection = undefined;
      for (const slot of slots) slot.frame = undefined;
      gl.clearColor(0, 0, 0, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  };
}

let renderer;
try {
  if (!gl) throw new Error('WebGL 2 is unavailable. Enable browser graphics acceleration.');
  renderer = createRenderer();
} catch (error) {
  status.textContent = error.message;
  byId('start').disabled = true;
}

let stream, audioStream, token = 0, audioToken = 0;
let audioConnecting = 0;
let audioContext, audioSource, audioMonitor, audioDevice;
let audioRecoveryTimer = 0;
let audioRecovery;
let replayAudioTrack;
let previousReplayVideo, previousReplayAudio;
let audioState = 'idle', videoState = 'idle';
let captureFailure = null;
let playStarted, playFinishedMs, firstPictureMs = null, firstAudioSignalMs = null;
let callback = 0, animation = 0;
const cadence = new SourceCadence();
const presentation = new PresentationClock();
const frames = [];
let lastPresentation, lastCutHeld, playout, sourceWidth, sourceHeight, cadenceSampler;
let input = 0, distinct = 0, sampled = 0, generated = 0, preview = 0;
let lastStats, lastDisplaySize = '';
let lastCaptureCallback, lastDiagnostics;
let skippedCapture = 0, missedPreview = 0, cutFallbacks = 0, stallFallbacks = 0;
let latePaints = 0;
let motionScheduled = false, motionPausedUntil = 0;
let lastPaint, displayPeriod = 0, displaySamples = 0;
let lastInputFrameAt, nextPictureSampleAt = 0, colorBarSamples = 0, pictureSampler;
const noPicture = 'No HDMI picture. Check that your PS5 is on and the HDMI cable is connected to the adapter.';
const trial = globalThis.consoleCaptureTrial === true
  ? { status: 'checking', deadline: 0, finding: false, cancelFrame: null, finishAuthorization: null }
  : null;

function captureTimings() {
  return { firstPictureMs, firstAudioSignalMs };
}

function playElapsed() {
  if (Number.isFinite(playFinishedMs)) return playFinishedMs;
  if (!Number.isFinite(playStarted)) return null;
  const elapsed = performance.now() - playStarted;
  return Number.isFinite(elapsed) && elapsed >= 0 ? Math.round(elapsed) : null;
}

function trialCanPlay() {
  return !trial || trial.status === 'active' && performance.now() < trial.deadline;
}

function updateTrial() {
  if (!trial) return;
  if (trial.status === 'active' && !trialCanPlay()) {
    trial.status = 'expired';
    disconnect('Your 30-minute trial has ended.');
  }
  const active = trial.status === 'active';
  const seconds = active ? Math.ceil((trial.deadline - performance.now()) / 1000) : 0;
  const time = active ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ' left in trial' : '';
  const offline = navigator.onLine === false;
  const note = {
    checking: 'Checking trial availability…',
    ready: offline ? 'You’re offline. Reconnect before starting your trial.'
      : 'Choose your capture input, then select Start trial. Your 30 minutes begin when the app detects a picture. The clock keeps running if you stop or close the app.',
    active: offline ? 'You’re offline. You can keep playing until the timer ends. Reconnect before reopening the app.' : '',
    expired: 'Your 30-minute trial has ended. Buy the app or enter your existing key.',
    unavailable: 'Couldn’t confirm the trial. Check your connection and try again. If the service started your trial, it will resume the same window.'
  }[trial.status];
  const fullTime = active && offline ? time + ' · Offline' : time;
  if (byId('trial-time').textContent !== time) byId('trial-time').textContent = time;
  const full = byId('trial-fullscreen');
  if (full.textContent !== fullTime) full.textContent = fullTime;
  full.hidden = !active;
  if (byId('trial-note').textContent !== note) byId('trial-note').textContent = note;
  const captureState = byId('app').dataset.state;
  if (captureState === 'ready' || captureState === 'recovering') {
    const start = byId('start');
    start.textContent = active ? 'Play' : 'Start trial';
    start.disabled = !renderer || trial.finding || !active && (offline || trial.status === 'checking' || trial.status === 'expired');
  }
  byId('trial-find-inputs').disabled = trial.finding || captureState !== 'ready' || trial.status === 'expired';
}

async function findTrialVideoInputs() {
  const media = navigator.mediaDevices;
  trial.finding = true;
  updateTrial();
  let permissionStream;
  try {
    let devices = await media.enumerateDevices();
    if (devices.some(device => device.kind === 'videoinput' && !device.label)) {
      permissionStream = await media.getUserMedia({ video: true });
      devices = await media.enumerateDevices();
    }
    selectVideo(devices);
    byId('troubleshooting').open = true;
    const select = byId('video-device');
    status.textContent = select.options.length > 1 ? 'Choose your capture card under Video input.'
      : 'No video input found. Check the capture card’s USB connection.';
    select.focus();
  } catch {
    status.textContent = 'Couldn’t list video inputs. Check the capture card’s USB connection and allow camera access in Windows.';
  } finally {
    permissionStream?.getTracks().forEach(track => track.stop());
    trial.finding = false;
    updateTrial();
  }
}

function waitForTrialFrame(track) {
  const samples = document.createElement('canvas');
  samples.width = 32;
  samples.height = 18;
  const context = samples.getContext('2d', { willReadFrequently: true });
  return new Promise(resolve => {
    let sampleAt = -Infinity;
    const timeout = setTimeout(() => finish(false), 8000);
    function finish(usable) {
      clearTimeout(timeout);
      video.cancelVideoFrameCallback(callback);
      trial.cancelFrame = null;
      resolve(usable);
    }
    function check(now, frame) {
      if (now >= sampleAt && context && track.readyState === 'live' && !track.muted &&
          frame.width > 0 && frame.height > 0 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        sampleAt = now + 100;
        context.drawImage(video, 0, 0, samples.width, samples.height);
        const pixels = context.getImageData(0, 0, samples.width, samples.height).data;
        if (hasTrialPicture(pixels, samples.width)) {
          finish(true);
          return;
        }
      }
      callback = video.requestVideoFrameCallback(check);
    }
    trial.cancelFrame = () => finish(false);
    callback = video.requestVideoFrameCallback(check);
  });
}

function hasTrialPicture(pixels, width) {
  let different = 0;
  for (let i = 4; i < pixels.length; i += 4) {
    if (Math.abs(pixels[i] - pixels[0]) > 12 || Math.abs(pixels[i + 1] - pixels[1]) > 12 ||
        Math.abs(pixels[i + 2] - pixels[2]) > 12) different++;
  }
  return different >= 6 && !hasCaptureColorBars(pixels, width);
}

// Some capture cards output these seven standard color bars when HDMI is absent.
function hasCaptureColorBars(pixels, width) {
  const bars = ['111', '110', '011', '010', '101', '100', '001'];
  return bars.every((color, i) => [2, 4, 6].every(row => {
    const offset = (row * width + Math.floor((i + .5) * width / bars.length)) * 4;
    return Array.from(color).every((channel, c) => channel === '1' ? pixels[offset + c] >= 140 : pixels[offset + c] <= 90);
  }));
}

async function authorizeTrial(opening, track) {
  if (trialCanPlay()) return;
  if (!await waitForTrialFrame(track)) {
    throw new Error('No usable picture yet. Turn on your PS5 and check the HDMI connection, then try again.');
  }
  if (opening !== token) return;
  status.textContent = 'Picture detected. Starting your trial…';
  await new Promise(resolve => {
    const timeout = setTimeout(() => {
      if (trial.status !== 'active') trial.status = 'unavailable';
      trial.finishAuthorization();
    }, 10000);
    trial.finishAuthorization = () => {
      clearTimeout(timeout);
      trial.finishAuthorization = null;
      resolve();
    };
    window.chrome.webview.postMessage('trial-start');
  });
  if (opening === token && !trialCanPlay()) {
    throw new Error('Couldn’t start the trial. Check your internet connection and select Start trial again.');
  }
}

function showCaptureState(state) {
  const start = byId('start');
  const stop = byId('stop');
  const focusPreview = state === 'playing' && [start, stop].includes(document.activeElement);
  byId('app').dataset.state = state;
  byId('preview-placeholder-title').textContent = state === 'connecting' ? 'Connecting capture input…'
    : state === 'recovering' ? captureFailure === 'busy' ? 'Retrying capture input…' : 'Capture adapter disconnected'
    : 'Connect your PS5';
  start.hidden = state === 'playing';
  start.textContent = state === 'connecting' ? 'Connecting…' : 'Play';
  stop.hidden = state === 'ready';
  stop.textContent = state === 'playing' ? 'Stop' : 'Cancel';
  if (focusPreview) fullscreen.focus();
  updateTrial();
}

function resetFrames() {
  frames.length = 0;
  lastPresentation = lastCutHeld = playout = undefined;
  presentation.reset();
}

function resetCadence() {
  resetFrames();
  cadence.reset();
  input = distinct = sampled = generated = preview = 0;
  lastStats = undefined;
  lastCaptureCallback = lastDiagnostics = undefined;
  skippedCapture = missedPreview = cutFallbacks = stallFallbacks = 0;
  latePaints = 0;
  motionScheduled = false;
  motionPausedUntil = 0;
  byId('stats').textContent = '';
  smoothingActive = false;
  resetPresetRecommendation();
}

function sampleCadence() {
  if (cadenceSampler === undefined) {
    const sample = document.createElement('canvas');
    sample.width = 48;
    sample.height = 27;
    // Keep downscaling on the graphics path and only read back the tiny signature.
    cadenceSampler = sample.getContext('2d', { willReadFrequently: false });
  }
  if (!cadenceSampler) return null;
  try {
    const { width, height } = cadenceSampler.canvas;
    cadenceSampler.drawImage(video, 0, 0, width, height);
    return cadenceSampler.getImageData(0, 0, width, height).data;
  } catch {
    cadenceSampler = null;
    return null;
  }
}

function targetRate() {
  return Number(byId('frames').value);
}

const processingPresets = {
  'lowest-delay': { picture: '0', motion: '1', name: 'Lowest Delay' },
  balanced: { picture: '1', motion: '1', name: 'Balanced' },
  'best-picture': { picture: '1', motion: '60', name: 'Best Picture' }
};
let processingPreset = 'lowest-delay';
let smoothingActive = false;
let sharpeningActive = false;
let recommendedPreset = 'lowest-delay', pendingRecommendation, recommendationWindows = 0;

function showPresetRecommendation() {
  const note = byId('recommended-preset');
  if (!note) return;
  const reason = recommendedPreset === 'best-picture' ? 'Steady preview timing with generated frames.'
    : recommendedPreset === 'balanced' ? 'Steady preview timing while enlarging the input.'
    : 'The conservative choice for the current preview timing.';
  const message = 'Suggested preset · ' + processingPresets[recommendedPreset].name + '. ' + reason;
  if (note.textContent !== message) note.textContent = message;
}

function resetPresetRecommendation() {
  recommendedPreset = 'lowest-delay';
  pendingRecommendation = undefined;
  recommendationWindows = 0;
  showPresetRecommendation();
}

function updatePresetRecommendation(seconds, displayRate, forced) {
  const drawWidth = gl?.drawingBufferWidth ?? canvas.width;
  const drawHeight = gl?.drawingBufferHeight ?? canvas.height;
  if (document.hidden || gl?.isContextLost() || pictureStatus.textContent !== 'Picture frames received.' ||
      !sourceWidth || !sourceHeight || !drawWidth || !drawHeight || !displayRate || latePaints > 1 || stallFallbacks > 1) {
    resetPresetRecommendation();
    return;
  }

  const enlarging = drawWidth >= sourceWidth && drawHeight >= sourceHeight &&
    (drawWidth > sourceWidth || drawHeight > sourceHeight);
  const canSharpen = renderer?.supportsScaling?.('edge-sharpen');
  const steady = input >= 8 * seconds && preview >= .85 * Math.min(input, displayRate * seconds) &&
    skippedCapture <= Math.max(1, input * .08) && missedPreview <= 1 && stallFallbacks === 0 && latePaints === 0;
  // rAF timing and successful submits describe current preview pacing only.
  const bestRate = Math.min(displayRate, Number(processingPresets['best-picture'].motion));
  const steadySmoothing = steady && motionScheduled && !forced && sampled && distinct >= 8 * seconds &&
    bestRate * seconds >= distinct * 1.5 && preview >= distinct * 1.25 && generated >= Math.max(3, preview * .2);
  const candidate = steadySmoothing && (!enlarging || canSharpen) ? 'best-picture'
    : steady && enlarging && canSharpen ? 'balanced' : 'lowest-delay';

  if (candidate === recommendedPreset) {
    pendingRecommendation = undefined;
    recommendationWindows = 0;
  } else {
    recommendationWindows = candidate === pendingRecommendation ? recommendationWindows + 1 : 1;
    pendingRecommendation = candidate;
    if (recommendationWindows >= 2) {
      recommendedPreset = candidate;
      pendingRecommendation = undefined;
      recommendationWindows = 0;
    }
  }
  showPresetRecommendation();
}

function processingState() {
  return { preset: processingPreset, sharpeningActive, smoothingActive };
}

function requestedScaler() {
  return scalerModeByValue[pictureMode.value] || 'bilinear';
}

function pictureScalingState() {
  const requestedMode = requestedScaler();
  const active = lastPresentation && pictureStatus.textContent !== noPicture;
  const selection = active && renderer?.scalingSelection?.();
  return { requestedMode, activeMode: selection?.mode ?? null, reason: selection?.reason ?? 'waiting' };
}

function previewDiagnostics() {
  return lastDiagnostics ? { ...lastDiagnostics } : null;
}

function lowestDelaySelected() {
  return pictureMode.value === '0' && targetRate() === 1;
}

function originalMotionStatus() {
  return lowestDelaySelected() && processingPreset === 'lowest-delay' ? 'Processing off · Lowest Delay' : 'Motion processing off.';
}

function updateProcessingControls(updateMotion = true) {
  for (const key of Object.keys(processingPresets)) {
    byId(key).setAttribute('aria-pressed', String(processingPreset === key));
  }
  byId('processing-preset').textContent = processingPresets[processingPreset]?.name || 'Custom';
  if (updateMotion) {
    byId('smooth-status').textContent = targetRate() === 1 ? originalMotionStatus()
      : pictureStatus.textContent === 'Picture frames received.' ? 'Measuring display refresh…' : 'Motion smoothing waits for video.';
  }
}

function redrawPresentation() {
  if (!lastPresentation) return;
  const { earlier, later, phase } = lastPresentation;
  if (renderer.select(earlier, later, phase < 1)) renderer.draw(phase, requestedScaler());
}

function updateSharpenStatus() {
  const { requestedMode, activeMode, reason } = pictureScalingState();
  sharpeningActive = activeMode === 'edge-sharpen';
  const label = requestedMode === 'catmull-rom' ? 'Catmull–Rom' : 'Sharpening';
  const message = requestedMode === 'bilinear' ? 'Sharpening off · Original'
    : !activeMode ? label + ' waits for video'
    : activeMode === requestedMode ? label + ' active'
    : reason === 'no-upscale' ? label + ' off · no upscaling'
    : label + ' unavailable · using Original';
  if (sharpenStatus.textContent !== message) sharpenStatus.textContent = message;
  const fullscreenMessage = requestedMode !== 'bilinear' ? message : '';
  if (fullscreenSharpenStatus.textContent !== fullscreenMessage) fullscreenSharpenStatus.textContent = fullscreenMessage;
}

function updateCanvas() {
  const bounds = screen.getBoundingClientRect();
  const aspect = video.videoWidth / video.videoHeight;
  if (!aspect) return;
  const width = Math.round(Math.min(bounds.width, bounds.height * aspect) * devicePixelRatio);
  const height = Math.round(width / aspect);
  const size = width + 'x' + height;
  if (size === lastDisplaySize || width < 2) return;
  lastDisplaySize = size;
  canvas.width = width;
  canvas.height = height;
  resetPresetRecommendation();
  canvas.style.width = Math.min(bounds.width, bounds.height * aspect) + 'px';
  canvas.style.height = Math.min(bounds.height, bounds.width / aspect) + 'px';
  redrawPresentation();
}

function receive(now, metadata) {
  if (!stream || !trialCanPlay()) return;
  lastInputFrameAt = now;
  const width = video.videoWidth, height = video.videoHeight;
  if (width && height) {
    if (width !== sourceWidth || height !== sourceHeight) {
      resetCadence();
      sourceWidth = width;
      sourceHeight = height;
    }
    const media = Number.isFinite(metadata.mediaTime) ? metadata.mediaTime * 1000 : now;
    const smoother = targetRate() > 1;
    const sample = smoother ? sampleCadence() : null;
    const forced = smoother && byId('source-cadence').value === '30';
    const result = cadence.accept(media, now, metadata.presentedFrames, sample, forced);
    if (result.discontinuity) {
      resetFrames();
      resetPresetRecommendation();
    }
    const count = metadata.presentedFrames;
    if (Number.isInteger(count)) {
      if (lastCaptureCallback !== undefined) skippedCapture += Math.max(0, count - lastCaptureCallback - 1);
      lastCaptureCallback = count;
    }
    input++;
    if (sample) sampled++;
    if (result.accepted) {
      if (sample || forced) distinct++;
      const capacity = smoother ? 4 : 2;
      if (frames.length >= capacity) frames.shift();
      const frame = renderer.store(video, width, height, capacity);
      frame.media = media;
      frame.cutFromPrevious = result.cut;
      frames.push(frame);
    }
  }
  callback = video.requestVideoFrameCallback(receive);
}

function reportPicture(message) {
  if (pictureStatus.textContent === message) return;
  pictureStatus.textContent = message;
  fullscreenPictureStatus.hidden = message !== noPicture;
  fullscreenPictureStatus.textContent = message === noPicture ? message + ' Press Esc to return to the controls.' : '';
  const retry = byId('retry-picture');
  if (message === noPicture) {
    setCaptureFailure('no-signal');
    smoothingActive = false;
    if (!document.fullscreenElement &&
        document.activeElement && [document.body, fullscreen, byId('stop'), status].includes(document.activeElement)) retry.focus();
  } else if (captureFailure === 'no-signal') {
    if (document.activeElement === retry) (stream ? fullscreen : byId('start')).focus();
    setCaptureFailure(null);
  }
  if (message === 'Picture frames received.') {
    firstPictureMs ??= playElapsed();
    rememberVideo();
  } else {
    resetPresetRecommendation();
    updateProcessingControls();
  }
  publishReplaySource();
  refreshSetup();
  if (message === 'Picture frames received.' && guideWaitingForPicture && !setup.hidden && setupPage === 1) {
    showSetupPage(2, true);
  }
}

function setCaptureFailure(failure) {
  captureFailure = failure;
  byId('retry-picture').hidden = failure !== 'no-signal';
  byId('retry-automatic').hidden = failure !== 'format';
}

function retryPicture(focusStatus) {
  if (!stream || videoState !== 'connected') return;
  const opening = token;
  if (focusStatus) status.focus();
  lastInputFrameAt = performance.now();
  nextPictureSampleAt = colorBarSamples = 0;
  resetCadence();
  reportPicture('Waiting for picture…');
  video.play().catch(() => {
    if (opening === token && stream && !video.videoWidth) reportPicture(noPicture);
  });
}

function checkPicture(now) {
  if (document.hidden) return;
  if (now - lastInputFrameAt >= 2000) {
    reportPicture(noPicture);
    return;
  }
  if (!frames.length || now < nextPictureSampleAt || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  nextPictureSampleAt = now + 1000;
  if (pictureSampler === undefined) {
    const sample = document.createElement('canvas');
    sample.width = 32;
    sample.height = 18;
    pictureSampler = sample.getContext('2d', { willReadFrequently: true });
  }
  let placeholder = false;
  if (pictureSampler) {
    try {
      const { width, height } = pictureSampler.canvas;
      pictureSampler.drawImage(video, 0, 0, width, height);
      placeholder = hasCaptureColorBars(pictureSampler.getImageData(0, 0, width, height).data, width);
    } catch {
      // The status check must not interrupt playback if pixel readback is unavailable.
      pictureSampler = null;
    }
  }
  if (placeholder) {
    if (++colorBarSamples >= 3) reportPicture(noPicture);
  } else {
    colorBarSamples = 0;
    reportPicture('Picture frames received.');
  }
}

function drawPresentation(draw) {
  if (!draw) return;
  if (draw.heldCut && draw.heldCut !== lastCutHeld) {
    cutFallbacks++;
    lastCutHeld = draw.heldCut;
  }
  if (lastPresentation && draw.media <= lastPresentation.media + .01) return;
  const interpolate = draw.earlier !== draw.later && draw.phase > 0 && draw.phase < 1;
  if (!renderer.select(draw.earlier, draw.later, interpolate)) return;
  renderer.draw(draw.phase, requestedScaler());
  lastPresentation = draw;
  preview++;
  if (interpolate) {
    generated++;
    smoothingActive = pictureStatus.textContent === 'Picture frames received.';
  }
}

function bufferedMedia(at, delay) {
  const desired = at - cadence.offset - delay;
  // Slew toward a new buffer on cadence or display changes instead of
  // rewinding behind the last picture and waiting for the clock to catch up.
  const normal = playout ? playout.media + Math.max(0, at - playout.at)
    : Math.max(lastPresentation?.media ?? desired, desired);
  const corrected = normal + Math.max(-.65, Math.min(.65, desired - normal));
  const media = Math.min(frames.at(-1).media, Math.max(frames[0].media, lastPresentation?.media ?? -Infinity, corrected));
  playout = { at, media };
  return media;
}

function paint(now) {
  if (!stream || !trialCanPlay()) return;
  const selected = targetRate();
  if (lastPaint !== undefined) {
    const elapsed = now - lastPaint;
    const late = displayPeriod && elapsed > Math.max(35, displayPeriod * 2.5);
    if (late && ++latePaints > 1) resetPresetRecommendation();
    if (motionScheduled && late) {
      missedPreview += Math.max(1, Math.round(elapsed / Math.max(1000 / selected, displayPeriod)) - 1);
      stallFallbacks++;
      motionPausedUntil = now + 250;
      byId('smooth-status').textContent = 'Motion smoothing paused after a missed render opportunity. Showing capture frames.';
    }
    if (elapsed > 100) {
      displaySamples = displayPeriod = 0;
      presentation.reset();
      playout = undefined;
    }
    else if (elapsed >= 2) {
      displayPeriod = displaySamples ? displayPeriod * .85 + elapsed * .15 : elapsed;
      displaySamples++;
    }
  }
  lastPaint = now;
  updateCanvas();
  const forced = selected > 1 && byId('source-cadence').value === '30';
  const readyDisplay = displaySamples >= 12;
  const displayRate = readyDisplay ? Math.round(1000 / displayPeriod) : 0;
  // Keep nominal rates (including 59.94 Hz) from constantly resetting the phase clock.
  const rate = displayRate >= selected * .97 ? selected : displayRate;
  const sourcePeriod = 1000 / (cadence.period(forced) >= 25 ? 30 : 60);
  const cooling = now < motionPausedUntil;
  const smoothing = !cooling && selected > 1 && (forced || cadence.distinctSample) && rate * sourcePeriod >= 1050;
  motionScheduled = Boolean(smoothing && frames.length > 1);
  if (!motionScheduled) smoothingActive = false;
  // Leave room for a late source picture. Once settled, the fixed buffer
  // for each cadence class keeps phases on the evenly spaced output clock.
  const delay = sourcePeriod * 1.8 + 4;
  const latest = frames.at(-1);
  if (latest) {
    if (motionScheduled) {
      const at = rate < selected ? now : presentation.tick(now, rate, displayPeriod);
      if (rate >= selected) missedPreview += presentation.skipped;
      if (at !== null) drawPresentation(frameAt(frames, bufferedMedia(at, delay), Math.max(65, sourcePeriod * 2.25)));
    } else {
      presentation.reset();
      playout = undefined;
      drawPresentation({ earlier: latest, later: latest, phase: 1, media: latest.media });
    }
  }
  if (lastStats === undefined) lastStats = now;
  const seconds = (now - lastStats) / 1000;
  if (seconds >= 1) {
    updatePresetRecommendation(seconds, displayRate, forced);
    const limited = selected > 1 && readyDisplay && rate < selected;
    smoothingActive = motionScheduled && generated > 0 && pictureStatus.textContent === 'Picture frames received.';
    const fallback = selected === 1 ? originalMotionStatus()
      : pictureStatus.textContent !== 'Picture frames received.' ? 'Motion smoothing waits for video.'
      : cooling ? 'Motion smoothing paused after a missed render opportunity. Showing capture frames.'
      : !readyDisplay ? 'Measuring display refresh…'
      : !smoothing ? 'Source cadence is near or above the available preview rate. Showing capture frames.'
      : limited ? 'Motion smoothing ' + (smoothingActive ? 'active' : 'available') + ' · preview target limited by display refresh.'
      : smoothingActive ? 'Motion smoothing active.' : 'Motion smoothing ready · no intermediate frames yet.';
    const message = byId('smooth-status');
    if (message.textContent !== fallback) message.textContent = fallback;
    const source = selected === 1 ? 'Source cadence not sampled in Original'
      : forced ? '30 FPS source override'
      : !sampled || !distinct ? 'Source cadence unclear'
      : '~' + Math.round(distinct / seconds) + ' distinct source FPS'
        + (cadence.repeated ? ' (repeated capture frames detected)' : '');
    lastDiagnostics = {
      seconds,
      captureCallbacks: input,
      estimatedDistinctFrames: selected > 1 && sampled && distinct ? distinct : null,
      generatedFrames: generated,
      submittedFrames: preview,
      skippedCaptureCallbacks: lastCaptureCallback === undefined ? null : skippedCapture,
      missedPreviewSlots: selected > 1 ? missedPreview : null,
      animationRefreshHz: readyDisplay ? displayRate : null,
      hdmiInputFormat: null,
      hdmiLatencyMs: null,
      cutFallbacks,
      stallFallbacks
    };
    byId('stats').textContent = video.videoWidth + '×' + video.videoHeight + ' input · '
      + Math.round(input / seconds) + ' capture FPS · ' + source + ' · ' + Math.round(generated / seconds)
      + ' generated FPS · ' + Math.round(preview / seconds) + ' submitted preview FPS · '
      + (readyDisplay ? displayRate + ' Hz rAF estimate' : 'Measuring rAF cadence')
      + ' · Skipped capture callbacks: ' + (lastDiagnostics.skippedCaptureCallbacks ?? 'unknown')
      + ' · Estimated missed preview slots: ' + (lastDiagnostics.missedPreviewSlots ?? 'not sampled in Original')
      + ' · Cut holds: ' + cutFallbacks + ' · Motion pauses: ' + stallFallbacks
      + (motionScheduled ? ' · ~' + Math.max(0, Math.round(playout ? playout.at - cadence.offset - playout.media : delay)) + ' ms smoothing buffer' : '');
    lastStats = now;
    input = distinct = sampled = generated = preview = 0;
    skippedCapture = missedPreview = cutFallbacks = stallFallbacks = 0;
    latePaints = 0;
  }
  checkPicture(now);
  updateSharpenStatus();
  animation = requestAnimationFrame(paint);
}

const captureLabel = /capture|cam link|elgato|avermedia|camlink|hdmi|usb\s*3(?:\.0)? video/i;
const audioLabel = /capture|cam\s*link|elgato|avermedia|hdmi|usb\s*3(?:\.0)? audio/i;
const microphoneLabel = /microphone|\bmic\b|headset|webcam|stereo mix|loopback|virtual|line in/i;
const modeOrder = ['1080,60', '720,60', '1080,30', '720,30'];
const recoveryWindowMs = 12000;
const recoveryAttempts = 4;
let activeVideoDevice;
let activeVideoMode;
let recoveryTarget = null;
let recoveryTimer = 0;
let inputEnumeration;

function isCaptureVideo(device) {
  return Boolean(device && captureLabel.test(device.label) && !microphoneLabel.test(device.label));
}

function readWorkingInput(key) {
  try { return JSON.parse(localStorage.getItem(key)); }
  catch { return null; }
}

function rememberInput(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { /* The live preview can run with storage unavailable. */ }
}

function rememberVideo() {
  if (isCaptureVideo(activeVideoDevice)) {
    rememberInput('capture-working-video-v1', { id: activeVideoDevice.deviceId, mode: activeVideoMode });
  }
}

function publishReplaySource() {
  if (typeof CustomEvent !== 'function') return;
  const candidate = !trial && pictureStatus.textContent === 'Picture frames received.' && isCaptureVideo(activeVideoDevice)
    ? stream?.getVideoTracks()[0] : null;
  const videoTrack = candidate?.readyState === 'live' && !candidate.muted ? candidate : null;
  const audioTrack = videoTrack && sound.checked && replayAudioTrack?.readyState === 'live' && !replayAudioTrack.muted
    ? replayAudioTrack : null;
  if (videoTrack === previousReplayVideo && audioTrack === previousReplayAudio) return;
  previousReplayVideo = videoTrack;
  previousReplayAudio = audioTrack;
  document.dispatchEvent(new CustomEvent('consoleonpc:replay-source', { detail: { videoTrack, audioTrack } }));
}

// The desktop bridge briefly reveals labels for the local WebView origin
// after Play. It never starts a default microphone to discover inputs.
async function inspectDesktopInputs(media, existing) {
  const bridge = globalThis.chrome?.webview;
  if (!bridge) return existing;
  if (inputEnumeration) return inputEnumeration;
  inputEnumeration = (async () => {
    try {
      const granted = await new Promise(resolve => {
        const finish = ok => {
          clearTimeout(timeout);
          bridge.removeEventListener('message', onMessage);
          resolve(ok);
        };
        const onMessage = ({ data }) => {
          if (data?.type === 'capture-inputs-ready') finish(data.ok === true);
        };
        const timeout = setTimeout(() => finish(false), 2000);
        bridge.addEventListener('message', onMessage);
        bridge.postMessage('capture-enumerate');
      });
      return granted ? await media.enumerateDevices() : existing;
    } finally {
      inputEnumeration = undefined;
      bridge.postMessage('capture-enumeration-done');
    }
  })();
  return inputEnumeration;
}

function makeRecovery(device, audioInput) {
  return { device, audioInput, deadline: performance.now() + recoveryWindowMs, attempts: recoveryAttempts };
}

function matchRecoveryDevice(devices, target) {
  const exact = devices.find(device => device.kind === target.kind && device.deviceId === target.deviceId);
  return exact ? {
    kind: exact.kind, deviceId: exact.deviceId, label: exact.label || target.label, groupId: exact.groupId || target.groupId
  } : null;
}

function canRecover(target) {
  return target.attempts > 0 && performance.now() < target.deadline;
}

function scheduleRecovery(delay = 1500) {
  clearTimeout(recoveryTimer);
  if (!recoveryTarget || !renderer) return;
  const target = recoveryTarget;
  if (!canRecover(target)) {
    disconnect('Automatic retry stopped. Select Play to retry or choose the capture input under Settings.', null, captureFailure);
    return;
  }
  recoveryTimer = setTimeout(async () => {
    if (recoveryTarget !== target || byId('start').disabled) return;
    try {
      const devices = await recoveryOperation(navigator.mediaDevices.enumerateDevices(), target);
      if (recoveryTarget !== target || byId('start').disabled) return;
      if (canRecover(target) && matchRecoveryDevice(devices, target.device)) {
        await connect(target);
        return;
      }
    } catch {
      // A USB device can remain unavailable briefly after Windows detects it.
    }
    if (recoveryTarget === target) scheduleRecovery();
  }, Math.min(delay, Math.max(1, target.deadline - performance.now())));
}

async function recoveryOperation(operation, target) {
  if (!target) return operation;
  let timedOut = false, timer;
  try {
    return await Promise.race([
      operation.then(value => {
        if (timedOut) value?.getTracks?.().forEach(track => track.stop());
        return value;
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new DOMException('Capture recovery timed out.', 'TimeoutError'));
        }, Math.min(4000, Math.max(1, target.deadline - performance.now())));
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}


function isInput(kind, device) {
  return device.kind === kind && device.deviceId && device.label && !['default', 'communications'].includes(device.deviceId);
}

function fillInputs(select, devices, kind) {
  const previous = localStorage.getItem(select.id) || '';
  const sources = devices.filter(item => isInput(kind, item));
  select.replaceChildren(new Option('Automatic', ''));
  const totals = new Map();
  const counts = new Map();
  for (const { label } of sources) totals.set(label, (totals.get(label) || 0) + 1);
  for (const device of sources) {
    const count = (counts.get(device.label) || 0) + 1;
    counts.set(device.label, count);
    const label = totals.get(device.label) > 1
      ? device.label + ' (' + count + ')' : device.label;
    select.add(new Option(label, device.deviceId));
  }
  if (previous && !sources.some(device => device.deviceId === previous)) {
    select.add(new Option('Previously selected input (unavailable)', previous));
  }
  select.value = previous;
  syncSetupInput(select);
}

function selectVideo(devices) {
  const select = byId('video-device');
  fillInputs(select, devices, 'videoinput');
  const sources = devices.filter(device => isInput('videoinput', device));
  const candidates = sources.filter(isCaptureVideo);
  if (select.value) return sources.find(device => device.deviceId === select.value);
  const saved = readWorkingInput('capture-working-video-v1');
  return candidates.find(device => device.deviceId === saved?.id) || (candidates.length === 1 ? candidates[0] : null);
}

async function connect(target = null) {
  if (trial && (trial.finding || trial.status === 'checking' || trial.status === 'expired' ||
      !trialCanPlay() && (trial.status === 'active' || navigator.onLine === false))) return;
  clearTimeout(recoveryTimer);
  recoveryTarget = null;
  setCaptureFailure(null);
  const startFocused = document.activeElement === byId('start');
  byId('start').disabled = true;
  byId('stop').disabled = false;
  byId('mode').disabled = byId('video-device').disabled = true;
  showCaptureState('connecting');
  if (startFocused) byId('stop').focus();
  videoState = 'connecting';
  status.textContent = 'Looking for your PS5 picture…';
  refreshSetup();
  const opening = ++token;
  let permissionStream, opened, inputToCorrect, device, failure = 'capture-error';
  try {
    const media = navigator.mediaDevices;
    if (!media?.getUserMedia) throw new Error('Camera access is unavailable in this browser.');
    let devices = await recoveryOperation(media.enumerateDevices(), target);
    if (opening !== token) return;
    device = target ? matchRecoveryDevice(devices, target.device) : selectVideo(devices);
    if (!target && !device && devices.some(item => item.kind === 'videoinput' && !item.label)) {
      if (globalThis.chrome?.webview) devices = await inspectDesktopInputs(media, devices);
      else {
        permissionStream = await media.getUserMedia({ video: true });
        devices = await media.enumerateDevices();
        permissionStream.getTracks().forEach(track => track.stop());
        permissionStream = undefined;
      }
      if (opening !== token) return;
      device = selectVideo(devices);
    }
    if (opening !== token) return;
    if (!device) {
      failure = 'missing-device';
      if (target) throw new Error('Waiting for the same capture card to return.');
      if (byId('video-device').value) {
        inputToCorrect = byId('video-device');
        throw new Error('Previously selected video input is unavailable. Reconnect it or choose another input.');
      }
      if (!devices.some(item => isInput('videoinput', item))) throw new Error('No video input found. Check the capture card USB connection.');
      failure = 'selection-required';
      inputToCorrect = byId('video-device');
      const recognized = devices.filter(item => isInput('videoinput', item) && isCaptureVideo(item));
      throw new Error('Choose your capture card under Video input, then select Play again. '
        + (recognized.length > 1 ? 'Automatic found more than one capture card.' : 'Automatic could not identify the capture card.'));
    }
    const selectedMode = byId('mode').value;
    const saved = readWorkingInput('capture-working-video-v1');
    const preferred = saved?.id === device.deviceId && modeOrder.includes(saved.mode) ? saved.mode : null;
    const modes = selectedMode !== 'auto' ? [selectedMode]
      : preferred ? [preferred, ...modeOrder.filter(mode => mode !== preferred)] : modeOrder;
    if (target) target.attempts--;
    for (const mode of modes) {
      const [height, rate] = mode.split(',').map(Number);
      const width = height === 1080 ? 1920 : 1280;
      try {
        opened = await recoveryOperation(media.getUserMedia({ video: {
          deviceId: { exact: device.deviceId }, width: { exact: width }, height: { exact: height },
          frameRate: { min: Math.floor(rate * .95), ideal: rate, max: rate }
        } }), target);
        if (opening === token) activeVideoMode = mode;
        break;
      } catch (error) {
        if (error.name !== 'OverconstrainedError') throw error;
      }
      if (opening !== token) return;
    }
    if (opening !== token) return;
    if (!opened) {
      failure = 'format';
      throw new Error('The capture card did not accept this picture format. Try Automatic or another Capture quality option.');
    }
    stream = opened;
    activeVideoDevice = device;
    opened = undefined;

    const track = stream.getVideoTracks()[0];
    track.addEventListener('mute', publishReplaySource);
    track.addEventListener('unmute', publishReplaySource);
    track.addEventListener('ended', () => {
      if (opening !== token) return;
      const previousAudio = audioDevice || audioRecovery?.device;
      const audioInput = previousAudio ? { device: previousAudio, preference: byId('audio-device').value } : null;
      const continuing = target && pictureStatus.textContent !== 'Picture frames received.';
      const recovery = trialCanPlay() ? continuing ? target : makeRecovery(device, audioInput) : null;
      if (recovery) recovery.audioInput ||= audioInput;
      disconnect('Capture card unplugged. Plug it back into this PC to resume.', recovery, 'missing-device');
    }, { once: true });
    video.srcObject = stream;
    const playback = video.play();
    if (!trialCanPlay()) {
      await Promise.race([playback, new Promise((_, reject) => setTimeout(
        () => reject(new Error('No picture yet. Make sure your PS5 is on and the HDMI cable is connected to the capture card.')), 6000))]);
      if (opening !== token) return;
      await authorizeTrial(opening, track);
    } else {
      // Frame delivery may stall while the card is still attached. Keep the
      // input open and let the user's HDMI retry use this same stream.
      playback.catch(() => { if (opening === token && !video.videoWidth) reportPicture(noPicture); });
    }
    if (opening !== token) return;
    lastInputFrameAt = performance.now();
    reportPicture('Waiting for picture…');
    callback = video.requestVideoFrameCallback(receive);
    animation = requestAnimationFrame(paint);
    fullscreen.disabled = false;
    const settings = track.getSettings();
    showCaptureState('playing');
    if (!settingsPanel.contains(document.activeElement)) settingsPanel.open = false;
    status.textContent = 'Capture input connected. ' + (byId('video-device').value ? 'Selected ' : 'Automatic selected ')
      + device.label + '.';
    videoState = 'connected';
    refreshSetup();
    byId('capture-status').textContent = 'Connected to ' + device.label + ' at ' + settings.width + '×' + settings.height + ' / ' + settings.frameRate + ' FPS.';
    const expectedAudio = target?.audioInput;
    const audioTarget = expectedAudio && expectedAudio.preference === byId('audio-device').value
      ? makeRecovery(expectedAudio.device) : null;
    if (sound.checked) await connectAudio(opening, audioTarget);
    else publishAudio('muted');
  } catch (error) {
    if (opening === token) {
      const advice = {
        NotAllowedError: ['permission', 'Windows or your browser blocked access to the capture card. Allow camera access and try again.'],
        NotFoundError: ['missing-device', 'No video input found. Plug the capture card into a USB port on this PC and try again.'],
        NotReadableError: ['busy', 'The capture input could not be read. It may be in use or unavailable. Close other capture apps and retry.'],
        TimeoutError: ['busy', 'The capture input did not respond in time.']
      }[error.name];
      if (advice) failure = advice[0];
      const mayRetry = failure === 'busy' || failure === 'missing-device';
      const recovery = mayRetry ? target || (device && trialCanPlay() ? makeRecovery(device) : null) : null;
      disconnect(advice?.[1] || error.message, recovery, failure);
      refreshSetup();
      if (failure === 'format') byId('retry-automatic').focus();
      else if (inputToCorrect) {
        if (setupOwnsFocus() && inputToCorrect.id === 'video-device') byId('setup-video').focus();
        else {
          settingsPanel.open = true;
          inputToCorrect.focus();
        }
      }
    }
  } finally {
    for (const pending of [permissionStream, opened]) pending?.getTracks().forEach(track => track.stop());
  }
}

function selectAudio(devices, expected = null) {
  const select = byId('audio-device');
  const exact = expected ? matchRecoveryDevice(devices, expected) : null;
  if (exact) devices = devices.map(device => device.deviceId === exact.deviceId && device.kind === exact.kind ? exact : device);
  fillInputs(select, devices, 'audioinput');
  const inputs = devices.filter(device => isInput('audioinput', device));
  const fromCapture = inputs.filter(device => !microphoneLabel.test(device.label));
  const activeCapture = isCaptureVideo(activeVideoDevice);
  const paired = activeCapture && activeVideoDevice.groupId
    ? fromCapture.filter(device => device.groupId === activeVideoDevice.groupId) : [];
  const named = activeCapture ? fromCapture.filter(device => audioLabel.test(device.label)) : [];
  const choices = paired.length ? paired : named;
  const saved = readWorkingInput('capture-working-audio-v1');
  const remembered = saved?.videoId === activeVideoDevice?.deviceId
    ? choices.find(device => device.deviceId === saved.id) : null;
  const device = expected ? exact
    : select.value ? inputs.find(device => device.deviceId === select.value)
    : remembered || (choices.length === 1 ? choices[0] : null);
  // A single identifiable endpoint of the active capture adapter is required.
  // A manual choice or a familiar name on another USB device is insufficient.
  const eligible = device && paired.length === 1 && paired[0] === device && audioLabel.test(device.label);
  return { device, eligible, remember: Boolean(device && choices.includes(device)), ambiguous: choices.length > 1 };
}

function prepareAudioMeter() {
  try {
    audioContext ??= new AudioContext();
    if (audioContext.state === 'suspended') audioContext.resume().catch(() => {});
  } catch {
    // Playback through the audio element still works without the meter.
  }
}

function publishAudio(state, detail = '', level = 0) {
  audioState = state;
  const mode = audioDevice && !byId('audio-device').value ? 'Automatic selected ' : 'Selected ';
  const source = audioDevice ? mode + audioDevice.label + '. ' : '';
  const messages = {
    idle: 'Play the preview to check audio.',
    connecting: 'Looking for the selected audio input…',
    recovering: 'Audio disconnected. Reconnect the capture card or choose another audio input.',
    missing: 'No audio track available. ' + detail,
    muted: 'Preview sound is muted.',
    quiet: 'Audio input is quiet. Make game sounds or check PS5 HDMI sound.',
    signal: 'Audio signal detected. Listen for game sound to confirm the source.',
    meterUnavailable: 'Audio input is open. Listen for game sound.'
  };
  const text = source + messages[state];
  for (const prefix of ['', 'setup-']) {
    const label = byId(prefix + 'audio-status');
    if (label.textContent !== text) label.textContent = text;
    const meter = byId(prefix + 'audio-meter');
    meter.hidden = state !== 'quiet' && state !== 'signal';
    meter.value = level;
  }
  byId('setup-audio-meter-label').hidden = byId('setup-audio-meter').hidden;
  refreshSetupAudio();
}

function startAudioMeter(track) {
  try {
    if (!audioContext) throw new Error('No audio context');
    audioSource = audioContext.createMediaStreamSource(new MediaStream([track]));
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 2048;
    audioSource.connect(analyser);
    const data = new Float32Array(analyser.fftSize);
    let lastSignal = -Infinity;
    const measure = () => {
      if (track.muted) {
        publishAudio('missing', 'The device has stopped sending audio. Check its connection.');
        return;
      }
      if (audioContext.state !== 'running') {
        publishAudio('meterUnavailable');
        return;
      }
      analyser.getFloatTimeDomainData(data);
      const rms = Math.sqrt(data.reduce((sum, sample) => sum + sample * sample, 0) / data.length);
      if (rms >= .002) {
        lastSignal = performance.now();
        firstAudioSignalMs ??= playElapsed();
      }
      publishAudio(performance.now() - lastSignal < 650 ? 'signal' : 'quiet', '', Math.min(1, rms * 4));
    };
    measure();
    audioMonitor = setInterval(measure, 100);
  } catch {
    publishAudio('meterUnavailable');
  }
}

async function connectAudio(opening, target = null) {
  if (!sound.checked || !trialCanPlay()) return;
  if (target && !canRecover(target)) {
    stopAudio();
    publishAudio('missing', 'The same audio input did not return. Choose it under Audio input or retry audio.');
    return;
  }
  const audioOpening = ++audioToken;
  audioConnecting = audioOpening;
  audioDevice = undefined;
  if (!target) publishAudio('connecting');
  else publishAudio('recovering');
  let opened;
  try {
    const media = navigator.mediaDevices;
    let inputs = await recoveryOperation(media.enumerateDevices(), target);
    if (opening !== token || audioOpening !== audioToken) return;
    let selection = selectAudio(inputs, target?.device);
    if (!target && !selection.device && inputs.some(item => item.kind === 'audioinput' && !item.label)) {
      inputs = await inspectDesktopInputs(media, inputs);
      if (opening !== token || audioOpening !== audioToken) return;
      selection = selectAudio(inputs);
    }
    const { device, eligible, remember, ambiguous } = selection;
    if (opening !== token || audioOpening !== audioToken) return;
    if (!device) {
      if (target) {
        keepAudioRecovery(target);
        return;
      }
      publishAudio('missing', byId('audio-device').value
        ? 'Reconnect the previously selected device or choose another input.'
        : ambiguous ? 'Automatic found more than one capture input. Choose the card under Audio input.'
        : 'Automatic could not identify one capture input. Choose the card under Audio input, or allow access in Windows and retry.');
      return;
    }
    if (target) target.attempts--;
    opened = await recoveryOperation(media.getUserMedia({ audio: {
      deviceId: { exact: device.deviceId }, echoCancellation: false, autoGainControl: false, noiseSuppression: false
    } }), target);
    if (opening !== token || audioOpening !== audioToken || !sound.checked || !trialCanPlay()) return;
    const track = opened.getAudioTracks()[0];
    if (!track || track.readyState !== 'live') {
      if (target) keepAudioRecovery(target);
      else publishAudio('missing', 'Reconnect the capture card and retry audio.');
      return;
    }
    audioStream = opened;
    audioDevice = device;
    opened = undefined;
    track.addEventListener('ended', () => {
      if (opening !== token || audioOpening !== audioToken) return;
      stopAudio();
      keepAudioRecovery(makeRecovery(device));
    }, { once: true });
    track.addEventListener('mute', publishReplaySource);
    track.addEventListener('unmute', publishReplaySource);
    audio.srcObject = audioStream;
    await recoveryOperation(audio.play(), target);
    if (opening !== token || audioOpening !== audioToken) return;
    if (remember && activeVideoDevice) {
      rememberInput('capture-working-audio-v1', { videoId: activeVideoDevice.deviceId, id: device.deviceId });
    }
    replayAudioTrack = eligible ? track : undefined;
    audioRecovery = undefined;
    clearTimeout(audioRecoveryTimer);
    publishReplaySource();
    startAudioMeter(track);
  } catch (error) {
    if (opening === token && audioOpening === audioToken) {
      stopAudio();
      if (target && error.name !== 'NotAllowedError') keepAudioRecovery(target);
      else publishAudio('missing', error.name === 'NotAllowedError'
        ? 'Allow microphone access in Windows and retry audio.'
        : 'Check the USB connection, close other apps using the input, then retry audio.');
    }
  } finally {
    if (audioConnecting === audioOpening) audioConnecting = 0;
    opened?.getTracks().forEach(track => track.stop());
  }
}

function stopAudio(keepDevice = false) {
  audioToken++;
  audioConnecting = 0;
  clearTimeout(audioRecoveryTimer);
  audioRecovery = undefined;
  clearInterval(audioMonitor);
  audioSource?.disconnect();
  audioSource = undefined;
  replayAudioTrack = undefined;
  if (!keepDevice) audioDevice = undefined;
  audioStream?.getTracks().forEach(track => track.stop());
  audioStream = undefined;
  audio.srcObject = null;
  publishReplaySource();
  publishAudio(sound.checked ? 'idle' : 'muted');
}


function disconnect(message = 'Preview stopped. Select Play to start again.', target = null, failure = null) {
  if (!target) playFinishedMs = playElapsed();
  const focusDisconnected = document.fullscreenElement !== screen &&
    [byId('stop'), byId('retry-picture')].includes(document.activeElement);
  token++;
  clearTimeout(recoveryTimer);
  recoveryTarget = target;
  trial?.cancelFrame?.();
  trial?.finishAuthorization?.();
  video.cancelVideoFrameCallback(callback);
  cancelAnimationFrame(animation);
  stream?.getTracks().forEach(track => track.stop());
  stream = activeVideoDevice = activeVideoMode = undefined;
  video.srcObject = null;
  stopAudio();
  resetCadence();
  sourceWidth = sourceHeight = lastPaint = undefined;
  nextPictureSampleAt = colorBarSamples = 0;
  displaySamples = displayPeriod = 0;
  renderer?.clear();
  byId('start').disabled = !renderer;
  byId('stop').disabled = !target;
  setCaptureFailure(failure);
  showCaptureState(target ? 'recovering' : 'ready');
  videoState = target ? 'recovering' : failure ? 'unavailable' : 'idle';
  fullscreen.disabled = true;
  byId('mode').disabled = byId('video-device').disabled = false;
  status.textContent = message;
  reportPicture('');
  refreshSetup();
  updateSharpenStatus();
  byId('stats').textContent = '';
  byId('capture-status').textContent = '';
  updateProcessingControls();
  if (focusDisconnected) (byId('start').disabled ? status : byId('start')).focus();
  exitPreviewFullscreen();
  scheduleRecovery();
}

byId('start').onclick = () => {
  playStarted = performance.now();
  playFinishedMs = undefined;
  firstPictureMs = firstAudioSignalMs = null;
  prepareAudioMeter();
  connect(recoveryTarget ? makeRecovery(recoveryTarget.device, recoveryTarget.audioInput) : null);
};
byId('stop').onclick = () => disconnect();
byId('retry-picture').onclick = () => retryPicture(true);
byId('retry-automatic').onclick = () => {
  byId('mode').value = 'auto';
  savePreviewPreferences();
  byId('start').focus();
  byId('start').click();
};
const previewPreferencesKey = 'capture-preview-preferences-v1';
const previewPreferenceIds = ['scaling', 'frames', 'source-cadence', 'mode'];

function restorePreviewPreferences() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(previewPreferencesKey)); }
  catch { return; }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
  for (const id of previewPreferenceIds) {
    const select = byId(id);
    if (Array.from(select.options).some(option => option.value === saved[id])) select.value = saved[id];
  }
  const preset = Object.hasOwn(processingPresets, saved.preset) ? processingPresets[saved.preset] : null;
  processingPreset = preset && preset.picture === pictureMode.value && Number(preset.motion) === targetRate()
    ? saved.preset : saved.preset === 'custom' || !lowestDelaySelected() ? 'custom' : 'lowest-delay';
  if (typeof saved.muted === 'boolean') sound.checked = !saved.muted;
}

function savePreviewPreferences() {
  const values = Object.fromEntries(previewPreferenceIds.map(id => [id, byId(id).value]));
  try { localStorage.setItem(previewPreferencesKey, JSON.stringify({ ...values, preset: processingPreset, muted: !sound.checked })); }
  catch { /* Preview controls still work if storage is unavailable. */ }
}

byId('frames').onchange = byId('source-cadence').onchange = () => {
  processingPreset = 'custom';
  resetCadence();
  updateProcessingControls();
  savePreviewPreferences();
};
byId('mode').onchange = savePreviewPreferences;
pictureMode.onchange = () => {
  processingPreset = 'custom';
  resetPresetRecommendation();
  redrawPresentation();
  updateSharpenStatus();
  updateProcessingControls(targetRate() === 1);
  savePreviewPreferences();
};
for (const [key, preset] of Object.entries(processingPresets)) {
  byId(key).onclick = () => {
    processingPreset = key;
    pictureMode.value = preset.picture;
    byId('frames').value = preset.motion;
    if (key === 'best-picture') byId('source-cadence').value = 'auto';
    resetCadence();
    updateSharpenStatus();
    updateProcessingControls();
    savePreviewPreferences();
  };
}
for (const key of ['video-device', 'audio-device']) {
  byId(key).onchange = () => {
    localStorage.setItem(key, byId(key).value);
    syncSetupInput(byId(key));
    if (key === 'video-device' && recoveryTarget) disconnect('Capture input changed. Select Play to retry.');
    if (key === 'audio-device' && stream) {
      prepareAudioMeter();
      stopAudio();
      connectAudio(token);
    }
  };
}
function syncMuteControls() {
  mute.setAttribute('aria-pressed', String(!sound.checked));
  byId('setup-mute').setAttribute('aria-pressed', String(!sound.checked));
  byId('setup-mute').textContent = sound.checked ? 'Mute' : 'Unmute';
}

sound.onchange = () => {
  syncMuteControls();
  savePreviewPreferences();
  if (!sound.checked) {
    stopAudio(true);
  } else if (stream) {
    prepareAudioMeter();
    connectAudio(token);
  } else publishAudio('idle');
};
mute.onclick = () => sound.click();

settingsPanel.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !settingsPanel.open || event.defaultPrevented) return;
  settingsPanel.open = false;
  settingsPanel.querySelector('summary').focus();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) resetPresetRecommendation();
  else if (stream) {
    resetCadence();
    lastPaint = undefined;
    displaySamples = displayPeriod = 0;
    lastInputFrameAt = performance.now();
  }
});
async function recoverAudio() {
  if (!audioRecovery || !stream || audioStream || audioConnecting || !sound.checked) return;
  await connectAudio(token, audioRecovery);
}

function keepAudioRecovery(target) {
  if (!canRecover(target)) {
    audioRecovery = undefined;
    publishAudio('missing', 'The same audio input did not return. Choose it under Audio input or retry audio.');
    return;
  }
  audioRecovery = target;
  publishAudio('recovering');
  clearTimeout(audioRecoveryTimer);
  audioRecoveryTimer = setTimeout(recoverAudio, Math.min(1500, Math.max(1, target.deadline - performance.now())));
}

navigator.mediaDevices?.addEventListener('devicechange', () => {
  scheduleRecovery(250);
  recoverAudio();
  if (!setup.hidden) refreshSetupInputs();
});

const setup = byId('setup');
const setupPages = Array.from(setup.querySelectorAll('[data-setup-page]'));
const setupTitles = ['Connect your PS5', 'Get a picture', 'Hear game audio', 'Setup summary'];
const setupKey = 'capture-setup-v1';
let setupPage = 0;
let guideWaitingForPicture = false;
let setupReturnFocus;
const setupInput = { 'video-device': byId('setup-video'), 'audio-device': byId('setup-audio') };

function setupOwnsFocus() {
  return !setup.hidden && setup.contains(document.activeElement);
}

function syncSetupInput(select) {
  const mirror = setupInput[select.id];
  mirror.replaceChildren(...Array.from(select.options, option => new Option(option.text, option.value)));
  mirror.value = select.value;
  refreshSetup();
}

async function refreshSetupInputs() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (!stream && videoState !== 'connecting') fillInputs(byId('video-device'), devices, 'videoinput');
    if (!audioStream && !audioConnecting) fillInputs(byId('audio-device'), devices, 'audioinput');
  } catch {
    // Play and Retry audio can surface a permission or device failure.
  }
}

function refreshSetup() {
  const picture = pictureStatus.textContent;
  const input = activeVideoDevice?.label;
  const source = input ? (byId('video-device').value ? 'Selected ' : 'Automatic selected ') + input + '. ' : '';
  const message = source + (picture || (videoState === 'idle' ? 'Choose an input or leave it on Automatic.' : status.textContent));
  const setupStatus = byId('setup-video-status');
  if (setupStatus.textContent !== message) setupStatus.textContent = message;
  byId('setup-video').disabled = Boolean(stream) || videoState === 'connecting';
  const play = byId('setup-play');
  play.textContent = videoState === 'connecting' ? 'Cancel' : stream
    ? captureFailure === 'no-signal' ? 'Retry picture' : 'Restart preview' : byId('start').textContent;
  play.disabled = !stream && videoState !== 'connecting' && byId('start').disabled;
  byId('setup-retry-audio').disabled = !stream || !sound.checked;
  const next = byId('setup-next');
  next.disabled = setupPage === 1 && picture !== 'Picture frames received.';
  next.textContent = ['Next', 'Continue to audio', 'I can hear game audio', 'Finish setup'][setupPage];
}

function refreshSetupAudio() {
  byId('audio-level').hidden = audioState === 'idle' || (!setup.hidden && setupPage === 2);
}

function showSetupPage(page, focus) {
  setupPage = page;
  guideWaitingForPicture = false;
  localStorage.setItem(setupKey, String(page));
  setupPages.forEach((section, index) => { section.hidden = index !== page; });
  byId('setup-step').textContent = 'Setup tutorial · Step ' + (page + 1) + ' of ' + setupPages.length;
  byId('setup-title').textContent = setupTitles[page];
  byId('setup-back').hidden = page === 0;
  byId('setup-replay').hidden = page === 0;
  byId('setup-skip').hidden = page === setupPages.length - 1;
  byId('setup-play').hidden = page !== 1;
  byId('setup-retry-audio').hidden = byId('setup-mute').hidden = page !== 2;
  refreshSetup();
  refreshSetupAudio();
  if (focus) byId('setup-title').focus();
}

function openSetup() {
  if (setup.hidden) setupReturnFocus = settingsPanel.contains(document.activeElement)
    ? settingsPanel.querySelector('summary') : document.activeElement;
  settingsPanel.open = false;
  const saved = Number(localStorage.getItem(setupKey));
  setup.hidden = false;
  showSetupPage(Number.isInteger(saved) && saved >= 0 && saved < setupPages.length ? saved : 0, true);
  refreshSetupInputs();
}

function closeSetup(finished) {
  if (finished) localStorage.setItem(setupKey, 'done');
  guideWaitingForPicture = false;
  setup.hidden = true;
  refreshSetupAudio();
  if (setupReturnFocus instanceof HTMLElement && setupReturnFocus !== document.body &&
      setupReturnFocus.getClientRects().length) setupReturnFocus.focus();
  else (byId('start').disabled ? byId('stop').disabled ? status : byId('stop') : byId('start')).focus();
}

function supportReportSnapshot() {
  const picture = pictureStatus.textContent;
  const settings = stream?.getVideoTracks()[0]?.getSettings();
  const audioSettings = audioStream?.getAudioTracks()[0]?.getSettings();
  const { preset, sharpeningActive, smoothingActive } = processingState();
  const errors = {
    busy: 'adapter-busy', format: 'unsupported-mode', 'no-signal': 'no-picture',
    'missing-device': stream || videoState === 'recovering' ? 'disconnected' : 'no-adapter',
    permission: 'permission-denied', 'selection-required': 'selection-required', 'capture-error': 'other'
  };
  return {
    appVersion: globalThis.consoleCaptureAppVersion,
    videoMode: byId('video-device').value ? 'manual' : 'automatic',
    videoState: videoState === 'idle' && captureFailure ? 'failed' : videoState,
    pictureState: picture === noPicture ? 'missing' : picture === 'Picture frames received.' ? 'received'
      : videoState === 'connecting' || videoState === 'connected' ? 'pending' : 'idle',
    audioMode: byId('audio-device').value ? 'manual' : 'automatic',
    audioState,
    errorCategory: errors[captureFailure] || (audioState === 'missing' ? 'audio-unavailable' : 'none'),
    width: settings?.width,
    height: settings?.height,
    fps: settings?.frameRate,
    audioSampleRate: audioSettings?.sampleRate,
    audioSampleSize: audioSettings?.sampleSize,
    audioChannels: audioSettings?.channelCount,
    preset,
    activePicture: picture === 'Picture frames received.' ? pictureScalingState().activeMode : undefined,
    sharpening: sharpeningActive,
    smoothing: smoothingActive,
    elapsedMs: playElapsed(),
    ...captureTimings()
  };
}

function setupReport() {
  return globalThis.ConsoleOnPcSupportReport.format(supportReportSnapshot());
}

for (const [id, mirror] of Object.entries(setupInput)) {
  const select = byId(id);
  syncSetupInput(select);
  mirror.onchange = () => {
    select.value = mirror.value;
    select.onchange();
  };
}
restorePreviewPreferences();
showPresetRecommendation();
syncMuteControls();
updateSharpenStatus();
updateProcessingControls();
publishAudio(sound.checked ? 'idle' : 'muted');
byId('open-setup').onclick = openSetup;
globalThis.openCaptureSetup = openSetup;
byId('setup-next').onclick = () => {
  if (setupPage === setupPages.length - 1) closeSetup(true);
  else showSetupPage(setupPage + 1, true);
};
byId('setup-back').onclick = () => showSetupPage(setupPage - 1, true);
byId('setup-skip').onclick = () => showSetupPage(setupPage + 1, true);
byId('setup-replay').onclick = () => showSetupPage(0, true);
byId('setup-later').onclick = () => closeSetup(false);
byId('setup-play').onclick = () => {
  if (videoState === 'connecting') {
    disconnect();
    return;
  }
  if (captureFailure === 'no-signal' && stream) {
    retryPicture(false);
    return;
  }
  if (stream) disconnect();
  guideWaitingForPicture = true;
  byId('start').click();
};
byId('setup-mute').onclick = () => sound.click();
byId('setup-retry-audio').onclick = () => {
  prepareAudioMeter();
  stopAudio();
  connectAudio(token);
};
const reportDialog = byId('support-report-dialog');
const reportText = byId('support-report-text');
const reportStatus = byId('support-report-status');
const reportExport = globalThis.ConsoleOnPcSupportReport.createExport({
  readSnapshot: supportReportSnapshot,
  show: text => { reportText.value = text; },
  readText: () => reportText.value,
  copyText: text => navigator.clipboard.writeText(text)
});
let reportOpener;
function openSupportReport(event) {
  if (reportDialog.open) return;
  reportOpener = event.currentTarget;
  reportStatus.textContent = '';
  reportExport.close();
  reportExport.open();
  reportDialog.showModal();
}
byId('setup-support-report').onclick = openSupportReport;
byId('open-support-report').onclick = openSupportReport;
reportDialog.addEventListener('close', () => {
  if (reportDialog.open) return;
  reportExport.close();
  reportText.value = '';
  reportOpener?.focus();
});
byId('support-report-copy').onclick = async () => {
  try {
    reportStatus.textContent = await reportExport.copy() ? 'Support report copied.' : 'Enter report text first.';
  } catch {
    if (!reportDialog.open) return;
    reportText.focus();
    reportText.select();
    reportStatus.textContent = 'Press Ctrl+C to copy the selected report.';
  }
};

byId('support-report-save').onclick = async event => {
  const report = reportExport.exportText();
  if (!report) {
    reportStatus.textContent = 'Enter report text first.';
    return;
  }
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const saved = await savePreviewMedia(new Blob([report.text], { type: report.mimeType }), report.filename, 'report');
    reportStatus.textContent = !globalThis.chrome?.webview
      ? 'Text file sent to your browser downloads.' : saved ? 'Support report saved.' : 'Save cancelled.';
  } catch {
    reportStatus.textContent = 'Could not save the support report.';
  } finally {
    button.disabled = false;
  }
};
if (location.search === '' && !trial && localStorage.getItem(setupKey) === null) openSetup();
if (trial) {
  const bridge = window.chrome.webview;
  byId('trial').hidden = false;
  byId('troubleshooting').open = true;
  byId('trial-find-inputs').onclick = findTrialVideoInputs;
  byId('trial-buy').onclick = () => bridge.postMessage('trial-buy');
  byId('trial-key').onclick = () => bridge.postMessage('trial-key');
  bridge.addEventListener('message', ({ data }) => {
    if (data?.type !== 'trial-status') return;
    trial.status = data.status;
    if (data.status === 'active') {
      const deadline = performance.now() + data.remainingMilliseconds;
      trial.deadline = trial.deadline > 0 ? Math.min(trial.deadline, deadline) : deadline;
    }
    trial.finishAuthorization?.();
    updateTrial();
  });
  window.addEventListener('online', updateTrial);
  window.addEventListener('offline', updateTrial);
  setInterval(updateTrial, 100);
  updateTrial();
  bridge.postMessage('trial-ready');
}
function exitPreviewFullscreen() {
  if (document.fullscreenElement === screen) document.exitFullscreen().catch(() => {});
}

fullscreen.onclick = () => screen.requestFullscreen().catch(error => {
  if (!fullscreen.disabled) status.textContent = error.message;
});
screen.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement === screen) {
    // A disconnect can happen while the fullscreen request is still pending.
    if (fullscreen.disabled) exitPreviewFullscreen();
    return;
  }
  const start = byId('start');
  if (!fullscreen.disabled) fullscreen.focus();
  else if (!start.disabled) start.focus();
  else status.focus();
});
canvas.addEventListener('webglcontextlost', event => {
  event.preventDefault();
  renderer = undefined;
  disconnect('Graphics context lost. Reload the tool to reconnect.');
});

function selfTest() {
  if (!renderer) throw new Error(status.textContent);
  const w = 192, h = 112;
  function testFrame(offset) {
    const frame = document.createElement('canvas');
    frame.width = w;
    frame.height = h;
    const ctx = frame.getContext('2d');
    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#f0f0f0';
    ctx.fillRect(55 + offset, 24, 64, 64);
    ctx.fillStyle = '#808080';
    ctx.fillRect(62 + offset, 24, 4, 64);
    // A moderate-contrast pattern exercises adaptive sharpening below the
    // high-contrast edges where its output is clamped to suppress ringing.
    const tones = ['#353535', '#656565', '#8d8d8d', '#484848'];
    for (let x = 4; x < w - 4; x += 3) {
      ctx.fillStyle = tones[Math.floor(x / 3) % tones.length];
      ctx.fillRect(x, 4, 3, 16);
    }
    return frame;
  }
  canvas.width = 384;
  canvas.height = 224;
  renderer.upload(testFrame(0), w, h, true);
  renderer.upload(testFrame(12), w, h, true);
  const motionVectors = renderer.countMotion(-12, 0);
  function read() {
    const bytes = new Uint8Array(canvas.width * canvas.height * 4);
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    return bytes;
  }
  renderer.draw(.5, false);
  const interpolated = read();
  renderer.draw(1, false);
  const latest = read();
  renderer.draw(1, true);
  const sharpened = read();
  let motionPixels = 0, sharpPixels = 0;
  for (let i = 0; i < latest.length; i += 4) {
    if (Math.abs(interpolated[i] - latest[i]) > 20) motionPixels++;
    if (Math.abs(sharpened[i] - latest[i]) > 3) sharpPixels++;
  }
  const x = 61 * 2, y = 58 * 2;
  const midpointPixel = interpolated[(y * canvas.width + x) * 4];
  const finalPixel = latest[(y * canvas.width + x) * 4];
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  const error = gl.getError();
  const pass = error === gl.NO_ERROR && motionVectors > 0 && motionPixels > 100 && sharpPixels > 100 && midpointPixel > finalPixel + 20;
  return { pass, motionVectors, motionPixels, sharpPixels, midpointPixel, finalPixel, gpu, error };
}

function benchmark4k({ compareModes = false } = {}) {
  const check = selfTest();
  if (!check.pass) return check;
  const width = 1920, height = 1080;
  const sources = [0, 12].map(offset => {
    const frame = document.createElement('canvas');
    frame.width = width;
    frame.height = height;
    const ctx = frame.getContext('2d');
    ctx.fillStyle = '#203550';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#fb945e';
    for (let x = 120; x < width; x += 231) ctx.fillRect(x + offset, 180, 64, 720);
    return frame;
  });
  canvas.width = 3840;
  canvas.height = 2160;
  const pixel = new Uint8Array(4);
  function run(inputFrames, synthesize, mode = 'edge-sharpen') {
    const timings = [];
    for (let i = 0; i < inputFrames + 12; i++) {
      const start = performance.now();
      renderer.upload(sources[i % sources.length], width, height, synthesize);
      if (synthesize) renderer.draw(.5, mode);
      renderer.draw(1, mode);
      // Read back a pixel so timings include GPU completion, rather than just JavaScript command submission.
      gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      if (i >= 12) timings.push(performance.now() - start);
    }
    const mean = timings.reduce((sum, elapsed) => sum + elapsed, 0) / timings.length;
    timings.sort((a, b) => a - b);
    return { meanMs: mean, p95Ms: timings[Math.ceil(timings.length * .95) - 1], samples: timings.length };
  }
  const original = run(120, false);
  const interpolated = run(60, true);
  const modes = compareModes ? {
    'edge-sharpen': { original, interpolated },
    bilinear: { original: run(120, false, 'bilinear'), interpolated: run(60, true, 'bilinear') },
    'catmull-rom': { original: run(120, false, 'catmull-rom'), interpolated: run(60, true, 'catmull-rom'),
      active: renderer.scalingSelection()?.mode === 'catmull-rom' }
  } : undefined;
  const error = gl.getError();
  return { gpu: check.gpu, pass: error === gl.NO_ERROR && gl.drawingBufferWidth === 3840
    && gl.drawingBufferHeight === 2160 && pixel[0] > 0, width: gl.drawingBufferWidth,
    height: gl.drawingBufferHeight, original, interpolated, error, ...(modes ? { modes } : {}) };
}

if (location.search.includes('selftest')) {
  try { status.textContent = 'SELFTEST ' + JSON.stringify(selfTest()); }
  catch (error) { status.textContent = 'SELFTEST ERROR ' + error.message; }
}
