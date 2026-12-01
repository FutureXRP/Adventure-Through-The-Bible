#!/usr/bin/env node
'use strict';
/*
 * Footsteps read-along video renderer
 * ───────────────────────────────────
 * Turns a story into a 1920x1080 YouTube-ready MP4: the story text paged like a
 * book in the site's own look, with each word highlighted as the narrator says
 * it. It uses the same narration (audio/<id>.mp3) and the same per-word timing
 * file (audio/<id>.json) the site's "Listen along" highlighting uses.
 *
 * How it works: template.html is opened in a headless browser, which lays the
 * story out into pages. The browser is then photographed once per change on
 * screen (a new word, a page turn) and ffmpeg holds each picture for exactly as
 * long as the narration says, with the audio underneath.
 *
 * Needs: Node 18+, Playwright with Chromium (npm i playwright &&
 *        npx playwright install chromium), and ffmpeg on the PATH.
 *
 * Usage (from the repo root):
 *   node video/render.js creation              one story, ages 9-12 text
 *   node video/render.js creation noah         several
 *   node video/render.js creation --tier 2     the ages 5-8 text and narration
 *   node video/render.js --all                 every story (skips ones already made)
 *   node video/render.js --all --force         every story, re-rendering existing
 *   node video/render.js --all --check         only verify text/narration line up
 *   --out <dir>       where MP4s go (default video/out, which git ignores)
 *   --keep-frames     keep the intermediate pictures for inspection
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const FPS = 30;
const W = 1920, H = 1080;
const SITE = 'biblefootsteps.com';
const TIERS = {
  1: { file: 'stories.json', suffix: '', fontPx: 56, ages: 'Ages 9–12' },
  2: { file: 'stories-tier2.json', suffix: '-t2', fontPx: 64, ages: 'Ages 5–8' },
};
const TIMING = {
  intro: 3.2,          // title card, seconds
  preroll: 0.7,        // the first page is on screen this long before the narrator starts
  lead: 0.45,          // a page turns up to this long before its first word (never mid-word)
  fadeFrames: 6,       // a new page's text fades in over this many frames
  clearAfter: 0.4,     // the highlight is removed this long after the final word
  tail: 1.4,           // the final page lingers this long after the final word
  outro: 9,            // closing card, seconds
  outroFadeFrames: 9,
};

function fail(msg) { console.error('\n✗ ' + msg); process.exit(1); }

function parseArgs(argv) {
  const o = { ids: [], tier: 1, all: false, check: false, force: false, keep: false, out: path.join(__dirname, 'out') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') o.all = true;
    else if (a === '--check') o.check = true;
    else if (a === '--force') o.force = true;
    else if (a === '--keep-frames') o.keep = true;
    else if (a === '--tier') o.tier = Number(argv[++i]);
    else if (a === '--out') o.out = path.resolve(argv[++i] || '');
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('--')) fail('Unknown option ' + a + ' (see --help)');
    else o.ids.push(a);
  }
  return o;
}

// Mirrors computeWordTimings() in index.html: walk the narration's character
// stream; space, newline and em dash separate words.
function wordTimings(al) {
  const ch = al.characters, st = al.character_start_times_seconds, en = al.character_end_times_seconds;
  const out = [];
  let word = '', start = null, endIdx = 0;
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    if (c === ' ' || c === '\n' || c === '—') {
      if (word) { out.push({ word, start, end: en[endIdx] }); word = ''; start = null; }
    } else { if (!word) start = st[i]; word += c; endIdx = i; }
  }
  if (word) out.push({ word, start, end: en[endIdx] });
  return out;
}

// The word on screen at position i must be the word spoken at position i.
// Returns null when they line up, otherwise a description of the first problem.
function alignmentProblem(story, tm) {
  const shown = story.story.flatMap(p => p.split(/\s+/).filter(Boolean));
  const clean = w => w.toLowerCase().replace(/[^a-z0-9']/g, '');
  if (shown.length !== tm.length) return `the text has ${shown.length} words but the narration has ${tm.length}`;
  for (let i = 0; i < shown.length; i++) {
    if (clean(shown[i]) !== clean(tm[i].word)) return `word ${i + 1} differs (text "${shown[i]}", narration "${tm[i].word}")`;
  }
  for (let i = 1; i < tm.length; i++) if (tm[i].start < tm[i - 1].start) return `narration timing runs backwards at word ${i + 1}`;
  return null;
}

// Works out what is on screen for every 1/30s of the video and collapses runs
// of identical frames, so the browser is only photographed when something changes.
function buildFrames(pages, tm) {
  const N = tm.length;
  const audioOffset = TIMING.intro + TIMING.preroll;
  const lastEnd = tm[N - 1].end;
  const pageOfWord = new Int32Array(N);
  pages.forEach((p, k) => { for (let i = p.first; i <= p.last; i++) pageOfWord[i] = k; });

  const flipFrame = pages.map((p, k) => {
    if (k === 0) return Math.round(TIMING.intro * FPS);
    const next = tm[p.first].start, prevEnd = tm[p.first - 1].end;
    return Math.round((audioOffset + Math.min(next, Math.max(prevEnd, next - TIMING.lead))) * FPS);
  });
  const clearAt = audioOffset + lastEnd + TIMING.clearAfter;
  const outroFrame = Math.round((audioOffset + lastEnd + TIMING.tail) * FPS);
  const totalFrames = outroFrame + Math.round(TIMING.outro * FPS);

  const frames = [];
  let w = -1, pg = 0, lastKey = null;
  for (let n = 0; n < totalFrames; n++) {
    const t = n / FPS;
    let s;
    if (n < flipFrame[0]) s = { view: 'intro', alpha: 1 };
    else if (n >= outroFrame) s = { view: 'outro', alpha: Math.min(1, (n - outroFrame + 1) / TIMING.outroFadeFrames) };
    else {
      while (pg + 1 < pages.length && n >= flipFrame[pg + 1]) pg++;
      const ta = t - audioOffset + 0.5 / FPS;            // show a word on the frame nearest its start
      while (w + 1 < N && tm[w + 1].start <= ta) w++;
      const done = t >= clearAt;
      s = {
        view: 'page', page: pg,
        word: (!done && w >= 0 && pageOfWord[w] === pg) ? w : -1,
        alpha: Math.min(1, (n - flipFrame[pg] + 1) / TIMING.fadeFrames),
        progress: done ? 1 : (w < 0 ? 0 : tm[w].start / lastEnd),
      };
    }
    const key = [s.view, s.page, s.word, s.alpha.toFixed(4), (s.progress || 0).toFixed(5)].join('|');
    if (key === lastKey) frames[frames.length - 1].count++;
    else { frames.push({ state: s, count: 1 }); lastKey = key; }
  }
  return { frames, totalFrames, audioOffset };
}

function run(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) fail(`Could not run ${cmd}: ${r.error.message}`);
  if (r.status !== 0) fail(`${cmd} failed:\n${(r.stderr || '').trim().split('\n').slice(-12).join('\n')}`);
  return r.stdout;
}

function encode({ listFile, audio, out, totalSeconds, audioOffset }) {
  const tmp = out.replace(/\.mp4$/, '.partial.mp4');
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', listFile,
    '-i', audio,
    '-filter_complex',
    // Convert colour on the few hundred unique pictures first, then hold each for its duration.
    `[0:v]scale=${W}:${H}:out_color_matrix=bt709:out_range=tv,format=yuv420p,fps=${FPS}[v];` +
    `[1:a]adelay=${Math.round(audioOffset * 1000)}:all=1,apad[a]`,
    '-map', '[v]', '-map', '[a]', '-t', totalSeconds.toFixed(3),
    // Mostly-still text: a keyframe every 8s (plus one at each page turn) keeps files small.
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-tune', 'stillimage', '-g', String(FPS * 8),
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', tmp,
  ]);
  fs.renameSync(tmp, out);
}

// Asks ffmpeg when it will show each picture and compares that with the plan.
// Without the per-picture "option framerate" line in the list, ffmpeg reads
// stills on a 1/25s grid and quietly shifts highlights by up to 20ms.
function assertExactTimings(listFile, frames) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-show_entries', 'packet=pts_time', '-of', 'csv=p=0'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) fail(`ffmpeg 5 or newer is required (this one rejected the frame list): ${((r.stderr || (r.error && r.error.message) || '').trim().split('\n').pop())}`);
  const shown = r.stdout.trim().split('\n').map(Number);
  let planned = 0;
  for (let i = 0; i < frames.length; i++) {
    if (!(Math.abs(shown[i] - planned) < 0.001)) fail(`ffmpeg would show picture ${i + 1} at ${shown[i]}s instead of the planned ${planned.toFixed(3)}s; refusing to encode an out-of-sync video.`);
    planned += frames[i].count / FPS;
  }
}

function probe(file) {
  const j = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json', file]));
  const v = j.streams.find(s => s.codec_type === 'video'), a = j.streams.find(s => s.codec_type === 'audio');
  return { duration: Number(j.format.duration), video: v, audio: a };
}

function buildHtml() {
  const face = (family, weight, style, file) => {
    const b64 = fs.readFileSync(path.join(__dirname, 'fonts', file)).toString('base64');
    return `@font-face{font-family:'${family}';font-weight:${weight};font-style:${style};src:url(data:font/woff2;base64,${b64}) format('woff2');}`;
  };
  const css = [
    face('Lora', 400, 'normal', 'lora-latin-400-normal.woff2'),
    face('Lora', 400, 'italic', 'lora-latin-400-italic.woff2'),
    face('Cinzel', 600, 'normal', 'cinzel-latin-600-normal.woff2'),
    face('Cinzel', 700, 'normal', 'cinzel-latin-700-normal.woff2'),
    face('Source Sans 3', 600, 'normal', 'source-sans-3-latin-600-normal.woff2'),
    face('Source Sans 3', 700, 'normal', 'source-sans-3-latin-700-normal.woff2'),
  ].join('\n');
  return fs.readFileSync(path.join(__dirname, 'template.html'), 'utf8').replace('/*__FONT_FACES__*/', css);
}

const pad = (n, w) => String(n).padStart(w, '0');
const clock = s => `${Math.floor(s / 60)}:${pad(Math.round(s % 60), 2)}`;

// Everything the frame template needs to draw one story.
function storyData({ story, tier, era, total }) {
  const number = `Story ${story.order} of ${total}`;
  const eraIsTitle = era && era.label.trim().toLowerCase() === story.title.trim().toLowerCase();
  return {
    title: story.title, emoji: story.emoji || '', book: story.book,
    eyebrow: era && !eraIsTitle ? `${era.label} · ${number}` : number,
    eraColor: era ? era.color : '#8b1a1a',
    paragraphs: story.story, bigIdea: (story.devotional && story.devotional.bigIdea) || '',
    kind: `Read-Along Bible Story · ${tier.ages}`,
    next: `Talk about it together, take the quiz, and walk through all ${total} stories at`,
    site: SITE, fontPx: tier.fontPx,
  };
}

// Lays the story out in the browser and returns its pages. Returns a list of
// problems instead of letting a cramped or clipped layout through.
async function layoutStory(page, html, job) {
  await page.setContent(html, { waitUntil: 'load' });
  const info = await page.evaluate(d => window.FS.init(d), storyData(job));
  const problems = [];
  if (!info.fontsOk) problems.push('the bundled fonts did not load in the browser');
  if (info.wordCount !== job.tm.length) problems.push(`the page laid out ${info.wordCount} words but the narration has ${job.tm.length}`);
  info.pages.forEach((p, i) => { if (p.height > info.layout.avail + 1) problems.push(`page ${i + 1} is ${p.height}px tall but only ${info.layout.avail}px fit`); });
  if (info.layout.introGap < 20) problems.push('the title card is too tall for its frame');
  if (info.layout.outroGap < 20) problems.push('the closing card is too tall for its frame');
  if (info.layout.headerGap < 24) problems.push('the title and Bible reference collide in the header');
  return { info, problems };
}

async function renderStory(page, html, job, opts) {
  const { story, audio, tm, out } = job;
  const t0 = Date.now();
  const { info, problems } = await layoutStory(page, html, job);
  if (problems.length) fail(`${story.id}: ${problems.join('; ')}.`);

  const { frames, totalFrames, audioOffset } = buildFrames(info.pages, tm);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `footsteps-${story.id}-`));
  const list = ['ffconcat version 1.0'];
  for (let i = 0; i < frames.length; i++) {
    const name = `f${pad(i, 5)}.png`;
    await page.evaluate(s => window.FS.show(s), frames[i].state);
    await page.screenshot({ path: path.join(dir, name), type: 'png' });
    list.push(`file '${name}'`, `option framerate ${FPS}`, `duration ${(frames[i].count / FPS).toFixed(6)}`);
  }
  list.push(`file 'f${pad(frames.length - 1, 5)}.png'`, `option framerate ${FPS}`);     // ffmpeg needs the last picture named twice
  const listFile = path.join(dir, 'frames.txt');
  fs.writeFileSync(listFile, list.join('\n') + '\n');
  assertExactTimings(listFile, frames);
  const tShots = Date.now();

  const totalSeconds = totalFrames / FPS;
  encode({ listFile, audio, out, totalSeconds, audioOffset });
  const p = probe(out);
  if (!p.video || !p.audio) fail(`${out}: the finished file is missing its ${p.video ? 'audio' : 'video'} track.`);
  if (Math.abs(p.duration - totalSeconds) > 0.25) fail(`${out}: expected ${totalSeconds.toFixed(2)}s but the file is ${p.duration.toFixed(2)}s.`);
  if (opts.keep) console.log(`    frames kept in ${dir}`);
  else fs.rmSync(dir, { recursive: true, force: true });

  const mb = (fs.statSync(out).size / 1048576).toFixed(1);
  console.log(`  ✓ ${path.relative(ROOT, out)}  ${clock(p.duration)}  ${mb} MB  ` +
    `(${tm.length} words, ${info.pages.length} pages, ${frames.length} pictures; ` +
    `${((tShots - t0) / 1000).toFixed(0)}s capture + ${((Date.now() - tShots) / 1000).toFixed(0)}s encode)`);
  return { frames: frames.length, pages: info.pages, seconds: p.duration };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || (!opts.all && !opts.ids.length)) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].split('\n').slice(3).map(l => l.replace(/^ \* ?/, '')).join('\n'));
    process.exit(opts.help ? 0 : 1);
  }
  const tier = TIERS[opts.tier];
  if (!tier) fail('--tier must be 1 (ages 9-12) or 2 (ages 5-8)');

  const data = JSON.parse(fs.readFileSync(path.join(ROOT, tier.file), 'utf8'));
  const all = data.stories.slice().sort((a, b) => a.order - b.order);
  const eras = Object.fromEntries((data.eras || []).map(e => [e.id, e]));
  const picked = opts.all ? all : opts.ids.map(id => all.find(s => s.id === id) || fail(`No story with id "${id}" in ${tier.file}`));

  // Verify every picked story before rendering anything.
  const jobs = [];
  let problems = 0;
  for (const story of picked) {
    const base = path.join(ROOT, 'audio', story.id + tier.suffix);
    if (!fs.existsSync(base + '.mp3') || !fs.existsSync(base + '.json')) {
      console.log(`  ✗ ${story.id}: no narration (${path.relative(ROOT, base)}.mp3 / .json)`); problems++; continue;
    }
    const tm = wordTimings(JSON.parse(fs.readFileSync(base + '.json', 'utf8')));
    const problem = alignmentProblem(story, tm);
    if (problem) { console.log(`  ✗ ${story.id}: ${problem}`); problems++; continue; }
    jobs.push({
      story, tier, tm, era: eras[story.era], total: all.length, audio: base + '.mp3',
      out: path.join(opts.out, `${pad(story.order, 3)}-${story.id}${tier.suffix}.mp4`),
    });
  }
  console.log(`${jobs.length} of ${picked.length} stories line up word-for-word with their narration (${tier.ages}).`);
  if (opts.check) process.exit(problems ? 1 : 0);
  if (problems) fail('Fix the stories above (or leave them out) before rendering.');

  if (spawnSync('ffmpeg', ['-version']).status !== 0) fail('ffmpeg was not found on the PATH.');
  let chromium;
  try { ({ chromium } = require('playwright')); }
  catch (e) { fail('Playwright is not installed. Run: npm i playwright && npx playwright install chromium'); }

  fs.mkdirSync(opts.out, { recursive: true });
  const html = buildHtml();
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  let made = 0, skipped = 0;
  try {
    for (const job of jobs) {
      if (!opts.force && opts.all && fs.existsSync(job.out)) { skipped++; continue; }
      console.log(`${pad(job.story.order, 3)}. ${job.story.title}`);
      await renderStory(page, html, job, opts);
      made++;
    }
  } finally { await browser.close(); }
  console.log(`\nDone: ${made} rendered${skipped ? `, ${skipped} already existed (use --force to redo)` : ''}. Output: ${path.relative(ROOT, opts.out) || '.'}`);
}

if (require.main === module) main().catch(e => fail(e && e.stack || String(e)));
else module.exports = { TIERS, TIMING, FPS, wordTimings, alignmentProblem, buildFrames, buildHtml, storyData, layoutStory };
