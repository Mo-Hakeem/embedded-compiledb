import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  CompileDbConfig, findCmakeDb, findProjectFiles, parseCproject,
  parseEwp, parseMakefile, parsePlatformIO, parseUvprojx, sanitize, writeDb,
} from './projects';

let statusBar: vscode.StatusBarItem;
const STATE_KEY = 'compiledb.activeConfig';

function wsRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function compilerAndExtra(): [string, string[]] {
  const cfg = vscode.workspace.getConfiguration('compiledb');
  return [
    cfg.get<string>('compiler', 'arm-none-eabi-gcc'),
    cfg.get<string[]>('extraFlags', []),
  ];
}

async function generate(): Promise<void> {
  const root = wsRoot();
  if (!root) { vscode.window.showWarningMessage('CompileDB: no workspace folder'); return; }
  const [compiler, extra] = compilerAndExtra();
  const found = findProjectFiles(root);
  const configs: CompileDbConfig[] = [];

  for (const f of found.uvprojx) {
    const xml = fs.readFileSync(f, 'utf8');
    const dir = path.dirname(f);
    configs.push(...parseUvprojx(xml, dir, compiler, extra)
      .map((c) => ({ ...c, source: f })));
  }
  for (const f of found.ewp) {
    const xml = fs.readFileSync(f, 'utf8');
    configs.push(...parseEwp(xml, path.dirname(f), compiler, extra)
      .map((c) => ({ ...c, source: f })));
  }
  for (const p of found.pio) {
    configs.push(...parsePlatformIO(path.dirname(p), compiler, extra));
  }
  for (const f of found.cproject) {
    const xml = fs.readFileSync(f, 'utf8');
    const dir = path.dirname(f);
    // .cproject lives at project root; workspace root is best-effort parent
    configs.push(...parseCproject(xml, dir, root, compiler, extra)
      .map((c) => ({ ...c, source: f })));
  }
  for (const mk of found.makefiles) {
    try {
      configs.push(...parseMakefile(mk, path.dirname(mk), compiler, extra));
    } catch { /* unparsable makefile */ }
  }
  for (const db of findCmakeDb(root)) {
    if (fs.existsSync(db)) {
      configs.push({
        name: path.basename(path.dirname(db)) === '.' ? 'cmake' : path.basename(path.dirname(db)),
        source: db, kind: 'cmake',
        entries: JSON.parse(fs.readFileSync(db, 'utf8')),
      });
    }
  }

  const usable = configs.filter((c) => c.entries.length > 0);
  if (!usable.length) {
    const hints = configs.length
      ? 'project files found but no compilable entries (PlatformIO envs not built yet? run `pio run -t compiledb`)'
      : 'no .uvprojx/.ewp/platformio.ini/CMake build DB found';
    vscode.window.showInformationMessage(`CompileDB: ${hints}`);
    return;
  }

  // write per-config files + pick active
  const written: { config: CompileDbConfig; file: string }[] = [];
  for (const c of usable) {
    const suffix = usable.length > 1 ? '.' + sanitize(c.name) : '';
    written.push({ config: c, file: writeDb(root, c.entries, suffix) });
  }
  const prev = contextGlobalState.get<string>(STATE_KEY);
  // default: richest config (most entries) when nothing remembered
  const chosen = written.find((w) => w.config.name === prev)
    ?? written.reduce((a, b) => (b.config.entries.length > a.config.entries.length ? b : a));
  // make root compile_commands.json reflect active config
  const rootDb = path.join(root, 'compile_commands.json');
  fs.copyFileSync(chosen.file, rootDb);
  // manifest for the projects panel
  fs.writeFileSync(path.join(root, 'compiledb.manifest.json'), JSON.stringify({
    active: chosen.config.name,
    configs: written.map((w) => ({
      name: w.config.name, kind: w.config.kind, source: w.config.source,
      file: path.basename(w.file), entries: w.config.entries.length,
    })),
  }, null, 2) + '\n', 'utf8');
  await contextGlobalState.update(STATE_KEY, chosen.config.name);
  updateStatus(chosen.config.name);
  vscode.window.showInformationMessage(
    `CompileDB: wrote ${usable.length} config(s); active = ${chosen.config.name} (${chosen.config.entries.length} entries) → ${rootDb}`);
}

let contextGlobalState: vscode.Memento;

async function switchConfig(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const [compiler, extra] = compilerAndExtra();
  void compiler; void extra;
  // discover generated per-config files
  const files = fs.readdirSync(root).filter((f) => /^compile_commands\..+\.json$/.test(f));
  if (!files.length) {
    vscode.window.showInformationMessage('CompileDB: no per-config DBs — run Generate first');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    files.map((f) => ({ label: f, config: f })), { placeHolder: 'Active compile DB for clangd' });
  if (!pick) return;
  fs.copyFileSync(path.join(root, pick.config), path.join(root, 'compile_commands.json'));
  const name = pick.config.replace(/^compile_commands\./, '').replace(/\.json$/, '');
  await contextGlobalState.update(STATE_KEY, name);
  updateStatus(name);
  vscode.window.showInformationMessage(`CompileDB: active config → ${name}`);
}

function updateStatus(name?: string) {
  const active = name ?? contextGlobalState.get<string>(STATE_KEY);
  statusBar.text = `$(symbol-misc) CompileDB${active ? ': ' + active : ''}`;
  statusBar.tooltip = 'Click to switch active compile configuration';
  statusBar.show();
}

const EMBEDDED_CLANG_TIDY = `# Embedded-aware clang-tidy ruleset (embedded-compiledb)
# High-signal subset: correctness + embedded pitfalls. Tune per project.
Checks: >
  bugprone-*,
  clang-analyzer-*,
  misc-*,
  performance-*,
  portability-*,
  -misc-include-cleaner,
  -readability-identifier-length,
  -cppcoreguidelines-avoid-magic-numbers
WarningsAsErrors: ''
HeaderFilterRegex: '.*'
FormatStyle: none
`;

async function installLint(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const target = path.join(root, '.clang-tidy');
  if (fs.existsSync(target)) {
    const overwrite = await vscode.window.showWarningMessage(
      'CompileDB: .clang-tidy already exists — overwrite?', { modal: true }, 'Overwrite');
    if (overwrite !== 'Overwrite') return;
  }
  fs.writeFileSync(target, EMBEDDED_CLANG_TIDY, 'utf8');
  vscode.window.showInformationMessage(
    'CompileDB: wrote .clang-tidy — clangd picks it up on reload. ' +
    'For ISR/RTOS rules see the extension README (custom checks planned).');
}

async function ensureCMake(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const hasLists = (() => {
    const walk = (dir: string, d: number): boolean => {
      if (d > 3) return false;
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
      for (const e of ents) {
        if (e.name === 'CMakeLists.txt') return true;
        if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'build') {
          if (walk(path.join(dir, e.name), d + 1)) return true;
        }
      }
      return false;
    };
    return walk(root, 0);
  })();
  if (!hasLists) {
    vscode.window.showInformationMessage('CompileDB: no CMakeLists.txt found');
    return;
  }
  const buildDir = path.join(root, 'build');
  const db = path.join(buildDir, 'compile_commands.json');
  if (fs.existsSync(db)) {
    vscode.window.showInformationMessage('CompileDB: compile_commands.json already exists in build/');
    return;
  }
  const go = await vscode.window.showInformationMessage(
    'CompileDB: configure CMake with CMAKE_EXPORT_COMPILE_COMMANDS=ON?', 'Configure');
  if (go !== 'Configure') return;
  const cp = await import('child_process');
  const res = cp.spawnSync('cmake', ['-B', 'build', '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON'],
    { cwd: root, encoding: 'utf8', timeout: 300000 });
  if (res.status !== 0) {
    vscode.window.showErrorMessage(`CompileDB: cmake failed — ${(res.stderr || res.stdout || '').slice(0, 300)}`);
    return;
  }
  vscode.window.showInformationMessage('CompileDB: configured — run Generate to adopt the DB');
  await generate();
}

async function writeCompileFlags(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const dbPath = path.join(root, 'compile_commands.json');
  if (!fs.existsSync(dbPath)) {
    vscode.window.showWarningMessage('CompileDB: no compile_commands.json — run Generate first');
    return;
  }
  const entries = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as
    { arguments?: string[] }[];
  // union of -D/-I/--target flags (clangd applies them to every file)
  const flags = new Set<string>();
  for (const e of entries) {
    for (const a of e.arguments ?? []) {
      if (/^(-D|-I|--target=|-std=|-mcpu=|-mthumb|-mfloat)/.test(a)) flags.add(a);
    }
  }
  const out = path.join(root, 'compile_flags.txt');
  fs.writeFileSync(out, [...flags].join('\n') + '\n', 'utf8');
  vscode.window.showInformationMessage(
    `CompileDB: wrote ${flags.size} flags → compile_flags.txt (clangd picks it up on reload)`);
}

interface ManifestConfig {
  name: string; kind: string; source: string; file: string; entries: number;
}
interface Manifest { active: string; configs: ManifestConfig[] }

function panelHtml(manifest: Manifest | null, root: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const rows = manifest?.configs.map((c) => {
    const active = c.name === manifest.active;
    return `<tr class="${active ? 'active' : ''}" data-name="${esc(c.name)}">
      <td>${active ? '● ' : ''}<b>${esc(c.name)}</b></td>
      <td><span class="kind">${esc(c.kind)}</span></td>
      <td class="mono dim">${esc(c.source.replace(root, '.'))}</td>
      <td class="num">${c.entries}</td>
      <td class="dim">${esc(c.file)}</td></tr>`;
  }).join('') ?? `<tr><td colspan="5" class="dim">No manifest — run "CompileDB: Generate" first</td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:12px;background:var(--vscode-editor-background)}
  h1{font-size:15px}.dim{opacity:.55;font-size:11px}.mono{font-family:monospace;font-size:10px}
  table{border-collapse:collapse;width:100%;font-size:12px;margin-top:8px}
  td,th{border:1px solid var(--vscode-panel-border);padding:5px 9px;text-align:left}
  th{background:var(--vscode-sideBar-background)}
  tr{cursor:pointer}tr:hover{background:var(--vscode-list-hoverBackground)}
  tr.active{background:var(--vscode-list-inactiveSelectionBackground)}
  .kind{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);border-radius:8px;padding:1px 8px;font-size:10px}
  .num{text-align:right}.hint{font-size:11px;opacity:.6;margin-top:10px}
  </style></head><body>
  <h1>CompileDB — Projects <span class="dim">${manifest ? 'active: ' + esc(manifest.active) : ''}</span></h1>
  <div class="hint">Click a row to make it the active compile_commands.json for clangd.</div>
  <table><tr><th>Config</th><th>Kind</th><th>Source</th><th>Entries</th><th>DB file</th></tr>${rows}</table>
  <script>
  const vscode = acquireVsCodeApi();
  document.querySelectorAll('tr[data-name]').forEach(function(r){
    r.addEventListener('click',function(){ vscode.postMessage({type:'select',name:r.getAttribute('data-name')}); });
  });
  </script></body></html>`;
}

async function showPanel(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const mPath = path.join(root, 'compiledb.manifest.json');
  let manifest: Manifest | null = null;
  if (fs.existsSync(mPath)) {
    try { manifest = JSON.parse(fs.readFileSync(mPath, 'utf8')); } catch { manifest = null; }
  }
  const panel = vscode.window.createWebviewPanel(
    'compiledb.panel', 'CompileDB Projects', vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true });
  panel.webview.html = panelHtml(manifest, root);
  panel.webview.onDidReceiveMessage(async (msg: { type: string; name?: string }) => {
    if (msg.type !== 'select' || !msg.name || !manifest) return;
    const cfg = manifest.configs.find((c) => c.name === msg.name);
    if (!cfg) return;
    const src = path.join(root, cfg.file);
    if (!fs.existsSync(src)) {
      vscode.window.showWarningMessage(`CompileDB: ${cfg.file} missing — re-run Generate`);
      return;
    }
    fs.copyFileSync(src, path.join(root, 'compile_commands.json'));
    manifest.active = cfg.name;
    fs.writeFileSync(mPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await contextGlobalState.update(STATE_KEY, cfg.name);
    updateStatus(cfg.name);
    panel.webview.html = panelHtml(manifest, root);
    vscode.window.showInformationMessage(`CompileDB: active → ${cfg.name}`);
  });
}

export function activate(context: vscode.ExtensionContext) {
  contextGlobalState = context.globalState;
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'compiledb.switchConfig';
  context.subscriptions.push(statusBar);
  context.subscriptions.push(
    vscode.commands.registerCommand('compiledb.generate', generate),
    vscode.commands.registerCommand('compiledb.switchConfig', switchConfig),
    vscode.commands.registerCommand('compiledb.refreshStatus', () => updateStatus()),
    vscode.commands.registerCommand('compiledb.installLint', installLint),
    vscode.commands.registerCommand('compiledb.ensureCMake', ensureCMake),
    vscode.commands.registerCommand('compiledb.writeCompileFlags', writeCompileFlags),
    vscode.commands.registerCommand('compiledb.showPanel', showPanel),
  );
  updateStatus();
}

export function deactivate() {}
