// Injected by the native shell (SameOriginHttpPatch) at page start and page
// load — the Android half of the mobile shell's same-origin contract.
//
// The interceptor (SameOriginForwarder) carries the body-less surface (GETs,
// the SSE subscription): the Android WebView exposes no request body to an
// interceptor, so the body-ful methods — message sends, wake, pairing — are
// re-dispatched here, in the page, through the CadetNativeHttp plugin (native
// HttpURLConnection + the shared CookieManager jar) and rehydrated into a
// real Response. GETs and HEADs fall through to the network stack, where the
// interceptor picks them up.
//
// The assistant bundle lives in a same-origin iframe (the interceptor serves
// /web on this origin), so the patch reaches into each same-origin frame as
// it loads and installs the same arm there — the bridge only exists in the
// main frame, but the patched closures keep calling it from here. Foreign
// origins are never patched: the gate compares against the local origin the
// shell injected, not the page's own origin, so a self-hosted app loading
// remotely is untouched.
(function () {
  'use strict';
  if (window.__cadetSameOriginHttp) return;
  try {
    Object.defineProperty(window, '__cadetSameOriginHttp', { value: true });
  } catch (error) {
    return;
  }
  var localOrigin = window.__cadetSameOriginLocalOrigin;
  if (!localOrigin) return;
  var plugins = window.Capacitor && window.Capacitor.Plugins;
  var nativeHttp = plugins && plugins.CadetNativeHttp;
  if (!nativeHttp) return;

  var BODYFUL = { POST: true, PUT: true, PATCH: true, DELETE: true };

  function isBodyFul(method) {
    return !!BODYFUL[(method || 'GET').toUpperCase()];
  }

  function recordHeaders(headers) {
    var record = {};
    if (!headers) return record;
    if (Array.isArray(headers)) {
      headers.forEach(function (pair) {
        record[pair[0]] = pair[1];
      });
    } else if (typeof headers.forEach === 'function') {
      // Headers, Map, URLSearchParams — the callback shape is (value, key).
      headers.forEach(function (value, key) {
        record[key] = value;
      });
    } else {
      for (var key in headers) record[key] = headers[key];
    }
    return record;
  }

  function bytesToBase64(bytes) {
    var binary = '';
    var chunk = 0x8000;
    for (var i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(raw) {
    if (!raw) return new Uint8Array(0);
    var binary = atob(raw);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function bodyPayload(body) {
    if (body == null) return Promise.resolve('');
    if (typeof body === 'string') {
      return Promise.resolve(bytesToBase64(new TextEncoder().encode(body)));
    }
    // Blob, FormData, URLSearchParams, ArrayBuffer — flatten through the
    // Response constructor (it accepts every BodyInit) and ship the bytes.
    return new Response(body)
      .arrayBuffer()
      .then(function (buffer) {
        return bytesToBase64(new Uint8Array(buffer));
      });
  }

  function nativeSend(win, method, url, headers, body) {
    return bodyPayload(body)
      .then(function (payload) {
        return nativeHttp.execute({
          method: method,
          url: url,
          headers: headers,
          body: payload,
          bodyB64: true,
        });
      })
      .then(function (result) {
        var headersRecord = result.headers || {};
        var out = {};
        for (var key in headersRecord) out[key] = headersRecord[key];
        return new win.Response(base64ToBytes(result.bodyB64), {
          status: result.status,
          headers: out,
        });
      });
  }

  function patch(win) {
    if (!win || !win.location || !win.document) return;
    if (win.fetch && win.fetch.__cadetOriginal) return;
    var original = win.fetch;
    if (typeof original !== 'function') return;
    var patched = function (input, init) {
      try {
        var method = (init && init.method) || (input && input.method) || 'GET';
        if (isBodyFul(method)) {
          var url = typeof input === 'string' ? input : (input && input.url) || String(input);
          var abs = new URL(url, win.location.href);
          if (abs.origin === localOrigin && abs.pathname.indexOf('/v1') === 0) {
            // The body may ride the init or a Request object passed as input.
            var body = (init && init.body) || (input && input.body) || null;
            return nativeSend(win, method.toUpperCase(), abs.href, recordHeaders(init && init.headers), body);
          }
        }
      } catch (error) {
        // Malformed inputs fall through to the real fetch and fail there.
      }
      return original.apply(win, arguments);
    };
    patched.__cadetOriginal = original;
    win.fetch = patched;
  }

  function patchFrames() {
    var frames = window.frames;
    for (var i = 0; i < frames.length; i++) {
      try {
        if (frames[i].location.origin === window.location.origin) patch(frames[i]);
      } catch (error) {
        // A cross-origin frame is none of this patch's business.
      }
    }
  }

  function watchFrames() {
    var elements = document.querySelectorAll('iframe');
    Array.prototype.forEach.call(elements, function (element) {
      if (element.__cadetPatchWatched) return;
      element.__cadetPatchWatched = true;
      element.addEventListener('load', function () {
        try {
          patch(element.contentWindow);
        } catch (error) {
          // Same-origin only; a foreign frame's window stays closed.
        }
      });
    });
  }

  patch(window);
  document.addEventListener('DOMContentLoaded', function () {
    patchFrames();
    watchFrames();
  });
  window.addEventListener('load', function () {
    patchFrames();
    watchFrames();
  });
  if (window.MutationObserver) {
    new MutationObserver(function () {
      patchFrames();
      watchFrames();
    }).observe(document.documentElement || document, { childList: true, subtree: true });
  }
  patchFrames();
  watchFrames();
})();
