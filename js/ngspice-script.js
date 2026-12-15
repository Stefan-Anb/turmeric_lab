// ═══════════════════════════════════════════════════
// REALTIME SIMULATION SCRIPT RUNTIME
//
// Lightweight event-based scripting API executed inside the simulation worker
// alongside ngspice-shared (SendData + GetVSRCData / GetISRCData).
//
// User scripts receive a clean, encapsulated API without raw ngspice internals:
//   Signals:  v(net), i(dev), sig(name), time(), signals()
//   Control:  set(src, val), ramp(src, target, dur), source(src, fn)
//   Events:   at(t, fn), every(dt, fn, opts), onTrigger(sig, opts, fn), onStep(fn)
//   Helpers:  log(...args), state, parseVal(str)
// ═══════════════════════════════════════════════════

const MAX_SCRIPT_LOGS = 500;

export function parseSpiceNumber(val) {
  if (typeof val === 'number') return val;
  const m = String(val == null ? '' : val)
    .trim()
    .match(/^([+-]?\d*\.?\d+(?:e[+-]?\d+)?)\s*(meg|[tgkmunpfµ])?/i);
  if (!m) return NaN;
  const mult = {
    t: 1e12, g: 1e9, meg: 1e6, k: 1e3,
    m: 1e-3, u: 1e-6, 'µ': 1e-6, n: 1e-9, p: 1e-12, f: 1e-15
  }[(m[2] || '').toLowerCase()] || 1;
  return parseFloat(m[1]) * mult;
}

/**
 * Scan user script code for source names controlled via set/ramp/source calls.
 * Returns a Set of lowercase source names (e.g. 'v1', 'i2').
 */
export function extractControlledSources(code) {
  const names = new Set();
  if (!code) return names;
  // Strip single-line and multi-line comments so commented-out calls aren't rewritten
  const stripped = String(code)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
  const re = /\b(?:set|ramp|source)\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    names.add(m[1].toLowerCase());
  }
  return names;
}

/**
 * Rewrite netlist lines for any V/I source controlled by the script into
 * `<dev> <n+> <n-> DC <init> EXTERNAL`, preserving its initial DC value if present.
 * Also collects initial values of sources already marked EXTERNAL.
 *
 * @param {string} netlist
 * @param {string} scriptCode
 * @returns {{ netlist: string, initialSources: Object<string, number>, rewritten: string[] }}
 */
export function prepareNetlistForScript(netlist, scriptCode) {
  const controlled = extractControlledSources(scriptCode);
  const initialSources = {};
  const rewritten = [];
  const lines = String(netlist || '').split(/\r?\n/);
  const out = new Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('*') || trimmed.startsWith('.')) {
      out[i] = line;
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const dev = tokens[0];
    const devLow = dev.toLowerCase();
    const first = devLow.charAt(0);
    if ((first === 'v' || first === 'i') && tokens.length >= 3) {
      const hasExternal = /\bexternal\b/i.test(trimmed);
      // Try to extract an initial DC value (either after DC keyword or 4th token if numeric)
      let initVal = 0;
      const dcMatch = /\bdc\s+([^\s]+)/i.exec(trimmed);
      if (dcMatch) {
        const parsed = parseSpiceNumber(dcMatch[1]);
        if (isFinite(parsed)) initVal = parsed;
      } else if (tokens.length >= 4) {
        const parsed = parseSpiceNumber(tokens[3]);
        if (isFinite(parsed)) initVal = parsed;
      }

      const isControlled = controlled.has(devLow) || (devLow.length > 1 && controlled.has(devLow.slice(1)));
      if (hasExternal || isControlled) {
        // ngspice adds the netlist DC value on top of GetVSRCData/GetISRCData.
        // Always emit DC 0 EXTERNAL to ngspice and feed initVal via initialSources.
        const acMatch = /\b(ac\s+[^\s]+(?:\s+[+-]?\d[^\s]*)?)/i.exec(trimmed);
        const acPart = acMatch ? (' ' + acMatch[1]) : '';
        initialSources[devLow] = initVal;
        if (!hasExternal) rewritten.push(dev);
        out[i] = `${dev} ${tokens[1]} ${tokens[2]} DC 0${acPart} EXTERNAL`;
        continue;
      }
    }
    out[i] = line;
  }

  return {
    netlist: out.join('\n'),
    initialSources,
    rewritten
  };
}

export class ScriptRuntime {
  /**
   * @param {string} code - User JavaScript source
   * @param {object} [opts]
   * @param {Object<string, number>} [opts.initialSources] - Initial values for external sources
   * @param {function(string):void} [opts.onLog] - Log sink
   */
  constructor(code, opts = {}) {
    this._code = String(code || '');
    this._onLog = typeof opts.onLog === 'function' ? opts.onLog : null;
    this._logCount = 0;
    this._logTruncated = false;

    this._initialSources = Object.create(null); // fallback from netlist DC values
    this._sourceValues = Object.create(null);   // srcLower -> number (set by script)
    this._sourceFns = Object.create(null);      // srcLower -> (t) => number
    this._ramps = Object.create(null);          // srcLower -> { t0, t1, v0, v1 }

    if (opts.initialSources) {
      for (const k in opts.initialSources) {
        this._initialSources[k.toLowerCase()] = Number(opts.initialSources[k]) || 0;
      }
    }

    this._atEvents = [];      // { t, fired, fn }
    this._everyEvents = [];   // { dt, nextT, end, maxCount, count, fn }
    this._triggerEvents = []; // { signal, level, edge, hyst, once, cooldown, armed, prev, lastFireT, count, fired, fn }
    this._stepHandlers = [];  // fn[]

    this._time = 0;
    this._prevTime = null;
    this._step = 0;
    this._vecIndex = Object.create(null); // lookup key (lower) -> index in current values
    this._vecDisplayNames = [];
    this._curValues = null;
    this._state = Object.create(null);
    this._error = null;

    this._compileAndRegister();
  }

  _log(...args) {
    if (!this._onLog) return;
    if (this._logCount >= MAX_SCRIPT_LOGS) {
      if (!this._logTruncated) {
        this._logTruncated = true;
        this._onLog('[script] (log output truncated at ' + MAX_SCRIPT_LOGS + ' lines)');
      }
      return;
    }
    this._logCount++;
    const msg = args.map((a) => {
      if (typeof a === 'number') return Number.isFinite(a) ? String(a) : String(a);
      if (typeof a === 'object' && a !== null) {
        try { return JSON.stringify(a); } catch { return String(a); }
      }
      return String(a);
    }).join(' ');
    const tStr = this._step > 0 ? ('t=' + this._time.toExponential(3) + 's') : 'init';
    this._onLog('[script ' + tStr + '] ' + msg);
  }

  _resolveSignalIndex(name) {
    const raw = String(name == null ? '' : name).trim().toLowerCase();
    if (!raw) return -1;
    if (raw in this._vecIndex) return this._vecIndex[raw];
    // Allow bare net name 'out' -> 'v(out)'
    const vWrap = 'v(' + raw + ')';
    if (vWrap in this._vecIndex) return this._vecIndex[vWrap];
    // Allow bare source/device name 'v1' -> 'i(v1)' or '@r1[i]'
    const iWrap = 'i(' + raw + ')';
    if (iWrap in this._vecIndex) return this._vecIndex[iWrap];
    const atWrap = '@' + raw + '[i]';
    if (atWrap in this._vecIndex) return this._vecIndex[atWrap];
    return -1;
  }

  _readVoltage(name) {
    if (!this._curValues) return 0;
    const raw = String(name == null ? '' : name).trim().toLowerCase();
    const key = raw.startsWith('v(') ? raw : ('v(' + raw + ')');
    const idx = (key in this._vecIndex) ? this._vecIndex[key] : this._resolveSignalIndex(raw);
    return idx >= 0 ? this._curValues[idx] : NaN;
  }

  _readCurrent(name) {
    if (!this._curValues) return 0;
    const raw = String(name == null ? '' : name).trim().toLowerCase();
    const candidates = [raw];
    if (raw.startsWith('i(') && raw.endsWith(')')) {
      const inner = raw.slice(2, -1);
      candidates.push(inner, '@' + inner + '[i]', inner + '#branch');
    } else {
      candidates.push('i(' + raw + ')', '@' + raw + '[i]', raw + '#branch');
    }
    for (let k = 0; k < candidates.length; k++) {
      const idx = this._vecIndex[candidates[k]];
      if (idx !== undefined) return this._curValues[idx];
    }
    return NaN;
  }

  _readSignal(name) {
    if (!this._curValues) return 0;
    const raw = String(name == null ? '' : name).trim().toLowerCase();
    if (raw === 'time') return this._time;
    const idx = this._resolveSignalIndex(raw);
    return idx >= 0 ? this._curValues[idx] : NaN;
  }

  _compileAndRegister() {
    const rt = this;
    const api = {
      // Signal accessors
      v: (name) => rt._readVoltage(name),
      i: (name) => rt._readCurrent(name),
      sig: (name) => rt._readSignal(name),
      time: () => rt._time,
      signals: () => rt._vecDisplayNames.slice(),

      // Source control
      set: (srcName, value) => {
        const key = String(srcName || '').trim().toLowerCase();
        if (!key) return;
        const num = (typeof value === 'string') ? parseSpiceNumber(value) : Number(value);
        if (!isFinite(num)) return;
        delete rt._sourceFns[key];
        delete rt._ramps[key];
        rt._sourceValues[key] = num;
      },
      ramp: (srcName, targetValue, duration) => {
        const key = String(srcName || '').trim().toLowerCase();
        if (!key) return;
        const v1 = (typeof targetValue === 'string') ? parseSpiceNumber(targetValue) : Number(targetValue);
        const dur = parseSpiceNumber(duration);
        if (!isFinite(v1)) return;
        delete rt._sourceFns[key];
        if (!isFinite(dur) || dur <= 0) {
          delete rt._ramps[key];
          rt._sourceValues[key] = v1;
          return;
        }
        const v0 = rt.getSourceValue(key, rt._time);
        rt._ramps[key] = { t0: rt._time, t1: rt._time + dur, v0, v1 };
      },
      source: (srcName, fn) => {
        const key = String(srcName || '').trim().toLowerCase();
        if (!key || typeof fn !== 'function') return;
        delete rt._ramps[key];
        rt._sourceFns[key] = fn;
      },

      // Time-based one-shot event
      at: (tVal, fn) => {
        const t = parseSpiceNumber(tVal);
        if (!isFinite(t) || typeof fn !== 'function') {
          throw new Error('at(time, handler): invalid time or handler');
        }
        rt._atEvents.push({ t, fired: false, fn });
      },

      // Time-based cyclic event
      every: (intervalVal, fn, opts) => {
        const dt = parseSpiceNumber(intervalVal);
        if (!isFinite(dt) || dt <= 0 || typeof fn !== 'function') {
          throw new Error('every(interval, handler, opts?): interval must be > 0');
        }
        const o = opts || {};
        const start = o.start != null ? parseSpiceNumber(o.start) : dt;
        const end = o.end != null ? parseSpiceNumber(o.end) : Infinity;
        const maxCount = o.count != null ? Number(o.count) : Infinity;
        rt._everyEvents.push({
          dt,
          nextT: isFinite(start) ? start : dt,
          end: isFinite(end) ? end : Infinity,
          maxCount: isFinite(maxCount) ? maxCount : Infinity,
          count: 0,
          fn
        });
      },

      // Signal threshold + edge trigger
      onTrigger: (signal, opts, fn) => {
        if (typeof opts === 'function') {
          throw new Error('onTrigger(signal, { level, edge }, handler): options object required');
        }
        const o = opts || {};
        const level = parseSpiceNumber(o.level);
        if (!signal || !isFinite(level) || typeof fn !== 'function') {
          throw new Error('onTrigger(signal, { level, edge }, handler): invalid arguments');
        }
        const edge = String(o.edge || 'rising').toLowerCase();
        if (edge !== 'rising' && edge !== 'falling' && edge !== 'both') {
          throw new Error('onTrigger: edge must be "rising", "falling", or "both"');
        }
        const hyst = o.hysteresis != null ? Math.max(0, parseSpiceNumber(o.hysteresis) || 0) : 0;
        const cooldown = o.cooldown != null ? Math.max(0, parseSpiceNumber(o.cooldown) || 0) : 0;
        rt._triggerEvents.push({
          signal: String(signal),
          level,
          edge,
          hyst,
          once: !!o.once,
          cooldown,
          armed: true,
          prev: null,
          lastFireT: -Infinity,
          count: 0,
          fired: false,
          fn
        });
      },

      // Per-timestep callback (for custom controllers)
      onStep: (fn) => {
        if (typeof fn !== 'function') throw new Error('onStep(handler): handler must be a function');
        rt._stepHandlers.push(fn);
      },

      // Helpers
      log: (...args) => rt._log(...args),
      state: rt._state,
      parseVal: parseSpiceNumber
    };

    const argNames = Object.keys(api);
    const argVals = argNames.map((k) => api[k]);
    const factory = new Function(...argNames, '"use strict";\n' + this._code);
    factory(...argVals);
  }

  /**
   * Called once when SendData finalizes the normalized vector names.
   * @param {string[]} vecNames - Normalized names (e.g. 'v(out)', 'i(v1)', '@r1[i]', 'time')
   * @param {string[]} rawNames - Raw ngspice names (e.g. 'out', 'v1#branch', '@r1[i]', 'time')
   */
  bindVectors(vecNames, rawNames) {
    this._vecIndex = Object.create(null);
    this._vecDisplayNames = vecNames.slice();
    for (let i = 0; i < vecNames.length; i++) {
      const normLow = String(vecNames[i] || '').toLowerCase();
      const rawLow = String(rawNames[i] || '').toLowerCase();
      if (normLow && !(normLow in this._vecIndex)) this._vecIndex[normLow] = i;
      if (rawLow && !(rawLow in this._vecIndex)) this._vecIndex[rawLow] = i;
    }
  }

  /**
   * Called by GetVSRCData / GetISRCData at every Newton-Raphson iteration.
   * Accepts both the SPICE instance name (e.g. 'vv1') and the schematic label
   * without the auto-added V/I prefix (e.g. 'v1').
   */
  getSourceValue(srcNameLower, t) {
    const alias = (srcNameLower.length > 1) ? srcNameLower.slice(1) : null;
    const key = (srcNameLower in this._ramps || srcNameLower in this._sourceFns || srcNameLower in this._sourceValues)
      ? srcNameLower
      : ((alias && (alias in this._ramps || alias in this._sourceFns || alias in this._sourceValues)) ? alias : srcNameLower);

    const ramp = this._ramps[key];
    if (ramp) {
      if (t <= ramp.t0) return ramp.v0;
      if (t >= ramp.t1) {
        this._sourceValues[key] = ramp.v1;
        delete this._ramps[key];
        return ramp.v1;
      }
      const frac = (t - ramp.t0) / (ramp.t1 - ramp.t0);
      return ramp.v0 + (ramp.v1 - ramp.v0) * frac;
    }
    const fn = this._sourceFns[key];
    if (fn) {
      try {
        const val = Number(fn(t));
        return isFinite(val) ? val : 0;
      } catch (err) {
        if (!this._error) this._error = err;
        return 0;
      }
    }
    const v = this._sourceValues[key];
    if (v !== undefined) return v;
    if (srcNameLower in this._initialSources) return this._initialSources[srcNameLower];
    if (alias && alias in this._initialSources) return this._initialSources[alias];
    return 0;
  }

  /**
   * Called once per accepted timestep from SendData.
   * @param {number} t - Current simulation time
   * @param {Float64Array|number[]} values - Current real values indexed by ngspice vector index
   */
  onAcceptedStep(t, values) {
    if (this._error) return;
    const prevT = this._prevTime;
    const dt = (prevT != null) ? (t - prevT) : 0;
    this._time = t;
    this._curValues = values;
    this._step++;

    const ctx = { time: t, dt, step: this._step };

    try {
      // 1) One-shot time events
      for (let i = 0; i < this._atEvents.length; i++) {
        const ev = this._atEvents[i];
        if (!ev.fired && t >= ev.t - 1e-15) {
          ev.fired = true;
          ev.fn(ctx);
        }
      }

      // 2) Cyclic time events
      for (let i = 0; i < this._everyEvents.length; i++) {
        const ev = this._everyEvents[i];
        while (ev.count < ev.maxCount && ev.nextT <= ev.end + 1e-15 && t >= ev.nextT - 1e-15) {
          ev.count++;
          ev.fn({ time: t, dt, step: this._step, count: ev.count, scheduledTime: ev.nextT });
          ev.nextT += ev.dt;
        }
      }

      // 3) Signal threshold + edge triggers
      for (let i = 0; i < this._triggerEvents.length; i++) {
        const ev = this._triggerEvents[i];
        if (ev.once && ev.fired) continue;
        const cur = this._readSignal(ev.signal);
        if (!isFinite(cur)) continue;
        const prev = ev.prev;
        ev.prev = cur;
        if (prev === null) {
          // Initialize armed state when hysteresis is configured
          if (ev.hyst > 0) {
            if (ev.edge === 'rising' && cur >= ev.level) ev.armed = false;
            else if (ev.edge === 'falling' && cur <= ev.level) ev.armed = false;
          }
          continue;
        }

        // Re-arm hysteresis if disarmed
        if (!ev.armed) {
          if (ev.edge === 'rising' && cur <= ev.level - ev.hyst) ev.armed = true;
          else if (ev.edge === 'falling' && cur >= ev.level + ev.hyst) ev.armed = true;
          else if (ev.edge === 'both' && Math.abs(cur - ev.level) >= ev.hyst) ev.armed = true;
        }
        if (!ev.armed) continue;

        let matchedEdge = null;
        if ((ev.edge === 'rising' || ev.edge === 'both') && prev < ev.level && cur >= ev.level) {
          matchedEdge = 'rising';
        } else if ((ev.edge === 'falling' || ev.edge === 'both') && prev > ev.level && cur <= ev.level) {
          matchedEdge = 'falling';
        }

        if (matchedEdge && (t - ev.lastFireT) >= ev.cooldown - 1e-15) {
          ev.fired = true;
          ev.count++;
          ev.lastFireT = t;
          if (ev.hyst > 0) ev.armed = false;
          ev.fn({ time: t, value: cur, prev, edge: matchedEdge, count: ev.count });
        }
      }

      // 4) Per-timestep handlers
      for (let i = 0; i < this._stepHandlers.length; i++) {
        this._stepHandlers[i](ctx);
      }
    } catch (err) {
      this._error = err;
      this._log('ERROR: ' + (err && err.message || err));
    }

    this._prevTime = t;
  }

  getError() {
    return this._error;
  }
}
