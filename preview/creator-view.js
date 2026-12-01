'use strict';

window.createCreatorView = function createCreatorView({ video, save, onState }) {
  const fallback = 'Clean picture window is unavailable. Use Fullscreen, then your existing sharing path.';
  let track = null;
  let revision = 0;
  let screenshotBusy = false;
  let screenshotStatus = '';
  let pictureBusy = false;
  let pictureStatus = '';

  function liveSource() {
    return track?.kind === 'video' && track.readyState === 'live' && !track.muted &&
      video.srcObject?.getVideoTracks?.().includes(track) && !video.paused && !video.ended &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0;
  }

  function pictureActive() {
    return document.pictureInPictureElement === video;
  }

  function supportsPictureWindow() {
    return document.pictureInPictureEnabled === true && typeof video.requestPictureInPicture === 'function' &&
      typeof document.exitPictureInPicture === 'function' && !video.disablePictureInPicture;
  }

  function publish() {
    const live = liveSource();
    const active = pictureActive();
    onState({
      screenshotAvailable: live,
      screenshotBusy,
      screenshotStatus: screenshotStatus || (live
        ? 'Save a PNG of the original capture at input resolution.'
        : 'Play a supported capture source to save a screenshot.'),
      pictureAvailable: active || (live && supportsPictureWindow()),
      pictureBusy,
      pictureActive: active,
      pictureStatus: pictureStatus || (!supportsPictureWindow() ? fallback
        : active ? 'Clean picture window open · original capture.'
        : live ? 'Open the original capture in a separate picture window.'
        : 'Play a supported capture source to open the clean picture window.')
    });
  }

  async function closePictureWindow() {
    if (pictureActive()) await document.exitPictureInPicture();
  }

  function invalidateSource() {
    const source = ++revision;
    screenshotStatus = '';
    pictureStatus = '';
    closePictureWindow().catch(() => {
      if (source !== revision || !pictureActive()) return;
      pictureStatus = 'Could not close the picture window. Use its Close button.';
      publish();
    });
    publish();
  }

  function onSourceLost() {
    updateSource({});
  }

  function updateSource({ videoTrack } = {}) {
    const next = videoTrack?.kind === 'video' && videoTrack.readyState === 'live' && !videoTrack.muted
      ? videoTrack : null;
    if (next === track) {
      publish();
      return;
    }
    track?.removeEventListener('ended', onSourceLost);
    track?.removeEventListener('mute', onSourceLost);
    track = next;
    track?.addEventListener('ended', onSourceLost);
    track?.addEventListener('mute', onSourceLost);
    invalidateSource();
  }

  async function screenshot() {
    if (screenshotBusy || !liveSource()) return false;
    const source = revision;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    screenshotBusy = true;
    screenshotStatus = 'Preparing screenshot…';
    publish();
    let timer;
    try {
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Canvas unavailable');
      context.drawImage(video, 0, 0);
      const blob = await Promise.race([
        new Promise(resolve => canvas.toBlob(resolve, 'image/png')),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 4000); })
      ]);
      clearTimeout(timer);
      if (source !== revision || !liveSource()) return false;
      if (blob?.type !== 'image/png' || !blob.size || blob.size > 40 * 1024 * 1024) {
        throw new Error('PNG encoding failed');
      }
      screenshotStatus = 'Waiting for screenshot save…';
      publish();
      const saved = await save(blob, 'ConsoleOnPC-Screenshot.png');
      if (source === revision) screenshotStatus = saved ? 'Screenshot saved.' : 'Screenshot save cancelled.';
      return Boolean(saved);
    } catch {
      if (source === revision) screenshotStatus = 'Could not save the screenshot. Try again.';
      return false;
    } finally {
      clearTimeout(timer);
      canvas.width = 0;
      screenshotBusy = false;
      publish();
    }
  }

  async function togglePictureInPicture() {
    if (pictureBusy) return false;
    const active = pictureActive();
    if (!active && (!liveSource() || !supportsPictureWindow())) {
      publish();
      return false;
    }
    const source = revision;
    pictureBusy = true;
    pictureStatus = '';
    publish();
    try {
      if (active) await closePictureWindow();
      else {
        await video.requestPictureInPicture();
        if (source !== revision || !liveSource()) {
          await closePictureWindow();
          return false;
        }
      }
      return active ? !pictureActive() : pictureActive();
    } catch {
      if (source === revision) {
        pictureStatus = active ? 'Could not close the picture window. Use its Close button.' : fallback;
      }
      return false;
    } finally {
      pictureBusy = false;
      publish();
    }
  }

  video.addEventListener('enterpictureinpicture', publish);
  video.addEventListener('playing', publish);
  video.addEventListener('pause', invalidateSource);
  video.addEventListener('leavepictureinpicture', () => {
    pictureStatus = '';
    publish();
  });

  function reset() {
    if (track) updateSource({});
    else invalidateSource();
  }

  publish();
  return { updateSource, screenshot, togglePictureInPicture, reset };
};
