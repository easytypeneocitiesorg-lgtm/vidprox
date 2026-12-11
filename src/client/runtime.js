'use strict';

/**
 * Browser runtime injected into every proxied HTML document.
 *
 * It rewrites URLs that are produced at runtime by JavaScript (which the server
 * cannot see) so that dynamically loaded scripts, images, XHR/fetch calls and
 * DOM updates keep going through the proxy instead of reaching the origin
 * directly. It also exposes `window.__proxyUrl()` for page scripts that want to
 * build proxied URLs explicitly.
 *
 * This is a best-effort shim: code that hard-codes origin URLs inside strings
 * and hands them to APIs that are not patched here (WebSocket, EventSource,
 * import(), service workers, `location` assignment) can still escape the proxy.
 */

(function proxyRuntime() {
  var PROXY = window.__PX_PROXY__ || '/proxy?url=';
  var BASE = window.__PX_BASE__ || document.baseURI || location.href;
  var PASSTHROUGH = /^(#|data:|blob:|javascript:|mailto:|tel:|sms:|about:|magnet:|file:|filesystem:|intent:|whatsapp:|chrome:|edge:|view-source:)/i;

  function toProxy(value) {
    if (typeof value !== 'string') return value;
    var trimmed = value.trim();
    if (!trimmed) return value;
    if (PASSTHROUGH.test(trimmed)) return value;
    if (trimmed.indexOf(PROXY) === 0) return value;

    var absolute;
    try {
      absolute = new URL(trimmed, BASE);
    } catch (error) {
      return value;
    }

    if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') return value;
    return PROXY + encodeURIComponent(absolute.href);
  }

  window.__proxyUrl = toProxy;
  window.__PX__ = { base: BASE, proxy: PROXY, toProxy: toProxy };

  function rewriteSrcset(value) {
    if (typeof value !== 'string' || value.indexOf('data:') !== -1) return value;
    return value
      .split(',')
      .map(function (candidate) {
        var trimmed = candidate.trim();
        if (!trimmed) return candidate;
        var match = /^(\S+)([\s\S]*)$/.exec(trimmed);
        if (!match) return candidate;
        var url = toProxy(match[1]);
        if (url === match[1]) return candidate;
        return ' ' + url + match[2];
      })
      .join(',');
  }

  // --- fetch ---------------------------------------------------------------
  var nativeFetch = window.fetch;
  if (typeof nativeFetch === 'function') {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string') {
          input = toProxy(input);
        } else if (input instanceof URL) {
          input = toProxy(input.href);
        } else if (input && typeof input === 'object' && input.url) {
          var rewritten = toProxy(input.url);
          if (rewritten !== input.url) input = new Request(rewritten, input);
        }
      } catch (error) {
        /* fall through with the original input */
      }
      return nativeFetch.call(this, input, init);
    };
  }

  // --- XMLHttpRequest ------------------------------------------------------
  if (window.XMLHttpRequest && XMLHttpRequest.prototype && XMLHttpRequest.prototype.open) {
    var nativeOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        if (arguments.length > 1) arguments[1] = toProxy(url);
      } catch (error) {
        /* ignore */
      }
      return nativeOpen.apply(this, arguments);
    };
  }

  // --- element URL properties ---------------------------------------------
  var PROPERTY_TARGETS = [
    [window.HTMLImageElement, 'src'],
    [window.HTMLImageElement, 'srcset'],
    [window.HTMLScriptElement, 'src'],
    [window.HTMLIFrameElement, 'src'],
    [window.HTMLMediaElement, 'src'],
    [window.HTMLSourceElement, 'src'],
    [window.HTMLSourceElement, 'srcset'],
    [window.HTMLTrackElement, 'src'],
    [window.HTMLEmbedElement, 'src'],
    [window.HTMLObjectElement, 'data'],
    [window.HTMLVideoElement, 'poster'],
    [window.HTMLLinkElement, 'href'],
    [window.HTMLAnchorElement, 'href'],
    [window.HTMLAreaElement, 'href'],
    [window.HTMLFormElement, 'action'],
    [window.HTMLInputElement, 'src']
  ];

  PROPERTY_TARGETS.forEach(function (pair) {
    var ctor = pair[0];
    var prop = pair[1];
    if (!ctor || !ctor.prototype) return;

    var descriptor = Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    if (!descriptor || !descriptor.set || !descriptor.configurable) return;

    Object.defineProperty(ctor.prototype, prop, {
      configurable: true,
      enumerable: descriptor.enumerable,
      get: descriptor.get,
      set: function (value) {
        var next = value;
        try {
          next = prop === 'srcset' ? rewriteSrcset(value) : toProxy(value);
        } catch (error) {
          next = value;
        }
        return descriptor.set.call(this, next);
      }
    });
  });

  // --- setAttribute --------------------------------------------------------
  var URL_ATTRS = { src: 1, href: 1, action: 1, formaction: 1, poster: 1, data: 1, background: 1, cite: 1 };
  var SRCSET_ATTRS = { srcset: 1, imagesrcset: 1 };
  var nativeSetAttribute = Element.prototype.setAttribute;

  Element.prototype.setAttribute = function (name, value) {
    try {
      var lower = String(name).toLowerCase();
      if (URL_ATTRS[lower]) {
        if (lower === 'data' && this.tagName !== 'OBJECT') {
          return nativeSetAttribute.call(this, name, value);
        }
        return nativeSetAttribute.call(this, name, toProxy(value));
      }
      if (SRCSET_ATTRS[lower]) {
        return nativeSetAttribute.call(this, name, rewriteSrcset(value));
      }
      if (lower === 'style' && typeof value === 'string' && value.indexOf('url(') !== -1) {
        return nativeSetAttribute.call(this, name, rewriteStyleAttribute(value));
      }
    } catch (error) {
      /* fall through */
    }
    return nativeSetAttribute.call(this, name, value);
  };

  function rewriteStyleAttribute(css) {
    return css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi, function (match, dq, sq, bare) {
      var value = dq !== undefined ? dq : sq !== undefined ? sq : bare;
      var next = toProxy(value);
      if (next === value) return match;
      return 'url("' + next.replace(/"/g, '%22') + '")';
    });
  }

  // --- dynamically inserted markup (innerHTML, insertAdjacentHTML, ...) ----
  function fixElement(element) {
    if (!element || element.nodeType !== 1) return;
    var tag = element.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE') return;

    var attrs = element.attributes;
    if (attrs) {
      for (var i = 0; i < attrs.length; i++) {
        var attr = attrs[i];
        var name = attr.name.toLowerCase();
        var value = attr.value;
        var next = value;

        if (URL_ATTRS[name] && !(name === 'data' && tag !== 'OBJECT')) {
          next = toProxy(value);
        } else if (SRCSET_ATTRS[name]) {
          next = rewriteSrcset(value);
        } else if (name === 'style' && value.indexOf('url(') !== -1) {
          next = rewriteStyleAttribute(value);
        }

        if (next !== value) {
          try {
            nativeSetAttribute.call(element, attr.name, next);
          } catch (error) {
            /* ignore */
          }
        }
      }
    }

    if (element.children && element.children.length) {
      for (var j = 0; j < element.children.length; j++) fixElement(element.children[j]);
    }
  }

  if (window.MutationObserver && document.documentElement) {
    var observer = new MutationObserver(function (mutations) {
      for (var i = 0; i < mutations.length; i++) {
        var mutation = mutations[i];
        if (mutation.type === 'childList') {
          for (var j = 0; j < mutation.addedNodes.length; j++) {
            fixElement(mutation.addedNodes[j]);
          }
        } else if (mutation.type === 'attributes' && mutation.target) {
          fixElement(mutation.target);
        }
      }
    });

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'href', 'action', 'poster', 'data', 'srcset', 'background', 'cite', 'style']
    });
  }
})();
