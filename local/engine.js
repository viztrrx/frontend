// The local engine: Saints Search for the downloaded Saints Service file.
//
// The downloaded file (work-service's web/offline.js) is opened from disk, at
// file://, where Chrome refuses to register a service worker, so Scramjet's
// service-worker design can't run there. This engine does the same job from
// the file's own window instead, with nothing served from a web origin:
//
//   network   libcurl.js (curl compiled to WebAssembly, bundled in the file)
//             speaks TLS itself and tunnels every connection through the Wisp
//             server (scramjet-backend). The Wisp server only sees encrypted
//             bytes; the computer running the file does all the work.
//   pages     each page is fetched here, rewritten (scripts and stylesheets
//             inlined, images and media handed to the page script, CSP and
//             <base> taken out) and shown in a sandboxed srcdoc frame with
//             local/frame.js as its first script.
//   requests  the page's fetch/XHR/WebSocket, links, forms, cookies and
//             storage come back here through local/frame.js (postMessage).
//
// What can't work without a service worker: addresses the page's own scripts
// read from location (it is about:srcdoc), module imports (they load straight
// from the site, if the network allows it), web workers and service workers.
// Heavy apps (YouTube's own site, Spotify, Discord, Google sign-in) mostly
// don't run; server-rendered sites do. YouTube goes through Invidious
// (youtube.js), which is server-rendered.
//
// scripts/build-local.mjs wraps this function and calls it with the frame
// script's source, libcurl.js's bundled source and the defaults from
// public/config.js; the result is dist/local/saints-local.js, which defines
// window.SaintsLocalProxy.
function saintsLocalEngine(FRAME_SHIM, LIBCURL_SOURCE, DEFAULTS) {
  "use strict";
  const scope = typeof window !== "undefined" ? window : globalThis;
  const WISP_KEY = "saints-local-wisp";
  const COOKIE_KEY = "saints-local-cookies";
  const STORAGE_PREFIX = "saints-local-ls:";
  const SEARCH = "https://html.duckduckgo.com/html/?q=";
  const DOC_TIMEOUT_MS = 30000;
  const DOC_MAX = 64 * 1024 * 1024;
  const RES_MAX = 64 * 1024 * 1024;
  const CACHE_MAX = 192 * 1024 * 1024;
  const MAX_PARALLEL = 10;
  const WRAPPER = "<!DOCTYPE html><html><head><meta charset='utf-8'><meta http-equiv='Content-Security-Policy' content='frame-src blob: data:'>" +
    "<style>html,body{margin:0;height:100%;overflow:hidden;background:#0b0c0f}iframe{display:block;width:100%;height:100%;border:0}</style></head><body data-lx-wrapper='1'></body></html>";
  const SANDBOX = "allow-scripts allow-forms allow-modals allow-pointer-lock allow-orientation-lock allow-presentation";

  const store = {
    get(key) { try { return scope.localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { scope.localStorage.setItem(key, value); } catch {} },
    remove(key) { try { scope.localStorage.removeItem(key); } catch {} },
  };

  // ---- Settings -----------------------------------------------------------------
  function cleanWisp(value) {
    const v = String(value || "").trim();
    if (!v) return "";
    try {
      const u = new URL(v);
      return u.protocol === "wss:" || u.protocol === "ws:" ? u.href : "";
    } catch { return ""; }
  }
  function wispUrl() { return cleanWisp(store.get(WISP_KEY)) || DEFAULTS.wispUrl; }

  // ---- libcurl.js (loaded the first time the proxy starts) ------------------
  let curl = null;
  let curlReady = null;
  function ready() {
    curlReady ??= (async () => {
      if (!LIBCURL_SOURCE) throw new Error("This file was built without the proxy's network library.");
      // libcurl.js declares "const libcurl" at its top level.
      const lib = new Function(LIBCURL_SOURCE + "\n;return libcurl;")();
      lib.stderr = () => {};
      lib.stdout = () => {};
      await lib.load_wasm();
      lib.set_websocket(wispUrl());
      curl = lib;
      return lib;
    })().catch((e) => { curlReady = null; throw e; });
    return curlReady;
  }
  function setWisp(value) {
    const v = cleanWisp(value);
    if (value && !v) throw new Error("The Wisp server must be a wss:// address.");
    if (v) store.set(WISP_KEY, v); else store.remove(WISP_KEY);
    if (curl) curl.set_websocket(wispUrl());
    return wispUrl();
  }

  // ---- Cookies ------------------------------------------------------------------
  // One jar for every site, kept in the file's storage so sign-ins last.
  class CookieJar {
    constructor(saved) {
      this.items = [];
      try { const list = JSON.parse(saved || "[]"); if (Array.isArray(list)) this.items = list.filter((c) => c && c.name !== undefined); } catch {}
      this.onChange = null;
      this.purge();
    }
    purge() { const now = Date.now(); this.items = this.items.filter((c) => !c.expires || c.expires > now); }
    static domainMatch(host, domain) { return host === domain || host.endsWith("." + domain); }
    static defaultPath(u) {
      const p = u.pathname;
      if (!p.startsWith("/") || p.lastIndexOf("/") === 0) return "/";
      return p.slice(0, p.lastIndexOf("/"));
    }
    static pathMatch(reqPath, cookiePath) {
      if (reqPath === cookiePath) return true;
      if (!reqPath.startsWith(cookiePath)) return false;
      return cookiePath.endsWith("/") || reqPath[cookiePath.length] === "/";
    }
    // header: one Set-Cookie value (or what a script assigned to document.cookie).
    set(header, address, fromScript = false) {
      let u;
      try { u = new URL(address); } catch { return; }
      const parts = String(header).split(";");
      const first = parts.shift();
      const eq = first.indexOf("=");
      const name = (eq < 0 ? "" : first.slice(0, eq)).trim();
      const value = (eq < 0 ? first : first.slice(eq + 1)).trim();
      if (!name && !value) return;
      const host = u.hostname.toLowerCase();
      const c = { name, value, domain: host, hostOnly: true, path: CookieJar.defaultPath(u), expires: 0, secure: false, httpOnly: false, sameSite: "" };
      let maxAge = null;
      for (const raw of parts) {
        const i = raw.indexOf("=");
        const key = (i < 0 ? raw : raw.slice(0, i)).trim().toLowerCase();
        const val = (i < 0 ? "" : raw.slice(i + 1)).trim();
        if (key === "domain" && val) {
          const d = val.replace(/^\./, "").toLowerCase();
          if (!d.includes(".") || !CookieJar.domainMatch(host, d)) return;
          c.domain = d;
          c.hostOnly = false;
        } else if (key === "path") c.path = val.startsWith("/") ? val : CookieJar.defaultPath(u);
        else if (key === "expires") { const t = Date.parse(val); if (!Number.isNaN(t)) c.expires = t || 1; }
        else if (key === "max-age") { const n = parseInt(val, 10); if (!Number.isNaN(n)) maxAge = n; }
        else if (key === "secure") c.secure = true;
        else if (key === "httponly") c.httpOnly = true;
        else if (key === "samesite") c.sameSite = val.toLowerCase();
      }
      if (maxAge !== null) c.expires = maxAge <= 0 ? 1 : Date.now() + maxAge * 1000;
      if (fromScript && c.httpOnly) return;
      if (c.secure && u.protocol !== "https:" && u.protocol !== "wss:") return;
      const same = (o) => o.name === c.name && o.domain === c.domain && o.path === c.path;
      const old = this.items.find(same);
      if (old && old.httpOnly && fromScript) return;
      this.items = this.items.filter((o) => !same(o));
      if (!c.expires || c.expires > Date.now()) this.items.push(c);
      if (this.items.length > 3000) this.items.splice(0, this.items.length - 3000);
      if (this.onChange) this.onChange();
    }
    // The Cookie header for address (forScript: what document.cookie shows).
    get(address, forScript = false) {
      let u;
      try { u = new URL(address); } catch { return ""; }
      const host = u.hostname.toLowerCase();
      const secure = u.protocol === "https:" || u.protocol === "wss:";
      const now = Date.now();
      return this.items
        .filter((c) => (c.hostOnly ? host === c.domain : CookieJar.domainMatch(host, c.domain))
          && CookieJar.pathMatch(u.pathname || "/", c.path)
          && (!c.secure || secure) && (!c.expires || c.expires > now) && (!forScript || !c.httpOnly))
        .sort((a, b) => b.path.length - a.path.length)
        .map((c) => (c.name ? c.name + "=" : "") + c.value)
        .join("; ");
    }
    clear() { this.items = []; if (this.onChange) this.onChange(); }
    toJSON() { this.purge(); return this.items; }
  }
  const jar = new CookieJar(store.get(COOKIE_KEY));
  let jarTimer = 0;
  jar.onChange = () => {
    clearTimeout(jarTimer);
    jarTimer = setTimeout(() => store.set(COOKIE_KEY, JSON.stringify(jar)), 400);
  };

  // ---- Addresses and searches -----------------------------------------------------
  const HTTP = /^https?:/i;
  function queryToUrl(query) {
    const q = String(query || "").trim();
    if (!q) return "";
    if (/^https?:\/\//i.test(q)) { try { return new URL(q).href; } catch { /* search it */ } }
    if (!/\s/.test(q) && /^[^\s/:?#]+\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(q)) {
      try { return new URL("https://" + q).href; } catch { /* search it */ }
    }
    return SEARCH + encodeURIComponent(q);
  }
  // YouTube through the Invidious instance chosen in Saints Search (youtube.js).
  function mapUrl(url) {
    try { return scope.saintsYouTube ? scope.saintsYouTube.mapYouTubeUrl(url) : url; } catch { return url; }
  }
  function blockedReason(url) {
    try { return scope.saintsBlock ? scope.saintsBlock.check(url) : null; } catch { return null; }
  }

  // ---- Fetching through Wisp ----------------------------------------------------------
  let active = 0;
  const waiting = [];
  async function slot(fn) {
    if (active >= MAX_PARALLEL) await new Promise((resolve) => waiting.push(resolve));
    active += 1;
    try { return await fn(); } finally {
      active -= 1;
      const next = waiting.shift();
      if (next) next();
    }
  }
  async function readBody(response, max) {
    if (!response.body) return new ArrayBuffer(0);
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        try { await reader.cancel(); } catch {}
        throw new Error("The file is too big to open here (over " + Math.round(max / 1048576) + " MB).");
      }
      chunks.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.byteLength; }
    return out.buffer;
  }
  // Headers the page may not choose (or that would confuse the upstream).
  const DROP_REQUEST = /^(host|connection|content-length|cookie|cookie2|origin|referer|user-agent|accept-encoding|te|upgrade|keep-alive|proxy-.*|sec-.*|transfer-encoding)$/i;
  const DROP_RESPONSE = /^(set-cookie|set-cookie2|content-encoding|content-length|transfer-encoding|content-security-policy.*|x-frame-options|strict-transport-security|alt-svc|report-to|nel|cross-origin-.*)$/i;
  const DEST = { document: "document", fetch: "empty", xhr: "empty", script: "script", css: "style", media: "image", frame: "iframe", font: "font" };

  // One request, following redirects here (so each hop's cookies are kept).
  // Returns { status, statusText, headers: [[k, v]], body: ArrayBuffer, url, redirected }.
  async function request(address, opts = {}) {
    const lib = await ready();
    let url = address;
    let method = (opts.method || "GET").toUpperCase();
    let body = opts.body || null;
    let headers = opts.headers || [];
    const kind = opts.kind || "fetch";
    const referrer = opts.referrer && HTTP.test(opts.referrer) ? opts.referrer : "";
    for (let hop = 0; hop < 12; hop += 1) {
      const blocked = blockedReason(url);
      if (blocked) { const e = new Error(blocked.message); e.blocked = blocked; e.url = url; throw e; }
      const h = {};
      for (const [k, v] of headers) if (!DROP_REQUEST.test(k)) h[k] = v;
      h["User-Agent"] = navigator.userAgent;
      if (!Object.keys(h).some((k) => k.toLowerCase() === "accept")) {
        h.Accept = kind === "document" || kind === "frame" ? "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
          : kind === "css" ? "text/css,*/*;q=0.1" : kind === "media" ? "image/avif,image/webp,image/apng,image/*,*/*;q=0.8" : "*/*";
      }
      if (!Object.keys(h).some((k) => k.toLowerCase() === "accept-language")) h["Accept-Language"] = (navigator.languages && navigator.languages.length ? navigator.languages : ["en-US", "en"]).join(",");
      const cookie = jar.get(url);
      if (cookie) h.Cookie = cookie;
      let site = "none";
      if (referrer) {
        h.Referer = referrer;
        try {
          const a = new URL(referrer), b = new URL(url);
          site = a.origin === b.origin ? "same-origin" : a.hostname.split(".").slice(-2).join(".") === b.hostname.split(".").slice(-2).join(".") ? "same-site" : "cross-site";
          if ((method !== "GET" && method !== "HEAD") || ((kind === "fetch" || kind === "xhr") && site !== "same-origin")) h.Origin = a.origin;
        } catch {}
      }
      h["Sec-Fetch-Dest"] = DEST[kind] || "empty";
      h["Sec-Fetch-Mode"] = kind === "document" || kind === "frame" ? "navigate" : kind === "fetch" || kind === "xhr" ? "cors" : "no-cors";
      h["Sec-Fetch-Site"] = site;
      if (kind === "document") { h["Sec-Fetch-User"] = "?1"; h["Upgrade-Insecure-Requests"] = "1"; }
      const init = { method, headers: h, redirect: "manual" };
      if (body && method !== "GET" && method !== "HEAD") init.body = body;
      if (opts.signal) init.signal = opts.signal;
      const response = await slot(() => lib.fetch(url, init));
      const raw = response.raw_headers || [...response.headers];
      for (const [k, v] of raw) if (/^set-cookie$/i.test(k)) jar.set(v, url);
      const location = raw.find(([k]) => /^location$/i.test(k));
      if ([301, 302, 303, 307, 308].includes(response.status) && location && opts.follow !== false) {
        try { await response.body?.cancel(); } catch {}
        const next = new URL(location[1], url).href;
        if (!HTTP.test(next)) throw new Error("The site redirected to an address the proxy can't open.");
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          method = "GET";
          body = null;
          headers = headers.filter(([k]) => !/^content-type$/i.test(k));
        }
        url = next;
        continue;
      }
      const data = method === "HEAD" ? new ArrayBuffer(0) : await readBody(response, opts.max || RES_MAX);
      return {
        status: response.status,
        statusText: response.statusText || "",
        headers: raw.filter(([k]) => !DROP_RESPONSE.test(k)),
        body: data,
        url,
        redirected: url !== address,
      };
    }
    throw new Error("The site redirected too many times.");
  }
  const header = (r, name) => { const h = r.headers.find(([k]) => k.toLowerCase() === name); return h ? h[1] : ""; };
  const mimeOf = (r) => header(r, "content-type").split(";")[0].trim().toLowerCase();
  function charsetOf(r, bytes) {
    const m = /charset=["']?([\w-]+)/i.exec(header(r, "content-type"));
    if (m) return m[1];
    if (bytes) {
      const head = new TextDecoder("latin1").decode(new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 2048)));
      const meta = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head);
      if (meta) return meta[1];
    }
    return "utf-8";
  }
  function decode(bytes, charset) {
    try { return new TextDecoder(charset || "utf-8").decode(bytes); } catch { return new TextDecoder("utf-8").decode(bytes); }
  }
  function base64(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = "";
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  const dataUrl = (type, bytes) => "data:" + (type || "application/octet-stream") + ";base64," + base64(bytes);

  // Subresources (scripts, styles, images, fonts), shared by every page.
  const cache = new Map();   // url -> Promise<{ body, type, status }>
  let cacheSize = 0;
  function remember(url, entry) {
    cache.delete(url);
    cache.set(url, entry);
    entry.then((r) => {
      cacheSize += r.body ? r.body.byteLength : 0;
      for (const [key, old] of cache) {
        if (cacheSize <= CACHE_MAX) break;
        cache.delete(key);
        old.then((o) => { cacheSize -= o.body ? o.body.byteLength : 0; }, () => {});
      }
    }, () => cache.delete(url));
    return entry;
  }
  function resource(url, kind, referrer) {
    if (cache.has(url)) return cache.get(url);
    return remember(url, request(url, { kind, referrer }).then((r) => ({
      body: r.status >= 400 ? null : r.body, type: header(r, "content-type"), status: r.status, charset: charsetOf(r),
    })));
  }
  async function resourceText(url, kind, referrer, fallbackCharset) {
    const r = await resource(url, kind, referrer);
    if (!r.body) throw new Error("HTTP " + r.status);
    const m = /charset=["']?([\w-]+)/i.exec(r.type);
    return decode(r.body, m ? m[1] : fallbackCharset);
  }

  // ---- Stylesheets ---------------------------------------------------------------------
  async function replaceAsync(text, pattern, fn) {
    const found = [];
    text.replace(pattern, (...args) => { found.push(args); return args[0]; });
    if (!found.length) return text;
    const results = await Promise.all(found.map((args) => fn(...args).catch(() => args[0])));
    let i = 0;
    return text.replace(pattern, () => results[i++]);
  }
  // url(...) -> data: URLs and @import -> inlined, so a stylesheet needs nothing
  // from the network once it is in the page.
  async function rewriteCss(text, base, referrer, depth = 0) {
    text = String(text).replace(/@charset\s+[^;]+;/gi, "");
    text = await replaceAsync(text, /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?([^;]*);/gi, async (whole, q, href, media) => {
      if (depth >= 4) return "";
      const url = new URL(href, base).href;
      if (!HTTP.test(url)) return "";
      const inner = await rewriteCss(await resourceText(url, "css", referrer), url, referrer, depth + 1);
      const cond = media.trim();
      return cond && !/^(layer|supports)\b/i.test(cond) ? "@media " + cond + " {\n" + inner + "\n}" : inner;
    });
    text = await replaceAsync(text, /url\(\s*(["']?)([^"')]*?)\1\s*\)/gi, async (whole, q, href) => {
      href = href.trim();
      if (!href || /^(data:|#|about:|blob:)/i.test(href)) return whole;
      const url = new URL(href.replace(/\\(.)/g, "$1"), base).href;
      if (!HTTP.test(url)) return whole;
      const r = await resource(url, /\.(woff2?|ttf|otf|eot)(\?|#|$)/i.test(url) ? "font" : "media", referrer);
      return r.body ? 'url("' + dataUrl(r.type.split(";")[0] || "application/octet-stream", r.body) + '")' : 'url("")';
    });
    return text;
  }
  const safeStyle = (css) => css.replace(/<\/style/gi, "<\\/style");

  // ---- Scripts ------------------------------------------------------------------------
  // location is unforgeable, so a page's scripts read about:srcdoc from it and
  // can send the frame straight to the site, around the engine. Scripts are
  // rewritten to use window.__lxLoc (local/frame.js) instead: the page's real
  // address, and navigation through the engine. A plain text rewrite, not a
  // parser: it covers the usual forms (location.href = ..., location.assign(),
  // window.location = ..., document.URL), not every possible one.
  const LOC = "(?<![\\w$.])(?:(?:window|self|document|globalThis)\\s*\\.\\s*)?location";
  const LOC_PROP = new RegExp(LOC + "\\s*\\.\\s*(href|pathname|search|hash|host|hostname|origin|protocol|port|assign|replace|reload|toString)\\b", "g");
  const LOC_SET = new RegExp("(?<![\\w$.])(?:(?:window|self|document|globalThis)\\s*\\.\\s*location|(?<!(?:var|let|const)\\s+)location)\\s*=(?![=>])", "g");
  const DOC_URL = /(?<![\w$.])document\s*\.\s*(?:URL|documentURI)\b/g;
  function rewriteJs(code) {
    if (!/location|document\s*\.\s*(?:URL|documentURI)/.test(code)) return code;
    return code.replace(LOC_PROP, "__lxLoc.$1").replace(LOC_SET, "__lxLoc.href=").replace(DOC_URL, "__lxLoc.href");
  }

  // ---- Pages ---------------------------------------------------------------------------------
  const URL_ATTRS = {
    img: ["src", "srcset"], source: ["src", "srcset"], video: ["src", "poster"], audio: ["src"],
    track: ["src"], input: ["src"], iframe: ["src"], frame: ["src"], embed: ["src"],
  };
  const LOCAL = /^(data|blob|about|javascript):/i;
  const CLASSIC = /^(|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript|application\/x-javascript|text\/jscript|text\/livescript)$/;
  function jsonForScript(value) { return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029"); }
  function shimTag(doc, config) {
    const s = doc.createElement("script");
    s.textContent = "(" + FRAME_SHIM + ")(" + jsonForScript(config) + ");";
    return s;
  }
  function originOf(url) { try { return new URL(url).origin; } catch { return ""; } }
  function storageFor(url) {
    const origin = originOf(url);
    if (!origin || origin === "null") return {};
    try { return JSON.parse(store.get(STORAGE_PREFIX + origin) || "{}") || {}; } catch { return {}; }
  }

  // html: the page's text at url. Returns the srcdoc for the frame and, when
  // the page asks for one, where a <meta http-equiv="refresh"> goes.
  async function rewriteHtml(html, url, token) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    let base = url;
    const baseTag = doc.querySelector("base[href]");
    if (baseTag) { try { base = new URL(baseTag.getAttribute("href"), url).href; } catch {} }
    doc.querySelectorAll("base").forEach((b) => b.remove());
    const resolve = (v) => { try { return new URL(v, base).href; } catch { return ""; } };
    let refresh = null;
    doc.querySelectorAll("meta[http-equiv]").forEach((m) => {
      const kind = (m.getAttribute("http-equiv") || "").toLowerCase();
      if (/^(content-security-policy|content-security-policy-report-only|x-frame-options|origin-trial)$/.test(kind)) m.remove();
      else if (kind === "refresh") {
        const content = m.getAttribute("content") || "";
        const match = /^\s*(\d+(?:\.\d+)?)\s*(?:[;,]\s*(?:url\s*=\s*)?["']?([^"']*)["']?)?/i.exec(content);
        if (match) refresh = { seconds: parseFloat(match[1]) || 0, url: match[2] ? resolve(match[2].trim()) : url };
        m.remove();
      }
    });
    doc.querySelectorAll("link[rel]").forEach((l) => {
      const rel = (l.getAttribute("rel") || "").toLowerCase();
      if (/\bstylesheet\b/.test(rel)) return;
      if (/\b(preload|prefetch|preconnect|dns-prefetch|modulepreload|prerender|manifest|serviceworker|icon|apple-touch-icon|mask-icon)\b/.test(rel)) l.remove();
    });
    doc.querySelectorAll("[integrity]").forEach((e) => e.removeAttribute("integrity"));
    doc.querySelectorAll("[nonce]").forEach((e) => e.removeAttribute("nonce"));
    doc.querySelectorAll("a[ping], area[ping]").forEach((e) => e.removeAttribute("ping"));
    const docCharset = "utf-8";
    const jobs = [];

    for (const link of doc.querySelectorAll("link[href]")) {
      if (!/\bstylesheet\b/i.test(link.getAttribute("rel") || "")) continue;
      const href = resolve(link.getAttribute("href"));
      if (!HTTP.test(href) || /\balternate\b/i.test(link.getAttribute("rel"))) { link.remove(); continue; }
      jobs.push(resourceText(href, "css", url, docCharset)
        .then((css) => rewriteCss(css, href, url))
        .then((css) => {
          const style = doc.createElement("style");
          const media = link.getAttribute("media");
          if (media) style.setAttribute("media", media);
          if (link.id) style.id = link.id;
          style.setAttribute("data-lx-from", href);
          style.textContent = safeStyle(css);
          link.replaceWith(style);
        }, () => link.remove()));
    }
    for (const style of doc.querySelectorAll("style")) {
      if (!/url\(|@import/i.test(style.textContent)) continue;
      jobs.push(rewriteCss(style.textContent, base, url).then((css) => { style.textContent = safeStyle(css); }, () => {}));
    }
    for (const el of doc.querySelectorAll("[style*='url(' i]")) {
      jobs.push(rewriteCss(el.getAttribute("style"), base, url).then((css) => el.setAttribute("style", css), () => {}));
    }
    for (const script of doc.querySelectorAll("script")) {
      const type = (script.getAttribute("type") || "").trim().toLowerCase();
      const module = type === "module";
      if (!module && !CLASSIC.test(type)) continue;
      script.removeAttribute("crossorigin");
      if (script.hasAttribute("nomodule")) { script.remove(); continue; }
      if (!script.hasAttribute("src")) { script.textContent = rewriteJs(script.textContent); continue; }
      const src = resolve(script.getAttribute("src"));
      if (!HTTP.test(src)) { script.removeAttribute("src"); continue; }
      jobs.push(resourceText(src, "script", url, script.getAttribute("charset") || docCharset).then((code) => {
        code = rewriteJs(code) + "\n//# sourceURL=" + src.replace(/\s/g, "%20");
        const later = script.hasAttribute("async") || script.hasAttribute("defer");
        if (!module && (later || /<\/script|<!--/i.test(code))) {
          script.setAttribute("src", "data:text/javascript;charset=utf-8;base64," + base64(new TextEncoder().encode(code)));
          return;
        }
        script.removeAttribute("src");
        script.removeAttribute("async");
        script.removeAttribute("defer");
        script.textContent = code.replace(/<\/script/gi, "<\\/script");
      }, () => { script.removeAttribute("src"); script.setAttribute("data-lx-failed", src); }));
    }
    for (const el of doc.querySelectorAll("*")) {
      for (const attr of [...el.attributes]) {
        const name = attr.name.toLowerCase();
        if (name.startsWith("on") && attr.value) el.setAttribute(attr.name, rewriteJs(attr.value));
        else if ((name === "href" || name === "action") && /^\s*javascript:/i.test(attr.value)) el.setAttribute(attr.name, rewriteJs(attr.value));
      }
    }
    for (const [tag, attrs] of Object.entries(URL_ATTRS)) {
      for (const el of doc.getElementsByTagName(tag)) {
        if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() !== "image") continue;
        for (const attr of attrs) {
          const v = el.getAttribute(attr);
          if (v === null || v === "" || LOCAL.test(v.trim())) continue;
          el.removeAttribute(attr);
          el.setAttribute("data-lx-" + attr, v);
        }
      }
    }
    await Promise.all(jobs);

    const head = doc.head || doc.documentElement.insertBefore(doc.createElement("head"), doc.body);
    const baseEl = doc.createElement("base");
    baseEl.setAttribute("href", base);
    baseEl.setAttribute("data-lx", "");
    head.prepend(shimTag(doc, { token, url, cookies: jar.get(url, true), storage: storageFor(url) }));
    head.prepend(baseEl);
    const dt = doc.doctype ? "<!DOCTYPE " + doc.doctype.name + (doc.doctype.publicId ? ' PUBLIC "' + doc.doctype.publicId + '"' : "") + (doc.doctype.systemId ? ' "' + doc.doctype.systemId + '"' : "") + ">\n" : "";
    return { html: dt + doc.documentElement.outerHTML, refresh };
  }

  // ---- The engine's own pages ------------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const PAGE_STYLE = "html,body{margin:0;min-height:100%;background:#0b0c0f;color:#e8eaed;font:15px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif}" +
    "main{min-height:100vh;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center}" +
    "h1{margin:0;font-size:24px;font-weight:650;letter-spacing:-.02em}p{margin:0;color:#9aa3ad;max-width:52ch}" +
    "button,.tile{font:inherit;color:#e8eaed;background:#171a20;border:1px solid #2b313a;border-radius:12px;padding:10px 16px;cursor:pointer;text-decoration:none}" +
    "button:hover,.tile:hover{border-color:#2dd4bf}form{display:flex;gap:8px;width:min(560px,100%)}" +
    "input{flex:1;font:inherit;font-size:16px;color:#e8eaed;background:#12151a;border:1px solid #2b313a;border-radius:12px;padding:11px 14px;outline:none}input:focus{border-color:#2dd4bf}" +
    ".tiles{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;max-width:640px}.row{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}small{color:#6b7480}";
  function ownPage(token, title, body) {
    const doc = new DOMParser().parseFromString("<!DOCTYPE html><html><head><meta charset='utf-8'><title>" + esc(title) + "</title><style>" + PAGE_STYLE + "</style></head><body><main>" + body + "</main></body></html>", "text/html");
    doc.head.prepend(shimTag(doc, { token, url: "about:srcdoc", cookies: "", storage: {} }));
    return "<!DOCTYPE html>\n" + doc.documentElement.outerHTML;
  }
  const HOME_TILES = [
    ["Wikipedia", "https://en.wikipedia.org/"],
    ["YouTube", "https://www.youtube.com/"],
    ["DuckDuckGo", "https://html.duckduckgo.com/html/"],
    ["Reddit", "https://old.reddit.com/"],
    ["Hacker News", "https://news.ycombinator.com/"],
    ["Coolmath Games", "https://www.coolmathgames.com/"],
  ];
  function homePage(token) {
    return ownPage(token, "Saints Search", "<h1>Saints Search</h1><p>Runs on this computer from your downloaded file, through your Wisp server.</p>" +
      "<form action='https://html.duckduckgo.com/html/' method='get'><input name='q' placeholder='Search DuckDuckGo or type an address above' autocomplete='off' autofocus><button type='submit'>Search</button></form>" +
      "<div class='tiles'>" + HOME_TILES.map(([name, href]) => "<a class='tile' href='" + esc(href) + "'>" + esc(name) + "</a>").join("") + "</div>" +
      "<small>Pages that are mostly server-rendered work best. Big web apps may not load.</small>");
  }
  function errorPage(token, title, message, actions) {
    return ownPage(token, title, "<h1>" + esc(title) + "</h1><p>" + esc(message) + "</p><div class='row'>" +
      actions.map(([label, action]) => "<button type='button' data-lx-action='" + esc(action) + "'>" + esc(label) + "</button>").join("") + "</div>");
  }
  function explain(e) {
    const text = String((e && e.message) || e || "");
    if (/error code (6|7|28|35|52|56)\b/.test(text) || /websocket|wisp/i.test(text)) {
      return "Couldn\u2019t reach the site through the Wisp server (" + text.replace(/^Request failed with /, "") + "). The site may be down, or the Wisp server may be asleep or unreachable from this network.";
    }
    return text || "Something went wrong loading the page.";
  }

  // ---- A browsing frame ------------------------------------------------------------------------------
  // create({ frame, onState, onNav, onOpenAI, onDownload }) -> controller.
  class Tab {
    constructor(opts) {
      this.frame = opts.frame;
      this.opts = opts;
      this.token = "lx" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      this.history = [];
      this.index = -1;
      this.loading = false;
      this.title = "";
      this.internal = true;
      this.ticket = 0;
      this.abort = null;
      this.refreshTimer = 0;
      this.sockets = new Map();
      this.wins = new Set();
      this.onMessage = this.onMessage.bind(this);
      this.onWrapperLoad = this.onWrapperLoad.bind(this);
      this.inner = null;
      this.html = "";
      this.escapeUrl = "";
      this.docId = 0;
      // The console's frame holds a wrapper page (same origin as the file)
      // with the sandboxed page frame inside it. The wrapper's
      // Content-Security-Policy refuses any frame navigation to the web, so a
      // page that tries to leave by itself (around the engine) is stopped and
      // reported here instead of loading the site directly.
      this.frame.removeAttribute("sandbox");
      this.frame.removeAttribute("src");
      this.frame.addEventListener("load", this.onWrapperLoad);
      this.frame.srcdoc = WRAPPER;
      this.watch();
    }
    // The frame can move to another window (the about:blank launch): its
    // wrapper loads again there, and the page is put back.
    watch() {
      const win = this.frame.ownerDocument && this.frame.ownerDocument.defaultView;
      if (win && !this.wins.has(win)) { win.addEventListener("message", this.onMessage); this.wins.add(win); }
    }
    onWrapperLoad() {
      let doc = null;
      try { doc = this.frame.contentDocument; } catch {}
      if (!doc || !doc.body || doc.body.dataset.lxWrapper !== "1" || doc.getElementById("lx-page")) return;
      this.watch();
      const inner = doc.createElement("iframe");
      inner.id = "lx-page";
      inner.setAttribute("sandbox", SANDBOX);
      inner.setAttribute("allow", "fullscreen; autoplay; clipboard-write; encrypted-media; picture-in-picture; gamepad");
      inner.title = "Proxied page";
      doc.addEventListener("securitypolicyviolation", (e) => this.onEscape(e));
      doc.body.appendChild(inner);
      this.inner = inner;
      if (this.html) inner.srcdoc = this.html;
    }
    onEscape(e) {
      if (String(e.effectiveDirective || e.violatedDirective || "").indexOf("frame-src") !== 0) return;
      const blocked = String(e.blockedURI || "");
      if (!HTTP.test(blocked)) return;
      this.escapeUrl = blocked;
      this.ticket += 1;
      this.loading = false;
      this.show(errorPage(this.token, "This page tried to leave the proxy", "It tried to open a page on " + blocked + " in a way the proxy couldn\u2019t follow, so it was stopped.", [["Open " + blocked.replace(/^https?:\/\//, ""), "open-escape"], ["Back", "reload"]]), true);
      this.state();
    }
    current() { return this.history[this.index] || null; }
    state() {
      const cur = this.current();
      if (typeof this.opts.onState === "function") this.opts.onState({
        url: cur && !cur.internal ? cur.url : "",
        title: this.title,
        canBack: this.index > 0,
        canForward: this.index < this.history.length - 1,
        loading: this.loading,
      });
    }
    show(html, internal) {
      this.docId = this.ticket;
      const cur = this.current();
      if (cur && !internal) cur.doc = this.docId;
      this.watch();
      this.internal = !!internal;
      this.closeSockets();
      this.html = html;
      if (this.inner && this.inner.isConnected) this.inner.srcdoc = html;
    }
    push(entry, replace) {
      if (replace && this.index >= 0) this.history[this.index] = entry;
      else { this.history = this.history.slice(0, this.index + 1); this.history.push(entry); this.index = this.history.length - 1; }
      if (this.history.length > 100) { this.history.shift(); this.index -= 1; }
    }
    home() {
      this.push({ url: "saints://home", internal: true });
      this.loadCurrent();
    }
    navigate(query) {
      const url = queryToUrl(query);
      if (!url) return;
      const isSearch = url.startsWith(SEARCH) && !/^https?:\/\//i.test(String(query).trim());
      this.open(url, { query: isSearch ? String(query).trim() : "" });
    }
    open(url, opts = {}) {
      this.push({ url, method: opts.method || "GET", body: opts.body || null, contentType: opts.contentType || "", referrer: opts.referrer || "", query: opts.query || "" }, opts.replace);
      this.loadCurrent();
    }
    // Back/Forward: within the page on screen (entries it pushed), a popstate
    // in the page; otherwise the entry's page is loaded again.
    go(delta) {
      const i = this.index + delta;
      const target = this.history[i];
      const cur = this.current();
      if (!target) return;
      this.index = i;
      if (target.doc && cur && target.doc === this.docId && cur.doc === this.docId && this.inner) {
        try { this.inner.contentWindow.postMessage({ __lxr: this.token, channel: "traverse", data: { url: target.url, state: target.state === undefined ? null : target.state } }, "*"); } catch {}
        this.state();
        if (typeof this.opts.onNav === "function") this.opts.onNav({ url: target.url, query: "" });
        return;
      }
      this.loadCurrent();
    }
    command(name) {
      if (name === "back" && this.index > 0) this.go(-1);
      else if (name === "forward" && this.index < this.history.length - 1) this.go(1);
      else if (name === "reload") this.loadCurrent();
      else if (name === "home") this.home();
      else if (name === "stop") { if (this.abort) this.abort.abort(); this.loading = false; this.state(); }
    }
    async loadCurrent() {
      const entry = this.current();
      if (!entry) return;
      clearTimeout(this.refreshTimer);
      const ticket = ++this.ticket;
      if (this.abort) this.abort.abort();
      if (entry.internal) {
        this.loading = false;
        this.title = "Saints Search";
        this.show(homePage(this.token), true);
        this.state();
        if (typeof this.opts.onNav === "function") this.opts.onNav({ url: "", query: "" });
        return;
      }
      const abort = new AbortController();
      this.abort = abort;
      this.loading = true;
      this.title = "";
      this.state();
      const timer = setTimeout(() => abort.abort(), DOC_TIMEOUT_MS);
      let url = mapUrl(entry.url);
      try {
        const headers = entry.contentType ? [["Content-Type", entry.contentType]] : [];
        const r = await request(url, { method: entry.method, body: entry.body, headers, referrer: entry.referrer, kind: "document", signal: abort.signal, max: DOC_MAX });
        if (ticket !== this.ticket) return;
        url = r.url;
        entry.url = url;
        if (entry.method === "POST" && r.redirected) { entry.method = "GET"; entry.body = null; entry.contentType = ""; }
        const mime = mimeOf(r);
        const attachment = /^\s*attachment/i.test(header(r, "content-disposition"));
        if (!attachment && (mime === "text/html" || mime === "application/xhtml+xml" || (!mime && /^\s*</.test(decode(r.body.slice(0, 512)))))) {
          const text = decode(r.body, charsetOf(r, r.body));
          const { html, refresh } = await rewriteHtml(text, url, this.token);
          if (ticket !== this.ticket) return;
          this.show(html, false);
          if (refresh) this.refreshTimer = setTimeout(() => { if (ticket === this.ticket) this.open(refresh.url, { replace: refresh.url === url }); }, Math.min(refresh.seconds, 60) * 1000);
        } else if (!attachment && /^(image|video|audio)\//.test(mime)) {
          remember(url, Promise.resolve({ body: r.body, type: header(r, "content-type"), status: r.status, charset: "" }));
          const tag = mime.startsWith("image/") ? "<img data-lx-src='" + esc(url) + "' style='max-width:100%;max-height:100vh;margin:auto;display:block'>"
            : "<" + mime.split("/")[0] + " controls autoplay data-lx-src='" + esc(url) + "' style='max-width:100%;max-height:100vh;margin:auto;display:block'></" + mime.split("/")[0] + ">";
          const { html } = await rewriteHtml("<!DOCTYPE html><html><head><title>" + esc(url.split("/").pop() || url) + "</title></head><body style='margin:0;background:#0b0c0f;min-height:100vh;display:grid'>" + tag + "</body></html>", url, this.token);
          if (ticket !== this.ticket) return;
          this.show(html, false);
        } else if (!attachment && (/^text\//.test(mime) || /json|javascript|xml/.test(mime))) {
          const text = decode(r.body, charsetOf(r));
          const { html } = await rewriteHtml("<!DOCTYPE html><html><head><title>" + esc(url) + "</title></head><body style='margin:0'><pre style='white-space:pre-wrap;word-break:break-word;margin:0;padding:12px;font:13px/1.45 ui-monospace,monospace'>" + esc(text) + "</pre></body></html>", url, this.token);
          if (ticket !== this.ticket) return;
          this.show(html, false);
        } else {
          const name = this.download(r, url);
          this.history.splice(this.index, 1);
          this.index -= 1;
          if (this.index < 0) { this.home(); return; }
          this.loading = false;
          this.state();
          if (typeof this.opts.onDownload === "function") this.opts.onDownload(name);
          return;
        }
        this.title = "";
        if (typeof this.opts.onNav === "function") this.opts.onNav({ url, query: entry.query || "" });
      } catch (e) {
        if (ticket !== this.ticket) return;
        if (e && e.blocked) {
          this.show(errorPage(this.token, e.blocked.title, e.blocked.message, e.blocked.kind === "ai" ? [["Use Saints Service AI", "open-ai"], ["Back", "back"]] : [["Back", "back"]]), true);
          if (typeof this.opts.onBlocked === "function") this.opts.onBlocked(e.blocked, e.url);
        } else if (abort.signal.aborted && ticket === this.ticket) {
          this.show(errorPage(this.token, "Took too long", "The page didn\u2019t answer in " + Math.round(DOC_TIMEOUT_MS / 1000) + " seconds.", [["Try again", "reload"], ["Back", "back"]]), true);
        } else {
          this.show(errorPage(this.token, "Couldn\u2019t open the page", explain(e), [["Try again", "reload"], ["Back", "back"]]), true);
        }
      } finally {
        clearTimeout(timer);
        if (ticket === this.ticket) { this.loading = false; this.state(); }
      }
    }
    download(r, url) {
      let name = "download";
      const cd = header(r, "content-disposition");
      const m = /filename\*=UTF-8''([^;]+)/i.exec(cd) || /filename="?([^";]+)"?/i.exec(cd);
      if (m) { try { name = decodeURIComponent(m[1]); } catch { name = m[1]; } }
      else { try { name = decodeURIComponent(new URL(url).pathname.split("/").pop()) || name; } catch {} }
      name = name.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 150) || "download";
      const doc = this.frame.ownerDocument;
      const href = URL.createObjectURL(new Blob([r.body], { type: header(r, "content-type") || "application/octet-stream" }));
      const a = doc.createElement("a");
      a.href = href;
      a.download = name;
      a.style.display = "none";
      doc.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 60000);
      return name;
    }

    // ---- Messages from local/frame.js ----
    reply(source, id, data, error, transfer, pageUrl) {
      const msg = { __lxr: this.token, id };
      if (error) msg.error = String(error && error.message || error);
      else msg.data = data;
      if (pageUrl && HTTP.test(pageUrl)) msg.cookies = jar.get(pageUrl, true);
      try { source.postMessage(msg, "*", transfer || []); } catch {}
    }
    emit(source, channel, data, transfer) {
      try { source.postMessage({ __lxr: this.token, channel, data }, "*", transfer || []); } catch {}
    }
    onMessage(e) {
      const d = e.data;
      if (!d || d.__lx !== this.token || !e.source) return;
      const source = e.source;
      const data = d.data || {};
      const pageUrl = typeof data.referrer === "string" ? data.referrer : "";
      const answer = (work) => work.then(
        (value) => { const [out, transfer] = Array.isArray(value) ? value : [value]; this.reply(source, d.id, out, null, transfer, pageUrl); },
        (err) => this.reply(source, d.id, null, err && err.blocked ? err.blocked.message : err, null, pageUrl));
      switch (d.type) {
        case "fetch": {
          if (!HTTP.test(String(data.url))) return this.reply(source, d.id, null, "Not a web address.");
          answer(request(String(data.url), { method: data.method, headers: Array.isArray(data.headers) ? data.headers : [], body: data.body, referrer: pageUrl, kind: data.kind === "xhr" ? "xhr" : "fetch" })
            .then((r) => [r, [r.body]]));
          return;
        }
        case "res": {
          const url = String(data.url);
          if (!HTTP.test(url)) return this.reply(source, d.id, null, "Not a web address.");
          const kind = data.kind === "script" || data.kind === "css" ? data.kind : "media";
          answer((async () => {
            if (kind === "css") {
              const css = await rewriteCss(await resourceText(url, "css", pageUrl), url, pageUrl);
              const body = new TextEncoder().encode(css).buffer;
              return [{ body, type: "text/css" }, [body]];
            }
            const r = await resource(url, kind, pageUrl);
            if (!r.body) return { body: null, type: "" };
            const body = kind === "script" ? new TextEncoder().encode(rewriteJs(decode(r.body, r.charset || "utf-8"))).buffer : r.body.slice(0);
            return [{ body, type: kind === "script" ? "text/javascript" : r.type.split(";")[0] }, [body]];
          })());
          return;
        }
        case "css": {
          answer(rewriteCss(String(data.text || ""), pageUrl || "about:blank", pageUrl));
          return;
        }
        case "frame": {
          const url = String(data.url);
          answer((async () => {
            const r = await request(mapUrl(url), { kind: "frame", referrer: pageUrl, max: DOC_MAX });
            const mime = mimeOf(r);
            if (mime && mime !== "text/html" && mime !== "application/xhtml+xml") {
              return (await rewriteHtml("<!DOCTYPE html><html><body style='margin:0'><a href='" + esc(r.url) + "' target='_top' style='color:#2dd4bf'>Open " + esc(r.url) + "</a></body></html>", r.url, this.token)).html;
            }
            return (await rewriteHtml(decode(r.body, charsetOf(r, r.body)), r.url, this.token)).html;
          })().catch((err) => {
            if (err && err.blocked) return ownPage(this.token, err.blocked.title, "<p>" + esc(err.blocked.message) + "</p>");
            throw err;
          }));
          return;
        }
        case "navigate": {
          const url = String(data.url || "");
          if (!HTTP.test(url)) return;
          if (data.download) {
            request(url, { kind: "document", referrer: pageUrl, max: DOC_MAX }).then((r) => {
              const name = this.download(r, url);
              if (typeof this.opts.onDownload === "function") this.opts.onDownload(name);
            }, () => {});
            return;
          }
          this.open(url, { method: data.method === "POST" ? "POST" : "GET", body: data.body || null, contentType: data.contentType || "", referrer: pageUrl, replace: !!data.replace });
          return;
        }
        case "reload": this.loadCurrent(); return;
        case "url": {
          const cur = this.current();
          if (!cur || !HTTP.test(String(data.url))) return;
          // A page opened again by Back/Forward pushes the same address it did
          // the first time: step onto that entry instead of cutting history.
          if (data.how === "push" && data.url !== cur.url) this.push({ ...cur, url: data.url, method: "GET", body: null, contentType: "", query: "", doc: this.docId, state: data.state });
          else { cur.url = data.url; cur.state = data.state; }
          this.state();
          if (typeof this.opts.onNav === "function") this.opts.onNav({ url: data.url, query: "" });
          return;
        }
        case "loaded":
        case "title": {
          if (typeof data.title === "string" && data.title !== this.title) { this.title = data.title.slice(0, 300); this.state(); }
          return;
        }
        case "cookie": {
          if (HTTP.test(String(data.url))) jar.set(String(data.value || ""), String(data.url), true);
          return;
        }
        case "storage": {
          const origin = originOf(String(data.url || ""));
          if (!origin || origin === "null" || !data.data || typeof data.data !== "object") return;
          const text = JSON.stringify(data.data);
          if (text.length < 2 * 1024 * 1024) store.set(STORAGE_PREFIX + origin, text);
          return;
        }
        case "key": {
          if (data.key === "ArrowLeft") this.command("back");
          else if (data.key === "ArrowRight") this.command("forward");
          return;
        }
        case "action": {
          if (!this.internal) return;
          if (data.name === "open-ai" && typeof this.opts.onOpenAI === "function") this.opts.onOpenAI();
          else if (data.name === "back") { if (this.index > 0) this.command("back"); else this.home(); }
          else if (data.name === "reload") this.loadCurrent();
          else if (data.name === "home") this.home();
          else if (data.name === "open-escape" && this.escapeUrl) this.open(this.escapeUrl);
          return;
        }
        case "ws-open": this.openSocket(source, data, pageUrl); return;
        case "ws-send": { const s = this.sockets.get(data.id); if (s && s.readyState === 1) s.send(typeof data.data === "string" ? data.data : new Uint8Array(data.data)); return; }
        case "ws-close": { const s = this.sockets.get(data.id); if (s) { try { s.close(); } catch {} } return; }
        default:
      }
    }
    async openSocket(source, data, pageUrl) {
      const id = String(data.id);
      const channel = "ws:" + id;
      const url = String(data.url || "");
      try {
        if (!/^wss?:/i.test(url)) throw new Error("bad address");
        if (blockedReason(url)) throw new Error("blocked");
        const lib = await ready();
        const page = this.current() && this.current().url;
        const headers = { "User-Agent": navigator.userAgent };
        const origin = originOf(page || "");
        if (origin && origin !== "null") headers.Origin = origin;
        const cookie = jar.get(url.replace(/^ws/i, "http"));
        if (cookie) headers.Cookie = cookie;
        const ws = new lib.WebSocket(url, Array.isArray(data.protocols) ? data.protocols : [], { headers });
        ws.binaryType = "arraybuffer";
        this.sockets.set(id, ws);
        ws.addEventListener("open", () => this.emit(source, channel, { kind: "open", protocol: ws.protocol || "" }));
        ws.addEventListener("message", (ev) => {
          const v = ev.data;
          if (typeof v === "string") this.emit(source, channel, { kind: "message", data: v });
          else {
            const buf = v instanceof ArrayBuffer ? v : v.buffer ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : new ArrayBuffer(0);
            this.emit(source, channel, { kind: "message", data: buf }, [buf]);
          }
        });
        ws.addEventListener("error", () => this.emit(source, channel, { kind: "error" }));
        ws.addEventListener("close", (ev) => { this.sockets.delete(id); this.emit(source, channel, { kind: "close", code: ev.code, reason: ev.reason, clean: ev.wasClean }); });
      } catch (e) {
        this.emit(source, channel, { kind: "error" });
        this.emit(source, channel, { kind: "close", code: 1006, reason: "", clean: false });
      }
    }
    closeSockets() {
      for (const s of this.sockets.values()) { try { s.close(); } catch {} }
      this.sockets.clear();
    }
    destroy() {
      this.ticket += 1;
      if (this.abort) this.abort.abort();
      clearTimeout(this.refreshTimer);
      this.closeSockets();
      for (const w of this.wins) { try { w.removeEventListener("message", this.onMessage); } catch {} }
      this.wins.clear();
      this.frame.removeEventListener("load", this.onWrapperLoad);
      this.inner = null;
      this.html = "";
      this.frame.removeAttribute("srcdoc");
    }
  }

  scope.SaintsLocalProxy = {
    version: 1,
    get wispUrl() { return wispUrl(); },
    defaultWispUrl: DEFAULTS.wispUrl,
    setWispUrl: setWisp,
    ready,
    // The controller the console's Proxy tab drives.
    create(opts) {
      const tab = new Tab(opts || {});
      return {
        start() { tab.home(); return ready(); },
        home: () => tab.home(),
        navigate: (query) => tab.navigate(query),
        open: (url) => tab.open(url),
        command: (name) => tab.command(name),
        destroy: () => tab.destroy(),
        reattach: () => tab.watch(),
      };
    },
    // Forget every site's cookies and storage kept by the proxy.
    clearData() {
      jar.clear();
      store.set(COOKIE_KEY, "[]");
      try {
        const keys = [];
        for (let i = 0; i < scope.localStorage.length; i += 1) { const k = scope.localStorage.key(i); if (k && k.startsWith(STORAGE_PREFIX)) keys.push(k); }
        keys.forEach((k) => store.remove(k));
      } catch {}
      cache.clear();
      cacheSize = 0;
    },
    // For tests.
    _internals: { CookieJar, queryToUrl, rewriteCss, rewriteHtml, rewriteJs, request },
  };
  return scope.SaintsLocalProxy;
}
