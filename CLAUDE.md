# CLAUDE.md — Projektregeln für TurmericLab

Diese Datei ist für Claude-Instanzen, die in diesem Repo arbeiten. Für die
technische Tiefe (Algorithmen, Netzliste, bekannte Bugs, Architekturkonzepte)
siehe **[DOKUMENTATION.md](DOKUMENTATION.md)** — dort nicht duplizieren,
sondern verlinken/ergänzen.

## Nicht verhandelbare Regeln

1. **Kein `git commit` und kein `git push` ohne explizite Anweisung des Users
   in der jeweiligen Aufgabe.** Eine frühere Freigabe gilt nicht automatisch
   für die nächste Änderung — jedes Mal neu fragen bzw. abwarten, bis der User
   es verlangt. Das gilt auch für scheinbar triviale Änderungen (Doku, Typos).
2. **Claude/KI-Agenten nie als GitHub-Collaborator zum Repo hinzufügen** oder
   entsprechende Einladungen/Berechtigungen einrichten — unabhängig davon, ob
   ein Commit gerade ansteht oder nicht. Das ist getrennt von der
   Commit-Trailer-Konvention (`Co-Authored-By: ...`), die beim tatsächlichen
   Committen weiterhin gilt, sobald ein Commit explizit freigegeben wurde.
3. **`TODO.md` ist eine persönliche Notizdatei des Users, kein Auftrag an
   Claude.** Nicht als Arbeitsliste interpretieren oder unaufgefordert
   abarbeiten, nicht automatisch pflegen/umsortieren/abhaken. Nur anfassen,
   wenn der User explizit danach fragt.

4. **Bei jedem neuen Feature (und jeder relevanten Verhaltensänderung bzw.
   jedem gefundenen und behobenen Bug mit Lerneffekt) wird
   [DOKUMENTATION.md](DOKUMENTATION.md) im selben Zug aktualisiert**: passendes
   Kapitel ergänzen oder ein neues anlegen, bei Bedarf das Stand-Datum im Kopf
   anpassen. Das gilt auch für Anpassungen in dieser Datei (z. B. neue
   Skriptdateien in der Tabelle unten). Die Doku wird mit dem Feature fertig
   gemeldet, nicht erst auf Nachfrage; ein Commit ist dafür weiterhin nicht
   nötig (siehe Regel 1).

## Projektüberblick

TurmericLab ist ein browserbasierter Schaltplaneditor mit SPICE-Netzliste und
NGSpice-WASM-Simulation. **Kein Build-Schritt, kein Framework, keine
npm-Dependencies** — alles läuft über klassische `<script>`-Tags direkt aus
`schematics.html`. Ladereihenfolge (wichtig, da alle Dateien sich einen
globalen Scope teilen):

```
js/version.js → js/components.js → js/schematic.js → js/netlist.js → js/app.js → js/params.js → js/simulation.js
  → js/sim-script-ui.js → js/power-analyzer-core.js → js/power-analyzer-ui.js → js/power-analyzer-sim.js
```

| Datei | Rolle |
|---|---|
| `js/version.js` | Build-Info (`window.APP_BUILD`) für den Info-Dialog; lokal Default "local build", vom Pages-Workflow überschrieben |
| `js/schematic.js` | Datenmodell `S`, reine Geometrie-/Netz-Logik, kein DOM |
| `js/components.js` | Bauteilbibliothek `CD`, SVG-Zeichenhelfer, Mini-Markdown-Renderer |
| `js/netlist.js` | SPICE-Netzlistengenerierung |
| `js/app.js` | Rendering, Events, Tools, Undo, Copy/Paste, Import/Export, Persistenz |
| `js/params.js` | Parameter-Dialog (PARAMS) und ƒ-Button zum Einfügen von `{name}`; Datenmodell/Step-Logik liegen in `js/netlist.js` |
| `js/simulation.js` | NGSpice-WASM-Anbindung (Worker-Steuerung, echter Fortschritt, Live-Plot), Plot (uPlot), Parameter-Sweeps (Run-Plan, Kurvenscharen, Measurement-Report-Plot) |
| `js/sim-worker.js` | Dedizierter Module-Worker für die Simulation (nicht per `<script>` geladen); streamt Fortschritt und Live-Plot-Chunks per `Transferable` |
| `js/ngspice-engine.js` | ES-Modul-Wrapper um das selbstgebaute ngspice-44.2-Shared-API-WASM (`js/wasm/spice-shared.mjs` + `.wasm`) inkl. `ngSpice_Init_Sync`; im Worker und headless unter Node nutzbar |
| `js/ngspice-script.js` | Eventbasierte Realtime-Scripting-Runtime (`at`, `every`, `onTrigger`, `onStep`, `set`, `ramp`, `source`, `v`, `i`, `sig`) + automatisches `DC 0 EXTERNAL`-Umschreiben |
| `js/sim-script-ui.js` | Modaler Script-Editor mit Zeilennummern, Syntaxprüfung, Signal-Autovervollständigung, Event-Wizard und Cheatsheet |
| `js/power-analyzer-core.js` | Leistungsanalysator: Messkern, portabel (kein DOM, keine App-Globals) |
| `js/power-analyzer-ui.js` | Leistungsanalysator: Dialog, portabel (nur Core + Datenquellen-Interface) |
| `js/power-analyzer-sim.js` | Leistungsanalysator: Anbindung an Simulation/Probes (TurmericLab-Glue) |
| `js/power-analyzer-worker.js` | Leistungsanalysator: Web Worker für große Datensätze (nicht per `<script>` geladen) |
| `server/server.py` | **Optionales** lokales Backend (Dev-Server + API, siehe unten), nicht Teil der ausgelieferten App; `server/start-server.ps1` startet es unter Windows |
| `css/styles.css` | Styling (`css/power-analyzer.css` für den Analysator) |

Globaler Zustand statt Module/Klassen: `S` (Schaltplandaten), `CD`
(Bauteildefinitionen), `view`/`undoStack`/UI-States in `app.js`. Kapselung ist
rein konventionell — beim Ändern eines Namens in einer Datei prüfen, ob er in
einer anderen Datei als globaler Bezeichner erwartet wird.

## Lokal starten / testen

Kein Build nötig, aber **nicht per `file://` öffnen** — relative `<script
src>`-Pfade und manche Fetches funktionieren dann nicht zuverlässig. Stattdessen
den Dev-Server nutzen (cache-frei, `server/server.py`):

```bash
python server/server.py 8765
```

Unter Windows alternativ `.\server\start-server.ps1` (optional `-Port`, `-NoBrowser`).

### Optionales Backend (`server/server.py`)

**Das Backend ist rein optional.** Die primäre Nutzung bleibt die rein statisch
auf GitHub Pages gehostete Instanz. Das Frontend darf daher **niemals** von
`/api/...` abhängen: Features, die das Backend brauchen, erkennen es zur Laufzeit
über `api/status` und werden ohne Backend schlicht nicht angezeigt. Keine
notwendige Funktion darf nur mit Backend laufen.

Zweck: einheitlicher Dev-/Test-Server für Entwickler und Funktionen, die
Schreibzugriff aufs Repo brauchen. Aktuell: Speichern des geöffneten Schematics
in die globale Bibliothek (`library/`, Button `TO GLOBAL` im Schematic-Library-
Dialog). Details in DOKUMENTATION.md Kapitel 9a.

oder über die Preview-Tooling-Konfiguration `.claude/launch.json` (Eintrag
`"schematic"`, Port 8765). Automatisierte Headless-Tests gibt es für die
Simulations-Engine (`node poc/ngspice-engine-test.mjs`) und den Analysator-Kern
(`node poc/pa-core-test.js`, siehe DOKUMENTATION.md Kapitel 10/11b), sonst erfolgt die Verifikation
erfolgt manuell im Browser (Platzieren, Selektieren, Ziehen, Undo/Redo,
Export/Import-Roundtrip, `NETLIST`-Button für die generierte Netzliste
prüfen).

## Kernkonventionen im Datenmodell

- **Raster:** alle Koordinaten sind Vielfache von `GRID = 20` (`snap()`).
  Konnektivität wird über exakte Koordinatengleichheit erkannt — krumme
  Werte brechen das.
- **Bauteil-Anker:** elektrische Bauteile in `CD` sind an ihrem **Zentrum**
  verankert (`x,y` = Mitte, Symbol relativ dazu gezeichnet, `hitW`/`hitH`
  zentriert). Die reinen UI-Elemente `blanket`/`image`/`note`/`block` sind bewusst an
  der **oberen linken Ecke** verankert (`x,y` = Ecke + explizites `w`/`h`) —
  vereinfacht die Resize-Mathematik. Siehe DOKUMENTATION.md Kapitel 7 für die
  Details und warum `compBBox()` beide Fälle kennen muss.
- **Neuer Bauteiltyp = ein `CD[type]`-Eintrag** (`lbl`, `val`/Default, `hitW`/`hitH`
  oder `w`/`h`, `props`, `pins`, `draw(g,v)`). Rein visuelle Elemente ohne
  Netzlistenrelevanz bekommen `pins:[]` und **keinen** `if(c.type==='...')`-Zweig
  in `netlist.js` — reicht, um sie aus der Simulation komplett herauszuhalten.
- **Properties-Panel ist generisch** über `def.props`: `type:'enum'` (Radios),
  `type:'bool'` (Checkbox), `type:'textarea'` (mehrzeilig), sonst
  Freitext-`<input>`. Alles läuft ohne Apply-Button live über
  `input`/`change`-Listener direkt auf `comp[key]`. Ein neues Property braucht
  in der Regel **keinen** Code in `renderProps()`, nur einen Eintrag in
  `CD[type].props`.
- **Undo/Redo, Speichern (`localStorage`), SVG-Export/Import** sind vollständig
  generisch über `S.components`/`S.wires`/`S.junctions` — ein neuer
  Komponententyp braucht dafür keine Anpassung, solange er sich sauber
  JSON-serialisieren lässt (keine Funktionen/DOM-Referenzen in `comp`-Feldern).

## Beim Ändern von app.js/components.js beachten

- `S.drag` ist eine State-Machine für **alle** Drag-Interaktionen (Komponente
  verschieben, Wire-Segment ziehen, Resize, Crop, Gruppen-Drag) — dispatcht in
  `onDragMove`/`onDragEnd` über `S.drag.target.type`. Ein neuer Drag-Typ ist
  ein neuer `if(S.drag.target.type==='...')`-Zweig dort, nicht ein eigener
  Mechanismus.
- Handles/Hooks (Resize, Crop, Pins) werden nur gerendert, wenn die Komponente
  selektiert ist, und **nach** `def.draw()` an die fertige `<g>` angehängt
  (siehe `renderComps()`), nie in `draw()` selbst — `draw()` kennt den
  Selektionszustand nicht.
- Bekannter Stolperstein: `e.preventDefault()` auf einem `keydown`-Handler für
  Ctrl+V unterdrückt in Chromium/Firefox das native `paste`-Event komplett.
  Clipboard-Verhalten (intern vs. OS-Bild) gehört daher in den
  `paste`-Event-Handler, nicht in `keydown`.
- Der globale `keydown`-Handler muss `INPUT` **und** `TEXTAREA` im
  Fokus-Guard ausschließen, sonst frisst `Backspace`/`Delete` beim Tippen in
  einem Properties-Feld versehentlich die selektierte Komponente.

## Sonstiges

- Lizenz: Apache 2.0.
- Deploy läuft über `.github/workflows/deploy-pages.yml` (GitHub Pages) — wird
  nicht durch lokale Änderungen ausgelöst, sondern erst nach Push auf `main`.
- `POC-ECHTZEIT-NGSPICE.md` und `.github/workflows/build-ngspice-wasm.yml`
  dokumentieren den Build des selbstgebauten ngspice-Shared-API-WASM-Moduls
  (inzwischen als Produktiv-Engine unter `js/wasm/` integriert; aktive
  Echtzeit-Eingriffe via `GetVSRCData` sind als nächster Ausbauschritt
  vorbereitet).
- `lib/`: Beispiel-/Default-Dateien für das Custom-Component-Feature. Kein
  Laufzeit-Build-Bestandteil, wird nur per `fetch()` vom Dev-Server geladen
  (daher `file://` auch hier ungeeignet). `lib/default_components.json` wird
  beim Start automatisch in die persistente Bauteilbibliothek eingelesen
  (`seedLibraryFromDefaults()` in js/app.js, nur fehlende Keys werden
  ergänzt); `lib/example_subckt.lib` ist ein Rohtext-SPICE-Subcircuit zum
  Testen des "Load file…"-Modell-Imports im Component-Editor. Siehe
  DOKUMENTATION.md Kapitel 8 für die Bibliothek-vs-Inline-Architektur.
