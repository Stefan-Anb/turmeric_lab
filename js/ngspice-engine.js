// ═══════════════════════════════════════════════════
// NGSPICE SHARED-API WASM ENGINE ADAPTER
//
// Pure ES module wrapper around the self-built ngspice-44.2 Shared-API WASM
// binary (js/wasm/spice-shared.mjs + .wasm). Runs inside js/sim-worker.js in
// the browser and can also be imported directly in Node.js for headless tests.
//
// Produces the same ResultType shape the rest of TurmericLab expects:
//   {
//     header: string,
//     numVariables: number,
//     variableNames: string[],
//     numPoints: number,
//     dataType: 'real' | 'complex',
//     data: [{ name: string, type: 'time'|'frequency'|'voltage'|'current'|'notype',
//              values: Float64Array | Array<{real:number,img:number}> }]
//   }
//
// In addition to the final result, exposes per-timestep callbacks for:
//   - real simulation progress (from SendData scale vector + SendStat)
//   - incremental live-plot chunks (Float64Array slices, zero-copy transferable)
// ═══════════════════════════════════════════════════

import { ScriptRuntime, prepareNetlistForScript } from './ngspice-script.js';

// ngspice SV_* enum values from sharedspice.h / sim.h (verified against ngspice-44.2)
const SV_TYPE_MAP = {
  1: 'time',
  2: 'frequency',
  3: 'voltage',
  4: 'current'
};

function nowMs() {
  return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
}

function normalizeVectorName(rawName, type, isScale, isOp) {
  if (isScale && !isOp) return rawName;
  if (type === 'voltage') {
    const low = rawName.toLowerCase();
    if (low.startsWith('v(') || low.endsWith('-sweep')) return rawName;
    return 'v(' + rawName + ')';
  }
  if (type === 'current') {
    if (rawName.endsWith('#branch')) {
      return 'i(' + rawName.slice(0, -7) + ')';
    }
    return rawName;
  }
  return rawName;
}

function parseStatPercent(statStr) {
  if (!statStr) return null;
  const m = /([0-9]+(?:\.[0-9]+)?)\s*%/.exec(statStr);
  if (!m) return null;
  const v = parseFloat(m[1]);
  return isFinite(v) ? Math.max(0, Math.min(100, v)) : null;
}

export class NgSpiceEngine {
  constructor() {
    this._m = null;
    this._mjsUrl = null;
    this._wasmBinary = null;
    this._factory = null;
    this._cbs = [];
    this._needsReinit = false;
    this._runState = null;
  }

  /**
   * Load and initialize the ngspice-shared WASM module.
   * @param {object} [opts]
   * @param {string} [opts.mjsUrl] - URL/path to spice-shared.mjs
   * @param {Uint8Array|ArrayBuffer} [opts.wasmBinary] - optional pre-loaded WASM bytes (for Node.js)
   */
  async init(opts = {}) {
    this._mjsUrl = opts.mjsUrl || new URL('./wasm/spice-shared.mjs', import.meta.url).href;
    if (opts.wasmBinary) this._wasmBinary = opts.wasmBinary;
    if (!this._factory) {
      const mod = await import(this._mjsUrl);
      this._factory = mod.default || mod.Module || mod;
      if (typeof this._factory !== 'function') {
        throw new Error('spice-shared.mjs: Module factory export not found');
      }
    }
    await this._instantiate();
  }

  async _instantiate() {
    this._disposeCallbacks();
    const moduleOpts = {};
    if (this._wasmBinary) moduleOpts.wasmBinary = this._wasmBinary;
    const m = await this._factory(moduleOpts);
    this._m = m;
    this._needsReinit = false;

    const self = this;

    // SendChar(char* msg, int ident, void* user) -> int
    const cbChar = m.addFunction((strPtr) => {
      const st = self._runState;
      if (!st) return 0;
      const line = m.UTF8ToString(strPtr);
      if (line.startsWith('stderr ')) {
        const text = line.slice(7);
        if (text.trim()) st.errs.push(text);
      } else if (line.startsWith('stdout ')) {
        st.infoLines.push(line.slice(7));
      } else {
        st.infoLines.push(line);
      }
      return 0;
    }, 'iiii');

    // SendStat(char* stat, int ident, void* user) -> int
    const cbStat = m.addFunction((strPtr) => {
      const st = self._runState;
      if (!st) return 0;
      const s = m.UTF8ToString(strPtr);
      st.lastStat = s;
      const statPct = parseStatPercent(s);
      if (statPct != null) st.statPct = statPct;
      if (st.onProgress) {
        const t = nowMs();
        if (t - st.lastProgressT >= st.progressIntervalMs) {
          st.lastProgressT = t;
          st.onProgress({
            pct: st.lastPct != null ? st.lastPct : (st.statPct != null ? st.statPct : 0),
            simX: st.lastSimX,
            points: st.numPoints,
            stat: s
          });
        }
      }
      return 0;
    }, 'iiii');

    // ControlledExit(int status, bool immediate, bool quit, int ident, void* user) -> int
    const cbExit = m.addFunction((status, immediate, quit) => {
      self._needsReinit = true;
      const st = self._runState;
      if (st) {
        st.exited = true;
        st.exitStatus = status;
        st.errs.push('ngspice exited (status=' + status + (immediate ? ', immediate' : '') + (quit ? ', quit' : '') + ')');
      }
      return 0;
    }, 'iiiiii');

    // SendInitData(pvecinfoall, int ident, void* user) -> int
    // struct vecinfoall { char* name@0; char* title@4; char* date@8; char* type@12; int veccount@16; pvecinfo* vecs@20; }
    // struct vecinfo    { int number@0; char* vecname@4; bool is_real@8; ... }
    const cbInit = m.addFunction((pInit) => {
      const st = self._runState;
      if (!st) return 0;
      const plotNamePtr = m.getValue(pInit, 'i32');
      const plotTitlePtr = m.getValue(pInit + 4, 'i32');
      const plotTypePtr = m.getValue(pInit + 12, 'i32');
      const veccount = m.getValue(pInit + 16, 'i32');
      const vecsPtr = m.getValue(pInit + 20, 'i32');

      st.plotName = plotNamePtr ? m.UTF8ToString(plotNamePtr) : '';
      st.plotTitle = plotTitlePtr ? m.UTF8ToString(plotTitlePtr) : '';
      st.plotType = plotTypePtr ? m.UTF8ToString(plotTypePtr) : '';
      st.isOp = /^op\d*$/i.test(st.plotType);
      st.vecCount = veccount;
      st.isComplex = false;
      st.scaleIdx = -1;
      st.numPoints = 0;
      st.capacity = 1024;
      st.lastChunkIdx = 0;
      st.chunkSent = false;
      st.namesFinalized = false;
      st.rawNames = new Array(veccount);
      st.vecTypes = new Array(veccount);
      st.vecNames = new Array(veccount);
      st.reBufs = new Array(veccount);
      st.rowScratch = new Float64Array(veccount);
      st.imBufs = null;

      for (let i = 0; i < veccount; i++) {
        const pvi = m.getValue(vecsPtr + i * 4, 'i32');
        const namePtr = m.getValue(pvi + 4, 'i32');
        const isReal = m.getValue(pvi + 8, 'i8');
        const rawName = namePtr ? m.UTF8ToString(namePtr) : ('vec' + i);
        st.rawNames[i] = rawName;
        if (!isReal) st.isComplex = true;

        // Query ngGet_Vec_Info for the exact SV_* vector type
        const viPtr = m.ccall('ngGet_Vec_Info', 'number', ['string'], [rawName]);
        const vTypeNum = viPtr ? m.getValue(viPtr + 4, 'i32') : 0;
        st.vecTypes[i] = SV_TYPE_MAP[vTypeNum] || 'notype';
        st.reBufs[i] = new Float64Array(st.capacity);
      }
      if (st.isComplex) {
        st.imBufs = new Array(veccount);
        for (let i = 0; i < veccount; i++) {
          st.imBufs[i] = new Float64Array(st.capacity);
        }
      }
      return 0;
    }, 'iiii');

    // SendData(pvecvaluesall, int count, int ident, void* user) -> int
    // struct vecvaluesall { int veccount@0; int vecindex@4; pvecvalues* vecsa@8; }
    // struct vecvalues    { char* name@0; double creal@8; double cimag@16; bool is_scale@24; bool is_complex@25; }
    const cbData = m.addFunction((pAll) => {
      const st = self._runState;
      if (!st || st.vecCount <= 0) return 0;

      const veccount = m.getValue(pAll, 'i32');
      const vecsa = m.getValue(pAll + 8, 'i32');
      const n = Math.min(veccount, st.vecCount);

      // Finalize scale index & normalized names on the very first data row
      if (!st.namesFinalized) {
        if (!st.isOp) {
          for (let i = 0; i < n; i++) {
            const pv = m.getValue(vecsa + i * 4, 'i32');
            if (m.getValue(pv + 24, 'i8')) {
              st.scaleIdx = i;
              break;
            }
          }
          if (st.scaleIdx < 0) {
            // Fallback: find time / frequency / *-sweep
            for (let i = 0; i < n; i++) {
              const vt = st.vecTypes[i];
              const low = st.rawNames[i].toLowerCase();
              if (vt === 'time' || vt === 'frequency' || low.endsWith('-sweep')) {
                st.scaleIdx = i;
                break;
              }
            }
          }
        }
        for (let i = 0; i < n; i++) {
          const isScale = (i === st.scaleIdx);
          st.vecNames[i] = normalizeVectorName(st.rawNames[i], st.vecTypes[i], isScale, st.isOp);
        }
        st.namesFinalized = true;
        if (st.script) {
          st.script.bindVectors(st.vecNames, st.rawNames);
        }
      }

      // Grow Float64Array buffers (2x) if full
      if (st.numPoints >= st.capacity) {
        const newCap = st.capacity * 2;
        for (let i = 0; i < st.vecCount; i++) {
          const nextRe = new Float64Array(newCap);
          nextRe.set(st.reBufs[i]);
          st.reBufs[i] = nextRe;
          if (st.imBufs) {
            const nextIm = new Float64Array(newCap);
            nextIm.set(st.imBufs[i]);
            st.imBufs[i] = nextIm;
          }
        }
        st.capacity = newCap;
      }

      const idx = st.numPoints;
      for (let i = 0; i < n; i++) {
        const pv = m.getValue(vecsa + i * 4, 'i32');
        const re = m.getValue(pv + 8, 'double');
        st.reBufs[i][idx] = re;
        if (st.rowScratch) st.rowScratch[i] = re;
        if (st.imBufs) {
          st.imBufs[i][idx] = m.getValue(pv + 16, 'double');
        }
      }
      st.numPoints = idx + 1;

      // Track current scale value, run realtime script events & compute progress
      const scaleIdx = st.scaleIdx;
      if (scaleIdx >= 0) {
        const simX = st.reBufs[scaleIdx][idx];
        st.lastSimX = simX;
        if (st.script && !st.isOp && !st.isComplex) {
          st.script.onAcceptedStep(simX, st.rowScratch);
        }
        const pct = self._computeProgress(st, simX);
        if (pct != null) st.lastPct = pct;
      }

      const t = nowMs();

      // Throttled progress callback
      if (st.onProgress && (t - st.lastProgressT >= st.progressIntervalMs)) {
        st.lastProgressT = t;
        const rawPct = st.lastPct != null ? st.lastPct : (st.statPct != null ? st.statPct : 0);
        const pct = Math.max(st.maxReportedPct || 0, rawPct);
        st.maxReportedPct = pct;
        st.onProgress({
          pct,
          simX: st.lastSimX,
          points: st.numPoints,
          stat: st.lastStat
        });
      }

      // Throttled live-plot chunk callback (skip .op and single-point states)
      if (st.enableChunks && st.onChunk && !st.isOp && scaleIdx >= 0 &&
          st.numPoints > st.lastChunkIdx && (t - st.lastChunkT >= st.chunkIntervalMs)) {
        st.lastChunkT = t;
        self._emitChunk(st);
      }

      return 0;
    }, 'iiiii');

    // GetVSRCData(double* ret, double time, char* name, int ident, void* user) -> int
    const cbVSRC = m.addFunction((retPtr, time, namePtr) => {
      const st = self._runState;
      let val = 0;
      if (st && st.script) {
        const name = m.UTF8ToString(namePtr).toLowerCase();
        val = st.script.getSourceValue(name, time);
      } else if (st && st.initialSources) {
        const name = m.UTF8ToString(namePtr).toLowerCase();
        if (name in st.initialSources) val = st.initialSources[name];
      }
      m.setValue(retPtr, val, 'double');
      return 0;
    }, 'iidiii');

    // GetISRCData(double* ret, double time, char* name, int ident, void* user) -> int
    const cbISRC = m.addFunction((retPtr, time, namePtr) => {
      const st = self._runState;
      let val = 0;
      if (st && st.script) {
        const name = m.UTF8ToString(namePtr).toLowerCase();
        val = st.script.getSourceValue(name, time);
      } else if (st && st.initialSources) {
        const name = m.UTF8ToString(namePtr).toLowerCase();
        if (name in st.initialSources) val = st.initialSources[name];
      }
      m.setValue(retPtr, val, 'double');
      return 0;
    }, 'iidiii');

    this._cbs = [cbChar, cbStat, cbExit, cbInit, cbData, cbVSRC, cbISRC];

    const rc = m.ccall(
      'ngSpice_Init',
      'number',
      ['number', 'number', 'number', 'number', 'number', 'number', 'number'],
      [cbChar, cbStat, cbExit, cbData, cbInit, 0, 0]
    );
    if (rc !== 0) {
      throw new Error('ngSpice_Init failed with rc=' + rc);
    }

    const rcSync = m.ccall(
      'ngSpice_Init_Sync',
      'number',
      ['number', 'number', 'number', 'number', 'number'],
      [cbVSRC, cbISRC, 0, 0, 0]
    );
    if (rcSync !== 0) {
      throw new Error('ngSpice_Init_Sync failed with rc=' + rcSync);
    }
  }

  _disposeCallbacks() {
    if (this._m && this._m.removeFunction && this._cbs.length) {
      for (const ptr of this._cbs) {
        try { this._m.removeFunction(ptr); } catch {}
      }
    }
    this._cbs = [];
  }

  _computeProgress(st, simX) {
    const pm = st.progressMeta;
    if (!pm || !isFinite(simX)) return st.statPct;

    if (pm.type === 'tran' && isFinite(pm.stop) && pm.stop > 0) {
      const start = isFinite(pm.start) ? pm.start : 0;
      const span = pm.stop - start;
      if (span <= 0) return st.statPct;
      return Math.max(0, Math.min(100, ((simX - start) / span) * 100));
    }

    if (pm.type === 'ac' && isFinite(pm.start) && isFinite(pm.stop) && pm.stop > pm.start) {
      if (pm.log && pm.start > 0 && simX > 0) {
        const frac = Math.log(simX / pm.start) / Math.log(pm.stop / pm.start);
        return Math.max(0, Math.min(100, frac * 100));
      }
      return Math.max(0, Math.min(100, ((simX - pm.start) / (pm.stop - pm.start)) * 100));
    }

    if (pm.type === 'dc' && isFinite(pm.start) && isFinite(pm.stop) && pm.stop !== pm.start) {
      const span = pm.stop - pm.start;
      const inner = Math.max(0, Math.min(1, (simX - pm.start) / span));
      if (pm.outerSteps && pm.outerSteps > 1) {
        // Detect inner sweep restart when direction reverses back toward start
        if (st.prevDcInner != null && inner < st.prevDcInner - 0.5) {
          st.dcOuterIdx = Math.min(pm.outerSteps - 1, (st.dcOuterIdx || 0) + 1);
        }
        st.prevDcInner = inner;
        const outer = st.dcOuterIdx || 0;
        return Math.max(0, Math.min(100, ((outer + inner) / pm.outerSteps) * 100));
      }
      return inner * 100;
    }

    return st.statPct;
  }

  _emitChunk(st) {
    const from = st.lastChunkIdx;
    const to = st.numPoints;
    const len = to - from;
    if (len <= 0) return;

    const scaleIdx = st.scaleIdx;
    const xSlice = st.reBufs[scaleIdx].slice(from, to);
    const vectors = [];

    for (let i = 0; i < st.vecCount; i++) {
      if (i === scaleIdx) continue;
      let vals;
      if (st.isComplex && st.imBufs) {
        // Live plot displays magnitude for complex (.ac) runs
        vals = new Float64Array(len);
        const re = st.reBufs[i];
        const im = st.imBufs[i];
        for (let k = 0; k < len; k++) {
          const r = re[from + k], j = im[from + k];
          vals[k] = Math.sqrt(r * r + j * j);
        }
      } else {
        vals = st.reBufs[i].slice(from, to);
      }
      vectors.push({
        name: st.vecNames[i],
        type: st.vecTypes[i],
        values: vals
      });
    }

    const isFirst = !st.chunkSent;
    st.chunkSent = true;
    st.lastChunkIdx = to;

    st.onChunk({
      isFirst,
      dataType: st.isComplex ? 'complex' : 'real',
      xName: st.vecNames[scaleIdx],
      xType: st.vecTypes[scaleIdx],
      xValues: xSlice,
      vectors,
      totalPoints: to
    });
  }

  _cmd(str) {
    return this._m.ccall('ngSpice_Command', 'number', ['string'], [str]);
  }

  /**
   * Run a complete SPICE netlist and return { result, errs, info, elapsed }.
   * @param {string} netlist
   * @param {object} [options]
   */
  async run(netlist, options = {}) {
    if (!this._m || this._needsReinit) {
      await this._instantiate();
    }

    const t0 = nowMs();

    // Clean up previous circuit and plot vectors so WASM heap stays flat
    try {
      this._cmd('destroy all');
      this._cmd('remcirc');
    } catch {
      await this._instantiate();
    }

    const st = {
      infoLines: [],
      errs: [],
      lastStat: '',
      statPct: null,
      lastPct: null,
      lastSimX: null,
      exited: false,
      exitStatus: 0,
      plotName: '',
      plotTitle: '',
      plotType: '',
      isOp: false,
      vecCount: 0,
      isComplex: false,
      scaleIdx: -1,
      numPoints: 0,
      capacity: 0,
      namesFinalized: false,
      rawNames: [],
      vecTypes: [],
      vecNames: [],
      reBufs: [],
      rowScratch: null,
      imBufs: null,
      script: null,
      initialSources: null,
      progressMeta: options.progressMeta || null,
      onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
      onChunk: typeof options.onChunk === 'function' ? options.onChunk : null,
      enableChunks: !!options.enableChunks,
      progressIntervalMs: options.progressIntervalMs != null ? options.progressIntervalMs : 75,
      chunkIntervalMs: options.chunkIntervalMs != null ? options.chunkIntervalMs : 150,
      lastProgressT: t0,
      lastChunkT: t0,
      lastChunkIdx: 0,
      chunkSent: false,
      prevDcInner: null,
      dcOuterIdx: 0
    };

    // Prepare netlist for external sources & compile optional realtime script
    const hasScript = typeof options.script === 'string' && options.script.trim().length > 0;
    const prep = prepareNetlistForScript(netlist, hasScript ? options.script : '');
    const effectiveNetlist = prep.netlist;
    st.initialSources = prep.initialSources;

    if (hasScript) {
      try {
        st.script = new ScriptRuntime(options.script, {
          initialSources: prep.initialSources,
          onLog: (line) => st.infoLines.push(line)
        });
        if (prep.rewritten.length) {
          st.infoLines.push('[script] External control attached to: ' + prep.rewritten.join(', '));
        }
      } catch (err) {
        return {
          result: null,
          errs: ['Script error: ' + String(err && err.message || err)],
          info: st.infoLines.join('\n'),
          elapsed: nowMs() - t0
        };
      }
    }

    this._runState = st;

    try {
      // Ensure trailing newline for ngspice parser
      const src = effectiveNetlist.endsWith('\n') ? effectiveNetlist : (effectiveNetlist + '\n');
      this._m.FS.writeFile('/circuit.cir', src);
      this._cmd('source /circuit.cir');
      if (!st.exited) {
        this._cmd('run');
      }
    } catch (err) {
      this._needsReinit = true;
      st.errs.push(String(err && err.message || err));
    } finally {
      this._runState = null;
    }

    if (st.script && st.script.getError()) {
      const serr = st.script.getError();
      st.errs.push('Script runtime error: ' + String(serr && serr.message || serr));
    }

    const elapsed = nowMs() - t0;
    const info = st.infoLines.join('\n');

    if (st.numPoints <= 0 || st.vecCount <= 0) {
      return {
        result: null,
        errs: st.errs,
        info,
        elapsed
      };
    }

    // Order vectors with scale vector at index 0 (required by simulation.js)
    const order = [];
    if (st.scaleIdx >= 0 && st.scaleIdx < st.vecCount) {
      order.push(st.scaleIdx);
    }
    for (let i = 0; i < st.vecCount; i++) {
      if (i !== st.scaleIdx) order.push(i);
    }

    const data = new Array(order.length);
    const variableNames = new Array(order.length);

    for (let k = 0; k < order.length; k++) {
      const i = order[k];
      const name = st.vecNames[i] || st.rawNames[i];
      const type = st.vecTypes[i] || 'notype';
      variableNames[k] = name;

      let values;
      if (st.isComplex && st.imBufs) {
        values = new Array(st.numPoints);
        const re = st.reBufs[i];
        const im = st.imBufs[i];
        for (let p = 0; p < st.numPoints; p++) {
          values[p] = { real: re[p], img: im[p] };
        }
      } else {
        values = st.reBufs[i].slice(0, st.numPoints);
      }

      data[k] = { name, type, values };
    }

    const result = {
      header: st.plotTitle || st.plotName || '',
      numVariables: data.length,
      variableNames,
      numPoints: st.numPoints,
      dataType: st.isComplex ? 'complex' : 'real',
      data
    };

    return {
      result,
      errs: st.errs,
      info,
      elapsed
    };
  }
}
