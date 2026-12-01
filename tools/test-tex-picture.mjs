// test-tex-picture: the picture fill's core (swarf-tex-core: pictureFromPixels, pictureField,
// pictureFit, PATTERNS.picture). Fixtures are made here: fur by line integral convolution on a torus
// (it tiles), a crop of it (it does not), the same with a lamp from one side.
import C from '../web/kiri/swarf-tex-core.mjs';
let pass = 0, fail = 0;
const ok = (c, msg) => { if (c) pass++; else { fail++; console.log('FAIL', msg); } };
const t0 = Date.now();
function fur(N, seed, light = 0) {
  const noise = new Float32Array(N * N);
  for (let k = 0; k < N * N; k++) noise[k] = C.hash3(k % N, (k / N) | 0, 0, seed);
  const T = a => [Math.cos(a * 2 * Math.PI / N) * 2, Math.sin(a * 2 * Math.PI / N) * 2], ang = new Float32Array(N * N);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) { const [a, b] = T(i), [c, d] = T(j); ang[j * N + i] = 2.5 * C.perlin2(a + c * 0.7 + 5, b + d * 0.7 - 3, seed) + 1.8 * C.perlin2(a * 2 + d, b * 2 - c, seed + 1); }
  const w = x => ((Math.round(x) % N) + N) % N, rgba = new Uint8Array(N * N * 4);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    let acc = 0, n = 0;
    for (const dir of [1, -1]) { let x = i, y = j; for (let s = 0; s < 9; s++) { const a = ang[w(y) * N + w(x)]; x += dir * Math.cos(a); y += dir * Math.sin(a); acc += noise[w(y) * N + w(x)]; n++; } }
    const v = (0.5 + (acc / n - 0.5) * 3.2) * (1 - light) + light * i / N, o = (j * N + i) * 4;
    rgba[o] = rgba[o + 1] = rgba[o + 2] = Math.max(0, Math.min(255, v * 255)); rgba[o + 3] = 255;
  }
  return rgba;
}
const crop = (rgba, N, x0, y0, n) => { const o = new Uint8Array(n * n * 4); for (let j = 0; j < n; j++) o.set(rgba.subarray(((y0 + j) * N + x0) * 4, ((y0 + j) * N + x0 + n) * 4), j * n * 4); return o; };

// the step across the wrap (both ways) against the step between neighbours: 1 meets like the inside does
function wrapRatio({ F, w, h }) {
  let e = 0, n = 0;
  for (let j = 0; j < h; j++) { e += Math.abs(F[j * w] - F[j * w + w - 1]); for (let i = 1; i < w - 1; i += 7) n += Math.abs(F[j * w + i] - F[j * w + i + 1]) / Math.ceil((w - 2) / 7); }
  for (let i = 0; i < w; i++) { e += Math.abs(F[i] - F[(h - 1) * w + i]); for (let j = 1; j < h - 1; j += 7) n += Math.abs(F[j * w + i] - F[(j + 1) * w + i]) / Math.ceil((h - 2) / 7); }
  return e / Math.max(1e-9, n);
}
const cr0 = img => C.pictureField(img, { seam: 'none' });
// import: gray, shrunk to the cap, refusals
for (const seed of [3, 8, 21]) {
  const N = 224, full = fur(N, seed), tiles = C.pictureFromPixels(full, N, N, { name: `fur${seed}` }), cr = C.pictureFromPixels(crop(full, N, 30, 50, 160), 160, 160);
  const A = C.pictureField(tiles, {}), B = C.pictureField(cr, {});
  ok(A.seam === 'tiles', `fur ${seed} that tiles is kept (score ${A.score.toFixed(2)})`);
  ok(B.seam === 'blend', `fur ${seed} crop is blended (score ${B.score.toFixed(2)})`);
  const r0 = wrapRatio(cr0(cr)), r1 = wrapRatio(B);
  ok(r1 <= 1.3 && r1 < r0, `fur ${seed} crop blended meets itself: the step across the wrap ${r0.toFixed(2)} → ${r1.toFixed(2)} of a neighbour's`);
  const M = C.pictureField(cr, { seam: 'mirror' });
  ok(M.w === 320 && M.h === 320 && C.seamScore(M.F, M.w, M.h) < 0.05, `fur ${seed} mirrored: twice the size, meets itself`);
}
const lit = C.pictureFromPixels(fur(224, 4, 0.5), 224, 224);
{ const k = C.pictureField(lit, { lighting: 'keep', seam: 'none' }), e = C.pictureField(lit, { seam: 'none' }); ok(wrapRatio(k) > 1.6 * wrapRatio(e), `evening out the lighting takes most of a lamp's step away (${wrapRatio(k).toFixed(2)} → ${wrapRatio(e).toFixed(2)})`); }
ok(C.pictureField(lit, {}).seam === 'blend', 'a lit picture is blended');
{
  const big = new Uint8Array(1200 * 800 * 4).fill(200), im = C.pictureFromPixels(big, 1200, 800);
  ok(im.w === C.PICTURE_SIDE && im.h === Math.round(800 * C.PICTURE_SIDE / 1200) && C.pictureOK(im), `a 1200 x 800 picture comes in at ${im.w} x ${im.h}`);
  const clear = new Uint8Array(16 * 16 * 4), ci = C.pictureFromPixels(clear, 16, 16);
  ok(atob(ci.levels).charCodeAt(5) === 255, 'transparent reads as the top (white)');
  let threw = 0; try { C.pictureFromPixels(new Uint8Array(10), 4, 4); } catch (e) { threw++; } try { C.pictureFromPixels(null, 0, 0); } catch (e) { threw++; }
  ok(threw === 2, 'a short buffer or no picture is refused');
  ok(!C.pictureOK({ w: 4, h: 4, levels: 'AA' }) && !C.pictureOK({ w: 9999, h: 9999, levels: 'x'.repeat(10) }) && !C.pictureOK(null), 'a damaged picture is not taken (the sample stands in)');
  const flat = C.pictureField(C.pictureFromPixels(new Uint8Array(32 * 32 * 4).fill(128), 32, 32), {});
  ok(flat.F.every(Number.isFinite), 'a flat gray picture gives finite levels');
}
// the pattern: in 0..depth, finite, every option, the distort never NaN, deep flips
const img = C.pictureFromPixels(fur(224, 3), 224, 224, { name: 'fur' });
for (const deep of ['dark', 'light']) for (const seam of ['auto', 'blend', 'mirror', 'none']) for (const lighting of ['even out', 'keep']) for (const warp of [0, 6]) {
  const p = { ...C.defaults('picture'), img, deep, seam, lighting, warp, smooth: warp ? 1 : 0, depth: 2 };
  const b = C.PATTERNS.picture.build(p);
  let lo = Infinity, hi = -Infinity, bad = 0;
  for (let k = 0; k < 400; k++) { const v = b.h(C.hash3(k, 1, 2, 3) * 500 - 250, C.hash3(k, 4, 5, 6) * 500 - 250); if (!Number.isFinite(v)) bad++; lo = Math.min(lo, v); hi = Math.max(hi, v); }
  ok(!bad && lo >= -1e-9 && hi <= 2 + 1e-9 && hi - lo > 1, `${deep}/${seam}/${lighting}/warp ${warp}: depths ${lo.toFixed(2)}..${hi.toFixed(2)} of 2`);
}
{
  const p = { ...C.defaults('picture'), img }, a = C.PATTERNS.picture.build(p), b = C.PATTERNS.picture.build({ ...p, deep: 'light' });
  ok(Math.abs(a.h(7, 9) + b.h(7, 9) - p.depth) < 1e-9, 'deepest light is the picture turned over');
  // it repeats every tile: one tile over, the same depth
  const T = a.picture;
  ok(Math.abs(a.h(3, 4) - a.h(3 + T.tileW, 4)) < 1e-6 && Math.abs(a.h(3, 4) - a.h(3, 4 - T.tileH)) < 1e-6, `repeats every ${T.tileW.toFixed(1)} x ${T.tileH.toFixed(1)} mm`);
  // smoothing makes the finest detail wider
  ok(C.PATTERNS.picture.build({ ...p, smooth: 2 }).feature > a.feature * 1.3, 'smooth widens the finest detail');
}
// fit to bit: the bigger bit wants the bigger tile; a bit too big for any tile smooths instead
{
  const f18 = C.pictureFit(img, 'ball18', 1.5), f14 = C.pictureFit(img, 'ball14', 1.5), fv = C.pictureFit(img, 'v60', 0.8);
  ok(f14.size >= f18.size && f18.size >= fv.size, `fit grows with the bit: V ${fv.size}, 1/8 ${f18.size}, 1/4 ${f14.size} mm`);
  ok(f14.size <= 200 && f14.smooth > 0, `past 200 mm it smooths instead (1/4 ball: ${f14.smooth} mm)`);
  ok(fv.smooth === 0 && fv.size >= 20, 'a V-bit takes the picture as it is');
}
// a mark: checks say the bit's limit and the V-bit; a recipe round-trips the picture exactly
{
  const fill = C.newFill('picture', { params: { ...C.defaults('picture'), img, size: 100 }, depth: 1.5, tool: 'ball18' });
  const mark = { region: { type: 'rect', x0: 0, y0: 0, x1: 50, y1: 40 }, xf: C.IDENTITY, fill };
  const chk = C.markChecks(mark, { thickness: 19 });
  ok(!chk.warnings.length && chk.notes.some(n => /V-bit/.test(n)), `checks: no warnings, the V-bit noted (${chk.notes.length} notes)`);
  const p = C.markToolpath(mark, { maxDepth: 19, res: 0.5 });
  ok(p.moves.length > 100 && p.moves.every(m => Number.isFinite(m.z) && m.z >= -1.5 - 1e-6), `toolpath: ${p.moves.length} moves, none below the design`);
  const r = JSON.parse(JSON.stringify(C.recipeOf(mark)));
  ok(!C.recipeRefusal(r) && C.verifyRecipe(r, C.textureOfRecipe(r).h).ok, 'a recipe carries the picture and draws the same depths');
  ok(C.suggestBit('picture', {}) === 'ball18', 'the picture starts on the 1/8 in ball');
}
console.log(`tex picture: ${pass} passed, ${fail} failed  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
process.exit(fail ? 1 : 0);
