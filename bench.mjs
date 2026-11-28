import * as fontkit from './dist/node/index.js';

const PHRASE = 'بسم الله الرحمن الرحيم '; // trailing space
const N = 800;

// Font open time is NOT counted.
const font = fontkit.openSync(new URL('./test/data/amiri/amiri-regular.ttf', import.meta.url));

// --- Single phrase check ---
{
  const { glyphs, positions } = font.layout(PHRASE);
  let advance = 0;
  for (const p of positions) advance += p.xAdvance;
  console.log('single: glyphs =', glyphs.length, 'advance =', advance);
  // mark positions: pen tracking
  let pen = 0;
  const marks = [];
  for (let i = 0; i < glyphs.length; i++) {
    const p = positions[i];
    if (p.xAdvance === 0 && (p.xOffset || p.yOffset)) {
      marks.push({ i, x: pen + p.xOffset, y: p.yOffset });
    }
    pen += p.xAdvance;
  }
  console.log('single: pen stops at', pen, 'marks:', JSON.stringify(marks));
}

// --- 800 phrases, one layout call ---
const text = PHRASE.repeat(N);
const expectedTotal = 14794 * N;

function runOnce() {
  const t0 = performance.now();
  const { glyphs, positions } = font.layout(text);
  const t1 = performance.now();
  let advance = 0;
  for (const p of positions) advance += p.xAdvance;
  const t2 = performance.now();
  return { ms: t1 - t0, sumMs: t2 - t1, glyphs: glyphs.length, advance, positions };
}

// cold run
const cold = runOnce();
console.log(`cold: ${cold.ms.toFixed(1)} ms (+sum ${cold.sumMs.toFixed(1)} ms), glyphs = ${cold.glyphs}, total advance = ${cold.advance} (expected ${expectedTotal})`);

// check marks of first two phrases in the 800-run
{
  const { positions } = cold;
  let pen = 0;
  const found = [];
  for (let i = 0; i < positions.length && found.length < 4; i++) {
    const p = positions[i];
    if (p.xAdvance === 0 && (p.xOffset || p.yOffset)) found.push({ i, x: pen + p.xOffset, y: p.yOffset });
    pen += p.xAdvance;
  }
  console.log('800-run first marks:', JSON.stringify(found));
}

// second run of same string (determinism)
const second = runOnce();
console.log(`second: ${second.ms.toFixed(1)} ms, total advance = ${second.advance}`);

// a few more runs for timing stability
for (let i = 0; i < 3; i++) {
  const r = runOnce();
  console.log(`run ${i + 3}: ${r.ms.toFixed(1)} ms, advance = ${r.advance}`);
}
