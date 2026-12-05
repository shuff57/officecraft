#!/usr/bin/env python3
"""LeftHandDev web build post-step: loading bar + Cache Storage for the OfficeCraft wasm.

Usage:  scripts/lhd-web-postbuild.py <dist-dir> [--precompress]

Run it on the output of `trunk build --release --dist <dir>` before copying the folder to the server.

What it does
  1. Replaces the start-up line Trunk generates in <dist>/index.html,
         const wasm = await init({ module_or_path: './officecraft-<hash>_bg.wasm' });
     with a loader that
       - streams the download and fills the <progress id="lhd_prog"> bar, the percentage (#lhd_pct) and the status line
         (#lhd_status) that live in the repo's index.html loading screen, and shows the first-visit note (#lhd_note);
       - keeps the finished file in the browser's Cache Storage ("lhd-officecraft"), because the normal HTTP cache often
         refuses entries as large as this ~190 MB wasm. Repeat visits start without a download. Older builds' entries
         are removed, since the file name carries a hash.
     If anything about the cache fails the page falls back to the plain URL, exactly as Trunk wrote it.
  2. With --precompress, writes <wasm>.br (brotli 11, about 45 MB; takes several minutes) and <wasm>.zst beside the wasm.
     The server must serve them (Caddy: `file_server { precompressed br zstd gzip }`).

The script fails loudly when the expected line is not found (a Trunk upgrade changed its output), instead of shipping a
page without the loader. It is idempotent: running it twice leaves the page as it was.
"""
import os
import re
import subprocess
import sys

LOADER = r"""// LeftHandDev: loading bar + the ~WASM_MB MB program file (about 45 MB on the wire) kept in the browser's Cache Storage,
// because the normal HTTP cache often refuses entries this big. Repeat visits start without a download.
// The file name carries a hash, so a new build is a new entry; older entries are removed.
const WASM_RAW_BYTES = WASM_BYTES; // size after the browser unpacks it; used only for the percentage
const $lhd = id => document.getElementById(id);
function lhdStatus(text, pct) {
  const s = $lhd('lhd_status'), n = $lhd('lhd_pct'), b = $lhd('lhd_prog');
  if (s && text) s.textContent = text;
  if (pct === null) { if (b) b.style.display = 'none'; if (n) n.textContent = ''; }
  else if (typeof pct === 'number') { if (b) { b.style.display = 'block'; b.value = pct; } if (n) n.textContent = pct + '%'; }
}
async function wasmSource(url) {
  const abs = new URL(url, location.href).href;
  let cache = null;
  try { if (self.caches) cache = await caches.open('lhd-officecraft'); } catch (e) {}
  try { const hit = cache && await cache.match(abs); if (hit) { lhdStatus('Starting OfficeCraft…', null); return { source: hit, done: Promise.resolve() }; } } catch (e) {}
  const t0 = performance.now();
  lhdStatus('Downloading OfficeCraft', 0);
  const note = $lhd('lhd_note'); if (note) note.style.display = 'block';
  const r = await fetch(abs);
  if (!r.ok) throw new Error('wasm ' + r.status);
  const reader = r.body.getReader(); let got = 0, last = -1, raf = 0;
  const stream = new ReadableStream({
    async pull(ctl) {
      const { done, value } = await reader.read();
      if (done) { lhdStatus('Starting OfficeCraft…', 100); console.info('[LHD] OfficeCraft download took ' + ((performance.now() - t0) / 1000).toFixed(1) + ' s'); ctl.close(); return; }
      got += value.byteLength;
      const pct = Math.min(99, Math.floor(got * 100 / WASM_RAW_BYTES));
      if (pct !== last) { last = pct; lhdStatus(null, pct); }
      ctl.enqueue(value);
    },
    cancel(why) { return reader.cancel(why); }
  });
  const resp = new Response(stream, { headers: { 'Content-Type': 'application/wasm' } });
  let done = Promise.resolve();
  if (cache) { const copy = resp.clone(); done = cache.put(abs, copy).then(async () => { for (const k of await cache.keys()) if (k.url !== abs) await cache.delete(k); }).catch(() => {}); }
  return { source: resp, done };
}
let lhdWasm;
try { lhdWasm = await wasmSource('./WASM_FILE'); } catch (e) { console.warn('[LHD] wasm loader fell back', e); lhdWasm = { source: './WASM_FILE', done: Promise.resolve() }; }
const wasm = await init({ module_or_path: lhdWasm.source });
lhdWasm.done.then(() => lhdStatus('Starting OfficeCraft…', null));"""


def main() -> int:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    flags = [a for a in sys.argv[1:] if a.startswith("--")]
    if len(args) != 1 or any(f != "--precompress" for f in flags):
        print(__doc__)
        return 2
    dist = args[0]
    index = os.path.join(dist, "index.html")
    html = open(index, encoding="utf-8").read()
    if "lhdWasm" in html:
        print("index.html already has the loader; nothing to do")
        wasm_name = re.search(r"wasmSource\('\./([^']+_bg\.wasm)'\)", html).group(1)
    else:
        m = re.search(r"const wasm = await init\(\{ module_or_path: '\./([^']+_bg\.wasm)' \}\);", html)
        if not m:
            print("ERROR: the Trunk start-up line was not found in index.html; update this script for the new Trunk output", file=sys.stderr)
            return 1
        wasm_name = m.group(1)
        size = os.path.getsize(os.path.join(dist, wasm_name))
        loader = LOADER.replace("WASM_FILE", wasm_name).replace("WASM_BYTES", str(size)).replace("~WASM_MB", "~%d" % round(size / 1048576))
        html = html.replace(m.group(0), loader)
        if 'id="lhd_prog"' not in html:
            print("WARNING: index.html has no loading-bar markup (#lhd_prog); the loader still caches but shows no bar", file=sys.stderr)
        open(index, "w", encoding="utf-8").write(html)
        print("loader added; wasm %s, %d bytes" % (wasm_name, size))
    if "--precompress" in flags:
        src = os.path.join(dist, wasm_name)
        subprocess.run(["brotli", "-q", "11", "-w", "24", "-k", "-f", src, "-o", src + ".br"], check=True)
        subprocess.run(["zstd", "-19", "--zstd=wlog=23", "-q", "-k", "-f", src, "-o", src + ".zst"], check=True)
        print("wrote %s.br and %s.zst" % (wasm_name, wasm_name))
    return 0


if __name__ == "__main__":
    sys.exit(main())
