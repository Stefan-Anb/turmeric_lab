// Comprehensive headless Node.js test suite for js/ngspice-engine.js
// Run: node poc/ngspice-engine-test.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NgSpiceEngine } from '../js/ngspice-engine.js';

const wasmBinary = fs.readFileSync(path.resolve('js/wasm/spice-shared.wasm'));
const engine = new NgSpiceEngine();

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  PASS ', name);
  } catch (err) {
    failed++;
    console.error('  FAIL ', name);
    console.error('       ', err && err.stack || err);
  }
}

function findVec(res, name) {
  const low = name.toLowerCase();
  return res.data.find((v) => v.name.toLowerCase() === low);
}

// Same regex used by measureResultFromInfo() in js/simulation.js
function parseMeasure(name, info) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('^\\s*' + esc + '\\s*=\\s*(\\S+)', 'im');
  const m = String(info || '').match(re);
  if (!m) return { ok: false, raw: 'no result' };
  const raw = m[1];
  return { ok: raw.toLowerCase() !== 'failed' && isFinite(parseFloat(raw)), raw, value: parseFloat(raw) };
}

console.log('=== NgSpiceEngine Headless Test Suite ===');
await engine.init({ wasmBinary });

await test('1. .op (Operating Point): voltages, branch current, types', async () => {
  const nl = [
    '* op divider',
    'V1 in 0 dc 10',
    'R1 in out 1k',
    'R2 out 0 1k',
    '.op',
    '.end'
  ].join('\n');
  const { result, errs } = await engine.run(nl);
  assert.ok(result, 'result should exist, errs=' + errs.join('; '));
  assert.equal(result.numPoints, 1);
  assert.equal(result.dataType, 'real');

  const vin = findVec(result, 'v(in)');
  const vout = findVec(result, 'v(out)');
  const iv1 = findVec(result, 'i(v1)');
  assert.ok(vin && vin.type === 'voltage', 'v(in) should be voltage');
  assert.ok(vout && vout.type === 'voltage', 'v(out) should be voltage');
  assert.ok(iv1 && iv1.type === 'current', 'i(v1) should be current');
  assert.ok(Math.abs(vin.values[0] - 10) < 1e-9);
  assert.ok(Math.abs(vout.values[0] - 5) < 1e-9);
  assert.ok(Math.abs(iv1.values[0] - (-0.005)) < 1e-9);
});

await test('2. .tran (RC lowpass + @r1[i] + Float64Array + Ohm law)', async () => {
  const nl = [
    '* RC lowpass',
    'V1 in 0 SIN(0 5 1k)',
    'R1 in out 1k',
    'C1 out 0 100n',
    '.save all @r1[i]',
    '.tran 10u 5m',
    '.end'
  ].join('\n');
  const { result } = await engine.run(nl);
  assert.ok(result);
  assert.equal(result.dataType, 'real');
  assert.equal(result.data[0].name, 'time');
  assert.equal(result.data[0].type, 'time');
  assert.ok(result.data[0].values instanceof Float64Array);
  assert.ok(result.numPoints > 400);
  assert.ok(Math.abs(result.data[0].values[result.numPoints - 1] - 5e-3) < 1e-6);

  const vin = findVec(result, 'v(in)');
  const vout = findVec(result, 'v(out)');
  const ir1 = findVec(result, '@r1[i]');
  const iv1 = findVec(result, 'i(v1)');
  assert.ok(vin && vout && ir1 && iv1, 'all expected vectors present');
  assert.equal(ir1.type, 'current');
  assert.equal(iv1.type, 'current');

  // Check steady-state peak of v(out) in last 2 ms against analytical 5 / sqrt(1 + (2*pi*f*R*C)^2)
  const expectedPeak = 5 / Math.sqrt(1 + Math.pow(2 * Math.PI * 1000 * 1000 * 100e-9, 2));
  let maxOut = 0;
  for (let i = Math.floor(result.numPoints * 0.6); i < result.numPoints; i++) {
    maxOut = Math.max(maxOut, Math.abs(vout.values[i]));
    // Verify Ohm's law: I(R1) = (V(in) - V(out)) / 1000
    const errI = Math.abs(ir1.values[i] - (vin.values[i] - vout.values[i]) / 1000);
    assert.ok(errI < 1e-7, 'Ohm law mismatch: ' + errI);
  }
  assert.ok(Math.abs(maxOut - expectedPeak) / expectedPeak < 0.02,
    `RC peak ${maxOut} vs expected ${expectedPeak}`);
});

await test('3. .tran with tstart and uic', async () => {
  const nl = [
    '* tran tstart uic',
    'V1 in 0 PULSE(0 5 0 1u 1u 2m 4m)',
    'R1 in out 1k',
    'C1 out 0 100n',
    '.tran 10u 5m 2m uic',
    '.end'
  ].join('\n');
  const { result } = await engine.run(nl);
  assert.ok(result && result.numPoints > 200);
  assert.equal(result.data[0].name, 'time');
  assert.ok(result.data[0].values[0] >= 2e-3 - 1e-5, 'starts at tstart=2m');
  assert.ok(result.data[0].values[result.numPoints - 1] >= 5e-3 - 1e-5, 'ends at tstop=5m');
});

await test('4. .ac (Complex RLC bandpass sweep + resonance check)', async () => {
  const nl = [
    '* RLC bandpass',
    'V1 in 0 AC 1',
    'R1 in n1 50',
    'L1 n1 n2 10m',
    'C1 n2 out 100n',
    'R2 out 0 50',
    '.ac dec 50 100 100k',
    '.end'
  ].join('\n');
  const { result } = await engine.run(nl);
  assert.ok(result);
  assert.equal(result.dataType, 'complex');
  assert.equal(result.data[0].name, 'frequency');
  assert.equal(result.data[0].type, 'frequency');
  assert.equal(result.numPoints, 151);

  const vout = findVec(result, 'v(out)');
  assert.ok(vout && typeof vout.values[0].real === 'number' && typeof vout.values[0].img === 'number');

  // Analytical resonance: f0 = 1 / (2*pi*sqrt(10m * 100n)) = 5032.9 Hz, gain at f0 = 50 / (50+50) = 0.5
  let bestF = 0, bestMag = 0;
  for (let i = 0; i < result.numPoints; i++) {
    const f = result.data[0].values[i].real;
    const c = vout.values[i];
    const mag = Math.hypot(c.real, c.img);
    if (mag > bestMag) { bestMag = mag; bestF = f; }
  }
  assert.ok(Math.abs(bestF - 5032.9) / 5032.9 < 0.05, `resonance ${bestF} Hz`);
  assert.ok(Math.abs(bestMag - 0.5) < 0.01, `peak gain ${bestMag}`);
});

await test('5. .dc (Single-source & 2D nested DC sweep)', async () => {
  const nl1 = [
    '* 1D DC',
    'V1 in 0 0',
    'R1 in out 1k',
    'R2 out 0 1k',
    '.dc V1 0 5 0.5',
    '.end'
  ].join('\n');
  const r1 = await engine.run(nl1);
  assert.ok(r1.result);
  assert.equal(r1.result.numPoints, 11);
  assert.equal(r1.result.data[0].name, 'v-sweep');
  const vout1 = findVec(r1.result, 'v(out)');
  assert.ok(Math.abs(vout1.values[0] - 0) < 1e-9);
  assert.ok(Math.abs(vout1.values[10] - 2.5) < 1e-9);

  const nl2 = [
    '* 2D DC',
    'V1 in1 0 0',
    'V2 in2 0 0',
    'R1 in1 out 1k',
    'R2 in2 out 1k',
    '.dc V1 0 5 1 V2 0 2 1',
    '.end'
  ].join('\n');
  const pcts = [];
  const r2 = await engine.run(nl2, {
    progressMeta: { type: 'dc', start: 0, stop: 5, outerSteps: 3 },
    progressIntervalMs: 0,
    onProgress: (p) => pcts.push(p.pct)
  });
  assert.ok(r2.result);
  assert.equal(r2.result.numPoints, 18);
  assert.ok(pcts.length > 0);
  assert.ok(Math.max(...pcts) <= 100 && Math.max(...pcts) >= 95, '2D DC progress reached ~100%: ' + Math.max(...pcts));
});

await test('6. .meas / .measure parsing compatibility with simulation.js', async () => {
  const nl = [
    '* meas test',
    'V1 in 0 SIN(0 5 1k)',
    'R1 in out 1k',
    'C1 out 0 100n',
    '.tran 10u 5m',
    '.meas tran vmax MAX v(out) FROM=2m TO=5m',
    '.meas tran vrms RMS v(out) FROM=2m TO=5m',
    '.meas tran vfail WHEN v(out)=999',
    '.end'
  ].join('\n');
  const { result, info } = await engine.run(nl);
  assert.ok(result);
  const mMax = parseMeasure('vmax', info);
  const mRms = parseMeasure('vrms', info);
  const mFail = parseMeasure('vfail', info);
  assert.ok(mMax.ok && mMax.value > 4.0 && mMax.value < 4.5, 'vmax parsed: ' + JSON.stringify(mMax));
  assert.ok(mRms.ok && mRms.value > 2.8 && mRms.value < 3.2, 'vrms parsed: ' + JSON.stringify(mRms));
  assert.ok(!mFail.ok, 'vfail should report failed: ' + JSON.stringify(mFail));
});

await test('7. Subcircuit (.subckt) node naming', async () => {
  const nl = [
    '* subckt test',
    '.subckt div2 a b',
    'R1 a mid 1k',
    'R2 mid b 1k',
    'R3 b 0 1k',
    '.ends',
    'V1 in 0 6',
    'X1 in out div2',
    '.op',
    '.end'
  ].join('\n');
  const { result } = await engine.run(nl);
  assert.ok(result);
  const vout = findVec(result, 'v(out)');
  const vmid = findVec(result, 'v(x1.mid)');
  assert.ok(vout && Math.abs(vout.values[0] - 2) < 1e-6);
  assert.ok(vmid && Math.abs(vmid.values[0] - 4) < 1e-6);
});

await test('8. Real progress callbacks (onProgress) during nonlinear .tran', async () => {
  const nl = [
    '* rectifier progress test',
    'V1 ac1 ac2 SIN(0 12 50)',
    'Rref ac2 0 1Meg',
    '.model D1N4148 D(IS=2.52n RS=0.568 N=1.752 CJO=4p M=0.4 TT=20n)',
    'D1 ac1 vpos D1N4148',
    'D2 0 ac1 D1N4148',
    'D3 ac2 vpos D1N4148',
    'D4 0 ac2 D1N4148',
    'C1 vpos 0 470u',
    'Rload vpos 0 100',
    '.tran 5u 40m',
    '.end'
  ].join('\n');
  const events = [];
  const { result } = await engine.run(nl, {
    progressMeta: { type: 'tran', start: 0, stop: 40e-3 },
    progressIntervalMs: 5,
    onProgress: (p) => events.push(p)
  });
  assert.ok(result && result.numPoints > 7000);
  assert.ok(events.length >= 3, 'expected multiple progress events, got ' + events.length);
  for (let i = 1; i < events.length; i++) {
    assert.ok(events[i].pct >= events[i - 1].pct - 0.01, 'progress should be monotonic');
  }
  assert.ok(events[events.length - 1].pct > 50, 'final progress event > 50%: ' + events[events.length - 1].pct);
});

await test('9. Live-plot chunks (onChunk) match final result prefix-exact', async () => {
  const nl = [
    '* rectifier live chunk test',
    'V1 ac1 ac2 SIN(0 12 50)',
    'Rref ac2 0 1Meg',
    '.model D1N4148 D(IS=2.52n RS=0.568 N=1.752 CJO=4p M=0.4 TT=20n)',
    'D1 ac1 vpos D1N4148',
    'D2 0 ac1 D1N4148',
    'D3 ac2 vpos D1N4148',
    'D4 0 ac2 D1N4148',
    'C1 vpos 0 470u',
    'Rload vpos 0 100',
    '.tran 5u 40m',
    '.end'
  ].join('\n');
  const chunks = [];
  const { result } = await engine.run(nl, {
    enableChunks: true,
    chunkIntervalMs: 5,
    onChunk: (c) => chunks.push(c)
  });
  assert.ok(chunks.length >= 2, 'expected >= 2 live chunks, got ' + chunks.length);
  assert.equal(chunks[0].isFirst, true);
  assert.equal(chunks[1].isFirst, false);

  let offset = 0;
  for (const ch of chunks) {
    assert.ok(ch.xValues instanceof Float64Array);
    for (let i = 0; i < ch.xValues.length; i++) {
      assert.equal(ch.xValues[i], result.data[0].values[offset + i], 'chunk x mismatch at ' + (offset + i));
    }
    offset += ch.xValues.length;
  }
  assert.ok(offset > 0 && offset <= result.numPoints);
});

await test('10. Stability: 15 consecutive sweep runs without WASM heap growth', async () => {
  const heapBefore = engine._m.HEAPF64.buffer.byteLength;
  for (let i = 1; i <= 15; i++) {
    const nl = [
      `* sweep ${i}`,
      'V1 in 0 10',
      `R1 in out ${i * 1000}`,
      'R2 out 0 1000',
      '.op',
      '.end'
    ].join('\n');
    const { result } = await engine.run(nl);
    assert.ok(result);
    const vout = findVec(result, 'v(out)');
    const expected = 10 * (1000 / (i * 1000 + 1000));
    assert.ok(Math.abs(vout.values[0] - expected) < 1e-6);
  }
  const heapAfter = engine._m.HEAPF64.buffer.byteLength;
  assert.equal(heapAfter, heapBefore, `WASM heap grew from ${heapBefore} to ${heapAfter}`);
});

await test('11. Error handling & clean recovery after invalid netlist', async () => {
  const badNl = [
    '* broken circuit',
    'Xbad in 0 nonexistent_subckt',
    '.tran 1u 1m',
    '.end'
  ].join('\n');
  const bad = await engine.run(badNl);
  assert.equal(bad.result, null, 'broken circuit should return null result');
  assert.ok(bad.errs.length > 0, 'broken circuit should populate errs');

  // Engine must recover cleanly on the next valid run
  const goodNl = [
    '* recovery test',
    'V1 in 0 3.3',
    'R1 in 0 1k',
    '.op',
    '.end'
  ].join('\n');
  const good = await engine.run(goodNl);
  assert.ok(good.result, 'engine should recover cleanly after error');
  assert.ok(Math.abs(findVec(good.result, 'v(in)').values[0] - 3.3) < 1e-9);
});

await test('12. Realtime script: at() one-shot event + auto-EXTERNAL source rewrite', async () => {
  const nl = [
    '* auto-external test (plain DC source in netlist)',
    'V1 in 0 DC 2',
    'R1 in out 1k',
    'C1 out 0 100n',
    '.tran 20u 3m',
    '.end'
  ].join('\n');
  const script = `
    at('1m', (ctx) => {
      set('V1', 10);
      log('switched at', ctx.time);
    });
  `;
  const { result, info, errs } = await engine.run(nl, { script });
  assert.ok(result, 'result should exist, errs=' + errs.join('; '));
  const t = result.data[0].values;
  const vin = findVec(result, 'v(in)').values;
  let beforeMax = -Infinity, afterMin = Infinity;
  for (let k = 0; k < t.length; k++) {
    if (t[k] < 0.9e-3) beforeMax = Math.max(beforeMax, vin[k]);
    if (t[k] > 1.15e-3) afterMin = Math.min(afterMin, vin[k]);
  }
  assert.ok(Math.abs(beforeMax - 2) < 1e-3, 'before 1ms should be 2V, got ' + beforeMax);
  assert.ok(Math.abs(afterMin - 10) < 1e-3, 'after 1ms should be 10V, got ' + afterMin);
  assert.ok(info.includes('[script'), 'script log should appear in info');
});

await test('13. Realtime script: every() cyclic toggle with state and max count', async () => {
  const nl = [
    '* cyclic toggle test',
    'V1 in 0 DC 0 EXTERNAL',
    'R1 in 0 1k',
    '.tran 20u 3m',
    '.end'
  ].join('\n');
  const script = `
    state.on = false;
    state.fires = 0;
    every('500u', (ctx) => {
      state.fires++;
      state.on = !state.on;
      set('V1', state.on ? 5 : 0);
      log('toggle', state.fires);
    }, { start: '500u', count: 4 });
  `;
  const { result, info } = await engine.run(nl, { script });
  assert.ok(result);
  const t = result.data[0].values;
  const vin = findVec(result, 'v(in)').values;
  const atTime = (target) => {
    for (let k = 0; k < t.length; k++) if (t[k] >= target) return vin[k];
    return NaN;
  };
  assert.ok(Math.abs(atTime(0.2e-3) - 0) < 0.01, 't=0.2ms -> 0V');
  assert.ok(Math.abs(atTime(0.7e-3) - 5) < 0.01, 't=0.7ms -> 5V');
  assert.ok(Math.abs(atTime(1.2e-3) - 0) < 0.01, 't=1.2ms -> 0V');
  assert.ok(Math.abs(atTime(1.7e-3) - 5) < 0.01, 't=1.7ms -> 5V');
  assert.ok(Math.abs(atTime(2.3e-3) - 0) < 0.01, 't=2.3ms -> 0V (stopped after 4)');
  assert.ok(info.includes('toggle 4') && !info.includes('toggle 5'));
});

await test('14. Realtime script: onTrigger() closed-loop Schmitt controller (rising + falling)', async () => {
  const nl = [
    '* closed-loop hysteresis regulator',
    'V1 in 0 DC 10 EXTERNAL',
    'R1 in out 1k',
    'C1 out 0 1u',
    '.tran 20u 8m uic',
    '.end'
  ].join('\n');
  const script = `
    state.hi = 0;
    state.lo = 0;
    onTrigger('out', { level: 6, edge: 'rising' }, () => {
      state.hi++;
      set('V1', 0);
      log('HI', state.hi);
    });
    onTrigger('out', { level: 4, edge: 'falling' }, () => {
      state.lo++;
      set('V1', 10);
      log('LO', state.lo);
    });
  `;
  const { result, info } = await engine.run(nl, { script });
  assert.ok(result);
  assert.ok(info.includes('HI 1') && info.includes('LO 1') && info.includes('HI 2'),
    'should oscillate multiple cycles: ' + info.split('\n').filter(l => l.includes('[script')).join(' | '));
  const t = result.data[0].values;
  const vout = findVec(result, 'v(out)').values;
  let minLate = Infinity, maxLate = -Infinity;
  for (let k = 0; k < t.length; k++) {
    if (t[k] > 2e-3) {
      minLate = Math.min(minLate, vout[k]);
      maxLate = Math.max(maxLate, vout[k]);
    }
  }
  assert.ok(minLate > 3.6 && maxLate < 6.4, `regulated band [${minLate.toFixed(2)}, ${maxLate.toFixed(2)}]`);
});

await test('15. Realtime script: external current source I1 + ramp()', async () => {
  const nl = [
    '* external current ramp',
    'I1 0 out DC 0 EXTERNAL',
    'R1 out 0 1k',
    '.tran 20u 2m',
    '.end'
  ].join('\n');
  const script = `
    at('0.5m', () => ramp('I1', '10m', '1m'));
  `;
  const { result } = await engine.run(nl, { script });
  assert.ok(result);
  const t = result.data[0].values;
  const vout = findVec(result, 'v(out)').values;
  const atTime = (target) => {
    for (let k = 0; k < t.length; k++) if (t[k] >= target) return vout[k];
    return NaN;
  };
  assert.ok(Math.abs(atTime(0.2e-3) - 0) < 0.05, 'before ramp: 0V');
  assert.ok(Math.abs(atTime(1.0e-3) - 5) < 0.5, 'mid ramp (~1ms): ~5V, got ' + atTime(1.0e-3));
  assert.ok(Math.abs(atTime(1.8e-3) - 10) < 0.05, 'after ramp: 10V, got ' + atTime(1.8e-3));
});

await test('16. Realtime script: source(fn) + v() / i() signal reads', async () => {
  const nl = [
    '* continuous source + v/i read',
    'V1 in 0 DC 0 EXTERNAL',
    'R1 in 0 1k',
    '.save all @r1[i]',
    '.tran 10u 1m',
    '.end'
  ].join('\n');
  const script = `
    source('V1', (t) => 5 * Math.sin(2 * Math.PI * 1000 * t));
    at('250u', () => {
      log('MEAS', 'vin=' + v('in').toFixed(3), 'ir1=' + i('R1').toFixed(6));
    });
  `;
  const { result, info } = await engine.run(nl, { script });
  assert.ok(result);
  const m = /MEAS vin=([0-9.-]+) ir1=([0-9.-]+)/.exec(info);
  assert.ok(m, 'expected MEAS log line, got: ' + info);
  assert.ok(Math.abs(parseFloat(m[1]) - 5) < 0.15, 'vin at 250u ~ 5V: ' + m[1]);
  assert.ok(Math.abs(parseFloat(m[2]) - 0.005) < 0.0002, 'ir1 at 250u ~ 5mA: ' + m[2]);
});

await test('17. Realtime script: syntax error reported cleanly without breaking engine', async () => {
  const nl = '* err\nV1 in 0 5\nR1 in 0 1k\n.op\n.end\n';
  const bad = await engine.run(nl, { script: 'at("1m", () => { broken syntax !!!' });
  assert.equal(bad.result, null);
  assert.ok(bad.errs.some((e) => e.includes('Script error')));

  const ok = await engine.run(nl);
  assert.ok(ok.result && Math.abs(findVec(ok.result, 'v(in)').values[0] - 5) < 1e-9);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
