'use strict';

(() => {
  const bridge = globalThis.chrome?.webview;
  let saving = false;

  function requestNativeSave(link, kind) {
    const resultType = kind === 'replay' ? 'replay-save' : kind === 'report' ? 'support-report-save' : 'creator-save';
    return new Promise((resolve, reject) => {
      let timer;
      let accepted = false;
      function finish(error, saved) {
        clearTimeout(timer);
        bridge.removeEventListener('message', receive);
        if (error) reject(new Error(error));
        else resolve(saved);
      }
      function receive({ data }) {
        if (data?.uri !== link.href) return;
        if (!accepted && data.type === 'creator-save-intent') {
          if (data.status !== 'accepted') {
            finish('Windows could not open another save. Try again.');
            return;
          }
          accepted = true;
          clearTimeout(timer);
          timer = setTimeout(() => finish('Windows did not confirm the save.'), 180000);
          try { link.click(); }
          catch { finish('Could not start the local save.'); }
        } else if (accepted && data.type === resultType) {
          if (data.status === 'saved' || data.status === 'cancelled') finish(null, data.status === 'saved');
          else finish('Windows could not save the file.');
        }
      }
      bridge.addEventListener('message', receive);
      timer = setTimeout(() => finish('Windows did not accept the save request.'), 5000);
      try { bridge.postMessage({ type: 'creator-save-intent', kind, uri: link.href }); }
      catch { finish('Could not start the local save.'); }
    });
  }

  globalThis.savePreviewMedia = async (blob, filename, kind) => {
    if (saving) throw new Error('Finish the current Save dialog and try again.');
    const uri = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = uri;
    link.download = filename;
    link.hidden = true;
    document.body.append(link);
    saving = true;
    try {
      if (bridge) return await requestNativeSave(link, kind);
      link.click();
      return true;
    } finally {
      link.remove();
      if (bridge) URL.revokeObjectURL(uri);
      else setTimeout(() => URL.revokeObjectURL(uri), 5000);
      saving = false;
    }
  };
})();
