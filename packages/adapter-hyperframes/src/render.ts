/**
 * Hyperframes render() — real recording via Playwright + ffmpeg.
 *
 * Per-frame strategy (orchestrator already loops per node and concats):
 *   1. Launch chromium headless at the configured resolution
 *   2. recordVideo into a tmp dir
 *   3. file:// load the frame HTML
 *   4. wait `durationSec` so any opening animation completes + plays
 *   5. close → playwright dumps a webm
 *   6. ffmpeg transmux/encode the webm to mp4 at `outputPath`
 *
 * Upstream Hyperframes was never required at runtime for this adapter —
 * our generated HTML is plain inline-CSS+JS, chromium runs it as-is.
 */

import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  HtmlSceneOutput,
  RenderContext,
  RenderInput,
  RenderOutput,
} from '@html-video/core';
import { HtmlVideoError } from '@html-video/core';

const ADAPTER_VERSION = '0.2.0-playwright';

/** Real render: chromium records the page, ffmpeg transcodes to MP4. */
export async function render(input: RenderInput, ctx: RenderContext): Promise<RenderOutput> {
  const t0 = Date.now();
  ctx.onProgress?.(5, 'preparing');
  const outDir = dirname(input.config.outputPath);
  await mkdir(outDir, { recursive: true });
  if (ctx.signal?.aborted) throw new HtmlVideoError('cancelled', 'Aborted');

  // Resolve the source HTML path. Templates pass an absolute path already;
  // multi-frame `core` calls pass the per-frame HTML path the same way.
  if (!existsSync(input.template.sourcePath)) {
    throw new HtmlVideoError(
      'template-invalid',
      `Source HTML not found: ${input.template.sourcePath}`,
    );
  }

  let totalDuration =
    input.config.duration === 'auto' ? 5 : Math.max(0.5, Number(input.config.duration));
  const { width, height } = input.config.resolution;
  const fps = input.config.fps || 30;

  // Lazy-load playwright so the import cost only hits actual exports.
  ctx.onProgress?.(15, 'launching browser');
  const playwright = await import('playwright').catch((err) => {
    throw new HtmlVideoError(
      'render-failed',
      `playwright not installed (run \`pnpm install\` from the monorepo root). ${err instanceof Error ? err.message : err}`,
    );
  });

  const recordDir = await mkdtemp(join(tmpdir(), 'hv-render-'));
  let browser: import('playwright').Browser | undefined;
  let webmPath: string | undefined;
  let cleanupSrc: (() => Promise<void>) | undefined;
  // Wall-clock offset (ms) from when the webm starts recording to when we
  // actually start the animation, so ffmpeg can trim the dead opening lead-in.
  let leadInMs = 0;
  try {
    browser = await playwright.chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-blink-features=AutomationControlled',
        // Force software rasterization so CSS mix-blend-mode, SVG filters,
        // backdrop-filter, and other composited effects render consistently
        // on headless machines that have no GPU or whose GPU init silently
        // fails — without this flag those effects are often dropped entirely.
        '--disable-gpu',
        '--use-gl=swiftshader',
      ],
    });
    // recordVideo starts capturing the moment the context exists, so this is
    // the webm's t=0 reference.
    const tWebmStart = Date.now();
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      recordVideo: { dir: recordDir, size: { width, height } },
    });
    const page = await context.newPage();

    // Surface page errors to the console so render failures are diagnosable.
    page.on('pageerror', (err) => {
      console.error(`[hv-render] page error in ${input.template.sourcePath}: ${err.message}`);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.error(`[hv-render] console.error: ${msg.text()}`);
      }
    });

    // Only inject the CSS freeze for @keyframes animations via addInitScript.
    // We do NOT intercept gsap.timeline() here because GSAP internally reassigns
    // window.gsap during its wake() call, which silently discards any wrapper
    // patched onto gsap.timeline before that reassignment — leaving __timelines
    // empty. Also, animation-play-state:paused !important interferes with GSAP's
    // rAF ticker, causing gsap.set() inside DOMContentLoaded callbacks to
    // misbehave and all elements to end up in their final (opacity:1) state
    // even before recording starts. The GSAP pause is applied in a separate
    // evaluate() AFTER DOMContentLoaded so gsap.set() has already run correctly.
    await page.addInitScript(() => {
      // CSS freeze for @keyframes animations only (not GSAP).
      const style = document.createElement('style');
      style.id = '__hv_freeze';
      style.textContent =
        '*, *::before, *::after { animation-play-state: paused !important;' +
        ' -webkit-animation-play-state: paused !important; }';
      const attach = () => (document.head || document.documentElement).appendChild(style);
      if (document.head || document.documentElement) attach();
      else document.addEventListener('DOMContentLoaded', attach, { once: true });

      (window as unknown as { __hvUnfreeze?: () => void }).__hvUnfreeze = () => {
        document.getElementById('__hv_freeze')?.remove();
      };
    });

    ctx.onProgress?.(30, 'loading frame');
    // Multi-composition templates ship an entry index.html that only stitches
    // sub-scenes via `data-composition-src="compositions/x.html"`; loaded raw
    // over file:// the scenes never appear (chromium blocks file:// fetch, so
    // the studio's client-side fetch player can't run here). Inline the
    // composition files into the HTML up front so chromium records real motion
    // instead of an empty shell. Single-file templates pass through untouched.
    const prepared = await prepareSourceHtml(input.template.sourcePath, totalDuration);
    cleanupSrc = prepared.cleanup;
    const fileUrl = pathToFileURL(prepared.loadPath).href;
    // Wait only for the DOM + same-document scripts (GSAP, the inline player),
    // NOT `load` — `load` blocks on every external asset, and some templates
    // reference a cross-origin A-Roll video (e.g. an S3 mp4 with no CORS
    // header) that chromium retries for ~4s before giving up. Under `load`
    // those ~4s get recorded into the webm as a frozen first scene before the
    // timeline ever plays, so the clip opens on several dead seconds. Fonts are
    // awaited separately below (document.fonts.ready); GSAP is a synchronous
    // <head> script so it's ready at DOMContentLoaded.
    await page.goto(fileUrl, { waitUntil: 'domcontentloaded' });

    // Give DOMContentLoaded callbacks a tick to run (gsap.set() and
    // gsap.timeline() calls inside the template execute here).
    await page.waitForTimeout(100);

    // Pause GSAP immediately after DOMContentLoaded callbacks have run.
    // gsap.set() has now established the initial element state (opacity:0 etc).
    // Pausing globalTimeline here freezes GSAP before any tween advances,
    // so the long font-loading wait below doesn't let the animation run to
    // completion while we're waiting. We resume from t=0 later, atomically
    // with the CSS unfreeze, so recording starts at the true animation frame 0.
    await page
      .evaluate(() => {
        const gt = (window as unknown as { gsap?: { globalTimeline?: { pause?: () => unknown } } })
          .gsap?.globalTimeline;
        gt?.pause?.();
      })
      .catch(() => {});

    // Wait for all web fonts to finish loading BEFORE recording. Templates
    // pull display faces (Shrikhand, Libre Baskerville, Archivo Black, …) from
    // Google Fonts with `font-display: swap`, which paints text in a fallback
    // system font immediately and swaps in the real face once it downloads.
    // If we start recording before the swap, the video shows a visible flash:
    // the text renders in the fallback for the first frames, then the glyphs,
    // widths and weights snap to the intended font mid-clip.
    //
    // `document.fonts.ready` alone is NOT enough here, and this was the bug in
    // the first cut of this fix. We load the page with `domcontentloaded` (so a
    // CORS-blocked A-Roll video can't freeze the opening — see above), which
    // means at this point the Google Fonts <link> stylesheet has usually not
    // come back yet. Until that CSS arrives, its @font-face rules are not in
    // `document.fonts` at all, so `fonts.ready` sees an empty set and resolves
    // INSTANTLY — recording starts, then the CSS lands, the faces download, and
    // the swap happens mid-clip anyway. So we must, in order:
    //   1. wait for every stylesheet <link> to load (or error) — this is what
    //      actually registers the @font-face rules into document.fonts;
    //   2. explicitly fonts.load() each registered face — `display: swap` does
    //      NOT auto-download a face until something paints with it, and our
    //      off-screen/pre-animation text may not have triggered that yet;
    //   3. then await fonts.ready, plus one rAF, so layout settles on the real
    //      glyph metrics before frame 0.
    // Everything is capped so a slow/blocked font CDN can't stall forever —
    // worst case we fall back to the previous behavior for that one frame.
    ctx.onProgress?.(32, 'loading fonts');
    await page
      .evaluate(
        () =>
          new Promise<void>((resolve) => {
            const doc = document as Document & { fonts?: FontFaceSet };
            const fonts = doc.fonts;
            if (!fonts || typeof fonts.ready?.then !== 'function') {
              resolve();
              return;
            }

            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              // One more frame so the relayout on the real face is painted.
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
            };
            // Hard cap: a blocked CDN must never stall the render.
            const cap = setTimeout(finish, 8000);

            // 1. Wait for stylesheet <link>s to load (registers @font-face).
            const links = Array.from(
              document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
            );
            const linkDone = links.map((link) => {
              // An already-loaded sheet exposes cssRules without throwing.
              try {
                if (link.sheet && link.sheet.cssRules) return Promise.resolve();
              } catch {
                /* not ready yet — fall through to event wait */
              }
              return new Promise<void>((r) => {
                const done = () => r();
                link.addEventListener('load', done, { once: true });
                link.addEventListener('error', done, { once: true });
                // Per-link safety so one wedged link can't hold the batch.
                setTimeout(done, 6000);
              });
            });

            Promise.all(linkDone)
              .then(() => {
                // 2. Force every registered face to actually download. Under
                // `display: swap` the browser otherwise defers the fetch.
                const loads: Promise<unknown>[] = [];
                fonts.forEach((face) => {
                  try {
                    loads.push(face.load().catch(() => undefined));
                  } catch {
                    /* some faces reject load() pre-paint — ignore */
                  }
                });
                return Promise.all(loads);
              })
              // 3. Now ready() reflects the real face set.
              .then(() => fonts.ready)
              .then(() => {
                clearTimeout(cap);
                finish();
              })
              .catch(() => {
                clearTimeout(cap);
                finish();
              });
          }),
      )
      .catch(() => {});

    // Pages sometimes set up animations on the load tick — already handled
    // by the waitForTimeout(100) + pause above.

    // Probe the frame's own animation length so we never cut it off. A short
    // per-frame duration set by the user could be < the frame's opening
    // animation, truncating it mid-play. Take the longer of the two: the frame
    // gets at least as long as its non-looping CSS animations / GSAP timeline.
    try {
      const animMs = await page.evaluate(() => {
        let maxMs = 0;
        Array.from(document.querySelectorAll('*')).forEach((el) => {
          const s = getComputedStyle(el);
          const durs = (s.animationDuration || '').split(',');
          const dels = (s.animationDelay || '').split(',');
          const iters = (s.animationIterationCount || '').split(',');
          durs.forEach((d, i) => {
            if ((iters[i] || '').trim() === 'infinite') return; // ignore looping bg anims
            maxMs = Math.max(maxMs, ((parseFloat(d) || 0) + (parseFloat(dels[i] || '0') || 0)) * 1000);
          });
        });
        // GSAP: do NOT use globalTimeline.totalDuration() — an infinitely
        // repeating tween (repeat:-1, e.g. a blinking cursor) makes it ~1e10s.
        // Walk the children and take the longest FINITE (non-repeat:-1) tween.
        const g = (window as unknown as {
          gsap?: { globalTimeline?: { getChildren?: (b?: boolean, t?: boolean, tl?: boolean) => Array<{ totalDuration?: () => number; repeat?: () => number; vars?: { repeat?: number } }> } };
        }).gsap;
        let gsapMs = 0;
        const children = g?.globalTimeline?.getChildren?.(true, true, true) ?? [];
        for (const c of children) {
          const repeat = typeof c.repeat === 'function' ? c.repeat() : (c.vars?.repeat ?? 0);
          if (repeat === -1) continue; // infinite loop — ignore
          const td = typeof c.totalDuration === 'function' ? c.totalDuration() : 0;
          if (Number.isFinite(td)) gsapMs = Math.max(gsapMs, td * 1000);
        }
        return Math.max(maxMs, gsapMs);
      });
      // +0.4s settle so the final animation frame is actually captured; cap at
      // 30s so a stray huge value can't make a frame run away.
      const needed = Math.min(30, (animMs + 400) / 1000);
      if (needed > totalDuration) {
        if (input.config.durationMode === 'explicit') {
          // The animation is longer than the user's per-frame duration. We still
          // need to record until the animation fully plays out so ffmpeg can hold
          // the real end-frame (not a mid-flicker frame) when padding to the
          // target length. recordDuration extends the capture window; the ffmpeg
          // -t flag below still trims the output to the user's requested length.
          ctx.onProgress?.(38, `animation (${needed.toFixed(1)}s) > explicit duration (${totalDuration}s) — recording extra to capture end-frame`);
          totalDuration = needed;
        } else {
          ctx.onProgress?.(38, `extending to ${needed.toFixed(1)}s for animation`);
          totalDuration = needed;
        }
      }
    } catch { /* probe failed — fall back to the requested duration */ }

    // Unfreeze CSS animations and start GSAP timelines atomically in a single
    // Atomically unfreeze CSS + resume GSAP from t=0 in one evaluate() call
    // so there is no gap between "CSS running" and "GSAP ticking".
    // GSAP was paused via globalTimeline.pause() above; seek it back to t=0
    // with seek(0) before resuming so the animation replays from the start
    // rather than from wherever the ticker happened to be when we paused it.
    const drove = await page
      .evaluate(() => {
        const w = window as unknown as {
          __hvUnfreeze?: () => void;
          __hvPlayed?: boolean;
          gsap?: { globalTimeline?: { resume?: () => unknown; seek?: (t: number) => unknown } };
        };
        // 1. Release CSS @keyframes freeze.
        w.__hvUnfreeze?.();
        // 2. Seek GSAP globalTimeline back to t=0 and resume so every tween
        //    replays from the beginning in sync with the recording start.
        const gt = w.gsap?.globalTimeline;
        if (gt) {
          w.__hvPlayed = true;
          gt.seek?.(0);
          gt.resume?.();
          return true;
        }
        return false;
      })
      .catch(() => false);
    leadInMs = Date.now() - tWebmStart;
    console.log(`[hv-render] leadInMs=${leadInMs} drove=${drove}`);

    ctx.onProgress?.(40, `recording ${totalDuration}s`);
    // Stream a single coarse progress tick per second so the user sees
    // "recording 1/5s …" type signal in the studio progress bar.
    const totalMs = Math.round(totalDuration * 1000);
    const tick = 250;
    const start = Date.now();
    while (Date.now() - start < totalMs) {
      if (ctx.signal?.aborted) throw new HtmlVideoError('cancelled', 'Aborted');
      await page.waitForTimeout(Math.min(tick, totalMs - (Date.now() - start)));
      const pct = 40 + Math.floor(((Date.now() - start) / totalMs) * 45);
      ctx.onProgress?.(pct, 'recording');
    }

    ctx.onProgress?.(85, 'finalising recording');
    await context.close();
    // playwright drops the webm into recordDir; pick the freshest .webm
    const candidates = readdirSync(recordDir).filter((f) => f.endsWith('.webm'));
    if (candidates.length === 0) {
      throw new HtmlVideoError('render-failed', `Playwright produced no webm in ${recordDir}`);
    }
    candidates.sort();
    webmPath = join(recordDir, candidates[candidates.length - 1]!);
    const webmStat = await stat(webmPath);
    console.log(`[hv-render] webm=${webmPath} size=${webmStat.size} leadInMs=${leadInMs}`);
    if (webmStat.size < 10_000) {
      throw new HtmlVideoError(
        'render-failed',
        `Playwright produced a suspiciously small webm (${webmStat.size} bytes). ` +
        `The page likely crashed or had a JS error — check console.error lines above.`,
      );
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (cleanupSrc) await cleanupSrc().catch(() => {});
  }

  // ---- ffmpeg: webm → mp4 ----
  ctx.onProgress?.(90, 'encoding mp4');
  // Trim the dead lead-in (page load + font fetch before the timeline played)
  // off the front of multi-composition webms. Back off 120ms so rounding /
  // recorder start jitter can't clip the first real animation frame — a couple
  // of still frames at the head are harmless, a missing opening beat is not.
  const seekSec = leadInMs > 200 ? Math.max(0, (leadInMs - 120) / 1000) : 0;
  // Output duration rules:
  //   auto   → totalDuration (may have been extended by animation probe)
  //   explicit, animation ≤ requested → requestedDuration (tpad holds final frame)
  //   explicit, animation > requested → totalDuration (show the full animation;
  //     truncating mid-flicker would mismatch what the HTML shows at its end state)
  const explicit = input.config.durationMode === 'explicit';
  const outputDuration = totalDuration;
  await runFfmpeg([
    '-y',
    // -ss before -i = fast input seek, drops the frozen lead-in entirely.
    ...(seekSec > 0 ? ['-ss', seekSec.toFixed(3)] : []),
    '-i', webmPath!,
    // Pad the tail: holds the final frame when animation < output length.
    // When animation > requestedDuration, outputDuration == totalDuration so
    // this is effectively a no-op (animation fills the full window already).
    ...(explicit ? ['-vf', `tpad=stop_mode=clone:stop_duration=${outputDuration}`] : []),
    '-t', String(outputDuration),
    '-r', String(fps),
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', 'medium',
    '-crf', '20',
    '-movflags', '+faststart',
    input.config.outputPath,
  ]);

  // Clean tmp dir
  await rm(recordDir, { recursive: true, force: true }).catch(() => {});

  const st = await stat(input.config.outputPath);
  ctx.onProgress?.(100, 'done');
  return {
    outputPath: input.config.outputPath,
    meta: {
      durationSec: totalDuration,
      fileSizeBytes: st.size,
      actualResolution: input.config.resolution,
      fps,
      renderedFrames: Math.round(totalDuration * fps),
      renderWallClockSec: (Date.now() - t0) / 1000,
      engineVersion: `hyperframes-playwright@${ADAPTER_VERSION}`,
    },
    diagnostics: [`recorded via playwright/chromium then encoded with ffmpeg (libx264 crf20)`],
  };
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        reject(new HtmlVideoError('render-failed',
          'ffmpeg not found on PATH. Install with `brew install ffmpeg` (macOS).'));
      } else reject(err);
    });
    proc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new HtmlVideoError(
        'render-failed',
        `ffmpeg exited ${code}: ${stderr.slice(-2000)}`,
      ));
    });
  });
}

/**
 * Resolve the HTML to actually load into chromium.
 *
 * Single-file templates load as-is. Multi-composition templates declare their
 * scenes as `<div data-composition-src="compositions/x.html">` placeholders;
 * each composition file is a `<template>` wrapping markup + <style> + a <script>
 * that registers a paused GSAP timeline on `window.__timelines[name]`. The
 * studio preview assembles these client-side via fetch — but chromium blocks
 * file:// fetch, so over file:// the scenes would never appear.
 *
 * This reads each composition file on the Node side, inlines them into a
 * `window.__COMPOSITIONS__` map, and injects a player that grafts each
 * `<template>.content` into its placeholder and re-executes the composition
 * scripts (cloned <script> nodes never run on their own). The result is a
 * self-contained HTML written next to the source (so sibling relative assets
 * still resolve) and loaded over file://. Returns a cleanup() to remove it.
 */
async function prepareSourceHtml(
  sourcePath: string,
  durationSec: number,
): Promise<{ loadPath: string; cleanup?: () => Promise<void> }> {
  const raw = await readFile(sourcePath, 'utf8');
  const srcMatches = Array.from(raw.matchAll(/data-composition-src=["']([^"']+)["']/g));
  if (srcMatches.length === 0) return { loadPath: sourcePath };

  const srcDir = dirname(sourcePath);
  const compMap: Record<string, string> = {};
  for (const m of srcMatches) {
    const rel = m[1]!;
    if (compMap[rel] !== undefined) continue;
    const compPath = join(srcDir, rel);
    if (!existsSync(compPath)) continue;
    // Replace placeholders inside each composition file too — they are injected
    // as inline strings into the final HTML, so the browser-side player sees
    // the substituted values. Without this __VIDEO_DURATION__ stays as the
    // literal string "__VIDEO_DURATION__" in data-duration attributes, causing
    // timeline timing to break silently (NaN / 0 duration).
    compMap[rel] = (await readFile(compPath, 'utf8'))
      .replace(/__VIDEO_DURATION__/g, String(durationSec))
      .replace(/__VIDEO_SRC__/g, 'data:video/mp4;base64,');
  }
  if (Object.keys(compMap).length === 0) return { loadPath: sourcePath };

  // Escape `</` (and the comment opener) so the JSON survives the inline
  // <script> context — composition files contain their own </script> tags.
  const safeJson = JSON.stringify(compMap).replace(/<\//g, '<\\/').replace(/<!--/g, '<\\!--');

  let out = raw
    .replace(/__VIDEO_DURATION__/g, String(durationSec))
    .replace(/__VIDEO_SRC__/g, 'data:video/mp4;base64,');

  // Seed the timeline registry in <head> so the entry's own early
  // `window.__timelines["x"] = …` assignments don't throw on undefined.
  const head = `<script>window.__timelines=window.__timelines||{};window.__COMPOSITIONS__=${safeJson};</script>`;
  out = /<head[^>]*>/i.test(out)
    ? out.replace(/<head[^>]*>/i, (mm) => `${mm}\n${head}`)
    : `${head}\n${out}`;

  const player = `
<script>
(function () {
  function reexec(root) {
    root.querySelectorAll('script').forEach(function (old) {
      if (old.src) { old.parentNode.removeChild(old); return; }
      var s = document.createElement('script');
      // Wrap each composition's inline script in a block so top-level
      // \`const tl = …\` locals don't collide across scenes; the
      // window.__timelines assignments still escape the block.
      s.textContent = '{\\n' + old.textContent + '\\n}';
      old.parentNode.replaceChild(s, old);
    });
  }
  function mountOne(host) {
    var src = host.getAttribute('data-composition-src');
    var text = (window.__COMPOSITIONS__ || {})[src];
    if (!text) return;
    var holder = document.createElement('div');
    holder.innerHTML = text;
    var tpl = holder.querySelector('template');
    host.appendChild(tpl ? tpl.content.cloneNode(true) : holder);
    reexec(host);
  }
  // Play every registered timeline once from the start. Do NOT force
  // repeat(-1): these composition timelines are finite, scene-by-scene
  // narratives (e.g. kinetic-type is a 14.7s master timeline that wipes
  // through 6 scenes). Looping them broke two things — it replayed the intro
  // over the outro, and the renderer's duration probe SKIPS repeat:-1 tweens
  // as "infinite background anim", so a looped master timeline read as 0s and
  // the clip got truncated to the default 5s. Leaving them finite lets the
  // probe see the real 14.7s and record the whole story.
  window.__hvPlayAll = function () {
    var tls = window.__timelines || {};
    Object.keys(tls).forEach(function (k) {
      var tl = tls[k];
      if (tl && typeof tl.play === 'function') tl.play(0);
    });
  };
  function boot() {
    window.__timelines = window.__timelines || {};
    Array.prototype.slice
      .call(document.querySelectorAll('[data-composition-src]'))
      .forEach(mountOne);
    // The composition <script>s register their (paused) timelines synchronously
    // as they're injected, so they're on window.__timelines now. Leave them
    // paused here — the renderer probes their duration first, then calls
    // window.__hvPlayAll() at the exact moment recording starts so playback and
    // capture are aligned. If no driver calls it (e.g. opened standalone), fall
    // back to auto-playing shortly after load.
    setTimeout(function () { if (!window.__hvPlayed) window.__hvPlayAll(); }, 250);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else { boot(); }
})();
</script>`;
  out = out.includes('</body>') ? out.replace('</body>', `${player}\n</body>`) : out + player;

  const loadPath = join(srcDir, `.hv-render-${Date.now()}.html`);
  await writeFile(loadPath, out, 'utf8');
  return {
    loadPath,
    cleanup: async () => {
      await rm(loadPath, { force: true }).catch(() => {});
    },
  };
}

/**
 * Render template to a single HTML preview.
 *
 * v0.1: read the source HTML file (a Hyperframes template is HTML+CSS+JS),
 * inject a banner showing the variables, copy referenced assets, write to ctx.workDir.
 * Real upstream Hyperframes integration will replace the inject + add a frame-bound clock.
 */
export async function renderToHtml(
  input: RenderInput,
  ctx: RenderContext,
): Promise<HtmlSceneOutput> {
  if (!existsSync(input.template.sourcePath)) {
    throw new HtmlVideoError(
      'template-invalid',
      `Source not found: ${input.template.sourcePath}`,
    );
  }

  await mkdir(ctx.workDir, { recursive: true });
  const htmlPath = join(ctx.workDir, 'preview.html');
  const posterPath = join(ctx.workDir, 'poster.svg');

  const sourceHtml = await readFile(input.template.sourcePath, 'utf8');
  const augmented = sourceHtml.replace(
    '</body>',
    `<script>
window.__HV_VARS__ = ${JSON.stringify(input.variables)};
window.__HV_DURATION__ = ${typeof input.config.duration === 'number' ? input.config.duration : 5};
console.log('html-video preview vars', window.__HV_VARS__);
</script></body>`,
  );
  await writeFile(htmlPath, augmented, 'utf8');

  // Cheap poster: an SVG placeholder we draw ourselves (no headless chromium yet).
  const { width, height } = input.config.resolution;
  const title = String(input.variables.title ?? input.template.id);
  const poster = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <rect width="100%" height="100%" fill="#1a1a1a"/>
  <text x="50%" y="50%" fill="#eee" font-family="Inter, system-ui, sans-serif"
        font-size="72" text-anchor="middle" dominant-baseline="middle">${escapeXml(title)}</text>
  <text x="50%" y="${height - 80}" fill="#888" font-family="monospace" font-size="32"
        text-anchor="middle">hyperframes · ${input.template.id}</text>
</svg>`;
  await writeFile(posterPath, poster, 'utf8');

  // Copy any referenced asset files mentioned in variables (best-effort)
  const referencedAssets: { assetId: string; usagePath: string }[] = [];
  for (const v of Object.values(input.variables)) {
    if (typeof v !== 'string') continue;
    if (!v.includes('/.html-video/bundles/')) continue;
    if (!existsSync(v)) continue;
    const dest = join(ctx.workDir, 'assets', v.split('/').pop() ?? 'asset');
    await mkdir(dirname(dest), { recursive: true });
    if (!existsSync(dest)) await copyFile(v, dest);
    const m = /assets\/([0-9a-f]{40})\./.exec(v);
    if (m && m[1]) {
      referencedAssets.push({ assetId: m[1], usagePath: dest });
    }
  }

  const totalDuration =
    input.config.duration === 'auto' ? 5 : input.config.duration;
  return {
    htmlPath,
    referencedAssets,
    posterPath,
    durationSec: totalDuration,
  };
}

function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&apos;',
    };
    return map[c] ?? c;
  });
}

// silence unused imports warning until real impl uses them
void stat;
