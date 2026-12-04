// Proves Lens works: the broken fixture must trip every rule below, the clean fixture must be READY.
import { runLens } from '../bin/lens.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const expectFail = ['overflow', 'tiny-text', 'contrast', 'tap-target', 'alt', 'broken-image', 'label', 'h1', 'lang', 'noindex', 'disclaimer', 'focus-style', 'focus-hidden', 'motion', 'network', 'console', 'layout-shift', 'font'];
const expectWarn = ['honesty', 'blurry-image', 'long-task', 'layout-animation'];
let ok = true;
const rulesOf = r => [...r.global, ...r.widths.flatMap(w => w.issues), ...r.experience.issues, ...r.keyboard.issues, ...r.motion.issues];
const b = await runLens(path.join(here, 'fixtures', 'broken'), { noindex: true, requireText: 'Not the official website' });
const bf = new Set(rulesOf(b).filter(i => i.level === 'fail').map(i => i.rule)), bw = new Set(rulesOf(b).filter(i => i.level === 'warn').map(i => i.rule));
for (const r of expectFail) { const hit = bf.has(r); ok &&= hit; console.log(`${hit ? '✓' : '✗'} broken → fail:${r}`); }
for (const r of expectWarn) { const hit = bw.has(r); ok &&= hit; console.log(`${hit ? '✓' : '✗'} broken → warn:${r}`); }
const flowOk = b.flows.results.length === 2 && b.flows.results[0].ok && !b.flows.results[1].ok; ok &&= flowOk;
console.log(`${flowOk ? '✓' : '✗'} broken → flow 1 passes, flow 2 fails`);
ok &&= !b.ready; console.log(`${!b.ready ? '✓' : '✗'} broken → NOT READY (${b.fails} fail)`);
const c = await runLens(path.join(here, 'fixtures', 'clean'), { noindex: true, requireText: 'Not the official website' });
const cfails = rulesOf(c).filter(i => i.level === 'fail');
cfails.forEach(i => console.log(`   unexpected on clean: ${i.rule}: ${i.msg} ${i.el || ''}`));
c.flows.results.filter(f => !f.ok).forEach(f => console.log(`   clean flow failed: ${f.name}: ${f.failed.error}`));
ok &&= c.ready; console.log(`${c.ready ? '✓' : '✗'} clean → READY (${c.fails} fail, ${c.warns} warn, ${c.flows.results.length} flows, ${c.keyboard.stops} focus stops)`);
console.log(ok ? '\nSELF-TEST PASS' : '\nSELF-TEST FAIL');
process.exit(ok ? 0 : 1);
