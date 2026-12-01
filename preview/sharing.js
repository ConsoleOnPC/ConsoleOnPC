'use strict';

function createSharingGuide({ selectOriginalMotion, pauseSetup, resumeButton, settingsButton }) {
  const dialog = document.createElement('dialog');
  dialog.id = 'sharing-guide';
  dialog.setAttribute('aria-labelledby', 'sharing-title');
  dialog.innerHTML = `
    <header>
      <p id="sharing-step-count">Step 1 of 3</p>
      <h2 id="sharing-title">Share with a friend</h2>
    </header>
    <form method="dialog" id="sharing-flow">
      <section data-sharing-step="preferences">
        <fieldset>
          <legend>Where do you want to hear the game?</legend>
          <label><input required type="radio" name="listen" value="windows"> PC headphones or speakers</label>
          <label><input type="radio" name="listen" value="aux"> Capture card or display headphone output</label>
          <label><input type="radio" name="listen" value="none"> I don't need to hear it locally</label>
        </fieldset>
        <fieldset>
          <legend>Should your friend hear your microphone too?</legend>
          <label><input required type="radio" name="voice" value="yes"> Yes, let us talk</label>
          <label><input type="radio" name="voice" value="no"> No, share game sound only</label>
        </fieldset>
      </section>
      <section data-sharing-step="route" hidden>
        <fieldset>
          <legend>Choose how Discord gets game sound</legend>
          <label><input type="radio" name="route" value="preview"> Share the ConsoleOnPC window with audio</label>
          <label><input type="radio" name="route" value="usb"> Send capture card USB audio straight to Discord</label>
        </fieldset>
        <p id="sharing-monitor"></p>
        <div id="sharing-preview-instructions">
          <ol>
            <li>In ConsoleOnPC, select Play and make sure the preview isn't muted.</li>
            <li>In Discord, join your private call, select Share Screen, choose the ConsoleOnPC window, and include app audio.</li>
            <li>In Discord Voice &amp; Video, use your usual microphone if you want to talk, or mute your Discord mic for game sound only. Leave the USB capture input out of Discord’s voice input on this route so game audio plays once.</li>
          </ol>
          <p>Prefer lower delay with your microphone? Try Motion → Original first. It avoids the extra video buffer from Smoother while Discord can still receive your mic and app audio.</p>
        </div>
        <div id="sharing-usb-instructions" hidden>
          <p class="sharing-warning"><strong>This replaces Discord's microphone input.</strong> A separate mic won't be heard on this route unless you combine it with the game into one input.</p>
          <ol>
            <li>Start the ConsoleOnPC preview. Share its window in Discord with app audio off so your friend only hears one copy of the game.</li>
            <li>In Discord Settings → Voice &amp; Video → Input Device, choose the capture card's USB audio. Stay unmuted in Discord so your friend can hear the capture input.</li>
            <li>If Discord clips game sound, check its input settings and noise suppression. Switch your input back to your usual mic after sharing.</li>
          </ol>
          <details>
            <summary>Can I keep my mic and direct game audio?</summary>
            <p>If you already use an audio mixer, combine the capture card and your mic into one Discord input. Leave Discord's own playback out of the mix to prevent echo. Check the combined signal with your friend. A mixer adds another device or software routing to set up.</p>
          </details>
        </div>
      </section>
      <section data-sharing-step="receiver" hidden>
        <h3 tabindex="-1">Check with your friend</h3>
        <p>Ask your friend to watch and listen during a quiet moment, while you speak, and while you make a visible move with a matching sound. A PS5 menu click makes a good cue.</p>
        <ul id="sharing-receiver-list"></ul>
        <p>If the sound happens before the picture on the direct USB route, compare the same cue with Motion → Original. Ask your friend to compare again.</p>
        <button type="button" id="sharing-use-original">Use Original motion</button>
        <p id="sharing-motion-result" role="status"></p>
        <p>Your friend confirms the result. ConsoleOnPC can show its local preview and audio activity during the call.</p>
      </section>
      <p id="sharing-preview-help" hidden>Use preview to make changes or run a sync check. Resume the guide from the preview controls or Settings.</p>
      <footer>
        <button type="button" id="sharing-back" hidden>Back</button>
        <button type="button" id="sharing-close">Close</button>
        <button type="button" id="sharing-use-preview" aria-describedby="sharing-preview-help" hidden>Use preview</button>
        <button type="submit" id="sharing-next">Next</button>
      </footer>
    </form>`;
  document.body.append(dialog);

  const get = id => dialog.querySelector('#' + id);
  const form = get('sharing-flow');
  const steps = [...form.querySelectorAll('[data-sharing-step]')];
  const back = get('sharing-back');
  const next = get('sharing-next');
  let step = 0;
  let returnFocus;
  let routeChosen = false;
  let paused = false;

  function setPaused(value) {
    paused = value;
    resumeButton.hidden = !value;
    settingsButton.textContent = value ? 'Resume sharing guide' : 'Share with a friend';
  }

  const selected = name => form.elements.namedItem(name).value;
  const monitor = {
    windows: 'Listen through Windows. Choose your headphones or speakers in Windows Sound and keep the preview unmuted.',
    aux: 'For local listening, use the capture card’s headphone or AUX OUT jack, if it has one, or the display’s audio output. AUX IN accepts audio from another source. Discord receives game audio through the selected sharing route.',
    none: 'You can turn down your local output. If Discord is sharing app audio, ask your friend before muting the preview, since preview mute may stop shared game sound.'
  };

  function updateRoute() {
    const raw = selected('route') === 'usb';
    get('sharing-preview-instructions').hidden = raw;
    get('sharing-usb-instructions').hidden = !raw;
    get('sharing-monitor').textContent = monitor[selected('listen')] || '';
  }

  function updateReceiver() {
    const direct = selected('route') === 'usb';
    const voice = selected('voice') === 'yes';
    const checks = [
      'Game sound is audible and each sound is heard once.',
      voice && direct
        ? 'With direct USB alone, the mic is silent. If you use a mixer, verify the mic and game separately, then together.'
        : voice ? 'Your voice comes through during game sound and when the game is quiet.'
          : 'Your microphone stays quiet during the game.',
      'The sound and the picture line up for several visible cues.'
    ];
    get('sharing-receiver-list').replaceChildren(...checks.map(check => {
      const item = document.createElement('li');
      item.textContent = check;
      return item;
    }));
    get('sharing-motion-result').textContent = '';
  }

  function focusStep() {
    (steps[step].querySelector('h3') || steps[step].querySelector(':checked')
      || steps[step].querySelector('input, button') || next).focus();
  }

  function show(index) {
    step = index;
    if (step === 1) updateRoute();
    if (step === 2) updateReceiver();
    steps.forEach((panel, index) => { panel.hidden = index !== step; });
    back.hidden = step === 0;
    get('sharing-use-preview').hidden = get('sharing-preview-help').hidden = step === 0;
    next.textContent = step === steps.length - 1 ? 'Done' : 'Next';
    get('sharing-step-count').textContent = `Step ${step + 1} of ${steps.length}`;
    if (dialog.open) focusStep();
  }

  form.addEventListener('click', event => {
    if (event.target.name === 'route') routeChosen = true;
  });
  form.addEventListener('change', event => {
    if (event.target.name !== 'route') return;
    routeChosen = true;
    updateRoute();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (step === steps.length - 1) {
      dialog.close();
      return;
    }
    if (step === 0 && !routeChosen)
      form.elements.namedItem('route').value = selected('voice') === 'yes' ? 'preview' : 'usb';
    show(step + 1);
  });
  back.addEventListener('click', () => show(step - 1));
  get('sharing-close').addEventListener('click', () => dialog.close());
  get('sharing-use-preview').addEventListener('click', () => {
    pauseSetup();
    setPaused(true);
    dialog.close();
  });
  get('sharing-use-original').addEventListener('click', () => {
    selectOriginalMotion();
    get('sharing-motion-result').textContent = 'Motion is now Original. Choose Use preview to repeat the same cue for your friend.';
  });
  const focusPreview = () => {
    document.querySelector('#start:not([hidden]):enabled, #stop:not([hidden]):enabled, #mute').focus();
  };
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    if (!paused && returnFocus instanceof HTMLElement && returnFocus.getClientRects().length) returnFocus.focus();
    else focusPreview();
  });

  return () => {
    if (dialog.open) return;
    const settings = settingsButton.closest('details');
    if (!paused) {
      returnFocus = settings.contains(document.activeElement) ? settings.querySelector('summary') : document.activeElement;
      form.reset();
      routeChosen = false;
      show(0);
    }
    settings.open = false;
    setPaused(false);
    dialog.showModal();
    focusStep();
  };
}

if (typeof window !== 'undefined') {
  const resumeButton = document.getElementById('resume-sharing');
  const settingsButton = document.getElementById('open-sharing');
  window.openConsoleOnPcSharing = createSharingGuide({
    resumeButton,
    settingsButton,
    pauseSetup: () => {
      if (!document.getElementById('setup').hidden) closeSetup(false);
    },
    selectOriginalMotion: () => {
      const motion = document.getElementById('frames');
      motion.value = '1';
      motion.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  resumeButton.addEventListener('click', window.openConsoleOnPcSharing);
  settingsButton.addEventListener('click', window.openConsoleOnPcSharing);
  document.getElementById('setup-share')?.addEventListener('click', window.openConsoleOnPcSharing);
}
