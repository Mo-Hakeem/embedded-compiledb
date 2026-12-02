import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  CompileDbConfig, findCmakeDb, findProjectFiles, parseEwp,
  parsePlatformIO, parseUvprojx, sanitize, writeDb,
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
  const chosen = written.find((w) => w.config.name === prev) ?? written[0];
  // make root compile_commands.json reflect active config
  const rootDb = path.join(root, 'compile_commands.json');
  fs.copyFileSync(chosen.file, rootDb);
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
  );
  updateStatus();
}

export function deactivate() {}
