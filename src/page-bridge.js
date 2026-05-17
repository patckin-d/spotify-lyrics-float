// Runs in MAIN world at document_start — wraps fetch before Spotify's code loads.
// Sends captured token via both postMessage and CustomEvent (belt-and-suspenders).
(function () {
  var _fetch = window.fetch.bind(window);
  var lastSent = '';

  function emit(token) {
    if (token === lastSent) return;
    lastSent = token;
    // postMessage (MAIN → ISOLATED)
    window.postMessage({ __slp: 'tk', v: token }, '*');
    // CustomEvent on document as fallback
    document.dispatchEvent(new CustomEvent('__slp_token', { detail: token }));
  }

  window.fetch = function (url, opts) {
    try {
      var h = opts && opts.headers;
      var auth =
        h &&
        (h['Authorization'] ||
          h['authorization'] ||
          (typeof h.get === 'function' ? h.get('Authorization') : null));
      if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
        emit(auth.slice(7));
      }
    } catch (_) {}
    return _fetch(url, opts);
  };
})();
