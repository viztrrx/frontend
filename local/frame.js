// Runs inside every page the local engine shows (local/engine.js), as the
// first script of the page. The page is a sandboxed srcdoc frame of the
// downloaded Saints Service file: it has its own opaque origin and nothing
// on the network is reachable from it except through the engine, which
// fetches over Wisp (libcurl.js) in the file's own window.
//
// A downloaded file can't register a service worker (Chrome refuses one on
// file://), so this script does in the page what Scramjet's service worker
// would do from outside it:
//   fetch, XMLHttpRequest, WebSocket, sendBeacon, window.open   -> the engine
//   <img>/<script>/<link>/<video>/<iframe> addresses set by the page -> fetched
//     by the engine and shown from blob: URLs made here
//   links, forms, location changes (location.* rewritten in scripts by the
//     engine to window.__lxLoc)                                    -> the engine
//   document.cookie, localStorage, sessionStorage                -> kept per site
//     by the engine (an opaque origin has none of its own)
//   history.pushState / replaceState                             -> the address
//     the engine shows (the frame itself stays on about:srcdoc)
//
// C (from the engine): { token, url, cookies, storage }. Messages to the
// engine are posted to window.top tagged with the token; its answers come
// back tagged __lxr. Both are hidden from the page's own message listeners.
function saintsLocalFrame(C) {
  "use strict";
  if (window.__saintsLocal) return;
  Object.defineProperty(window, "__saintsLocal", { value: true });

  const TOKEN = C.token;
  const TOP = window.top;
  let pageUrl = C.url;
  const nativeFetch = window.fetch.bind(window);
  const NativeResponse = window.Response;
  const NativeRequest = window.Request;
  const NativeXHR = window.XMLHttpRequest;
  const NativeWebSocket = window.WebSocket;
  const createObjectURL = URL.createObjectURL.bind(URL);

  // ---- Talking to the engine ----------------------------------------------
  let seq = 0;
  const pending = new Map();
  const listeners = new Map();   // event channel ("ws:<id>") -> callback
  function post(type, data, transfer) {
    TOP.postMessage({ __lx: TOKEN, type, data }, "*", transfer || []);
  }
  function call(type, data, transfer) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      TOP.postMessage({ __lx: TOKEN, type, id, data }, "*", transfer || []);
    });
  }
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || d.__lxr !== TOKEN || e.source !== TOP) return;
    e.stopImmediatePropagation();
    if (d.cookies !== undefined && typeof d.cookies === "string") cookieString = d.cookies;
    if (d.id) {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.error) p.reject(new TypeError(d.error)); else p.resolve(d.data);
    } else if (d.channel) {
      const fn = listeners.get(d.channel);
      if (fn) fn(d.data);
    }
  }, true);

  const HTTP = /^https?:/i;
  function abs(value) {
    try { return new URL(String(value), document.baseURI).href; } catch { return String(value); }
  }
  function toBuffer(body) {
    if (body == null) return Promise.resolve(null);
    if (body instanceof ArrayBuffer) return Promise.resolve(body.slice(0));
    if (ArrayBuffer.isView(body)) return Promise.resolve(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
    if (body instanceof Blob) return body.arrayBuffer();
    if (body instanceof FormData || body instanceof URLSearchParams) return new NativeResponse(body).arrayBuffer();
    if (typeof body === "string") return Promise.resolve(new TextEncoder().encode(body).buffer);
    if (body instanceof Document) return Promise.resolve(new TextEncoder().encode(new XMLSerializer().serializeToString(body)).buffer);
    return Promise.resolve(new TextEncoder().encode(String(body)).buffer);
  }
  // The content type a body would get from fetch() when none is given.
  function bodyType(body) {
    if (typeof body === "string") return "text/plain;charset=UTF-8";
    if (body instanceof URLSearchParams) return "application/x-www-form-urlencoded;charset=UTF-8";
    if (body instanceof Blob && body.type) return body.type;
    return "";
  }

  // ---- fetch ----------------------------------------------------------------
  function makeResponse(r) {
    const nobody = r.status === 101 || r.status === 204 || r.status === 205 || r.status === 304;
    const status = r.status >= 200 && r.status <= 599 ? r.status : 200;
    const res = new NativeResponse(nobody ? null : r.body, { status, statusText: r.statusText || "", headers: r.headers });
    Object.defineProperty(res, "url", { value: r.url });
    Object.defineProperty(res, "redirected", { value: !!r.redirected });
    return res;
  }
  async function engineFetch(input, init) {
    let req;
    try {
      req = input instanceof NativeRequest && !init ? input : new NativeRequest(input instanceof NativeRequest ? input : abs(input), init);
    } catch (e) {
      return nativeFetch(input, init);
    }
    if (!HTTP.test(req.url)) return nativeFetch(input, init);
    const signal = req.signal;
    if (signal && signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const method = req.method.toUpperCase();
    const body = method === "GET" || method === "HEAD" ? null : await req.arrayBuffer();
    const headers = [...req.headers];
    const work = call("fetch", { url: req.url, method, headers, body, referrer: pageUrl, kind: "fetch" }, body ? [body] : []);
    if (!signal) return makeResponse(await work);
    return new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      work.then((r) => { signal.removeEventListener("abort", abort); resolve(makeResponse(r)); }, reject);
    });
  }
  window.fetch = function fetch(input, init) { return engineFetch(input, init); };

  // ---- XMLHttpRequest -------------------------------------------------------
  const XHR_EVENTS = ["readystatechange", "loadstart", "progress", "load", "error", "abort", "timeout", "loadend"];
  class EngineXHR extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      this.status = 0;
      this.statusText = "";
      this.responseType = "";
      this.responseURL = "";
      this.timeout = 0;
      this.withCredentials = false;
      this.upload = new EventTarget();
      for (const ev of XHR_EVENTS) this["on" + ev] = null;
      this._headers = [];
      this._resHeaders = [];
      this._buf = null;
      this._mime = "";
      this._sent = false;
      this._aborted = false;
      this._native = null;
    }
    _fire(type, loaded, total) {
      const ev = type === "readystatechange" ? new Event(type) : new ProgressEvent(type, { loaded: loaded || 0, total: total || 0, lengthComputable: !!total });
      this.dispatchEvent(ev);
      const fn = this["on" + type];
      if (typeof fn === "function") { try { fn.call(this, ev); } catch (e) { setTimeout(() => { throw e; }); } }
    }
    _state(n) { this.readyState = n; this._fire("readystatechange"); }
    open(method, url, async = true, user, password) {
      this._method = String(method || "GET").toUpperCase();
      this._url = abs(url);
      this._headers = [];
      this._resHeaders = [];
      this._buf = null;
      this._sent = false;
      this._aborted = false;
      this.status = 0;
      this.statusText = "";
      this.responseURL = "";
      // Synchronous requests and non-web addresses use the browser's own.
      this._native = null;
      if (async === false || !HTTP.test(this._url)) {
        const x = new NativeXHR();
        this._native = x;
        x.open(method, url, async, user, password);
        for (const ev of XHR_EVENTS) x.addEventListener(ev, () => {
          this.readyState = x.readyState;
          if (x.readyState >= 2) { this.status = x.status; this.statusText = x.statusText; this.responseURL = x.responseURL; }
          this._fire(ev);
        });
        return;
      }
      this._state(1);
    }
    setRequestHeader(name, value) {
      if (this._native) return this._native.setRequestHeader(name, value);
      this._headers.push([String(name), String(value)]);
    }
    overrideMimeType(type) { this._mime = String(type || ""); if (this._native) this._native.overrideMimeType(type); }
    abort() {
      if (this._native) return this._native.abort();
      if (!this._sent || this.readyState === 4) return;
      this._aborted = true;
      this.readyState = 4;
      this.status = 0;
      this._fire("readystatechange");
      this._fire("abort");
      this._fire("loadend");
      this.readyState = 0;
    }
    getResponseHeader(name) {
      if (this._native) return this._native.getResponseHeader(name);
      const n = String(name).toLowerCase();
      const v = this._resHeaders.filter(([k]) => k.toLowerCase() === n).map(([, val]) => val);
      return v.length ? v.join(", ") : null;
    }
    getAllResponseHeaders() {
      if (this._native) return this._native.getAllResponseHeaders();
      return this._resHeaders.filter(([k]) => k.toLowerCase() !== "set-cookie").map(([k, v]) => k.toLowerCase() + ": " + v + "\r\n").join("");
    }
    get responseText() {
      if (this._native) return this._native.responseText;
      if (this.responseType !== "" && this.responseType !== "text") throw new DOMException("responseText is only available for responseType '' or 'text'.", "InvalidStateError");
      return this._buf ? new TextDecoder().decode(this._buf) : "";
    }
    get response() {
      if (this._native) return this._native.response;
      if (this.readyState !== 4 || !this._buf) return this.responseType === "" || this.responseType === "text" ? "" : null;
      const type = this._mime || this.getResponseHeader("content-type") || "";
      switch (this.responseType) {
        case "arraybuffer": return this._buf;
        case "blob": return new Blob([this._buf], { type });
        case "json": try { return JSON.parse(new TextDecoder().decode(this._buf)); } catch { return null; }
        case "document": return new DOMParser().parseFromString(new TextDecoder().decode(this._buf), /xml/.test(type) ? "application/xml" : "text/html");
        default: return new TextDecoder().decode(this._buf);
      }
    }
    get responseXML() { return this._native ? this._native.responseXML : this.responseType === "document" ? this.response : null; }
    send(body) {
      if (this._native) return this._native.send(body);
      if (this.readyState !== 1 || this._sent) throw new DOMException("The object's state must be OPENED.", "InvalidStateError");
      this._sent = true;
      const method = this._method;
      const headers = this._headers.slice();
      if (body != null && !headers.some(([k]) => k.toLowerCase() === "content-type") && bodyType(body)) headers.push(["Content-Type", bodyType(body)]);
      this._fire("loadstart");
      let timer = 0;
      if (this.timeout > 0) timer = setTimeout(() => {
        if (this.readyState === 4 || this._aborted) return;
        this._aborted = true;
        this.readyState = 4;
        this._fire("readystatechange");
        this._fire("timeout");
        this._fire("loadend");
      }, this.timeout);
      toBuffer(method === "GET" || method === "HEAD" ? null : body)
        .then((buf) => call("fetch", { url: this._url, method, headers, body: buf, referrer: pageUrl, kind: "xhr" }, buf ? [buf] : []))
        .then((r) => {
          clearTimeout(timer);
          if (this._aborted) return;
          this.status = r.status;
          this.statusText = r.statusText || "";
          this.responseURL = r.url;
          this._resHeaders = r.headers;
          this._state(2);
          this._buf = r.body || new ArrayBuffer(0);
          this._state(3);
          const n = this._buf.byteLength;
          this._fire("progress", n, n);
          this._state(4);
          this._fire("load", n, n);
          this._fire("loadend", n, n);
        }, () => {
          clearTimeout(timer);
          if (this._aborted) return;
          this.readyState = 4;
          this._fire("readystatechange");
          this._fire("error");
          this._fire("loadend");
        });
    }
  }
  Object.assign(EngineXHR, { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 });
  Object.assign(EngineXHR.prototype, { UNSENT: 0, OPENED: 1, HEADERS_RECEIVED: 2, LOADING: 3, DONE: 4 });
  window.XMLHttpRequest = EngineXHR;

  // ---- WebSocket --------------------------------------------------------------
  let wsSeq = 0;
  class EngineWebSocket extends EventTarget {
    constructor(url, protocols) {
      super();
      let u = abs(url).replace(/^http/i, "ws");
      if (!/^wss?:/i.test(u)) throw new DOMException("The URL's scheme must be either 'ws' or 'wss'.", "SyntaxError");
      this.url = u;
      this.readyState = 0;
      this.protocol = "";
      this.extensions = "";
      this.bufferedAmount = 0;
      this.binaryType = "blob";
      this.onopen = this.onmessage = this.onclose = this.onerror = null;
      this._id = "ws" + ++wsSeq;
      listeners.set("ws:" + this._id, (ev) => this._event(ev));
      post("ws-open", { id: this._id, url: u, protocols: protocols == null ? [] : [].concat(protocols).map(String) });
    }
    _emit(ev) {
      this.dispatchEvent(ev);
      const fn = this["on" + ev.type];
      if (typeof fn === "function") { try { fn.call(this, ev); } catch (e) { setTimeout(() => { throw e; }); } }
    }
    _event(ev) {
      if (ev.kind === "open") { this.readyState = 1; this.protocol = ev.protocol || ""; this._emit(new Event("open")); }
      else if (ev.kind === "message") {
        let data = ev.data;
        if (data instanceof ArrayBuffer && this.binaryType === "blob") data = new Blob([data]);
        this._emit(new MessageEvent("message", { data, origin: new URL(this.url).origin }));
      } else if (ev.kind === "error") { this._emit(new Event("error")); }
      else if (ev.kind === "close") {
        if (this.readyState === 3) return;
        this.readyState = 3;
        listeners.delete("ws:" + this._id);
        this._emit(new CloseEvent("close", { code: ev.code || 1006, reason: ev.reason || "", wasClean: !!ev.clean }));
      }
    }
    send(data) {
      if (this.readyState === 0) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
      if (this.readyState !== 1) return;
      if (typeof data === "string") { post("ws-send", { id: this._id, data }); return; }
      toBuffer(data).then((buf) => post("ws-send", { id: this._id, data: buf }, [buf]));
    }
    close(code, reason) {
      if (this.readyState >= 2) return;
      this.readyState = 2;
      post("ws-close", { id: this._id, code, reason });
    }
  }
  Object.assign(EngineWebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  Object.assign(EngineWebSocket.prototype, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  window.WebSocket = EngineWebSocket;

  if (navigator.sendBeacon) {
    navigator.sendBeacon = function sendBeacon(url, data) {
      engineFetch(abs(url), { method: "POST", body: data == null ? null : data }).catch(() => {});
      return true;
    };
  }

  // ---- Cookies and storage --------------------------------------------------
  // document.cookie for this page: the engine's jar (no HttpOnly cookies),
  // refreshed with every answer from the engine.
  let cookieString = typeof C.cookies === "string" ? C.cookies : "";
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get() { return cookieString; },
    set(value) {
      value = String(value);
      const first = value.split(";")[0];
      const eq = first.indexOf("=");
      const name = (eq < 0 ? "" : first.slice(0, eq)).trim();
      const gone = /;\s*max-age\s*=\s*(-|0\b)/i.test(value) || /;\s*expires\s*=\s*([^;]+)/i.test(value) && Date.parse(RegExp.$1) < Date.now();
      const parts = cookieString ? cookieString.split("; ").filter((p) => p.slice(0, p.indexOf("=") < 0 ? p.length : p.indexOf("=")) !== name) : [];
      if (!gone) parts.push(first.trim());
      cookieString = parts.join("; ");
      post("cookie", { url: pageUrl, value });
    },
  });

  function makeStorage(initial, persist) {
    const map = new Map(Object.entries(initial || {}));
    let timer = 0;
    const changed = () => {
      if (!persist) return;
      clearTimeout(timer);
      timer = setTimeout(() => post("storage", { url: pageUrl, data: Object.fromEntries(map) }), 200);
    };
    const api = {
      getItem(k) { k = String(k); return map.has(k) ? map.get(k) : null; },
      setItem(k, v) { map.set(String(k), String(v)); changed(); },
      removeItem(k) { map.delete(String(k)); changed(); },
      clear() { map.clear(); changed(); },
      key(i) { return [...map.keys()][i] ?? null; },
      get length() { return map.size; },
    };
    return new Proxy(api, {
      get(t, p) {
        if (p in t) { const v = t[p]; return typeof v === "function" ? v.bind(t) : v; }
        return typeof p === "string" && map.has(p) ? map.get(p) : undefined;
      },
      set(t, p, v) { t.setItem(p, v); return true; },
      deleteProperty(t, p) { t.removeItem(p); return true; },
      has(t, p) { return p in t || map.has(p); },
      ownKeys() { return [...map.keys()]; },
      getOwnPropertyDescriptor(t, p) { return map.has(p) ? { value: map.get(p), enumerable: true, configurable: true, writable: true } : undefined; },
    });
  }
  const local = makeStorage(C.storage, true);
  const session = makeStorage({}, false);
  try { Object.defineProperty(window, "localStorage", { configurable: true, get: () => local }); } catch {}
  try { Object.defineProperty(window, "sessionStorage", { configurable: true, get: () => session }); } catch {}

  // ---- The address the page thinks it's on ----------------------------------
  // The frame stays on about:srcdoc; pushState/replaceState with a URL change
  // the <base> (so relative addresses follow) and the engine's address bar.
  function baseEl() {
    let b = document.querySelector("base[data-lx]");
    if (!b) { b = document.createElement("base"); b.setAttribute("data-lx", ""); (document.head || document.documentElement).prepend(b); }
    return b;
  }
  function setVirtual(url, how, state) {
    pageUrl = url;
    try { baseEl().href = url; } catch {}
    let clone = null;
    try { clone = structuredClone(state === undefined ? null : state); } catch {}
    if (how) post("url", { url, how, state: clone, title: document.title });
  }
  const H = History.prototype;
  const nativeReplace = H.replaceState;
  function virtualUrl(u) {
    if (u === undefined || u === null || u === "") return null;
    try { return new URL(String(u), pageUrl).href; } catch { return null; }
  }
  // The engine keeps the page's history entries (the console's Back and
  // Forward); the frame's own history only holds the current state, so the
  // page doesn't add entries to the browser tab's history.
  H.pushState = function pushState(state, title, url) {
    nativeReplace.call(this, state, title);
    setVirtual(virtualUrl(url) || pageUrl, "push", state);
  };
  H.replaceState = function replaceState(state, title, url) {
    nativeReplace.call(this, state, title);
    setVirtual(virtualUrl(url) || pageUrl, "replace", state);
  };
  // Back/Forward between entries this page pushed: no reload, a popstate.
  listeners.set("traverse", (d) => {
    const before = pageUrl;
    setVirtual(d.url, "");
    try { nativeReplace.call(history, d.state, ""); } catch {}
    window.dispatchEvent(new PopStateEvent("popstate", { state: d.state }));
    const a = new URL(before), b = new URL(d.url);
    if (a.hash !== b.hash && a.pathname === b.pathname && a.search === b.search) window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: before, newURL: d.url }));
  });

  // ---- Leaving the page -------------------------------------------------------
  function samePage(dest) {
    try {
      const a = new URL(dest), b = new URL(pageUrl);
      return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
    } catch { return false; }
  }
  function scrollToHash(hash) {
    const id = decodeURIComponent(String(hash || "").slice(1));
    if (!id) { window.scrollTo(0, 0); return; }
    const el = document.getElementById(id) || document.getElementsByName(id)[0];
    if (el) el.scrollIntoView();
  }
  function formPayload(form, submitter) {
    let data;
    try { data = new FormData(form, submitter || undefined); } catch { data = new FormData(form); }
    const enctype = (submitter && submitter.getAttribute("formenctype")) || form.getAttribute("enctype") || "application/x-www-form-urlencoded";
    return { data, enctype: enctype.toLowerCase() };
  }
  async function navigateTo(url, opts = {}) {
    let body = null, contentType = "";
    if (opts.form) {
      const { data, enctype } = opts.form;
      if (enctype === "multipart/form-data") {
        const r = new NativeResponse(data);
        body = await r.arrayBuffer();
        contentType = r.headers.get("content-type") || "";
      } else if (enctype === "text/plain") {
        body = new TextEncoder().encode([...data].map(([k, v]) => k + "=" + (typeof v === "string" ? v : v.name)).join("\r\n")).buffer;
        contentType = "text/plain";
      } else {
        const p = new URLSearchParams();
        for (const [k, v] of data) p.append(k, typeof v === "string" ? v : v.name);
        body = new TextEncoder().encode(p.toString()).buffer;
        contentType = "application/x-www-form-urlencoded";
      }
    }
    post("navigate", { url, method: opts.method || "GET", body, contentType, newTab: !!opts.newTab, replace: !!opts.replace, download: opts.download || "", referrer: pageUrl }, body ? [body] : []);
  }
  window.open = function open(url) {
    if (url !== undefined && url !== null && String(url) !== "" && String(url) !== "about:blank") navigateTo(abs(url), { newTab: true });
    return null;
  };
  // Links and forms the page didn't handle itself. Bubble phase, on window:
  // the page's own handlers run first and may cancel.
  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = e.target && e.target.closest && e.target.closest("a[href], area[href]");
    if (!a) return;
    const href = a.href;
    if (!HTTP.test(href)) return;
    const target = (a.getAttribute("target") || "").toLowerCase();
    const download = a.hasAttribute("download");
    const newTab = target === "_blank" || e.ctrlKey || e.metaKey || e.shiftKey;
    e.preventDefault();
    if (!download && !newTab && samePage(href) && new URL(href).hash) { scrollToHash(new URL(href).hash); return; }
    navigateTo(href, { newTab, download: download ? (a.getAttribute("download") || "download") : "" });
  });
  window.addEventListener("submit", (e) => {
    if (e.defaultPrevented) return;
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    const submitter = e.submitter;
    const method = ((submitter && submitter.getAttribute("formmethod")) || form.getAttribute("method") || "get").toLowerCase();
    if (method === "dialog") return;
    const action = abs((submitter && submitter.getAttribute("formaction")) || form.getAttribute("action") || pageUrl);
    if (!HTTP.test(action)) return;
    e.preventDefault();
    const target = ((submitter && submitter.getAttribute("formtarget")) || form.getAttribute("target") || "").toLowerCase();
    const payload = formPayload(form, submitter);
    if (method === "post") { navigateTo(action, { method: "POST", form: payload, newTab: target === "_blank" }); return; }
    const u = new URL(action);
    u.search = new URLSearchParams([...payload.data].map(([k, v]) => [k, typeof v === "string" ? v : v.name])).toString();
    navigateTo(u.href, { newTab: target === "_blank" });
  });
  // form.submit() skips the submit event.
  const nativeSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function submit() {
    const method = (this.getAttribute("method") || "get").toLowerCase();
    const action = abs(this.getAttribute("action") || pageUrl);
    if (!HTTP.test(action) || method === "dialog") return nativeSubmit.call(this);
    const payload = formPayload(this, null);
    const newTab = (this.getAttribute("target") || "").toLowerCase() === "_blank";
    if (method === "post") { navigateTo(action, { method: "POST", form: payload, newTab }); return; }
    const u = new URL(action);
    u.search = new URLSearchParams([...payload.data].map(([k, v]) => [k, typeof v === "string" ? v : v.name])).toString();
    navigateTo(u.href, { newTab });
  };

  // The page's scripts can't be stopped from assigning to the real location
  // (it is unforgeable, and the Navigation API sends no event from an opaque
  // origin), so the engine rewrites location.* and document.URL in scripts
  // to window.__lxLoc: the address the page is really on, and a way out that
  // goes through the engine. (If a script still navigates the frame itself,
  // the engine's wrapper blocks it with its Content-Security-Policy.)
  function go(value, replace) {
    const url = virtualUrl(value) || pageUrl;
    if (!HTTP.test(url)) { if (/^javascript:/i.test(url)) return; return; }
    const u = new URL(url);
    if (samePage(url) && u.hash !== new URL(pageUrl).hash && u.hash) { setHash(u.hash); return; }
    navigateTo(url, { replace });
  }
  function setHash(hash) {
    const before = pageUrl;
    const u = new URL(pageUrl);
    u.hash = hash;
    if (u.href === before) return;
    setVirtual(u.href, "replace");
    scrollToHash(u.hash);
    window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: before, newURL: u.href }));
  }
  const part = (name) => ({
    get() { try { return new URL(pageUrl)[name]; } catch { return ""; } },
    set(value) {
      if (name === "hash") { setHash(String(value)); return; }
      try { const u = new URL(pageUrl); u[name] = value; go(u.href); } catch {}
    },
    enumerable: true,
  });
  const lxLoc = {};
  for (const name of ["pathname", "search", "hash", "host", "hostname", "port", "protocol"]) Object.defineProperty(lxLoc, name, part(name));
  Object.defineProperties(lxLoc, {
    href: { get() { return pageUrl; }, set(value) { go(value); }, enumerable: true },
    origin: { get() { try { return new URL(pageUrl).origin; } catch { return "null"; } }, enumerable: true },
    assign: { value(url) { go(url); } },
    replace: { value(url) { go(url, true); } },
    reload: { value() { post("reload", {}); } },
    toString: { value() { return pageUrl; } },
    valueOf: { value() { return lxLoc; } },
    ancestorOrigins: { get() { return location.ancestorOrigins; } },
  });
  Object.defineProperty(window, "__lxLoc", { value: lxLoc });

  // ---- Addresses on elements ----------------------------------------------------
  // The engine moved the page's own <img src> (and the like) to data-lx-*
  // attributes; these load them, and any the page's scripts set later, from
  // the engine as blob: URLs made in this frame.
  const blobs = new Map();   // real URL -> Promise<blob: URL or "">
  function resource(url, kind) {
    url = abs(url);
    if (!HTTP.test(url)) return Promise.resolve(url);
    const key = kind + " " + url;
    if (!blobs.has(key)) {
      blobs.set(key, call("res", { url, kind, referrer: pageUrl }).then((r) => {
        if (!r || !r.body) return "";
        return createObjectURL(new Blob([r.body], { type: r.type || "" }));
      }, () => ""));
    }
    return blobs.get(key);
  }
  const REAL = new WeakMap();   // element -> { attr: real value }
  const realOf = (el) => { let m = REAL.get(el); if (!m) { m = {}; REAL.set(el, m); } return m; };
  const nativeSetAttribute = Element.prototype.setAttribute;
  const nativeGetAttribute = Element.prototype.getAttribute;
  const nativeRemoveAttribute = Element.prototype.removeAttribute;

  function kindFor(el, attr) {
    const tag = el.localName;
    if (tag === "script") return "script";
    if (tag === "link") return /\bstylesheet\b/i.test(el.rel || nativeGetAttribute.call(el, "rel") || "") ? "css" : "skip";
    if (tag === "iframe" || tag === "frame") return "frame";
    return "media";
  }
  function srcsetUrls(value) {
    return String(value).split(/,(?=\s*\S)/).map((part) => {
      const bits = part.trim().split(/\s+/);
      return { url: bits[0], rest: bits.slice(1).join(" ") };
    }).filter((p) => p.url);
  }
  // Points el's attr at the engine's copy of value (a real address).
  function load(el, attr, value) {
    const real = realOf(el);
    real[attr] = value;
    const kind = kindFor(el, attr);
    if (kind === "skip") return;
    if (kind === "frame") {
      const url = abs(value);
      if (!HTTP.test(url)) { nativeSetAttribute.call(el, attr, value); return; }
      call("frame", { url, referrer: pageUrl }).then((html) => { if (real[attr] === value) el.srcdoc = html; }, () => {});
      return;
    }
    if (attr === "srcset") {
      const parts = srcsetUrls(value);
      Promise.all(parts.map((p) => resource(p.url, kind))).then((urls) => {
        if (real[attr] !== value) return;
        nativeSetAttribute.call(el, "srcset", parts.map((p, i) => urls[i] ? urls[i] + (p.rest ? " " + p.rest : "") : "").filter(Boolean).join(", "));
      });
      return;
    }
    resource(value, kind).then((url) => {
      if (real[attr] !== value) return;
      if (url) nativeSetAttribute.call(el, attr, url);
      else if (kind === "script" || kind === "css") el.dispatchEvent(new Event("error"));
    });
  }
  const URL_ATTRS = {
    img: ["src", "srcset"], source: ["src", "srcset"], video: ["src", "poster"], audio: ["src"],
    track: ["src"], input: ["src"], script: ["src"], link: ["href"], iframe: ["src"], frame: ["src"], embed: ["src"],
  };
  const handles = (el, attr) => {
    const list = URL_ATTRS[el.localName];
    return !!list && list.includes(String(attr).toLowerCase()) && el.namespaceURI === "http://www.w3.org/1999/xhtml";
  };
  Element.prototype.setAttribute = function setAttribute(name, value) {
    const n = String(name).toLowerCase();
    if (handles(this, n) && value != null && String(value) !== "" && !/^(data|blob|about|javascript):/i.test(String(value))) {
      load(this, n, String(value));
      return;
    }
    return nativeSetAttribute.call(this, name, value);
  };
  Element.prototype.getAttribute = function getAttribute(name) {
    const n = String(name).toLowerCase();
    const real = handles(this, n) && REAL.get(this);
    if (real && real[n] !== undefined) return real[n];
    return nativeGetAttribute.call(this, name);
  };
  Element.prototype.removeAttribute = function removeAttribute(name) {
    const real = REAL.get(this);
    if (real) delete real[String(name).toLowerCase()];
    return nativeRemoveAttribute.call(this, name);
  };
  function hookProperty(proto, prop, attr) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || !desc.set) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get() {
        const real = REAL.get(this);
        if (real && real[attr] !== undefined) return attr === "srcset" ? real[attr] : abs(real[attr]);
        return desc.get.call(this);
      },
      set(value) {
        const v = String(value);
        if (v && !/^(data|blob|about|javascript):/i.test(v)) load(this, attr, v);
        else desc.set.call(this, value);
      },
    });
  }
  hookProperty(HTMLImageElement.prototype, "src", "src");
  hookProperty(HTMLImageElement.prototype, "srcset", "srcset");
  hookProperty(HTMLSourceElement.prototype, "src", "src");
  hookProperty(HTMLSourceElement.prototype, "srcset", "srcset");
  hookProperty(HTMLMediaElement.prototype, "src", "src");
  hookProperty(HTMLVideoElement.prototype, "poster", "poster");
  hookProperty(HTMLScriptElement.prototype, "src", "src");
  hookProperty(HTMLLinkElement.prototype, "href", "href");
  hookProperty(HTMLIFrameElement.prototype, "src", "src");
  hookProperty(HTMLInputElement.prototype, "src", "src");
  hookProperty(HTMLTrackElement.prototype, "src", "src");
  hookProperty(HTMLEmbedElement.prototype, "src", "src");

  // Image() and Audio() constructors set src through the hooks above.
  // data-lx-* attributes from the engine's rewrite, and elements added later
  // with real addresses in their markup (innerHTML).
  function adopt(el) {
    if (el.nodeType !== 1) return;
    const list = URL_ATTRS[el.localName];
    if (list) {
      for (const attr of list) {
        const moved = nativeGetAttribute.call(el, "data-lx-" + attr);
        if (moved !== null) {
          nativeRemoveAttribute.call(el, "data-lx-" + attr);
          load(el, attr, moved);
          continue;
        }
        const v = nativeGetAttribute.call(el, attr);
        if (v && (el.localName !== "script" && el.localName !== "link") && !/^(data|blob|about|javascript):/i.test(v) && !(REAL.get(el) || {})[attr]) {
          if (el.localName === "iframe" || el.localName === "frame" || HTTP.test(abs(v))) load(el, attr, v);
        }
      }
    }
    const bg = nativeGetAttribute.call(el, "data-lx-style");
    if (bg !== null) {
      nativeRemoveAttribute.call(el, "data-lx-style");
      call("css", { text: bg, referrer: pageUrl }).then((css) => { el.style.cssText = css; }, () => {});
    }
  }
  function adoptTree(root) {
    adopt(root);
    if (root.querySelectorAll) root.querySelectorAll("[data-lx-src],[data-lx-srcset],[data-lx-poster],[data-lx-href],[data-lx-style],img[src],img[srcset],source,video[src],audio[src],iframe[src],embed[src],input[type=image][src]").forEach(adopt);
  }
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "childList") r.addedNodes.forEach((n) => { if (n.nodeType === 1) adoptTree(n); });
      else if (r.type === "attributes" && r.attributeName && r.attributeName.startsWith("data-lx-")) adopt(r.target);
    }
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-lx-src", "data-lx-srcset", "data-lx-poster", "data-lx-href", "data-lx-style"] });
  if (document.documentElement) adoptTree(document.documentElement);

  // <style> elements and inline styles added by scripts with url(...) in them.
  // (The page's own were rewritten by the engine before it opened.)

  // ---- Reports to the engine ------------------------------------------------
  let lastTitle = null;
  function report() {
    if (document.title === lastTitle) return;
    lastTitle = document.title;
    post("title", { title: document.title });
  }
  setInterval(report, 1000);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", report, { once: true });
  else report();
  // Buttons on the engine's own pages (errors, blocked sites).
  document.addEventListener("click", (e) => {
    const b = e.target && e.target.closest && e.target.closest("[data-lx-action]");
    if (b) post("action", { name: b.getAttribute("data-lx-action") });
  });
  window.addEventListener("keydown", (e) => {
    // Alt+Left / Alt+Right go back and forward, as in a browser.
    if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) post("key", { key: e.key });
  });
}
