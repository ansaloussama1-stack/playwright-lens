#!/usr/bin/env node
/**
 * Lens: a design verifier built on Playwright. Drives real Chromium and checks what decides
 * whether a page is shippable, not just "does it load".
 *
 *   lens <dir> [--url <deployed>] [--before <url>] [--widths 390,1440] [--open]
 *
 * Output: <dir>/lens/report.html (+ report.json, marked screenshots), clean shots in <dir>/shots/,
 * client "before" screenshots in <dir>/audit/. Exit code 0 = READY, 1 = NOT READY, 2 = usage error.
 */
import { chromium } from 'playwright';
import http from 'node:http';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';


const WIDTHS = [390, 768, 1440, 1920, 2560];
const PER_RULE_LIMIT = 12;
const minFontFor = w => (w >= 2560 ? 14 : w >= 1920 ? 13 : 12);
const heightFor = w => (w <= 390 ? 844 : w <= 768 ? 1024 : Math.round(w * 0.5625));
const IGNORE_URL = /\/favicon\.ico(\?|$)/;

// ---------------------------------------------------------------- static server
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4', '.webm': 'video/webm', '.ico': 'image/x-icon', '.txt': 'text/plain' };
function serve(dir) {
  const server = http.createServer(async (req, res) => {
    let p;
    try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(dir, p);
    if (!f.startsWith(dir)) { res.writeHead(403).end(); return; }
    try { const b = await readFile(f); res.writeHead(200, { 'content-type': TYPES[path.extname(f).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' }).end(b); }
    catch { res.writeHead(404).end('not found'); }
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() })));
}

// ---------------------------------------------------------------- in-page audit (runs in the browser)
function auditPage({ minFont, mobile, semantics, requireNoindex, requireText }) {
  const issues = [];
  const de = document.documentElement, vw = de.clientWidth;
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const memo = new Map();
  const rgba = c => {
    if (memo.has(c)) return memo.get(c);
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = 'rgba(0,0,0,0)'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data; const v = [d[0], d[1], d[2], d[3] / 255];
    memo.set(c, v); return v;
  };
  const blend = (t, b) => [0, 1, 2].map(i => t[i] * t[3] + b[i] * (1 - t[3])).concat(1);
  const lum = c => { const [r, g, b] = c.slice(0, 3).map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  // Screen-reader-only text (clip / clip-path / parked far off-screen) is invisible by design.
  const srMemo = new Map();
  const srOnly = el => {
    if (!el || el === de) return false;
    if (srMemo.has(el)) return srMemo.get(el);
    const cs = getComputedStyle(el); const r = el.getBoundingClientRect();
    const v = /rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)/.test(cs.clip) || /inset\(50%/.test(cs.clipPath)
      || (/absolute|fixed/.test(cs.position) && (r.right < -1000 || r.left > innerWidth + 1000 || r.bottom + scrollY < -1000))
      || srOnly(el.parentElement);
    srMemo.set(el, v); return v;
  };
  const vis = el => {
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false;
    return !srOnly(el);
  };
  const docRect = el => { const r = el.getBoundingClientRect(); return { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }; };
  const label = el => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    else if (typeof el.className === 'string' && el.className.trim()) s += '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.');
    const t = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('alt') || '').trim().replace(/\s+/g, ' ').slice(0, 48);
    return t ? `${s} "${t}"` : s;
  };
  const add = (level, rule, msg, el) => issues.push({ level, rule, msg, el: el ? label(el) : null, rect: el ? docRect(el) : null });
  const fixedMemo = new Map();
  const inFixed = el => {
    if (!el || el === de) return false;
    if (fixedMemo.has(el)) return fixedMemo.get(el);
    const p = getComputedStyle(el).position; const v = p === 'fixed' || p === 'sticky' || inFixed(el.parentElement);
    fixedMemo.set(el, v); return v;
  };
  const opMemo = new Map();
  const opacity = el => { if (!el) return 1; if (opMemo.has(el)) return opMemo.get(el); const v = +getComputedStyle(el).opacity * opacity(el.parentElement); opMemo.set(el, v); return v; };
  const bgOf = el => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null; // photo / gradient behind: can't compute
      const c = rgba(cs.backgroundColor);
      if (c[3] > 0.01) { layers.push(c); if (c[3] > 0.99) break; }
    }
    let out = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) out = blend(layers[i], out);
    return out;
  };

  // 1. Horizontal overflow, with the culprit elements
  const sw = de.scrollWidth;
  if (sw > vw + 1) add('fail', 'overflow', `Page scrolls sideways: ${sw}px of content in a ${vw}px screen`);
  const masked = [de, document.body].some(e => /hidden|clip/.test(getComputedStyle(e).overflowX));
  const sticking = [...document.body.querySelectorAll('*')].filter(el => {
    const r = el.getBoundingClientRect();
    if (r.right <= vw + 1 && r.left >= -1) return false;
    if (!vis(el) || inFixed(el)) return false;
    for (let p = el.parentElement; p && p !== document.body && p !== de; p = p.parentElement) if (/hidden|clip|auto|scroll/.test(getComputedStyle(p).overflowX)) return false;
    return true;
  });
  sticking.filter(el => !sticking.some(o => o !== el && o.contains(el))).forEach(el => {
    const r = el.getBoundingClientRect();
    add(sw > vw + 1 ? 'fail' : 'warn', 'overflow', `Sticks out of the screen (${Math.round(r.left)}→${Math.round(r.right)}px, screen is ${vw}px)${masked && sw <= vw + 1 ? ', hidden by overflow-x on html/body' : ''}`, el);
  });

  // 2. Text: size, contrast, clipping, overlap
  const texts = new Set();
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) {
    if (n.nodeValue.trim().length < 2) continue;
    const el = n.parentElement;
    if (!el || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|OPTION)$/.test(el.tagName) || el.closest('[aria-hidden="true"],svg,#__lens')) continue;
    if (vis(el)) texts.add(el);
  }
  let unknownBg = 0;
  for (const el of texts) {
    const cs = getComputedStyle(el); const fs = parseFloat(cs.fontSize);
    if (fs < minFont) add('fail', 'tiny-text', `${+fs.toFixed(1)}px text: minimum is ${minFont}px at this width`, el);
    const fill = rgba(cs.getPropertyValue('-webkit-text-fill-color') || cs.color);
    const a = fill[3] * opacity(el);
    if (a >= 0.1) {
      const bg = bgOf(el);
      if (!bg) unknownBg++;
      else {
        const fg = blend([fill[0], fill[1], fill[2], a], bg);
        const r = ratio(fg, bg); const large = fs >= 24 || (fs >= 18.66 && +cs.fontWeight >= 700); const need = large ? 3 : 4.5;
        if (r < need) add('fail', 'contrast', `Contrast ${r.toFixed(2)}:1, needs ${need}:1 (WCAG AA)`, el);
      }
    }
    if (cs.display !== 'inline' && /hidden|clip/.test(cs.overflowX + cs.overflowY) && cs.textOverflow !== 'ellipsis' && cs.webkitLineClamp === 'none' && (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 2))
      add('warn', 'clipped-text', 'Text is cut off (overflow hidden)', el);
  }
  const range = document.createRange();
  const ink = r => { const d = r.height * 0.16; return { left: r.left, right: r.right, top: r.top + d, bottom: r.bottom - d, width: r.width, height: r.height - 2 * d }; };
  const rectsOf = el => { const out = []; for (const n of el.childNodes) if (n.nodeType === 3 && n.nodeValue.trim()) { range.selectNodeContents(n); for (const r of range.getClientRects()) if (r.width > 1 && r.height > 1) out.push(ink(r)); } return out; };
  const tb = [...texts].filter(el => !inFixed(el)).slice(0, 1200).map(el => ({ el, rs: rectsOf(el) })).filter(t => t.rs.length);
  const hit = (A, B) => { for (const a of A) for (const b of B) { const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left), iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top); if (ix > 2 && iy > 2 && ix * iy > 0.2 * Math.min(a.width * a.height, b.width * b.height)) return true; } return false; };
  for (let i = 0; i < tb.length; i++) for (let j = i + 1; j < tb.length; j++) if (hit(tb[i].rs, tb[j].rs)) { add('warn', 'text-overlap', `Text overlaps ${label(tb[j].el)}`, tb[i].el); break; }

  // 3. Tap targets on phones/tablets
  if (mobile) for (const el of document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[tabindex]:not([tabindex="-1"])')) {
    if (!vis(el)) continue;
    if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') {
      const p = el.parentElement; if (p && (p.innerText || '').trim().length > (el.innerText || '').trim().length + 15) continue; // link inside a sentence: exempt (WCAG 2.5.8)
    }
    const r = (el.closest('label') || el).getBoundingClientRect(); const s = Math.round(Math.min(r.width, r.height));
    if (s < 24) add('fail', 'tap-target', `Tap target ${Math.round(r.width)}×${Math.round(r.height)}px: minimum 24px, aim for 44px`, el);
    else if (s < 44) add('warn', 'tap-target', `Tap target ${Math.round(r.width)}×${Math.round(r.height)}px: aim for 44px on phones`, el);
  }

  // 4. Images
  for (const img of document.images) {
    if (img.complete && img.naturalWidth === 0) add('fail', 'broken-image', `Image failed to load: ${img.getAttribute('src')}`, img);
    if (!semantics) continue;
    if (!img.hasAttribute('alt')) add('fail', 'alt', 'Image has no alt attribute', img);
    const r = img.getBoundingClientRect();
    if (vis(img) && img.naturalWidth > 1000 && img.naturalWidth > 2.2 * r.width * devicePixelRatio) add('warn', 'oversized-image', `${img.naturalWidth}px image shown at ${Math.round(r.width)}px: serve a smaller file or srcset`, img);
  }
  // Blurry images: bitmap smaller than its slot (phones are 2-3x screens, so need 2x there)
  const need = mobile ? 2 : 1;
  for (const img of document.images) {
    if (!vis(img) || !img.naturalWidth || /\.svg(\?|$)/i.test(img.currentSrc || img.src) || (img.currentSrc || '').startsWith('data:image/svg')) continue;
    const r = img.getBoundingClientRect(); if (r.width < 200) continue;
    // With srcset, a 2-3x phone downloads a bigger candidate than headless 1x picks: judge the best available file.
    const maxW = Math.max(img.naturalWidth, ...(img.getAttribute('srcset') || '').split(',').map(c => parseInt((c.trim().match(/\s(\d+)w$/) || [])[1] || 0, 10)));
    const nW = maxW, nH = img.naturalHeight * (maxW / img.naturalWidth);
    const fit = getComputedStyle(img).objectFit; const cover = fit === 'cover' ? Math.max(r.width / nW, r.height / nH) * nW : r.width;
    if (nW < cover * need * 0.9) add('warn', 'blurry-image', `${nW}px image stretched to ${Math.round(cover)}px${mobile ? ' (needs 2× for phone screens)' : ''}: it will look soft`, img);
  }

  // 5. Semantics + honesty (once)
  if (semantics) {
    const h1s = document.querySelectorAll('h1');
    if (!h1s.length) add('fail', 'h1', 'No <h1> on the page'); else if (h1s.length > 1) add('warn', 'h1', `${h1s.length} <h1> elements: use one`);
    let last = 0;
    for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) { const l = +h.tagName[1]; if (last && l > last + 1) add('warn', 'heading-order', `<h${l}> follows <h${last}> (skips a level)`, h); last = l; }
    if (!de.lang) add('fail', 'lang', '<html> has no lang attribute');
    if (!document.title.trim()) add('fail', 'title', 'Page has no <title>');
    if (!document.querySelector('meta[name=viewport]')) add('fail', 'viewport', 'No <meta name="viewport">');
    if (!document.querySelector('meta[name=description]')) add('warn', 'description', 'No meta description');
    if (!document.querySelector('link[rel~=icon]')) add('warn', 'favicon', 'No favicon');
    for (const f of document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]),select,textarea'))
      if (!(f.labels && f.labels.length) && !f.getAttribute('aria-label') && !f.getAttribute('aria-labelledby') && !f.title) add('fail', 'label', 'Form field has no label', f);
    for (const b of document.querySelectorAll('a[href],button,[role=button]')) {
      if (!vis(b)) continue;
      const name = (b.innerText || '').trim() || b.getAttribute('aria-label') || b.getAttribute('aria-labelledby') || b.title || b.querySelector('img[alt]:not([alt=""])')?.alt || b.querySelector('svg title')?.textContent;
      if (!name) add('fail', 'name', 'Button/link has no accessible name', b);
    }
    const ids = {}; for (const e of document.querySelectorAll('[id]')) ids[e.id] = (ids[e.id] || 0) + 1;
    Object.entries(ids).filter(([, c]) => c > 1).forEach(([id, c]) => add('fail', 'duplicate-id', `id="${id}" is used ${c} times`));
    if (requireNoindex && !document.querySelector('meta[name=robots][content*=noindex]')) add('fail', 'noindex', 'Missing <meta name="robots" content="noindex">');
    const text = document.body.innerText;
    if (requireText && !text.toLowerCase().includes(requireText.toLowerCase())) add('fail', 'disclaimer', `Missing the required visible text: "${requireText}"`);
    const smells = [
      [/lorem ipsum/i, 'fail', 'Placeholder lorem ipsum text'],
      [/\b(trusted by|award[- ]winning|best in (town|the city))\b|n°\s?1\b|#1\b/i, 'warn', 'Marketing claim: keep only if true and sourced'],
      [/[★⭐]|\b[1-5][.,]\d\s*(\/\s*5|stars?|étoiles)/i, 'warn', 'Rating shown: must be real and sourced'],
      [/\b\d{1,3}(?:[ ,.]\d{3})+\s*\+|\b\d+\s?k\+/i, 'warn', 'Big-number claim: must be real'],
      [/\p{Emoji_Presentation}/u, 'warn', 'Emoji in page text: use designed icons'],
    ];
    for (const [re, lvl, msg] of smells) { const m = text.match(re); if (m) add(lvl, 'honesty', `${msg}: "${m[0]}"`); }
  }

  // stats
  const h1 = document.querySelector('h1');
  const ps = [...document.querySelectorAll('p')].filter(vis).map(p => parseFloat(getComputedStyle(p).fontSize)).sort((a, b) => a - b);
  let usesClamp = !!document.querySelector('[style*="clamp("]');
  for (const s of document.styleSheets) { if (usesClamp) break; try { for (const r of s.cssRules) if (r.cssText.includes('clamp(')) { usesClamp = true; break; } } catch { /* cross-origin sheet */ } }
  return { issues, stats: { scrollWidth: sw, viewport: vw, h1Size: h1 ? parseFloat(getComputedStyle(h1).fontSize) : null, pMedian: ps.length ? ps[ps.length >> 1] : null, texts: texts.size, unknownBg, usesClamp } };
}

function drawMarks(marks) {
  const host = document.createElement('div'); host.id = '__lens';
  host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none';
  for (const m of marks) {
    const c = m.level === 'fail' ? '#e0301e' : '#e8a10c';
    const b = document.createElement('div');
    b.style.cssText = `position:absolute;left:${m.x}px;top:${m.y}px;width:${Math.max(m.w, 6)}px;height:${Math.max(m.h, 6)}px;box-shadow:0 0 0 2px ${c},0 0 0 4px rgba(255,255,255,.85);background:${c}1f`;
    const t = document.createElement('span'); t.textContent = m.n;
    t.style.cssText = `position:absolute;left:-2px;top:-21px;font:700 12px/18px system-ui,sans-serif;color:#fff;background:${c};padding:0 6px;border-radius:3px`;
    b.append(t); host.append(b);
  }
  document.documentElement.append(host);
}

// ---------------------------------------------------------------- passes
function cap(issues) {
  const out = [], count = {};
  for (const i of issues) {
    count[i.rule] = (count[i.rule] || 0) + 1;
    if (count[i.rule] <= PER_RULE_LIMIT) out.push(i);
  }
  for (const [rule, c] of Object.entries(count)) if (c > PER_RULE_LIMIT) {
    const lvl = issues.find(i => i.rule === rule).level;
    out.push({ level: lvl, rule, msg: `…and ${c - PER_RULE_LIMIT} more of the same`, el: null, rect: null });
  }
  out.forEach((i, k) => (i.n = k + 1));
  return out;
}

async function scrollThrough(page) {
  await page.evaluate(async () => {
    const H = () => document.documentElement.scrollHeight;
    for (let y = 0, k = 0; y < H() && k < 80; y += innerHeight * 0.6, k++) { scrollTo({ top: y, behavior: 'instant' }); await new Promise(r => setTimeout(r, 80)); }
    scrollTo({ top: H(), behavior: 'instant' }); await new Promise(r => setTimeout(r, 300)); scrollTo({ top: 0, behavior: 'instant' });
  });
  await page.waitForTimeout(700);
}

async function auditWidth(browser, url, w, dir, outDir, semantics, pslug = '', rules = {}) {
  const page = await browser.newPage({ viewport: { width: w, height: heightFor(w) } });
  const errs = [], bad = [];
  page.on('console', m => m.type() === 'error' && !/favicon\.ico/.test(m.text()) && errs.push(m.text()));
  page.on('pageerror', e => errs.push(String(e)));
  page.on('requestfailed', r => !IGNORE_URL.test(r.url()) && bad.push(`failed ${r.url()}`));
  page.on('response', r => r.status() >= 400 && !IGNORE_URL.test(r.url()) && bad.push(`${r.status()} ${r.url()}`));
  const resp = await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
  if (!resp || resp.status() >= 400) throw new Error(`${url} returned HTTP ${resp ? resp.status() : 'no response'}: refusing to audit an error page`);
  await scrollThrough(page);
  const { issues, stats } = await page.evaluate(auditPage, { minFont: minFontFor(w), mobile: w <= 768, semantics, requireNoindex: !!rules.noindex, requireText: rules.text || '' });
  bad.forEach(b => issues.unshift({ level: 'fail', rule: 'network', msg: b.slice(0, 300), el: null, rect: null }));
  errs.forEach(e => issues.unshift({ level: 'fail', rule: 'console', msg: e.slice(0, 300), el: null, rect: null }));
  await page.screenshot({ path: path.join(dir, 'shots', pslug, `${w}.png`), fullPage: true });
  const capped = cap(issues);
  const marks = capped.filter(i => i.rect && i.rect.w > 0 && i.rect.h > 0).map(i => ({ ...i.rect, n: i.n, level: i.level }));
  let shot = path.relative(outDir, path.join(dir, 'shots', pslug, `${w}.png`)).split(path.sep).join('/');
  if (marks.length) { await page.evaluate(drawMarks, marks); await page.screenshot({ path: path.join(outDir, `m-${w}.png`), fullPage: true }); shot = `m-${w}.png`; }
  await page.close();
  return { width: w, issues: capped, stats, shot };
}

async function motionCheck(browser, url) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  await ctx.addInitScript(() => { window.__raf = 0; const o = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = cb => { window.__raf++; return o(cb); }; });
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
  await page.waitForTimeout(1200);
  const r = await page.evaluate(async () => {
    const a = window.__raf; await new Promise(res => setTimeout(res, 1000)); const raf = window.__raf - a;
    const infinite = document.getAnimations().filter(x => x.playState === 'running' && x.effect?.getTiming().iterations === Infinity).map(x => {
      const t = x.effect.target; const tn = t ? t.tagName.toLowerCase() + (typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\s+/)[0] : '') : '?';
      return `${x.animationName || 'animation'} on ${tn}`;
    });
    const videos = [...document.querySelectorAll('video')].filter(v => !v.paused).length;
    return { raf, infinite: [...new Set(infinite)], videos, smooth: getComputedStyle(document.documentElement).scrollBehavior === 'smooth' };
  });
  await ctx.close();
  const issues = [];
  r.infinite.slice(0, 8).forEach(a => issues.push({ level: 'fail', rule: 'motion', msg: `Endless animation keeps running with reduced motion on: ${a}` }));
  if (r.raf > 20) issues.push({ level: 'warn', rule: 'motion', msg: `A JavaScript animation loop still runs (${r.raf} frames/s) with reduced motion on` });
  if (r.videos) issues.push({ level: 'warn', rule: 'motion', msg: `${r.videos} autoplay video(s) play with reduced motion on` });
  if (r.smooth) issues.push({ level: 'warn', rule: 'motion', msg: 'scroll-behavior: smooth is not turned off for reduced motion' });
  return { ...r, issues };
}

// Experience: what makes motion feel premium or cheap. Layout shift, long tasks, scroll frame pacing,
// animations that move layout properties instead of transform/opacity, broken web fonts, page weight.
async function experienceCheck(browser, url) {
  const W = 1440;
  const ctx = await browser.newContext({ viewport: { width: W, height: heightFor(W) } });
  await ctx.addInitScript(() => {
    window.__lx = { cls: 0, shifts: [], long: [], props: new Set() };
    const tag = n => (n && n.nodeType === 1 ? n.tagName.toLowerCase() + (n.id ? '#' + n.id : typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/)[0] : '') : '');
    try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) { window.__lx.cls += e.value; if (e.value > 0.01) window.__lx.shifts.push({ v: +e.value.toFixed(3), src: (e.sources || []).map(s => tag(s.node)).filter(Boolean).slice(0, 3) }); } }).observe({ type: 'layout-shift', buffered: true }); } catch { /* unsupported */ }
    try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__lx.long.push({ d: Math.round(e.duration), t: Math.round(e.startTime) }); }).observe({ type: 'longtask', buffered: true }); } catch { /* unsupported */ }
  });
  const page = await ctx.newPage();
  let bytes = 0; const pending = [];
  page.on('requestfinished', r => pending.push(r.sizes().then(s => { bytes += s.responseBodySize + s.responseHeadersSize; }).catch(() => {})));
  await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
  await page.waitForTimeout(800);
  const loadEnd = await page.evaluate(() => performance.now());
  await page.evaluate(() => { window.__fr = []; let last = performance.now(); const tick = t => { window.__fr.push(t - last); last = t; if (!window.__frStop && window.__fr.length < 6000) requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
  await page.mouse.move(W / 2, 400);
  const H = await page.evaluate(() => document.documentElement.scrollHeight);
  const sampleAnims = () => page.evaluate(() => {
    for (const a of document.getAnimations()) {
      if (a.playState !== 'running') continue;
      const t = a.effect?.target; const name = t ? t.tagName.toLowerCase() + (typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\s+/)[0] : '') : '?';
      for (const f of a.effect?.getKeyframes?.() || []) for (const p of Object.keys(f)) if (/^(width|height|top|left|right|bottom|inset|margin|padding|fontSize|lineHeight)/.test(p)) window.__lx.props.add(`${p} on ${name}`);
    }
  });
  for (let y = 0, k = 0; y < H + 800 && k < 140; y += 220, k++) { await page.mouse.wheel(0, 220); await page.waitForTimeout(45); if (k % 3 === 0) await sampleAnims(); }
  await page.waitForTimeout(600);
  const r = await page.evaluate(loadEnd => {
    window.__frStop = true;
    const fr = window.__fr.slice(5).sort((a, b) => a - b);
    const fonts = [...document.fonts].filter(f => f.status === 'error').map(f => f.family.replace(/"/g, ''));
    return { cls: +window.__lx.cls.toFixed(3), shifts: window.__lx.shifts.slice(0, 6), longLoad: window.__lx.long.filter(l => l.t < loadEnd), longScroll: window.__lx.long.filter(l => l.t >= loadEnd), props: [...window.__lx.props].slice(0, 8), frames: fr.length, p95: fr.length ? Math.round(fr[Math.floor(fr.length * 0.95)]) : null, slowPct: fr.length ? +(100 * fr.filter(x => x > 34).length / fr.length).toFixed(1) : null, fonts: [...new Set(fonts)] };
  }, loadEnd);
  await Promise.all(pending);
  await ctx.close();
  const issues = [];
  const src = s => (s.src.length ? ` (moved: ${s.src.join(', ')})` : '');
  if (r.cls > 0.25) issues.push({ level: 'fail', rule: 'layout-shift', msg: `Layout shift score ${r.cls}: content jumps while loading/scrolling (good is ≤ 0.1)${r.shifts[0] ? src(r.shifts[0]) : ''}` });
  else if (r.cls > 0.1) issues.push({ level: 'warn', rule: 'layout-shift', msg: `Layout shift score ${r.cls} (good is ≤ 0.1)${r.shifts[0] ? src(r.shifts[0]) : ''}` });
  const bigScroll = r.longScroll.filter(l => l.d >= 100);
  if (bigScroll.length) issues.push({ level: 'warn', rule: 'long-task', msg: `${bigScroll.length} main-thread block(s) during scroll, longest ${Math.max(...bigScroll.map(l => l.d))} ms: scrolling will stutter` });
  const bigLoad = r.longLoad.filter(l => l.d >= 250);
  if (bigLoad.length) issues.push({ level: 'warn', rule: 'long-task', msg: `Main thread blocked ${Math.max(...bigLoad.map(l => l.d))} ms during load` });
  r.props.forEach(p => issues.push({ level: 'warn', rule: 'layout-animation', msg: `Animates a layout property (${p}): use transform/opacity for smooth 60fps` }));
  if (r.slowPct != null && r.slowPct > 5) issues.push({ level: 'warn', rule: 'scroll-jank', msg: `${r.slowPct}% of frames over 34 ms while scrolling, p95 ${r.p95} ms (headless estimate: confirm on a real device)` });
  r.fonts.forEach(f => issues.push({ level: 'fail', rule: 'font', msg: `Web font failed to load: ${f}` }));
  if (bytes > 10 * 1048576) issues.push({ level: 'fail', rule: 'weight', msg: `Page weighs ${kb(bytes)}: far too heavy for phones on 4G` });
  else if (bytes > 4 * 1048576) issues.push({ level: 'warn', rule: 'weight', msg: `Page weighs ${kb(bytes)}: aim under 4 MB (compress images, lazy-load video)` });
  return { ...r, bytes, issues };
}

async function keyboardCheck(browser, url) {
  const W = 1440, H = heightFor(W);
  const kctx = await browser.newContext({ viewport: { width: W, height: H }, reducedMotion: 'reduce' });
  const page = await kctx.newPage();
  await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });
  await page.waitForTimeout(300);
  // Freeze motion so only the focus state can change the pixels.
  await page.addStyleTag({ content: '*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-play-state:paused!important;caret-color:transparent!important}' });
  await page.evaluate(() => { document.getAnimations().forEach(a => a.pause()); document.querySelectorAll('video').forEach(v => v.pause()); });
  const issues = [], seen = new Set(); let stops = 0;
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = document.activeElement; if (!el || el === document.body) return null;
      window.__lensK ??= new WeakMap(); if (!window.__lensK.has(el)) window.__lensK.set(el, Math.random().toString(36).slice(2));
      window.__lensLast = el;
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      const visible = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true }) && r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      let d = el.tagName.toLowerCase() + (el.id ? '#' + el.id : ''); const t = (el.innerText || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 40); if (t) d += ` "${t}"`;
      return { key: window.__lensK.get(el), visible, r: { x: r.left, y: r.top, w: r.width, h: r.height }, d };
    });
    if (!info) continue;
    if (seen.has(info.key)) break;
    seen.add(info.key); stops++;
    if (!info.visible) { issues.push({ level: 'fail', rule: 'focus-hidden', msg: 'Keyboard focus lands on an invisible element', el: info.d }); continue; }
    const x = Math.max(0, Math.floor(info.r.x - 6)), y = Math.max(0, Math.floor(info.r.y - 6));
    const clip = { x, y, width: Math.min(W - x, Math.ceil(info.r.w + 12)), height: Math.min(H - y, Math.ceil(info.r.h + 12)) };
    if (clip.width < 1 || clip.height < 1) continue;
    await page.waitForTimeout(150);
    const a = await page.screenshot({ clip });
    await page.evaluate(() => document.activeElement?.blur());
    await page.waitForTimeout(150);
    const b = await page.screenshot({ clip });
    await page.waitForTimeout(150);
    const b2 = await page.screenshot({ clip });
    await page.evaluate(() => window.__lensLast?.focus({ preventScroll: true }));
    if (!b.equals(b2)) issues.push({ level: 'warn', rule: 'focus-style', msg: 'Could not verify focus style: the area keeps moving (canvas/JS animation). Check by eye.', el: info.d });
    else if (a.equals(b)) issues.push({ level: 'fail', rule: 'focus-style', msg: 'No visible focus style', el: info.d });
  }
  await kctx.close();
  if (!stops) issues.push({ level: 'fail', rule: 'keyboard', msg: 'Nothing on the page can be reached with Tab' });
  return { stops, issues: issues.slice(0, 20) };
}

const poll = async (fn, msg, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return; } catch { /* retry */ } await new Promise(r => setTimeout(r, 100)); }
  throw new Error(await msg());
};
// Relative date tokens keep flows valid over time: @date+N, @weekday+N (Mon–Fri), @next-saturday, @next-sunday → YYYY-MM-DD (local)
function resolveValue(v) {
  const s = String(v), m = s.match(/^@(date|weekday)\+(\d+)$|^@next-(saturday|sunday)$/);
  if (!m) return s;
  const d = new Date(); d.setHours(12, 0, 0, 0);
  if (m[3]) { const want = m[3] === 'sunday' ? 0 : 6; do d.setDate(d.getDate() + 1); while (d.getDay() !== want); }
  else { d.setDate(d.getDate() + Number(m[2])); if (m[1] === 'weekday') while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1); }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
async function runStep(page, s) {
  const keys = Object.keys(s); if (keys.length !== 1) throw new Error(`Each step needs exactly one action, got: ${JSON.stringify(s)}`);
  const op = keys[0], v = s[op], L = sel => page.locator(sel).first();
  switch (op) {
    case 'click': return L(v).click();
    case 'fill': return L(v[0]).fill(resolveValue(v[1]));
    case 'select': return L(v[0]).selectOption(String(v[1]));
    case 'check': return L(v).check();
    case 'hover': return L(v).hover();
    case 'press': return page.keyboard.press(v);
    case 'scrollTo': return L(v).scrollIntoViewIfNeeded();
    case 'wait': return page.waitForTimeout(Math.min(+v || 0, 10000));
    case 'expectVisible': return L(v).waitFor({ state: 'visible' });
    case 'expectHidden': return L(v).waitFor({ state: 'hidden' });
    case 'expectText': return poll(async () => (await L(v[0]).innerText()).toLowerCase().includes(String(v[1]).toLowerCase()), async () => `"${v[0]}" never contained "${v[1]}" (has: "${(await L(v[0]).innerText().catch(() => '—')).slice(0, 80)}")`);
    case 'expectNoText': return poll(async () => !(await page.locator('body').innerText()).includes(v), () => `Page still shows "${v}"`);
    case 'expectCount': return poll(async () => (await page.locator(v[0]).count()) === v[1], async () => `expected ${v[1]} × "${v[0]}", found ${await page.locator(v[0]).count()}`);
    case 'expectAttr': return poll(async () => ((await L(v[0]).getAttribute(v[1])) || '').includes(v[2]), async () => `"${v[0]}" [${v[1]}] = "${await L(v[0]).getAttribute(v[1]).catch(() => null)}", expected to contain "${v[2]}"`);
    case 'expectValue': return poll(async () => ((await L(v[0]).inputValue()) || '').includes(v[1]), async () => `"${v[0]}" value is "${await L(v[0]).inputValue().catch(() => '—')}", expected "${v[1]}"`);
    case 'upload': return L(v[0]).setInputFiles({ name: v[1], mimeType: /\.pdf$/i.test(v[1]) ? 'application/pdf' : 'text/plain', buffer: Buffer.alloc(Math.max(1, (+v[2] || 1) * 1024), 37) });
    case 'expectUrl': return poll(async () => page.url().includes(v), () => `URL ${page.url()} never contained "${v}"`);
    default: throw new Error(`Unknown step "${op}"`);
  }
}
async function runFlows(browser, url, dir, outDir) {
  const f = path.join(dir, 'flows.json');
  if (!existsSync(f)) return { error: 'No flows.json: the flows of this demo are untested', results: [] };
  const pathOf = fl => new URL(fl.path || '', url).href;
  let spec; try { spec = JSON.parse(await readFile(f, 'utf8')); } catch (e) { return { error: `flows.json is not valid JSON: ${e.message}`, results: [] }; }
  const flows = Array.isArray(spec) ? spec : spec.flows;
  if (!Array.isArray(flows) || !flows.length) return { error: 'flows.json has no flows', results: [] };
  const results = [];
  for (const [i, fl] of flows.entries()) {
    const w = fl.width || 390;
    const page = await browser.newPage({ viewport: { width: w, height: heightFor(w) } });
    page.setDefaultTimeout(5000);
    // Only errors caused by the flow's own steps count here; load-time errors are reported by the page audit.
    const errs = []; let armed = false;
    page.on('pageerror', e => armed && errs.push(String(e)));
    page.on('console', m => armed && m.type() === 'error' && !/favicon\.ico/.test(m.text()) && errs.push(m.text()));
    let failed = null;
    try {
      await page.goto(fl.path ? new URL(fl.path, new URL(url).origin + '/').href : url, { waitUntil: 'networkidle', timeout: 45000 });
      armed = true;
      for (const [si, step] of (fl.steps || []).entries()) {
        try { await runStep(page, step); } catch (e) { failed = { step: si + 1, action: JSON.stringify(step), error: e.message.split('\n')[0] }; break; }
      }
    } catch (e) { failed = { step: 0, action: 'load', error: e.message.split('\n')[0] }; }
    if (!failed && errs.length) failed = { step: '–', action: 'console', error: errs[0].slice(0, 300) };
    const shot = `flow-${i + 1}.png`;
    await page.screenshot({ path: path.join(outDir, shot) }).catch(() => {});
    results.push({ name: fl.name || `Flow ${i + 1}`, width: w, steps: (fl.steps || []).length, ok: !failed, failed, shot });
    await page.close();
  }
  return { results };
}

async function measure(browser, url, w, shotPath) {
  const page = await browser.newPage({ viewport: { width: w, height: heightFor(w) } });
  let bytes = 0, requests = 0, errors = 0; const pending = [];
  page.on('requestfinished', r => { requests++; pending.push(r.sizes().then(s => { bytes += s.responseBodySize + s.responseHeadersSize; }).catch(() => {})); });
  page.on('pageerror', () => errors++);
  page.on('console', m => m.type() === 'error' && errors++);
  let resp;
  try { resp = await page.goto(url, { waitUntil: 'load', timeout: 45000 }); }
  catch (e) { await page.close(); return { url, width: w, error: e.message.split('\n')[0] }; }
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  const m = await page.evaluate(async () => {
    const nav = performance.getEntriesByType('navigation')[0];
    const lcp = await new Promise(res => { try { new PerformanceObserver(l => { const e = l.getEntries(); res(e.at(-1)?.startTime ?? null); }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch { res(null); } setTimeout(() => res(null), 1500); });
    const sizes = []; const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) { if (n.nodeValue.trim().length < 2 || !n.parentElement) continue; const r = n.parentElement.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue; sizes.push(parseFloat(getComputedStyle(n.parentElement).fontSize)); }
    sizes.sort((a, b) => a - b);
    let smallTaps = 0;
    for (const el of document.querySelectorAll('a[href],button,input:not([type=hidden]),select')) {
      const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue;
      if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') { const p = el.parentElement; if (p && (p.innerText || '').trim().length > (el.innerText || '').trim().length + 15) continue; }
      if (Math.min(r.width, r.height) < 24) smallTaps++;
    }
    return { loadMs: nav ? Math.round(nav.loadEventEnd) : null, lcpMs: lcp ? Math.round(lcp) : null, overflowPx: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth), smallestText: sizes[0] ?? null, medianText: sizes[sizes.length >> 1] ?? null, smallTaps, viewportMeta: !!document.querySelector('meta[name=viewport]'), https: location.protocol === 'https:', title: document.title };
  });
  await Promise.all(pending);
  await page.screenshot({ path: shotPath, fullPage: true, timeout: 30000 }).catch(() => page.screenshot({ path: shotPath }).catch(() => {}));
  await page.close();
  return { url, width: w, status: resp?.status() ?? null, bytes, requests, errors, ...m };
}

function fluidity(per) {
  const at = w => per.find(p => p.width === w)?.stats;
  const a = at(1440), b = at(2560), out = [];
  if (a && b) {
    if (a.h1Size && b.h1Size && b.h1Size <= a.h1Size * 1.05) out.push({ level: 'warn', rule: 'fluid-type', msg: `Headline is ${a.h1Size}px at 1440 and ${b.h1Size}px at 2560: it does not scale up` });
    if (a.pMedian && b.pMedian && b.pMedian <= a.pMedian && b.pMedian < 18) out.push({ level: 'warn', rule: 'fluid-type', msg: `Body text is ${b.pMedian}px at 2560, same as at 1440: small on large screens` });
  }
  if (per[0] && !per[0].stats.usesClamp) out.push({ level: 'warn', rule: 'fluid-type', msg: 'No clamp() in the CSS: type and spacing are probably fixed sizes' });
  return out;
}

// ---------------------------------------------------------------- report
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const kb = b => (b == null ? '—' : b > 1048576 ? (b / 1048576).toFixed(2) + ' MB' : Math.round(b / 1024) + ' KB');
function issueList(list) {
  if (!list.length) return '<p class="clean">No issues.</p>';
  return `<ol class="iss">${list.map(i => `<li class="${i.level}"><span class="n">${esc(i.n ?? '')}</span><span class="lv">${i.level}</span><span class="rule">${esc(i.rule)}</span><span class="msg">${esc(i.msg)}${i.el ? ` <code>${esc(i.el)}</code>` : ''}</span></li>`).join('')}</ol>`;
}
function reportHtml(r) {
  const cnt = l => (l || []).reduce((a, i) => ((a[i.level] = (a[i.level] || 0) + 1), a), {});
  const pill = l => { const c = cnt(l); return `<span class="pill f">${c.fail || 0} fail</span><span class="pill w">${c.warn || 0} warn</span>`; };
  const cmp = r.compare ? (() => {
    const rows = [['Load time', m => (m.loadMs != null ? m.loadMs + ' ms' : '—')], ['Largest paint', m => (m.lcpMs != null ? m.lcpMs + ' ms' : '—')], ['Page weight', m => kb(m.bytes)], ['Requests', m => m.requests], ['Sideways overflow', m => (m.overflowPx ? m.overflowPx + ' px' : 'none')], ['Smallest text', m => (m.smallestText ? m.smallestText + ' px' : '—')], ['Tap targets under 24px', m => m.smallTaps], ['Mobile viewport tag', m => (m.viewportMeta ? 'yes' : 'no')], ['HTTPS', m => (m.https ? 'yes' : 'no')], ['Console errors', m => m.errors]];
    const cell = (m, f) => (m.error ? `<td class="err">${esc(m.error)}</td>` : `<td>${esc(f(m))}</td>`);
    return `<section><h2>Before / after <small>${r.local ? 'demo measured on localhost: load and weight are not comparable yet, re-run with <code>--url</code> after deploy' : 'both measured live'}</small></h2>
      <table class="cmp"><thead><tr><th></th>${r.compare.map(c => `<th>Current site · ${c.width}</th><th>Our demo · ${c.width}</th>`).join('')}</tr></thead><tbody>
      ${rows.map(([name, f]) => `<tr><th>${name}</th>${r.compare.map(c => cell(c.before, f) + cell(c.after, f)).join('')}</tr>`).join('')}</tbody></table>
      <div class="ba">${r.compare.map(c => `<figure><figcaption>Current · ${c.width}px</figcaption><a href="../audit/before-${c.width}.png"><img src="../audit/before-${c.width}.png" alt="Current site at ${c.width}px"></a></figure><figure><figcaption>Demo · ${c.width}px</figcaption><a href="after-${c.width}.png"><img src="after-${c.width}.png" alt="Demo at ${c.width}px"></a></figure>`).join('')}</div></section>`;
  })() : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lens · ${esc(r.name)}</title>
<style>
:root{--ink:#14130f;--paper:#f4f2ec;--line:#d9d5ca;--fail:#d13b27;--warn:#b7790a;--ok:#2d7a4c;--s:clamp(14px,.55vw + 10px,19px)}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:400 var(--s)/1.5 ui-sans-serif,system-ui,"Segoe UI",sans-serif}
header{background:var(--ink);color:var(--paper);padding:clamp(20px,3vw,56px) clamp(16px,4vw,72px)}
header .k{font:600 .75em/1 ui-monospace,Consolas,monospace;letter-spacing:.14em;text-transform:uppercase;opacity:.6}
header h1{font-size:clamp(28px,4.2vw,84px);line-height:1;margin:.25em 0;letter-spacing:-.02em}
header h1.ready{color:#8fe0a8}header h1.not{color:#ff9b8a}
.sum{display:flex;flex-wrap:wrap;gap:.5em 1.5em;font-family:ui-monospace,Consolas,monospace;font-size:.85em;opacity:.85}
main{padding:0 clamp(16px,4vw,72px) 80px}section{border-top:1px solid var(--line);padding:clamp(20px,2.5vw,44px) 0}
h2{font-size:clamp(20px,1.6vw,34px);margin:0 0 .8em;display:flex;flex-wrap:wrap;gap:.3em .8em;align-items:baseline}h2 small{font-size:.5em;font-weight:400;opacity:.7}
.pill{font:600 .5em/1 ui-monospace,Consolas,monospace;padding:.45em .7em;border-radius:99px;border:1px solid}.pill.f{color:var(--fail)}.pill.w{color:var(--warn)}
.row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.3fr);gap:clamp(16px,2.5vw,48px);align-items:start}
.shot{max-height:78vh;overflow:auto;border:1px solid var(--line);background:#fff}.shot img{display:block;width:100%}
.iss{list-style:none;margin:0;padding:0}.iss li{display:grid;grid-template-columns:2.2em 3.4em 9em minmax(0,1fr);gap:.6em;padding:.45em 0;border-bottom:1px dashed var(--line);font-size:.9em}
.iss .n{font:700 .85em/1.7 ui-monospace,monospace;text-align:center;border-radius:4px;color:#fff;height:1.7em}.iss li.fail .n{background:var(--fail)}.iss li.warn .n{background:var(--warn)}
.iss .lv{font:600 .75em/2 ui-monospace,monospace;text-transform:uppercase}.fail .lv{color:var(--fail)}.warn .lv{color:var(--warn)}
.iss .rule{font:500 .85em/1.9 ui-monospace,monospace;opacity:.75}code{font:.85em ui-monospace,Consolas,monospace;background:#e9e5da;padding:.1em .35em;border-radius:3px;word-break:break-word}
.clean{color:var(--ok);font-weight:600}.err{color:var(--fail)}
.flows{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,280px),1fr));gap:clamp(12px,1.5vw,28px)}
.flow{border:1px solid var(--line);background:#fff}.flow img{display:block;width:100%;max-height:420px;object-fit:cover;object-position:top}.flow div{padding:.8em}.flow b.ok{color:var(--ok)}.flow b.no{color:var(--fail)}
table.cmp{border-collapse:collapse;width:100%;font-size:.9em;display:block;overflow-x:auto}table.cmp th,table.cmp td{padding:.5em .8em;border-bottom:1px solid var(--line);text-align:left;white-space:nowrap}
.ba{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr));gap:16px;margin-top:24px}.ba figure{margin:0}.ba img{width:100%;max-height:640px;object-fit:cover;object-position:top;border:1px solid var(--line)}
@media (max-width:900px){.row{grid-template-columns:1fr}.iss li{grid-template-columns:2.2em 3.4em minmax(0,1fr)}.iss .rule{display:none}}
</style></head><body>
<header><div class="k">Lens report · ${esc(r.name)} · ${esc(r.date)} · ${esc(r.url)}</div>
<h1 class="${r.ready ? 'ready' : 'not'}">${r.ready ? 'Ready to send' : `Not ready: ${r.fails} failure${r.fails === 1 ? '' : 's'}`}</h1>
<div class="sum"><span>${r.fails} fail</span><span>${r.warns} warn</span><span>widths ${r.widths.map(w => w.width).join(' · ')}</span><span>keyboard stops ${r.keyboard.stops}</span><span>flows ${r.flows.results.filter(f => f.ok).length}/${r.flows.results.length}</span></div></header>
<main>
${r.global.length ? `<section><h2>Whole page ${pill(r.global)}</h2>${issueList(r.global)}</section>` : ''}
<section><h2>Flows ${r.flows.error ? '<span class="pill f">untested</span>' : ''}</h2>${r.flows.error ? `<p class="err">${esc(r.flows.error)}</p>` : ''}
<div class="flows">${r.flows.results.map(f => `<div class="flow"><a href="${f.shot}"><img src="${f.shot}" alt="End state of ${esc(f.name)}"></a><div><b class="${f.ok ? 'ok' : 'no'}">${f.ok ? 'PASS' : 'FAIL'}</b> ${esc(f.name)} <small>· ${f.width}px · ${f.steps} steps</small>${f.failed ? `<p class="err">Step ${esc(f.failed.step)}: <code>${esc(f.failed.action)}</code><br>${esc(f.failed.error)}</p>` : ''}</div></div>`).join('')}</div></section>
${r.widths.map(w => `<section><h2>${w.width}px ${pill(w.issues)} <small>scrollWidth ${w.stats.scrollWidth} / ${w.stats.viewport}${w.stats.unknownBg ? ` · ${w.stats.unknownBg} text blocks sit on images or gradients: check their contrast by eye` : ''}</small></h2>
<div class="row"><div class="shot"><a href="${w.shot}"><img src="${w.shot}" alt="Full page at ${w.width}px with issues marked" loading="lazy"></a></div>${issueList(w.issues)}</div></section>`).join('')}
<section><h2>Experience ${pill(r.experience.issues)} <small>1440px, real wheel scroll · layout shift ${r.experience.cls} · frames p95 ${r.experience.p95 ?? '—'} ms (${r.experience.slowPct ?? '—'}% slow, headless) · weight ${kb(r.experience.bytes)} · long tasks ${r.experience.longLoad.length + r.experience.longScroll.length}</small></h2>${issueList(r.experience.issues)}</section>
<section><h2>Keyboard ${pill(r.keyboard.issues)} <small>${r.keyboard.stops} focus stops checked at 1440px (focused vs. unfocused pixels)</small></h2>${issueList(r.keyboard.issues)}</section>
<section><h2>Reduced motion ${pill(r.motion.issues)} <small>390px with prefers-reduced-motion: reduce</small></h2>${issueList(r.motion.issues)}</section>
${cmp}
</main></body></html>`;
}

// ---------------------------------------------------------------- main
function resolveDir(target) {
  if (existsSync(target) && statSync(target).isDirectory()) return path.resolve(target);
  throw new Error(`"${target}" is not a folder`);
}
export async function runLens(target, opts = {}) {
  const dir = resolveDir(target);
  if (!opts.url && !existsSync(path.join(dir, 'index.html'))) throw new Error(`No index.html in ${dir}`);
  const widths = opts.widths || WIDTHS;
  const pslug = opts.path ? opts.path.replace(/^\/+|\/+$/g, '').replace(/[^a-z0-9]+/gi, '-') || 'root' : '';
  const outDir = path.join(dir, 'lens', pslug);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true }); await mkdir(path.join(dir, 'shots', pslug), { recursive: true });
  const srv = opts.url ? null : await serve(dir);
  const url = (opts.url || srv.url).replace(/\/$/, '') + '/' + (opts.path ? opts.path.replace(/^\//, '') : '');
  const browser = await chromium.launch();
  try {
    const semW = widths.includes(1440) ? 1440 : widths[0];
    const per = [];
    for (const w of widths) { opts.log?.(`  ${w}px…`); per.push(await auditWidth(browser, url, w, dir, outDir, w === semW, pslug, { noindex: opts.noindex, text: opts.requireText })); }
    opts.log?.('  experience (shift, jank, animation, fonts, weight)…'); const experience = await experienceCheck(browser, url);
    opts.log?.('  keyboard…'); const keyboard = await keyboardCheck(browser, url);
    opts.log?.('  reduced motion…'); const motion = await motionCheck(browser, url);
    opts.log?.('  flows…'); const flows = opts.noFlows ? { results: [], skipped: true } : await runFlows(browser, url, dir, outDir);
    let compare = null;
    if (opts.before) {
      opts.log?.('  before / after…');
      await mkdir(path.join(dir, 'audit'), { recursive: true });
      compare = [];
      for (const w of [390, 1440]) compare.push({ width: w, before: await measure(browser, opts.before, w, path.join(dir, 'audit', `before-${w}.png`)), after: await measure(browser, url, w, path.join(outDir, `after-${w}.png`)) });
    }
    const global = fluidity(per);
    const all = [...global, ...per.flatMap(p => p.issues), ...experience.issues, ...keyboard.issues, ...motion.issues];
    const flowFails = flows.error ? 1 : flows.results.filter(f => !f.ok).length;
    const fails = all.filter(i => i.level === 'fail').length + flowFails;
    const warns = all.filter(i => i.level === 'warn').length;
    const result = { name: path.basename(dir), dir, url, local: !opts.url, date: new Date().toISOString().slice(0, 16).replace('T', ' '), ready: fails === 0, fails, warns, global, widths: per, experience, keyboard, motion, flows, compare };
    await writeFile(path.join(outDir, 'report.json'), JSON.stringify(result, null, 2));
    await writeFile(path.join(outDir, 'report.html'), reportHtml(result));
    result.report = path.join(outDir, 'report.html');
    return result;
  } finally { await browser.close(); srv?.close(); }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2); const opts = { log: s => console.log(s) }; let target = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--before' || a === '--url') {
      const v = args[++i];
      try { const u = new URL(v); if (!/^https?:$/.test(u.protocol)) throw 0; } catch { console.error(`${a} needs an http(s) URL`); process.exit(2); }
      opts[a.slice(2)] = v;
    } else if (a === '--path') { opts.path = args[++i]; if (!/^\/[^:]*$/.test(opts.path || '')) { console.error(`--path must be a site path like /contact/ (got "${opts.path}"). On Git Bash run with MSYS_NO_PATHCONV=1.`); process.exit(2); } }
    else if (a === '--no-flows') opts.noFlows = true;
    else if (a === '--noindex') opts.noindex = true;
    else if (a === '--require-text') opts.requireText = args[++i];
    else if (a === '--widths') opts.widths = (args[++i] || '').split(',').map(Number).filter(n => n >= 320 && n <= 3840);
    else if (a === '--open') opts.open = true;
    else if (!target) target = a;
  }
  if (!target) { console.error('Usage: lens <dir> [--url <deployed-url>] [--before <url>] [--widths 390,1440] [--path /x/] [--no-flows] [--noindex] [--require-text "..."] [--open]'); process.exit(2); }
  try {
    console.log(`Lens · ${target}`);
    const r = await runLens(target, opts);
    console.table(r.widths.map(w => ({ width: w.width, fail: w.issues.filter(i => i.level === 'fail').length, warn: w.issues.filter(i => i.level === 'warn').length, overflow: w.stats.scrollWidth > w.stats.viewport ? 'YES' : 'no' })));
    console.log(`keyboard: ${r.keyboard.stops} stops, ${r.keyboard.issues.length} issues · motion: ${r.motion.issues.length} issues · flows: ${r.flows.error || `${r.flows.results.filter(f => f.ok).length}/${r.flows.results.length} pass`}`);
    console.log(`${r.ready ? 'READY' : 'NOT READY'} · ${r.fails} fail · ${r.warns} warn\nReport: ${r.report}`);
    if (opts.open) exec(process.platform === 'win32' ? `start "" "${r.report}"` : `open "${r.report}"`);
    process.exit(r.ready ? 0 : 1);
  } catch (e) { console.error(`Lens error: ${e.message}`); process.exit(2); }
}
