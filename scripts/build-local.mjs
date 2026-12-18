// Builds the local engine (local/engine.js + local/frame.js) into ONE script,
// dist/local/saints-local.js, for the downloaded Saints Service file
// (viztrrx/work-service web/offline.js). It holds everything the engine
// needs, so the file asks no web origin for code:
//   public/blocked.js    what the proxy won't open (window.saintsBlock)
//   public/youtube.js    YouTube → Invidious (window.saintsYouTube)
//   public/config.js     the Wisp server (wispUrl)
//   libcurl.js           curl in WebAssembly, wasm included (libcurl_full.js)
//   local/frame.js       the script every proxied page starts with
//   local/engine.js      window.SaintsLocalProxy
//
// Run by scripts/build.mjs (pnpm build) and on its own:
//   node scripts/build-local.mjs [--out <dir>]
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LOCAL_FILE = "local/saints-local.js";

function libcurlFull() {
  // libcurl.js is a dependency of @mercuryworkshop/libcurl-transport; pnpm
  // keeps it next to the transport's real folder.
  const transport = realpathSync(join(ROOT, "node_modules/@mercuryworkshop/libcurl-transport"));
  return join(transport, "../../libcurl.js/libcurl_full.js");
}

export async function localEngineSource() {
  const read = (file) => readFile(join(ROOT, file), "utf8");
  const [engine, frame, blocked, youtube, config, libcurl] = await Promise.all([
    read("local/engine.js"), read("local/frame.js"), read("public/blocked.js"), read("public/youtube.js"), read("public/config.js"),
    readFile(libcurlFull(), "utf8"),
  ]);
  const cfg = new Function(config + "\n;return _CONFIG;")();
  if (!cfg || !/^wss?:\/\//.test(cfg.wispUrl || "")) throw new Error("public/config.js has no wispUrl");
  const frameFn = frame.slice(frame.indexOf("function saintsLocalFrame"));
  const engineFn = engine.slice(engine.indexOf("function saintsLocalEngine"));
  if (!frameFn.startsWith("function") || !engineFn.startsWith("function")) throw new Error("local/frame.js or local/engine.js lost its main function");
  if (/<\/script/i.test(frameFn)) throw new Error("local/frame.js must not contain </script");
  const pkg = JSON.parse(await readFile(join(dirname(libcurlFull()), "package.json"), "utf8"));
  return [
    "// Saints Search local engine (viztrrx/frontend local/, built by scripts/build-local.mjs).",
    "// Includes libcurl.js " + pkg.version + " (LGPL-3.0-or-later, https://github.com/ading2210/libcurl.js).",
    blocked,
    youtube,
    "(" + engineFn.trim() + ")(" + JSON.stringify(frameFn.trim()) + ", " + JSON.stringify(libcurl) + ", " + JSON.stringify({ wispUrl: cfg.wispUrl }) + ");",
    "",
  ].join("\n");
}

// out: the site's output folder (a file: URL or a path).
export async function buildLocal(out) {
  const dir = typeof out === "string" ? pathToFileURL(resolve(out) + "/") : out;
  const target = new URL(LOCAL_FILE, dir);
  await mkdir(new URL("./", target), { recursive: true });
  const code = await localEngineSource();
  await writeFile(target, code);
  return { path: fileURLToPath(target), bytes: Buffer.byteLength(code) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf("--out");
  const { path, bytes } = await buildLocal(i > 0 ? process.argv[i + 1] : join(ROOT, "dist"));
  console.log("Local engine written to " + path + " (" + (bytes / 1048576).toFixed(1) + " MB)");
}
