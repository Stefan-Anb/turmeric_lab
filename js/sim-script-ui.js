// ═══════════════════════════════════════════════════
// REALTIME SIMULATION SCRIPT EDITOR, EVENT WIZARD & AUTOCOMPLETE
//
// Provides:
//   - Sidebar summary + enable toggle (#sim-sec-script)
//   - Modal code editor (#script-modal) with line numbers, live syntax check,
//     context-aware signal/source autocomplete, Event Wizard, and Cheatsheet.
// ═══════════════════════════════════════════════════

var scriptModalDraft = null;   // { enabled, code } while modal is open
var scriptActiveTab = 'wizard'; // 'wizard' | 'cheatsheet'
var scriptAcState = null;      // { items, idx, replaceStart, replaceEnd, mode }

// ── Collect controllable sources, nets & signals from current schematic ──
function collectSchematicScriptSignals() {
  var sources = [];   // [{ name, kind:'V'|'I', mode, value }]
  var nets = [];      // ['in', 'out', ...]
  var currents = [];  // ['I(V1)', 'I(R1)', ...]
  var seenSrc = {}, seenNet = {}, seenCur = {};

  function addNet(n) {
    if (!n) return;
    var s = String(n).trim();
    if (!s || s === '0' || s.toLowerCase() === 'gnd') return;
    var low = s.toLowerCase();
    if (seenNet[low]) return;
    seenNet[low] = true;
    nets.push(s);
  }
  function addCur(c) {
    if (!c) return;
    var s = String(c).trim();
    var low = s.toLowerCase();
    if (seenCur[low]) return;
    seenCur[low] = true;
    currents.push(s);
  }

  // 1) Inspect schematic components directly (works before any simulation run)
  if (typeof S !== 'undefined' && Array.isArray(S.components)) {
    var refMap = (typeof buildSpiceRefMap === 'function') ? buildSpiceRefMap() : {};
    for (var i = 0; i < S.components.length; i++) {
      var c = S.components[i];
      var ref = refMap[c.id] || c.label || '';
      if (c.type === 'source' && ref) {
        var ch = ref.charAt(0).toUpperCase();
        if (ch === 'V' || ch === 'I') {
          var dispName = c.label || ref;
          var lowS = dispName.toLowerCase();
          if (!seenSrc[lowS]) {
            seenSrc[lowS] = true;
            sources.push({
              name: dispName,
              kind: ch,
              mode: c.mode || 'DC',
              value: c.value || ''
            });
          }
          addCur('I(' + ref + ')');
        }
      } else if (c.type === 'netconn' && c.label) {
        addNet(c.label);
      } else if (c.type === 'vcc' && c.label) {
        addNet(c.label);
      } else if (ref && (c.type === 'resistor' || c.type === 'capacitor' || c.type === 'inductor' || c.type === 'sw')) {
        addCur('I(' + ref + ')');
      }
    }
  }

  // 2) Extract any auto-generated net names from the netlist (e.g. n001)
  if (typeof generateNetlist === 'function') {
    try {
      var nl = generateNetlist();
      var lines = nl.split(/\r?\n/);
      for (var li = 0; li < lines.length; li++) {
        var ln = lines[li].trim();
        if (!ln || ln.charAt(0) === '*' || ln.charAt(0) === '.') continue;
        var toks = ln.split(/\s+/);
        var d0 = toks[0].charAt(0).toUpperCase();
        var nNodes = (d0 === 'Q' || d0 === 'M' || d0 === 'J') ? 3 : ((d0 === 'S' || d0 === 'E' || d0 === 'G') ? 4 : 2);
        if (d0 === 'X') continue;
        for (var ni = 1; ni <= nNodes && ni < toks.length; ni++) {
          if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(toks[ni])) addNet(toks[ni]);
        }
      }
    } catch (e) {}
  }

  // 3) Include vectors from last simulation result (if available)
  if (typeof simLastResult !== 'undefined' && simLastResult && Array.isArray(simLastResult.data)) {
    for (var vi = 1; vi < simLastResult.data.length; vi++) {
      var v = simLastResult.data[vi];
      var vn = String(v.name || '');
      var vm = vn.match(/^v\(([^)]+)\)$/i);
      if (vm) addNet(vm[1]);
      else if (v.type === 'current' || /^i\(|@/i.test(vn)) addCur(vn);
    }
  }

  nets.sort(function (a, b) { return a.localeCompare(b); });
  currents.sort(function (a, b) { return a.localeCompare(b); });
  sources.sort(function (a, b) { return a.name.localeCompare(b.name); });

  return { sources: sources, nets: nets, currents: currents };
}

function extractScriptControlledNames(code) {
  var out = [], seen = {};
  var stripped = String(code || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  var re = /\b(?:set|ramp|source)\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g;
  var m;
  while ((m = re.exec(stripped)) !== null) {
    var low = m[1].toLowerCase();
    if (!seen[low]) { seen[low] = true; out.push(m[1]); }
  }
  return out;
}

// ── Sidebar summary ──
function renderScriptSummary() {
  var chk = document.getElementById('sim-script-enabled');
  if (chk) chk.checked = !!(simScript && simScript.enabled);
  var sum = document.getElementById('sim-script-summary');
  if (!sum) return;
  var code = (simScript && simScript.code || '').trim();
  if (!code) {
    sum.textContent = 'No script configured.';
    sum.className = 'sim-script-summary';
    return;
  }
  var nLines = code.split(/\r?\n/).length;
  var ctrls = extractScriptControlledNames(code);
  var parts = [nLines + ' line' + (nLines === 1 ? '' : 's')];
  if (ctrls.length) parts.push('controls: ' + ctrls.join(', '));
  sum.textContent = (simScript.enabled ? 'Active · ' : 'Disabled · ') + parts.join(' · ');
  sum.className = 'sim-script-summary' + (simScript.enabled ? ' is-active' : '');
}

function onScriptEnabledToggle(chk) {
  simScript.enabled = !!(chk && chk.checked);
  saveSimSettings();
  renderScriptSummary();
}

// ── Modal lifecycle ──
function openScriptModal() {
  scriptModalDraft = {
    enabled: !!(simScript && simScript.enabled),
    code: String(simScript && simScript.code || '')
  };
  var modal = document.getElementById('script-modal');
  if (!modal) return;
  renderScriptModal();
  modal.style.display = 'flex';
  var ta = document.getElementById('script-editor-ta');
  if (ta) {
    ta.focus();
    updateScriptLineNumbers();
    validateScriptSyntax();
  }
}

function closeScriptModal() {
  hideScriptAutocomplete();
  scriptModalDraft = null;
  var modal = document.getElementById('script-modal');
  if (modal) modal.style.display = 'none';
}

function saveScriptModal(andRun) {
  if (!scriptModalDraft) return;
  var ta = document.getElementById('script-editor-ta');
  var chk = document.getElementById('script-modal-enabled');
  var code = ta ? ta.value : scriptModalDraft.code;
  var enabled = chk ? chk.checked : scriptModalDraft.enabled;
  // If user wrote code and clicked Save & Run, auto-enable if still empty-disabled
  if (andRun && code.trim()) enabled = true;
  simScript = { enabled: enabled, code: code };
  saveSimSettings();
  renderScriptSummary();
  closeScriptModal();
  if (andRun && typeof runSimulation === 'function') runSimulation();
}

function switchScriptTab(tab) {
  scriptActiveTab = tab;
  var wTab = document.getElementById('script-tab-wizard');
  var cTab = document.getElementById('script-tab-cheatsheet');
  var wPane = document.getElementById('script-pane-wizard');
  var cPane = document.getElementById('script-pane-cheatsheet');
  if (wTab) wTab.classList.toggle('active', tab === 'wizard');
  if (cTab) cTab.classList.toggle('active', tab === 'cheatsheet');
  if (wPane) wPane.style.display = (tab === 'wizard') ? 'block' : 'none';
  if (cPane) cPane.style.display = (tab === 'cheatsheet') ? 'block' : 'none';
}

function renderScriptModal() {
  var body = document.getElementById('script-modal-body');
  if (!body || !scriptModalDraft) return;
  var sigInfo = collectSchematicScriptSignals();
  var defaultSrc = sigInfo.sources.length ? sigInfo.sources[0].name : 'V1';
  var defaultNet = sigInfo.nets.length ? sigInfo.nets[0] : 'out';

  var srcOptions = sigInfo.sources.length
    ? sigInfo.sources.map(function (s) {
        return '<option value="' + esc(s.name) + '">' + esc(s.name) + ' (' + esc(s.kind === 'V' ? 'Voltage' : 'Current') + ', ' + esc(s.mode) + ')</option>';
      }).join('')
    : '<option value="V1">V1</option>';

  var sigOptions = [];
  for (var ni = 0; ni < sigInfo.nets.length; ni++) {
    sigOptions.push('<option value="' + esc(sigInfo.nets[ni]) + '">V(' + esc(sigInfo.nets[ni]) + ')</option>');
  }
  for (var ci = 0; ci < sigInfo.currents.length; ci++) {
    sigOptions.push('<option value="' + esc(sigInfo.currents[ci]) + '">' + esc(sigInfo.currents[ci]) + '</option>');
  }
  if (!sigOptions.length) sigOptions.push('<option value="out">V(out)</option>');

  var netChips = sigInfo.nets.length
    ? sigInfo.nets.map(function (n) {
        return '<button type="button" class="script-chip" onclick="insertScriptSnippet(&quot;v(\'' + esc(n) + '\')&quot;)" title="Insert v(\'' + esc(n) + '\')">' + esc(n) + '</button>';
      }).join('')
    : '<span class="sim-sub">No nets yet</span>';

  var srcChips = sigInfo.sources.length
    ? sigInfo.sources.map(function (s) {
        return '<button type="button" class="script-chip script-chip-src" onclick="insertScriptSnippet(&quot;set(\'' + esc(s.name) + '\', 5)&quot;)" title="Insert set(\'' + esc(s.name) + '\', 5)">' + esc(s.name) + '</button>';
      }).join('')
    : '<span class="sim-sub">No V/I sources found</span>';

  body.innerHTML =
    '<div class="script-layout">' +
      // Left: code editor
      '<div class="script-editor-col">' +
        '<div class="script-toolbar">' +
          '<label class="sim-check"><input type="checkbox" id="script-modal-enabled"' + (scriptModalDraft.enabled ? ' checked' : '') + '> Enable script</label>' +
          '<span id="script-syntax-badge" class="script-syntax-badge">Syntax OK</span>' +
          '<button type="button" class="tb-btn sim-mini-btn" onclick="triggerManualScriptAc()" title="Show signal & API autocomplete (Ctrl+Space)">Autocomplete</button>' +
          '<button type="button" class="tb-btn sim-mini-btn" onclick="clearScriptEditor()" title="Clear script">Clear</button>' +
        '</div>' +
        '<div class="script-editor-wrap">' +
          '<pre id="script-line-nums" class="script-line-nums" aria-hidden="true">1</pre>' +
          '<textarea id="script-editor-ta" class="script-editor-ta" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" placeholder="// Example:\n// at(\'1m\', () => set(\'' + esc(defaultSrc) + '\', 10));\n// onTrigger(\'' + esc(defaultNet) + '\', { level: 3.3, edge: \'rising\' }, () => {\n//   set(\'' + esc(defaultSrc) + '\', 0);\n// });">' + esc(scriptModalDraft.code) + '</textarea>' +
          '<div id="script-ac-popup" class="script-ac-popup" style="display:none"></div>' +
        '</div>' +
        '<div class="script-editor-hint">Tip: Type inside <code>v(\'</code>, <code>i(\'</code>, <code>set(\'</code>, <code>onTrigger(\'</code> or press <code>Ctrl+Space</code> for signal autocomplete. <code>Ctrl+Enter</code> saves &amp; runs.</div>' +
      '</div>' +

      // Right: Wizard + Cheatsheet tabs
      '<div class="script-side-col">' +
        '<div class="script-tabs">' +
          '<button type="button" id="script-tab-wizard" class="script-tab' + (scriptActiveTab === 'wizard' ? ' active' : '') + '" onclick="switchScriptTab(\'wizard\')">Event Wizard</button>' +
          '<button type="button" id="script-tab-cheatsheet" class="script-tab' + (scriptActiveTab === 'cheatsheet' ? ' active' : '') + '" onclick="switchScriptTab(\'cheatsheet\')">Cheatsheet</button>' +
        '</div>' +

        // Tab 1: Event Wizard
        '<div id="script-pane-wizard" class="script-side-pane" style="display:' + (scriptActiveTab === 'wizard' ? 'block' : 'none') + '">' +
          '<div class="sw-field">' +
            '<label class="sim-label">Event type</label>' +
            '<select id="sw-ev-type" class="sim-select" onchange="updateScriptWizardUI()">' +
              '<option value="at">One-shot time event — at(t)</option>' +
              '<option value="every">Cyclic time event — every(dt)</option>' +
              '<option value="trigger">Signal trigger — onTrigger(sig)</option>' +
            '</select>' +
          '</div>' +

          // Dynamic event fields
          '<div id="sw-ev-at" class="sw-group">' +
            '<div class="sw-field"><label class="sim-label">Time (s or SPICE suffix)</label><input id="sw-at-time" class="sw-input" value="1m" oninput="updateScriptWizardPreview()"></div>' +
          '</div>' +

          '<div id="sw-ev-every" class="sw-group" style="display:none">' +
            '<div class="sw-row">' +
              '<div class="sw-field"><label class="sim-label">Interval</label><input id="sw-ev-dt" class="sw-input" value="500u" oninput="updateScriptWizardPreview()"></div>' +
              '<div class="sw-field"><label class="sim-label">Start (opt.)</label><input id="sw-ev-start" class="sw-input" placeholder="= interval" oninput="updateScriptWizardPreview()"></div>' +
            '</div>' +
            '<div class="sw-row">' +
              '<div class="sw-field"><label class="sim-label">End (opt.)</label><input id="sw-ev-end" class="sw-input" placeholder="∞" oninput="updateScriptWizardPreview()"></div>' +
              '<div class="sw-field"><label class="sim-label">Max count (opt.)</label><input id="sw-ev-count" class="sw-input" placeholder="∞" oninput="updateScriptWizardPreview()"></div>' +
            '</div>' +
          '</div>' +

          '<div id="sw-ev-trigger" class="sw-group" style="display:none">' +
            '<div class="sw-field"><label class="sim-label">Signal</label><select id="sw-tr-sig" class="sim-select" onchange="updateScriptWizardPreview()">' + sigOptions.join('') + '</select></div>' +
            '<div class="sw-row">' +
              '<div class="sw-field"><label class="sim-label">Threshold level</label><input id="sw-tr-level" class="sw-input" value="2.5" oninput="updateScriptWizardPreview()"></div>' +
              '<div class="sw-field"><label class="sim-label">Edge</label>' +
                '<select id="sw-tr-edge" class="sim-select" onchange="updateScriptWizardPreview()">' +
                  '<option value="rising">Rising (↑)</option>' +
                  '<option value="falling">Falling (↓)</option>' +
                  '<option value="both">Both (↕)</option>' +
                '</select>' +
              '</div>' +
            '</div>' +
            '<div class="sw-row">' +
              '<div class="sw-field"><label class="sim-label">Hysteresis (opt.)</label><input id="sw-tr-hyst" class="sw-input" placeholder="0" oninput="updateScriptWizardPreview()"></div>' +
              '<div class="sw-field" style="justify-content:flex-end"><label class="sim-check"><input type="checkbox" id="sw-tr-once" onchange="updateScriptWizardPreview()"> Fire once</label></div>' +
            '</div>' +
          '</div>' +

          // Action selector
          '<div class="sw-field" style="margin-top:8px">' +
            '<label class="sim-label">Action</label>' +
            '<select id="sw-act-type" class="sim-select" onchange="updateScriptWizardUI()">' +
              '<option value="set">Set source value — set(src, val)</option>' +
              '<option value="ramp">Ramp source — ramp(src, val, dur)</option>' +
              '<option value="toggle">Toggle source (low / high)</option>' +
              '<option value="log">Log message / signal</option>' +
              '<option value="custom">Custom handler</option>' +
            '</select>' +
          '</div>' +

          '<div id="sw-act-src-wrap" class="sw-field">' +
            '<label class="sim-label">Target source</label>' +
            '<select id="sw-act-src" class="sim-select" onchange="updateScriptWizardPreview()">' + srcOptions + '</select>' +
          '</div>' +
          '<div id="sw-act-set-wrap" class="sw-row">' +
            '<div class="sw-field"><label class="sim-label">Value (V / A)</label><input id="sw-act-val" class="sw-input" value="5" oninput="updateScriptWizardPreview()"></div>' +
            '<div class="sw-field" id="sw-act-dur-wrap" style="display:none"><label class="sim-label">Ramp duration</label><input id="sw-act-dur" class="sw-input" value="100u" oninput="updateScriptWizardPreview()"></div>' +
          '</div>' +
          '<div id="sw-act-toggle-wrap" class="sw-row" style="display:none">' +
            '<div class="sw-field"><label class="sim-label">Low value</label><input id="sw-act-low" class="sw-input" value="0" oninput="updateScriptWizardPreview()"></div>' +
            '<div class="sw-field"><label class="sim-label">High value</label><input id="sw-act-high" class="sw-input" value="5" oninput="updateScriptWizardPreview()"></div>' +
          '</div>' +

          '<label class="sim-label" style="margin-top:8px">Preview</label>' +
          '<pre id="sw-preview" class="sw-preview"></pre>' +
          '<button type="button" class="tb-btn" style="width:100%;margin-top:6px" onclick="insertWizardEvent()">+ Insert event into script</button>' +
        '</div>' +

        // Tab 2: Cheatsheet
        '<div id="script-pane-cheatsheet" class="script-side-pane" style="display:' + (scriptActiveTab === 'cheatsheet' ? 'block' : 'none') + '">' +
          '<div class="cs-section">' +
            '<div class="cs-title">Schematic Nets (click to insert)</div>' +
            '<div class="script-chip-list">' + netChips + '</div>' +
          '</div>' +
          '<div class="cs-section">' +
            '<div class="cs-title">Controllable Sources (auto-external)</div>' +
            '<div class="script-chip-list">' + srcChips + '</div>' +
          '</div>' +
          '<div class="cs-section">' +
            '<div class="cs-title">Signals</div>' +
            '<div class="cs-row"><code>v(\'out\')</code><span>Node voltage (net name)</span></div>' +
            '<div class="cs-row"><code>i(\'V1\')</code> / <code>i(\'R1\')</code><span>Source or device current</span></div>' +
            '<div class="cs-row"><code>sig(\'...\')</code><span>Any signal by name</span></div>' +
            '<div class="cs-row"><code>time()</code><span>Current sim time [s]</span></div>' +
            '<div class="cs-row"><code>signals()</code><span>All vector names</span></div>' +
          '</div>' +
          '<div class="cs-section">' +
            '<div class="cs-title">Control Sources</div>' +
            '<div class="cs-row"><code>set(\'V1\', 12)</code><span>Set V/I source immediately</span></div>' +
            '<div class="cs-row"><code>ramp(\'V1\', 12, \'100u\')</code><span>Linear ramp over duration</span></div>' +
            '<div class="cs-row"><code>source(\'V1\', t =&gt; ...)</code><span>Continuous waveform f(t)</span></div>' +
          '</div>' +
          '<div class="cs-section">' +
            '<div class="cs-title">Events</div>' +
            '<div class="cs-row"><code>at(\'2m\', ctx =&gt; {...})</code><span>One-shot at sim time</span></div>' +
            '<div class="cs-row"><code>every(\'100u\', ctx =&gt; {...}, {start,end,count})</code><span>Cyclic event</span></div>' +
            '<div class="cs-row"><code>onTrigger(\'out\', {level:3.3, edge:\'rising\', hysteresis:0.1, once:false}, e =&gt; {...})</code><span>Threshold + edge trigger</span></div>' +
            '<div class="cs-row"><code>onStep(ctx =&gt; {...})</code><span>Every accepted timestep</span></div>' +
          '</div>' +
          '<div class="cs-section">' +
            '<div class="cs-title">Helpers</div>' +
            '<div class="cs-row"><code>log(\'V=\', v(\'out\'))</code><span>Write to NGSpice log</span></div>' +
            '<div class="cs-row"><code>state</code><span>Persistent object across events</span></div>' +
            '<div class="cs-row"><code>parseVal(\'2.5m\')</code><span>Parse SPICE suffix → number</span></div>' +
          '</div>' +
        '</div>' +
      '</div>' +
    '</div>';

  bindScriptEditorEvents();
  updateScriptWizardUI();
}

// ── Event Wizard code generator ──
function updateScriptWizardUI() {
  var evType = (document.getElementById('sw-ev-type') || {}).value || 'at';
  var actType = (document.getElementById('sw-act-type') || {}).value || 'set';
  var elAt = document.getElementById('sw-ev-at');
  var elEvery = document.getElementById('sw-ev-every');
  var elTrig = document.getElementById('sw-ev-trigger');
  if (elAt) elAt.style.display = (evType === 'at') ? 'block' : 'none';
  if (elEvery) elEvery.style.display = (evType === 'every') ? 'block' : 'none';
  if (elTrig) elTrig.style.display = (evType === 'trigger') ? 'block' : 'none';

  var needSrc = (actType === 'set' || actType === 'ramp' || actType === 'toggle');
  var elSrc = document.getElementById('sw-act-src-wrap');
  var elSet = document.getElementById('sw-act-set-wrap');
  var elDur = document.getElementById('sw-act-dur-wrap');
  var elTog = document.getElementById('sw-act-toggle-wrap');
  if (elSrc) elSrc.style.display = needSrc ? 'flex' : 'none';
  if (elSet) elSet.style.display = (actType === 'set' || actType === 'ramp') ? 'flex' : 'none';
  if (elDur) elDur.style.display = (actType === 'ramp') ? 'flex' : 'none';
  if (elTog) elTog.style.display = (actType === 'toggle') ? 'flex' : 'none';

  updateScriptWizardPreview();
}

function buildWizardSnippet() {
  var evType = (document.getElementById('sw-ev-type') || {}).value || 'at';
  var actType = (document.getElementById('sw-act-type') || {}).value || 'set';
  var src = (document.getElementById('sw-act-src') || {}).value || 'V1';

  var bodyLine = '';
  if (actType === 'set') {
    var val = ((document.getElementById('sw-act-val') || {}).value || '0').trim();
    var numLit = /^[+-]?\d*\.?\d+(?:e[+-]?\d+)?$/i.test(val) ? val : ("'" + val + "'");
    bodyLine = "  set('" + src + "', " + numLit + ");";
  } else if (actType === 'ramp') {
    var rval = ((document.getElementById('sw-act-val') || {}).value || '5').trim();
    var rdur = ((document.getElementById('sw-act-dur') || {}).value || '100u').trim();
    var rLit = /^[+-]?\d*\.?\d+(?:e[+-]?\d+)?$/i.test(rval) ? rval : ("'" + rval + "'");
    bodyLine = "  ramp('" + src + "', " + rLit + ", '" + rdur + "');";
  } else if (actType === 'toggle') {
    var lo = ((document.getElementById('sw-act-low') || {}).value || '0').trim();
    var hi = ((document.getElementById('sw-act-high') || {}).value || '5').trim();
    var key = 'tog_' + src.replace(/[^A-Za-z0-9_]/g, '');
    bodyLine = '  state.' + key + ' = !state.' + key + ';\n' +
               "  set('" + src + "', state." + key + ' ? ' + hi + ' : ' + lo + ');';
  } else if (actType === 'log') {
    if (evType === 'trigger') {
      bodyLine = "  log('Triggered:', e.edge, 'val=', e.value.toFixed(4));";
    } else {
      bodyLine = "  log('Event at t =', ctx.time);";
    }
  } else {
    bodyLine = '  // TODO: add action';
  }

  if (evType === 'at') {
    var t = ((document.getElementById('sw-at-time') || {}).value || '1m').trim();
    return "at('" + t + "', (ctx) => {\n" + bodyLine + "\n});";
  }
  if (evType === 'every') {
    var dt = ((document.getElementById('sw-ev-dt') || {}).value || '500u').trim();
    var start = ((document.getElementById('sw-ev-start') || {}).value || '').trim();
    var end = ((document.getElementById('sw-ev-end') || {}).value || '').trim();
    var cnt = ((document.getElementById('sw-ev-count') || {}).value || '').trim();
    var opts = [];
    if (start) opts.push("start: '" + start + "'");
    if (end) opts.push("end: '" + end + "'");
    if (cnt) opts.push('count: ' + cnt);
    var optArg = opts.length ? (', { ' + opts.join(', ') + ' }') : '';
    return "every('" + dt + "', (ctx) => {\n" + bodyLine + "\n}" + optArg + ');';
  }
  // trigger
  var sig = (document.getElementById('sw-tr-sig') || {}).value || 'out';
  var lvl = ((document.getElementById('sw-tr-level') || {}).value || '2.5').trim();
  var edge = (document.getElementById('sw-tr-edge') || {}).value || 'rising';
  var hyst = ((document.getElementById('sw-tr-hyst') || {}).value || '').trim();
  var once = !!(document.getElementById('sw-tr-once') || {}).checked;
  var lvlLit = /^[+-]?\d*\.?\d+(?:e[+-]?\d+)?$/i.test(lvl) ? lvl : ("'" + lvl + "'");
  var tOpts = ['level: ' + lvlLit, "edge: '" + edge + "'"];
  if (hyst && hyst !== '0') tOpts.push('hysteresis: ' + (/^[+-]?\d*\.?\d+(?:e[+-]?\d+)?$/i.test(hyst) ? hyst : ("'" + hyst + "'")));
  if (once) tOpts.push('once: true');
  return "onTrigger('" + sig + "', { " + tOpts.join(', ') + " }, (e) => {\n" + bodyLine + "\n});";
}

function updateScriptWizardPreview() {
  var pre = document.getElementById('sw-preview');
  if (pre) pre.textContent = buildWizardSnippet();
}

function insertWizardEvent() {
  var snippet = buildWizardSnippet();
  var ta = document.getElementById('script-editor-ta');
  if (!ta) return;
  var val = ta.value;
  var sep = (val.trim().length > 0 && !val.endsWith('\n\n')) ? (val.endsWith('\n') ? '\n' : '\n\n') : '';
  ta.value = val + sep + snippet + '\n';
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  ta.focus();
  ta.scrollTop = ta.scrollHeight;
  // Auto-check "Enable script" when user inserts their first event
  var chk = document.getElementById('script-modal-enabled');
  if (chk && !chk.checked) chk.checked = true;
  updateScriptLineNumbers();
  validateScriptSyntax();
}

function insertScriptSnippet(text) {
  var ta = document.getElementById('script-editor-ta');
  if (!ta) return;
  var s = ta.selectionStart, e = ta.selectionEnd;
  ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
  ta.selectionStart = ta.selectionEnd = s + text.length;
  ta.focus();
  updateScriptLineNumbers();
  validateScriptSyntax();
}

function clearScriptEditor() {
  var ta = document.getElementById('script-editor-ta');
  if (!ta) return;
  ta.value = '';
  ta.focus();
  updateScriptLineNumbers();
  validateScriptSyntax();
}

// ── Line numbers & live syntax check ──
function updateScriptLineNumbers() {
  var ta = document.getElementById('script-editor-ta');
  var gutter = document.getElementById('script-line-nums');
  if (!ta || !gutter) return;
  var count = ta.value.split('\n').length;
  var nums = [];
  for (var i = 1; i <= count; i++) nums.push(i);
  gutter.textContent = nums.join('\n');
  gutter.scrollTop = ta.scrollTop;
}

function validateScriptSyntax() {
  var ta = document.getElementById('script-editor-ta');
  var badge = document.getElementById('script-syntax-badge');
  if (!ta || !badge) return;
  var code = ta.value;
  if (!code.trim()) {
    badge.textContent = 'Empty';
    badge.className = 'script-syntax-badge';
    return;
  }
  try {
    // Parse-only check (does not execute user code)
    new Function('v', 'i', 'sig', 'time', 'signals', 'set', 'ramp', 'source', 'at', 'every', 'onTrigger', 'onStep', 'log', 'state', 'parseVal', '"use strict";\n' + code);
    badge.textContent = 'Syntax OK';
    badge.className = 'script-syntax-badge ok';
  } catch (err) {
    badge.textContent = String(err && err.message || 'Syntax error');
    badge.className = 'script-syntax-badge err';
  }
}

// ── Context-aware Autocomplete ──
var SCRIPT_API_COMPLETIONS = [
  { label: "at('1m', (ctx) => {\n  \n});", kind: 'event', detail: 'One-shot time event' },
  { label: "every('100u', (ctx) => {\n  \n});", kind: 'event', detail: 'Cyclic time event' },
  { label: "onTrigger('out', { level: 2.5, edge: 'rising' }, (e) => {\n  \n});", kind: 'event', detail: 'Signal threshold + edge' },
  { label: "onStep((ctx) => {\n  \n});", kind: 'event', detail: 'Every accepted timestep' },
  { label: "set('V1', 5)", kind: 'ctrl', detail: 'Set V/I source value' },
  { label: "ramp('V1', 5, '100u')", kind: 'ctrl', detail: 'Ramp source linearly' },
  { label: "source('V1', (t) => 5 * Math.sin(2 * Math.PI * 1000 * t))", kind: 'ctrl', detail: 'Continuous source f(t)' },
  { label: "v('out')", kind: 'sig', detail: 'Read node voltage' },
  { label: "i('V1')", kind: 'sig', detail: 'Read source/device current' },
  { label: "sig('out')", kind: 'sig', detail: 'Read any signal' },
  { label: 'time()', kind: 'sig', detail: 'Current simulation time [s]' },
  { label: 'log(', kind: 'util', detail: 'Write to NGSpice log' },
  { label: 'state.', kind: 'util', detail: 'Persistent script state' }
];

function computeScriptAc(ta, manual) {
  var pos = ta.selectionStart;
  var before = ta.value.slice(0, pos);
  var sigInfo = collectSchematicScriptSignals();

  // Check if cursor is inside a string argument of v('..., i('..., sig('..., onTrigger('..., set('..., ramp('..., source('...
  var callMatch = /\b(v|i|sig|onTrigger|set|ramp|source)\s*\(\s*(['"])([^'"\n]*)$/.exec(before);
  if (callMatch) {
    var fnName = callMatch[1];
    var prefix = callMatch[3];
    var prefixLow = prefix.toLowerCase();
    var replaceStart = pos - prefix.length;
    var items = [];

    if (fnName === 'set' || fnName === 'ramp' || fnName === 'source') {
      sigInfo.sources.forEach(function (s) {
        if (!prefixLow || s.name.toLowerCase().indexOf(prefixLow) >= 0) {
          items.push({ label: s.name, insert: s.name, kind: s.kind === 'V' ? 'V-src' : 'I-src', detail: s.mode + (s.value ? ' ' + s.value : '') });
        }
      });
    } else if (fnName === 'v') {
      sigInfo.nets.forEach(function (n) {
        if (!prefixLow || n.toLowerCase().indexOf(prefixLow) >= 0) {
          items.push({ label: n, insert: n, kind: 'net', detail: 'V(' + n + ')' });
        }
      });
    } else if (fnName === 'i') {
      sigInfo.sources.forEach(function (s) {
        if (!prefixLow || s.name.toLowerCase().indexOf(prefixLow) >= 0) {
          items.push({ label: s.name, insert: s.name, kind: 'current', detail: 'I(' + s.name + ')' });
        }
      });
      sigInfo.currents.forEach(function (c) {
        if (!prefixLow || c.toLowerCase().indexOf(prefixLow) >= 0) {
          items.push({ label: c, insert: c, kind: 'current', detail: '' });
        }
      });
    } else {
      // sig() / onTrigger()
      sigInfo.nets.forEach(function (n) {
        if (!prefixLow || n.toLowerCase().indexOf(prefixLow) >= 0 || ('v(' + n.toLowerCase() + ')').indexOf(prefixLow) >= 0) {
          items.push({ label: n, insert: n, kind: 'net', detail: 'V(' + n + ')' });
        }
      });
      sigInfo.currents.forEach(function (c) {
        if (!prefixLow || c.toLowerCase().indexOf(prefixLow) >= 0) {
          items.push({ label: c, insert: c, kind: 'current', detail: '' });
        }
      });
    }
    return items.length ? { items: items.slice(0, 16), idx: 0, replaceStart: replaceStart, replaceEnd: pos } : null;
  }

  // Manual Ctrl+Space outside quotes: offer API completions matching identifier prefix
  if (manual) {
    var idMatch = /([A-Za-z_][A-Za-z0-9_]*)$/.exec(before);
    var pfx = idMatch ? idMatch[1].toLowerCase() : '';
    var rStart = idMatch ? (pos - idMatch[1].length) : pos;
    var apiItems = SCRIPT_API_COMPLETIONS.filter(function (c) {
      return !pfx || c.label.toLowerCase().indexOf(pfx) === 0;
    }).map(function (c) {
      return { label: c.label.split('\n')[0], insert: c.label, kind: c.kind, detail: c.detail };
    });
    return apiItems.length ? { items: apiItems, idx: 0, replaceStart: rStart, replaceEnd: pos } : null;
  }

  return null;
}

function renderScriptAutocomplete() {
  var pop = document.getElementById('script-ac-popup');
  if (!pop) return;
  if (!scriptAcState || !scriptAcState.items.length) {
    pop.style.display = 'none';
    return;
  }
  var html = '';
  for (var i = 0; i < scriptAcState.items.length; i++) {
    var it = scriptAcState.items[i];
    html += '<div class="script-ac-item' + (i === scriptAcState.idx ? ' active' : '') + '" data-aci="' + i + '">' +
      '<span class="script-ac-kind">' + esc(it.kind) + '</span>' +
      '<span class="script-ac-lbl">' + esc(it.label) + '</span>' +
      (it.detail ? '<span class="script-ac-det">' + esc(it.detail) + '</span>' : '') +
      '</div>';
  }
  pop.innerHTML = html;
  pop.style.display = 'block';
  pop.querySelectorAll('.script-ac-item').forEach(function (el) {
    el.addEventListener('mousedown', function (e) {
      e.preventDefault();
      var idx = parseInt(el.getAttribute('data-aci'), 10);
      applyScriptAutocomplete(idx);
    });
  });
}

function hideScriptAutocomplete() {
  scriptAcState = null;
  var pop = document.getElementById('script-ac-popup');
  if (pop) pop.style.display = 'none';
}

function applyScriptAutocomplete(idx) {
  var ta = document.getElementById('script-editor-ta');
  if (!ta || !scriptAcState) return;
  var it = scriptAcState.items[idx != null ? idx : scriptAcState.idx];
  if (!it) return;
  var before = ta.value.slice(0, scriptAcState.replaceStart);
  var after = ta.value.slice(scriptAcState.replaceEnd);
  ta.value = before + it.insert + after;
  var newPos = before.length + it.insert.length;
  ta.selectionStart = ta.selectionEnd = newPos;
  hideScriptAutocomplete();
  ta.focus();
  updateScriptLineNumbers();
  validateScriptSyntax();
}

function triggerManualScriptAc() {
  var ta = document.getElementById('script-editor-ta');
  if (!ta) return;
  ta.focus();
  scriptAcState = computeScriptAc(ta, true);
  renderScriptAutocomplete();
}

function bindScriptEditorEvents() {
  var ta = document.getElementById('script-editor-ta');
  if (!ta) return;
  ta.addEventListener('scroll', function () {
    var gutter = document.getElementById('script-line-nums');
    if (gutter) gutter.scrollTop = ta.scrollTop;
  });
  ta.addEventListener('input', function () {
    updateScriptLineNumbers();
    validateScriptSyntax();
    scriptAcState = computeScriptAc(ta, false);
    renderScriptAutocomplete();
  });
  ta.addEventListener('click', function () {
    scriptAcState = computeScriptAc(ta, false);
    renderScriptAutocomplete();
  });
  ta.addEventListener('blur', function () {
    setTimeout(hideScriptAutocomplete, 120);
  });
  ta.addEventListener('keydown', function (e) {
    if (e.ctrlKey && e.code === 'Space') {
      e.preventDefault();
      scriptAcState = computeScriptAc(ta, true);
      renderScriptAutocomplete();
      return;
    }
    if (e.ctrlKey && e.key === 'Enter') {
      e.preventDefault();
      saveScriptModal(true);
      return;
    }
    if (scriptAcState && scriptAcState.items.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        scriptAcState.idx = (scriptAcState.idx + 1) % scriptAcState.items.length;
        renderScriptAutocomplete();
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        scriptAcState.idx = (scriptAcState.idx - 1 + scriptAcState.items.length) % scriptAcState.items.length;
        renderScriptAutocomplete();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyScriptAutocomplete(scriptAcState.idx);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        hideScriptAutocomplete();
        return;
      }
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      var s = ta.selectionStart, end = ta.selectionEnd;
      ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(end);
      ta.selectionStart = ta.selectionEnd = s + 2;
      updateScriptLineNumbers();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeScriptModal();
    }
  });
}
