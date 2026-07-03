/**
 * Standalone single-frame render diagnostic.
 * Usage:
 *   node test-render-single.mjs [html-path] [output-mp4]
 *
 * Defaults to:
 *   html  = .html-video/projects/proj_7bb2698a-899/frames/01-intro.html
 *   mp4   = /tmp/hv-test-01.mp4
 *
 * Outputs:
 *   - Screenshots at t=0, t=1s, t=2s, t=3s, t=4s into /tmp/hv-screenshots/
 *   - The rendered MP4
 *   - Detailed timing/diagnostic log to stdout
 */

// playwright is installed under the adapter-hyperframes package
import { createRequire } from 'node:module';
const _require = createRequire(
  new URL('./packages/adapter-hyperframes/package.json', import.meta.url)
);
const { chromium } = _require('playwright');
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir, mkdtemp, rm, stat, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const htmlPath = process.argv[2]
  ?? '/Users/C5417727/Documents/Projects/html-video/.html-video/projects/proj_7bb2698a-899/frames/01-intro.html';
const outMp4 = process.argv[3] ?? '/tmp/hv-test-01.mp4';
const screenshotDir = '/tmp/hv-screenshots';
const durationSec = 5;  // user's requested per-frame duration (explicit mode)
const fps = 30;
const width = 1920;
const height = 1080;

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 23)}] ${msg}`);
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    log(`ffmpeg ${args.join(' ')}`);
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', (c) => { stderr += c; });
    proc.on('error', reject);
    proc.on('exit', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exited ${code}:\n${stderr.slice(-3000)}`));
    });
  });
}

async function main() {
  log(`=== html-video single-frame render test ===`);
  log(`html : ${htmlPath}`);
  log(`mp4  : ${outMp4}`);

  if (!existsSync(htmlPath)) {
    console.error(`ERROR: HTML file not found: ${htmlPath}`);
    process.exit(1);
  }

  await mkdir(screenshotDir, { recursive: true });

  // ── Build the inlined HTML (same logic as prepareSourceHtml, simplified) ──
  const raw = await readFile(htmlPath, 'utf8');
  const hasCompositions = /data-composition-src=/.test(raw);
  log(`template type: ${hasCompositions ? 'multi-composition' : 'single-file'}`);

  // ── Launch browser with recordVideo ──
  const recordDir = await mkdtemp(join(tmpdir(), 'hv-test-'));
  log(`recordDir: ${recordDir}`);

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--disable-gpu',
      '--use-gl=swiftshader',
    ],
  });

  const tWebmStart = Date.now();
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    recordVideo: { dir: recordDir, size: { width, height } },
  });
  const page = await context.newPage();

  page.on('pageerror', (err) => log(`[page-error] ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') log(`[console.error] ${msg.text()}`);
    if (msg.type() === 'log') log(`[console.log] ${msg.text()}`);
  });

  // Inject same freeze + GSAP intercept as the real render adapter
  await page.addInitScript(() => {
    const style = document.createElement('style');
    style.id = '__hv_freeze';
    style.textContent =
      '*, *::before, *::after { animation-play-state: paused !important;' +
      ' -webkit-animation-play-state: paused !important; }';
    const attach = () => (document.head || document.documentElement).appendChild(style);
    if (document.head || document.documentElement) attach();
    else document.addEventListener('DOMContentLoaded', attach, { once: true });

    window.__timelines = window.__timelines || {};

    let gsapTlCount = 0;
    function wrapGsap(gsap) {
      if (gsap.__hvWrapped) return;
      gsap.__hvWrapped = true;
      const origTimeline = gsap.timeline?.bind(gsap);
      if (!origTimeline) return;
      gsap.timeline = function (...args) {
        const opts = (typeof args[0] === 'object' && args[0] !== null ? args[0] : {});
        opts.paused = true;
        args[0] = opts;
        const tl = origTimeline(...args);
        const key = `__hv_tl_${gsapTlCount++}`;
        window.__timelines[key] = tl;
        console.log(`[hv-init] registered GSAP timeline ${key}`);
        return tl;
      };
    }

    if (window.gsap) {
      wrapGsap(window.gsap);
    } else {
      let _gsap;
      Object.defineProperty(window, 'gsap', {
        configurable: true,
        get() { return _gsap; },
        set(v) {
          _gsap = v;
          if (v) wrapGsap(v);
        },
      });
    }

    window.__hvUnfreeze = () => {
      document.getElementById('__hv_freeze')?.remove();
    };

    window.__hvPlayAll = () => {
      const tls = window.__timelines || {};
      const keys = Object.keys(tls);
      console.log(`[hv-init] __hvPlayAll called, timelines: ${keys.length}`);
      keys.forEach((k) => {
        const tl = tls[k];
        if (!tl) return;
        if (typeof tl.invalidate === 'function') tl.invalidate();
        if (typeof tl.play === 'function') tl.play(0);
        console.log(`[hv-init] played timeline ${k}`);
      });
    };
  });

  log('going to page...');
  const fileUrl = pathToFileURL(htmlPath).href;
  await page.goto(fileUrl, { waitUntil: 'domcontentloaded' });
  log('DOMContentLoaded fired');

  // Wait for fonts (same as real adapter)
  log('waiting for fonts...');
  const tFontStart = Date.now();
  await page.evaluate(() =>
    new Promise((resolve) => {
      const fonts = document.fonts;
      if (!fonts?.ready?.then) return resolve();
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      };
      const cap = setTimeout(finish, 8000);
      const links = Array.from(document.querySelectorAll('link[rel="stylesheet"]'));
      const linkDone = links.map((link) => {
        try { if (link.sheet?.cssRules) return Promise.resolve(); } catch {}
        return new Promise((r) => {
          const done = () => r();
          link.addEventListener('load', done, { once: true });
          link.addEventListener('error', done, { once: true });
          setTimeout(done, 6000);
        });
      });
      Promise.all(linkDone)
        .then(() => {
          const loads = [];
          fonts.forEach((face) => { try { loads.push(face.load().catch(() => {})); } catch {} });
          return Promise.all(loads);
        })
        .then(() => fonts.ready)
        .then(() => { clearTimeout(cap); finish(); })
        .catch(() => { clearTimeout(cap); finish(); });
    })
  ).catch(() => {});
  log(`fonts done in ${Date.now() - tFontStart}ms`);

  await page.waitForTimeout(100);

  // ── Probe animation duration (same as real adapter) ──
  const animMs = await page.evaluate(() => {
    let maxMs = 0;
    Array.from(document.querySelectorAll('*')).forEach((el) => {
      const s = getComputedStyle(el);
      const durs = (s.animationDuration || '').split(',');
      const dels = (s.animationDelay || '').split(',');
      const iters = (s.animationIterationCount || '').split(',');
      durs.forEach((d, i) => {
        if ((iters[i] || '').trim() === 'infinite') return;
        maxMs = Math.max(maxMs, ((parseFloat(d) || 0) + (parseFloat(dels[i] || '0') || 0)) * 1000);
      });
    });
    const g = window.gsap;
    let gsapMs = 0;
    const children = g?.globalTimeline?.getChildren?.(true, true, true) ?? [];
    for (const c of children) {
      const repeat = typeof c.repeat === 'function' ? c.repeat() : (c.vars?.repeat ?? 0);
      if (repeat === -1) continue;
      const td = typeof c.totalDuration === 'function' ? c.totalDuration() : 0;
      if (Number.isFinite(td)) gsapMs = Math.max(gsapMs, td * 1000);
    }
    return { cssMs: maxMs, gsapMs, total: Math.max(maxMs, gsapMs) };
  }).catch(() => ({ cssMs: 0, gsapMs: 0, total: 0 }));

  log(`animation probe → CSS=${animMs.cssMs.toFixed(0)}ms  GSAP=${animMs.gsapMs.toFixed(0)}ms  total=${animMs.total.toFixed(0)}ms`);
  log(`configured duration = ${durationSec * 1000}ms`);

  // ── Check registered timeline state BEFORE play ──
  const tlStateBefore = await page.evaluate(() => {
    const tls = window.__timelines || {};
    return Object.keys(tls).map((k) => {
      const tl = tls[k];
      return {
        key: k,
        paused: tl?.paused?.(),
        time: tl?.time?.(),
        totalDuration: tl?.totalDuration?.(),
        progress: tl?.progress?.(),
      };
    });
  });
  log(`timelines BEFORE play: ${JSON.stringify(tlStateBefore, null, 2)}`);

  // Screenshot BEFORE play (should be black/hidden)
  await page.screenshot({ path: join(screenshotDir, '00-before-play.png') });
  log(`screenshot → ${screenshotDir}/00-before-play.png (should show initial state: hidden/black)`);

  // ── Unfreeze + play (same as real adapter) ──
  const drove = await page.evaluate(() => {
    window.__hvUnfreeze?.();
    if (typeof window.__hvPlayAll === 'function') {
      window.__hvPlayed = true;
      window.__hvPlayAll();
      return true;
    }
    return false;
  }).catch(() => false);

  const leadInMs = Date.now() - tWebmStart;
  log(`played: drove=${drove}  leadInMs=${leadInMs}`);

  // ── Check timeline state AFTER play ──
  const tlStateAfter = await page.evaluate(() => {
    const tls = window.__timelines || {};
    return Object.keys(tls).map((k) => {
      const tl = tls[k];
      return {
        key: k,
        paused: tl?.paused?.(),
        time: tl?.time?.(),
        progress: tl?.progress?.(),
      };
    });
  });
  log(`timelines AFTER play: ${JSON.stringify(tlStateAfter, null, 2)}`);

  // ── Take screenshots at intervals WHILE recording ──
  const snapshots = [
    { delay: 500,  name: '01-t0.5s.png' },
    { delay: 1000, name: '02-t1.0s.png' },
    { delay: 1000, name: '03-t2.0s.png' },
    { delay: 1000, name: '04-t3.0s.png' },
    { delay: 1000, name: '05-t4.0s.png' },
    { delay: 900,  name: '06-t4.9s.png' },
  ];

  for (const s of snapshots) {
    await page.waitForTimeout(s.delay);
    await page.screenshot({ path: join(screenshotDir, s.name) });
    log(`screenshot → ${screenshotDir}/${s.name}`);
  }

  log('closing context...');
  await context.close();

  // ── Pick webm ──
  const candidates = (await readdir(recordDir)).filter((f) => f.endsWith('.webm'));
  if (candidates.length === 0) {
    log('ERROR: no webm produced');
    await browser.close();
    process.exit(1);
  }
  candidates.sort();
  const webmPath = join(recordDir, candidates[candidates.length - 1]);
  const webmStat = await stat(webmPath);
  log(`webm: ${webmPath}  size=${(webmStat.size / 1024).toFixed(0)}KB`);

  await browser.close();

  // ── Probe webm duration via ffprobe ──
  const probeDur = await new Promise((res) => {
    const p = spawn('ffprobe', ['-v', 'quiet', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', webmPath]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('exit', () => res(parseFloat(out.trim()) || 0));
  });
  log(`webm duration (ffprobe): ${probeDur.toFixed(3)}s`);

  const seekSec = leadInMs > 200 ? Math.max(0, (leadInMs - 120) / 1000) : 0;
  log(`leadInMs=${leadInMs}  seekSec=${seekSec.toFixed(3)}  remaining=${(probeDur - seekSec).toFixed(3)}s  target=${durationSec}s`);

  if (probeDur - seekSec < durationSec - 0.5) {
    log(`WARNING: after trimming lead-in, only ${(probeDur - seekSec).toFixed(2)}s remain — less than target ${durationSec}s. Animation may have been cut short.`);
  }

  // ── ffmpeg: webm → mp4 (fix B: output = full animation length, not requestedDuration) ──
  // If animation > durationSec, output uses the full animation so the end-state
  // matches the HTML. tpad only kicks in when animation < durationSec.
  const animatedDurationSec = Math.min(30, (animMs.total + 400) / 1000);
  const outputDurationSec = Math.max(durationSec, animatedDurationSec);
  if (outputDurationSec > durationSec) {
    log(`animation (${outputDurationSec.toFixed(2)}s) > configured (${durationSec}s) → output will be ${outputDurationSec.toFixed(2)}s`);
  }
  log('encoding MP4...');
  await runFfmpeg([
    '-y',
    ...(seekSec > 0 ? ['-ss', seekSec.toFixed(3)] : []),
    '-i', webmPath,
    '-vf', `tpad=stop_mode=clone:stop_duration=${outputDurationSec}`,
    '-t', String(outputDurationSec),
    '-r', String(fps),
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-preset', 'medium',
    '-crf', '20',
    '-movflags', '+faststart',
    outMp4,
  ]);

  const mp4Stat = await stat(outMp4);
  log(`MP4 written: ${outMp4}  size=${(mp4Stat.size / 1024).toFixed(0)}KB`);

  // ── Probe final mp4 ──
  const mp4Info = await new Promise((res) => {
    const p = spawn('ffprobe', ['-v', 'quiet', '-show_streams', '-of', 'json', outMp4]);
    let out = '';
    p.stdout.on('data', (c) => { out += c; });
    p.on('exit', () => {
      try {
        const d = JSON.parse(out);
        const v = d.streams.find((s) => s.codec_type === 'video');
        res(v ? { duration: v.duration, nb_frames: v.nb_frames, codec: v.codec_name, width: v.width, height: v.height } : null);
      } catch { res(null); }
    });
  });
  log(`MP4 stream: ${JSON.stringify(mp4Info)}`);

  await rm(recordDir, { recursive: true, force: true }).catch(() => {});

  log(`\n=== DONE ===`);
  log(`Open the MP4:       open ${outMp4}`);
  log(`View screenshots:   open ${screenshotDir}/`);
  log(`\nKey diagnosis hints:`);
  log(`- If 00-before-play.png is NOT black/invisible → freeze mechanism is not working`);
  log(`- If 01-t0.5s.png shows wrong content → first-frame content issue`);
  log(`- If seekSec is very large → lead-in trim is cutting into the animation`);
  log(`- If timelines BEFORE play show paused=false → GSAP intercept failed`);
  log(`- If timelines list is empty → gsap.timeline() was called before wrapGsap ran`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
