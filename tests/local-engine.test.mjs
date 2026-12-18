import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { localEngineSource } from "../scripts/build-local.mjs";

// The local engine (local/engine.js), built the way the downloaded file gets it.
const source = await localEngineSource();
function load() {
  const window = { console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder };
  window.window = window;
  vm.runInNewContext(source, window);
  return window.SaintsLocalProxy;
}
const px = load();
const { CookieJar, queryToUrl, rewriteJs } = px._internals;

test("local engine bundle defines SaintsLocalProxy with the configured Wisp server", () => {
  assert.equal(typeof px.create, "function");
  assert.match(px.defaultWispUrl, /^wss?:\/\//);
  assert.equal(px.wispUrl, px.defaultWispUrl);
  assert.ok(source.includes("saintsLocalFrame"), "frame script is bundled");
  assert.ok(source.length > 1_000_000, "libcurl.js is bundled");
  assert.ok(/^[\x00-\x7f]*$/.test(source.slice(0, 5000)), "header is ASCII");
});

test("cookie jar keeps domain, path, secure and HttpOnly rules", () => {
  const jar = new CookieJar();
  jar.set("a=1; Path=/", "https://example.com/x");
  jar.set("b=2; Path=/shop", "https://example.com/shop/item");
  jar.set("c=3; Domain=example.com", "https://example.com/");
  jar.set("h=4; HttpOnly", "https://example.com/");
  jar.set("s=5; Secure", "https://example.com/");
  assert.equal(jar.get("https://example.com/shop/cart"), "b=2; a=1; c=3; h=4; s=5");
  assert.equal(jar.get("https://example.com/", true), "a=1; c=3; s=5", "scripts don't see HttpOnly");
  assert.equal(jar.get("https://www.example.com/"), "c=3", "domain cookie reaches subdomains");
  assert.equal(jar.get("http://example.com/"), "a=1; c=3; h=4", "Secure cookies stay off http");
  jar.set("a=gone; Max-Age=0; Path=/", "https://example.com/");
  assert.ok(!jar.get("https://example.com/").includes("a="), "Max-Age=0 deletes");
  jar.set("x=1; Domain=other.com", "https://example.com/");
  assert.equal(jar.get("https://other.com/"), "", "a site can't set cookies for another");
});

test("address bar text becomes an address or a DuckDuckGo search", () => {
  assert.equal(queryToUrl("example.com"), "https://example.com/");
  assert.equal(queryToUrl("http://example.com/a?b"), "http://example.com/a?b");
  assert.match(queryToUrl("how to tie a tie"), /^https:\/\/html\.duckduckgo\.com\/html\/\?q=how%20to%20tie%20a%20tie$/);
  assert.equal(queryToUrl("   "), "");
});

test("page scripts read and change location through the engine", () => {
  assert.equal(rewriteJs("location.href = '/a'"), "__lxLoc.href = '/a'");
  assert.equal(rewriteJs("window.location = u"), "__lxLoc.href= u");
  assert.equal(rewriteJs("location = u"), "__lxLoc.href= u");
  assert.equal(rewriteJs("let x = document.URL"), "let x = __lxLoc.href");
  assert.equal(rewriteJs("window.location.assign(u)"), "__lxLoc.assign(u)");
  assert.equal(rewriteJs("var location = 1"), "var location = 1", "declarations are left alone");
  assert.equal(rewriteJs("a.location.href"), "a.location.href", "other objects' location is left alone");
  assert.equal(rewriteJs("if (location == x) y()"), "if (location == x) y()");
});
