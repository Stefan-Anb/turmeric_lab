// ═══════════════════════════════════════════════════
// NGSPICE SIMULATION WORKER
//
// Runs our self-built ngspice-44.2 Shared-API WASM engine off the main thread,
// so long .tran/.ac/.dc runs never freeze the UI — while streaming real
// simulation progress and incremental live-plot chunks back to js/simulation.js.
//
// Must be created as a module worker (`new Worker('js/sim-worker.js', {type:'module'})`).
// ═══════════════════════════════════════════════════

import { NgSpiceEngine } from './ngspice-engine.js';

let engine = null;
let engineStarting = null;

function ensureEngine() {
  if (engine) return Promise.resolve(engine);
  if (engineStarting) return engineStarting;
  postMessage({ type: 'status', message: 'Loading NGSpice (WASM)…' });
  const eng = new NgSpiceEngine();
  engineStarting = eng.init().then(() => {
    engine = eng;
    postMessage({ type: 'status', message: 'NGSpice ready.' });
    return eng;
  }).catch((err) => {
    engineStarting = null;
    throw err;
  });
  return engineStarting;
}

self.onmessage = function (e) {
  const msg = e.data || {};
  if (msg.type === 'preload') {
    ensureEngine().catch((err) => {
      postMessage({ type: 'preload-error', message: String(err && err.message || err) });
    });
    return;
  }
  if (msg.type !== 'run') return;

  const token = msg.token;
  ensureEngine().then((eng) => {
    postMessage({ type: 'status', message: 'Simulating…', token });
    return eng.run(msg.netlist, {
      progressMeta: msg.progressMeta || null,
      enableChunks: !!msg.enableLivePlot,
      script: msg.script || '',
      progressIntervalMs: 75,
      chunkIntervalMs: 150,
      onProgress: (p) => {
        postMessage({
          type: 'progress',
          token,
          pct: p.pct,
          simX: p.simX,
          points: p.points,
          stat: p.stat
        });
      },
      onChunk: (chunk) => {
        // Transfer Float64Array buffers zero-copy to the main thread
        const transfer = [chunk.xValues.buffer];
        for (let i = 0; i < chunk.vectors.length; i++) {
          transfer.push(chunk.vectors[i].values.buffer);
        }
        postMessage({ type: 'chunk', token, chunk }, transfer);
      }
    }).then((out) => {
      // Transfer final Float64Array buffers zero-copy for real-valued results
      const transfer = [];
      if (out.result && out.result.dataType === 'real' && out.result.data) {
        for (let i = 0; i < out.result.data.length; i++) {
          const vals = out.result.data[i].values;
          if (vals && vals.buffer instanceof ArrayBuffer) {
            transfer.push(vals.buffer);
          }
        }
      }
      postMessage({
        type: 'result',
        token,
        result: out.result,
        elapsed: out.elapsed,
        errs: out.errs || [],
        info: out.info || ''
      }, transfer);
    });
  }).catch((err) => {
    postMessage({
      type: 'error',
      token,
      message: String(err && err.message || err),
      stack: String(err && err.stack || err)
    });
  });
};
