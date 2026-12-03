import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  CompileDbConfig, extractMakefileTargets, findCmakeDb, findProjectFiles, parseCproject,
  parseEwp, parseMakefile, parsePlatformIO, parseUvprojx, sanitize, traceMakefile, writeDb,
} from './projects';

let outLog: vscode.OutputChannel;
function log(msg: string): void {
  const ts = new Date().toISOString().slice(11, 23);
  outLog?.appendLine(`[${ts}] ${msg}`);
}

interface CustomPreset {
  name: string;
  type?: 'makefile' | 'custom';
  workingDirectory?: string;
  command?: string;
  args?: string[];
}

function getPresets(root: string): CustomPreset[] {
  const cfg = vscode.workspace.getConfiguration('compiledb');
  const a = cfg.get<CustomPreset[]>('configurations', []);
  if (a.length) return a;
  return vscode.workspace.getConfiguration('embeddedCompiledb').get<CustomPreset[]>('configurations', []);
}

function resolveWsPath(p: string | undefined, root: string): string {
  const raw = (p || '${workspaceFolder}').replace(/\$\{workspaceFolder\}/g, root);
  return path.isAbsolute(raw) ? raw : path.join(root, raw);
}

async function addPresetTemplate(
  root: string,
  initialArgs: string[] = ['all', 'TARGET=my_target', 'BUILD=debug'],
  presetName = 'Target - Debug',
  workingDirectory = '${workspaceFolder}'
): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('compiledb');
  const existing = cfg.get<CustomPreset[]>('configurations', []);
  const next: CustomPreset[] = [
    ...existing,
    {
      name: presetName,
      type: 'makefile',
      workingDirectory,
      command: 'make',
      args: initialArgs,
    },
  ];
  await cfg.update('configurations', next, vscode.ConfigurationTarget.Workspace);
  const settingsUri = vscode.Uri.file(path.join(root, '.vscode', 'settings.json'));
  if (fs.existsSync(settingsUri.fsPath)) {
    const doc = await vscode.workspace.openTextDocument(settingsUri);
    await vscode.window.showTextDocument(doc);
  }
}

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

let contextGlobalState: vscode.Memento;
let extContext: vscode.ExtensionContext;

// Per-workspace storage for per-config DBs + manifest — keeps the
// workspace Explorer clean; only root compile_commands.json is visible.
function storeDir(root: string): string {
  let h = 0;
  for (const ch of root) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const dir = path.join(extContext.globalStorageUri.fsPath, 'compiledb', 'ws' + h.toString(16));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readManifest(dir: string): Manifest | null {
  const p = path.join(dir, 'compiledb.manifest.json');
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

// remove DBs/manifests written by older versions at the workspace root
function cleanLegacyRoot(root: string): void {
  for (const f of fs.readdirSync(root)) {
    if (/^compile_commands\..+\.json$/.test(f) || f === 'compiledb.manifest.json') {
      try { fs.unlinkSync(path.join(root, f)); } catch { /* ignore */ }
    }
  }
}

async function registerSingleConfig(root: string, c: CompileDbConfig): Promise<void> {
  const store = storeDir(root);
  const existing = readManifest(store);
  const others = (existing?.configs ?? []).filter((x) => x.name !== c.name);
  const suffix = '.' + sanitize(c.name);
  const writtenFile = writeDb(store, c.entries, suffix);
  const rootDb = path.join(root, 'compile_commands.json');
  fs.copyFileSync(writtenFile, rootDb);
  const manifest: Manifest = {
    active: c.name,
    configs: [
      ...others,
      { name: c.name, kind: c.kind, source: c.source, file: path.basename(writtenFile), entries: c.entries.length },
    ],
  };
  fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await contextGlobalState.update(STATE_KEY, c.name);
  updateStatus(c.name);
  vscode.window.showInformationMessage(`CompileDB: ${c.name} (${c.entries.length} entries) → ${rootDb}`);
}

function makeLabel(mkPath: string, root: string): string {
  const rel = path.relative(root, path.dirname(mkPath)).replace(/\\/g, '/');
  return (!rel || rel === '.') ? 'make' : `make:${rel}`;
}

function defaultMakeArgs(): string[] {
  const a = vscode.workspace.getConfiguration('compiledb').get<string[]>('makeArgs', []);
  if (a.length) return a;
  return vscode.workspace.getConfiguration('embeddedCompiledb').get<string[]>('makeArgs', []);
}

function resolveMakefileConfig(
  mk: string,
  root: string,
  compiler: string,
  extra: string[],
  allowAutoTrace = true
): { configs: CompileDbConfig[]; error?: string } {
  const mkDir = path.dirname(mk);
  const label = makeLabel(mk, root);
  try {
    const staticCfgs = parseMakefile(mk, mkDir, compiler, extra);
    if (staticCfgs.some((c) => c.entries.length > 0)) {
      log(`Makefile static parse OK: ${mk} -> ${staticCfgs[0].entries.length} entries`);
      return { configs: staticCfgs.map((c) => ({ ...c, name: label })) };
    }
    log(`Makefile static parse found 0 entries: ${mk}`);
  } catch (e) {
    log(`Makefile static parse error (${mk}): ${String(e)}`);
  }
  if (!allowAutoTrace) return { configs: [] };

  const defArgs = defaultMakeArgs();
  const candidates: string[][] = defArgs.length ? [defArgs, []] : [[]];
  for (const t of extractMakefileTargets(mk)) {
    if (!defArgs.length || defArgs[0] !== t) candidates.push([t]);
  }
  let lastError: string | undefined;

  for (const args of candidates) {
    const traced = traceMakefile(mkDir, 'make', args, extra);
    log(`traceMakefile cwd="${mkDir}" cmd="${traced.cmdLine}" exit=${traced.exitCode} stdoutLines=${traced.stdoutLines} entries=${traced.entries.length}${traced.error ? ' err=' + traced.error.slice(0, 160) : ''}`);
    if (traced.entries.length) {
      return { configs: [{ name: label, source: mk, kind: 'make', entries: traced.entries }] };
    }
    if (traced.error && !lastError) lastError = traced.error;
  }
  return { configs: [], error: lastError };
}

let isGenerating = false;

function stopSpinner(): void {
  isGenerating = false;
  updateStatus();
}

async function generate(clickedUri?: vscode.Uri): Promise<void> {
  if (isGenerating) {
    vscode.window.showInformationMessage('CompileDB: generation already in progress...');
    return;
  }
  const root = wsRoot();
  if (!root) { vscode.window.showWarningMessage('CompileDB: no workspace folder'); return; }
  isGenerating = true;
  statusBar.text = '$(sync~spin) CompileDB: generating...';
  try {
    await runGenerate(root, clickedUri, false);
  } catch (err) {
    stopSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    log(`Unhandled error in generate(): ${msg}`);
    const act = await vscode.window.showErrorMessage(`CompileDB: generation failed — ${msg}`, 'Show Output');
    if (act === 'Show Output') outLog.show(true);
  } finally {
    stopSpinner();
  }
}

async function generateAll(): Promise<void> {
  if (isGenerating) {
    vscode.window.showInformationMessage('CompileDB: generation already in progress...');
    return;
  }
  const root = wsRoot();
  if (!root) { vscode.window.showWarningMessage('CompileDB: no workspace folder'); return; }
  isGenerating = true;
  statusBar.text = '$(sync~spin) CompileDB: generating all...';
  try {
    await runGenerate(root, undefined, true);
  } catch (err) {
    stopSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    log(`Unhandled error in generateAll(): ${msg}`);
    const act = await vscode.window.showErrorMessage(`CompileDB: generation failed — ${msg}`, 'Show Output');
    if (act === 'Show Output') outLog.show(true);
  } finally {
    stopSpinner();
  }
}

async function runGenerate(root: string, clickedUri: vscode.Uri | undefined, allConfigs: boolean): Promise<void> {
  const [compiler, extra] = compilerAndExtra();
  log(`--- generate() start root="${root}" all=${allConfigs} compiler="${compiler}" clicked="${clickedUri?.fsPath ?? ''}" ---`);

  // If invoked via Explorer right-click on a specific Makefile/.mk, run in that file's directory
  if (clickedUri && fs.existsSync(clickedUri.fsPath) && fs.statSync(clickedUri.fsPath).isFile()) {
    const targetPath = clickedUri.fsPath;
    const base = path.basename(targetPath);
    if (/^makefile$|^makefile\.|\.mk$/i.test(base)) {
      const mkDir = path.dirname(targetPath);
      const res = resolveMakefileConfig(targetPath, root, compiler, extra, true);
      if (res.configs.length) {
        await registerSingleConfig(root, res.configs[0]);
        return;
      }
      stopSpinner();
      const rawArgs = await vscode.window.showInputBox({
        prompt: `Enter make arguments for ${path.relative(root, targetPath)} (e.g. all CONFIG=...)`,
        placeHolder: 'all CONFIG=... TARGET=...',
      });
      if (rawArgs === undefined) return;
      const args = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
      const traced = traceMakefile(mkDir, 'make', args, extra);
      if (traced.entries.length) {
        const label = makeLabel(targetPath, root) + (args.length ? ` (${args.join(' ')})` : '');
        await registerSingleConfig(root, { name: label, source: targetPath, kind: 'make', entries: traced.entries });
        const save = await vscode.window.showInformationMessage(
          `CompileDB: Save "${label}" as preset in settings.json?`, 'Save Preset', 'No'
        );
        if (save === 'Save Preset') {
          const relDir = path.relative(root, mkDir).replace(/\\/g, '/');
          await addPresetTemplate(root, args, label, relDir ? `\${workspaceFolder}/${relDir}` : '${workspaceFolder}');
        }
      } else {
        log(`Right-click trace failed in "${mkDir}": ${traced.error ?? '0 entries'}`);
        const act = await vscode.window.showWarningMessage(
          `CompileDB: make -n -B in ${mkDir} found 0 compile commands${traced.error ? ' — ' + traced.error.slice(0, 200) : ''}`,
          'Show Output'
        );
        if (act === 'Show Output') outLog.show(true);
      }
      return;
    }
  }

  // If primary Generate was clicked (not Generate All) and an active config exists, regenerate ONLY that active config
  if (!allConfigs && !clickedUri) {
    const store = storeDir(root);
    const manifest = readManifest(store);
    const activeCfg = manifest?.configs.find((c) => c.name === manifest.active);
    if (activeCfg) {
      const preset = getPresets(root).find((p) => p.name === activeCfg.name);
      if (preset) {
        const cwd = resolveWsPath(preset.workingDirectory, root);
        const traced = traceMakefile(cwd, preset.command || 'make', Array.isArray(preset.args) ? preset.args : [], extra);
        if (traced.entries.length) {
          await registerSingleConfig(root, { name: preset.name, source: path.join(cwd, 'Makefile'), kind: 'make', entries: traced.entries });
          return;
        }
        stopSpinner();
        const act = await vscode.window.showWarningMessage(
          `CompileDB: preset "${preset.name}" produced 0 entries${traced.error ? ' — ' + traced.error.slice(0, 160) : ''}`,
          'Show Output'
        );
        if (act === 'Show Output') outLog.show(true);
        return;
      }
      if (activeCfg.kind === 'make' && fs.existsSync(activeCfg.source)) {
        const res = resolveMakefileConfig(activeCfg.source, root, compiler, extra, true);
        if (res.configs.length) {
          await registerSingleConfig(root, { ...res.configs[0], name: activeCfg.name });
          return;
        }
        stopSpinner();
        const rawArgs = await vscode.window.showInputBox({
          prompt: `No commands found for "${activeCfg.name}". Enter make arguments (e.g. all CONFIG=...)`,
          placeHolder: 'all CONFIG=... TARGET=...',
        });
        if (rawArgs === undefined) return;
        const args = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
        const traced = traceMakefile(path.dirname(activeCfg.source), 'make', args, extra);
        if (traced.entries.length) {
          await registerSingleConfig(root, { name: activeCfg.name, source: activeCfg.source, kind: 'make', entries: traced.entries });
        } else {
          const act = await vscode.window.showWarningMessage(
            `CompileDB: 0 entries found for "${activeCfg.name}"${traced.error ? ' — ' + traced.error.slice(0, 160) : ''}`,
            'Show Output'
          );
          if (act === 'Show Output') outLog.show(true);
        }
        return;
      }
    }
  }

  const found = findProjectFiles(root);
  log(`Discovered: uvprojx=${found.uvprojx.length} ewp=${found.ewp.length} pio=${found.pio.length} cproject=${found.cproject.length} makefiles=${found.makefiles.length}`);
  if (found.makefiles.length) log(`Makefiles: ${found.makefiles.join(', ')}`);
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
  const presets = getPresets(root);
  const presetErrors: string[] = [];
  const presetDirs = new Set<string>();
  for (const p of presets) {
    if (!p?.name) continue;
    const cwd = resolveWsPath(p.workingDirectory, root);
    presetDirs.add(path.resolve(cwd));
    const cmd = p.command || 'make';
    const args = Array.isArray(p.args) ? p.args : [];
    const traced = traceMakefile(cwd, cmd, args, extra);
    if (traced.entries.length) {
      configs.push({ name: p.name, source: path.join(cwd, 'Makefile'), kind: 'make', entries: traced.entries });
    } else if (traced.error) {
      presetErrors.push(`${p.name}: ${traced.error.slice(0, 120)}`);
    }
  }

  for (const mk of found.makefiles) {
    const mkDir = path.dirname(mk);
    const res = resolveMakefileConfig(mk, root, compiler, extra, !presetDirs.has(path.resolve(mkDir)));
    configs.push(...res.configs);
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
    stopSpinner();
    if (found.makefiles.length > 0) {
      const detail = presetErrors.length ? ` (${presetErrors[0]})` : '';
      const pick = await vscode.window.showInformationMessage(
        `CompileDB: Found Makefile(s) but could not extract compile commands${detail}. Run 'make -n -B' with custom args or add a preset in settings.json?`,
        'Run make with args...',
        'Add Preset to settings.json',
        'Show Output'
      );
      if (pick === 'Show Output') {
        outLog.show(true);
      } else if (pick === 'Add Preset to settings.json') {
        await addPresetTemplate(root);
      } else if (pick === 'Run make with args...') {
        const rawArgs = await vscode.window.showInputBox({
          prompt: 'Enter make arguments (e.g. all TARGET=mcu_a BUILD=debug)',
          placeHolder: 'all TARGET=... BUILD=debug',
        });
        if (rawArgs !== undefined) {
          const args = rawArgs.trim() ? rawArgs.trim().split(/\s+/) : [];
          const mkDir = path.dirname(found.makefiles[0]);
          const traced = traceMakefile(mkDir, 'make', args, extra);
          if (traced.entries.length) {
            const name = makeLabel(found.makefiles[0], root) + (args.length ? ` (${args.join(' ')})` : '');
            await registerSingleConfig(root, { name, source: found.makefiles[0], kind: 'make', entries: traced.entries });
            const save = await vscode.window.showInformationMessage(
              `CompileDB: Traced ${traced.entries.length} entries. Save as preset in settings.json?`,
              'Save Preset', 'No'
            );
            if (save === 'Save Preset') {
              const relDir = path.relative(root, mkDir).replace(/\\/g, '/');
              await addPresetTemplate(root, args, name, relDir ? `\${workspaceFolder}/${relDir}` : '${workspaceFolder}');
            }
          } else {
            vscode.window.showWarningMessage(`CompileDB: make -n -B found 0 compile commands${traced.error ? ' — ' + traced.error.slice(0, 200) : ''}`);
          }
        }
      }
      return;
    }
    const hints = configs.length
      ? 'project files found but no compilable entries (PlatformIO envs not built yet? run `pio run -t compiledb`)'
      : 'no .uvprojx/.ewp/platformio.ini/Makefile/CMake build DB found';
    vscode.window.showInformationMessage(`CompileDB: ${hints}`);
    return;
  }

  // write per-config files into extension storage + pick active
  const store = storeDir(root);
  cleanLegacyRoot(root);
  const written: { config: CompileDbConfig; file: string }[] = [];
  for (const c of usable) {
    const suffix = usable.length > 1 ? '.' + sanitize(c.name) : '';
    written.push({ config: c, file: writeDb(store, c.entries, suffix) });
  }
  const prev = contextGlobalState.get<string>(STATE_KEY);
  // default: richest config (most entries) when nothing remembered
  const chosen = written.find((w) => w.config.name === prev)
    ?? written.reduce((a, b) => (b.config.entries.length > a.config.entries.length ? b : a));
  // root compile_commands.json is the only file clangd needs
  const rootDb = path.join(root, 'compile_commands.json');
  fs.copyFileSync(chosen.file, rootDb);
  // manifest for the projects panel / switcher
  const manifest: Manifest = {
    active: chosen.config.name,
    configs: written.map((w) => ({
      name: w.config.name, kind: w.config.kind, source: w.config.source,
      file: path.basename(w.file), entries: w.config.entries.length,
    })),
  };
  fs.writeFileSync(path.join(store, 'compiledb.manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await contextGlobalState.update(STATE_KEY, chosen.config.name);
  updateStatus(chosen.config.name);
  vscode.window.showInformationMessage(
    `CompileDB: wrote ${usable.length} config(s); active = ${chosen.config.name} (${chosen.config.entries.length} entries) → ${rootDb}`);
}

async function rescanWorkspace(silent = false): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const store = storeDir(root);
  const existing = readManifest(store);
  const found = findProjectFiles(root);
  const cmakeDbs = findCmakeDb(root);
  const presets = getPresets(root);
  log(`rescanWorkspace: uvprojx=${found.uvprojx.length} ewp=${found.ewp.length} pio=${found.pio.length} cproject=${found.cproject.length} makefiles=${found.makefiles.length} cmake=${cmakeDbs.length} presets=${presets.length}`);

  const kept = (existing?.configs ?? []).filter((c) => fs.existsSync(c.source));
  const bySource = new Set(kept.map((c) => path.resolve(c.source)));
  const discovered: ManifestConfig[] = [...kept];

  for (const p of presets) {
    if (!p?.name || discovered.some((c) => c.name === p.name)) continue;
    const src = path.join(resolveWsPath(p.workingDirectory, root), 'Makefile');
    discovered.push({ name: p.name, kind: 'make', source: src, file: '', entries: 0 });
  }
  for (const mk of found.makefiles) {
    if (!bySource.has(path.resolve(mk))) {
      discovered.push({ name: makeLabel(mk, root), kind: 'make', source: mk, file: '', entries: 0 });
    }
  }
  if (discovered.length || existing) {
    const active = discovered.some((c) => c.name === existing?.active)
      ? existing!.active
      : (discovered[0]?.name ?? '');
    fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify({ active, configs: discovered }, null, 2) + '\n', 'utf8');
    if (active) await contextGlobalState.update(STATE_KEY, active);
    updateStatus(active || undefined);
  }
  if (!silent) {
    vscode.window.showInformationMessage(`CompileDB: found ${found.makefiles.length} Makefile(s), ${found.uvprojx.length + found.ewp.length + found.pio.length + found.cproject.length} IDE project(s)`);
  }
}

async function switchConfig(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const store = storeDir(root);
  const manifest = readManifest(store);
  const items: Array<vscode.QuickPickItem & { config?: ManifestConfig; action?: 'rescan' | 'genAll' }> = [
    ...(manifest?.configs ?? []).map((c) => ({
      label: `${c.name === manifest?.active ? '$(check) ' : ''}${c.name}`,
      description: `${c.kind} · ${c.entries ? c.entries + ' entries' : 'not generated yet'}`,
      config: c,
    })),
    { label: '$(refresh) Rescan Workspace Projects', description: 'Refresh discovered Makefiles & IDE projects', action: 'rescan' },
    { label: '$(layers) Generate for All Configurations', description: 'Run generation across all discovered configs', action: 'genAll' },
  ];
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Active compile DB for clangd' });
  if (!pick) return;
  if (pick.action === 'rescan') { await rescanWorkspace(false); return; }
  if (pick.action === 'genAll') { await generateAll(); return; }
  if (!pick.config || !manifest) return;
  const src = pick.config.file ? path.join(store, pick.config.file) : '';
  if (!src || !fs.existsSync(src)) {
    manifest.active = pick.config.name;
    fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await contextGlobalState.update(STATE_KEY, pick.config.name);
    updateStatus(pick.config.name);
    await generate();
    return;
  }
  fs.copyFileSync(src, path.join(root, 'compile_commands.json'));
  manifest.active = pick.config.name;
  fs.writeFileSync(path.join(store, 'compiledb.manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await contextGlobalState.update(STATE_KEY, pick.config.name);
  updateStatus(pick.config.name);
  vscode.window.showInformationMessage(`CompileDB: active config → ${pick.config.name}`);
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
  const store = storeDir(root);
  const manifest = readManifest(store);
  const panel = vscode.window.createWebviewPanel(
    'compiledb.panel', 'CompileDB Projects', vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true });
  panel.webview.html = panelHtml(manifest, root);
  panel.webview.onDidReceiveMessage(async (msg: { type: string; name?: string }) => {
    if (msg.type !== 'select' || !msg.name || !manifest) return;
    const cfg = manifest.configs.find((c) => c.name === msg.name);
    if (!cfg) return;
    const src = cfg.file ? path.join(store, cfg.file) : '';
    if (!src || !fs.existsSync(src) || fs.statSync(src).isDirectory()) {
      manifest.active = cfg.name;
      fs.writeFileSync(path.join(store, 'compiledb.manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      await contextGlobalState.update(STATE_KEY, cfg.name);
      updateStatus(cfg.name);
      panel.webview.html = panelHtml(manifest, root);
      await generate();
      return;
    }
    fs.copyFileSync(src, path.join(root, 'compile_commands.json'));
    manifest.active = cfg.name;
    fs.writeFileSync(path.join(store, 'compiledb.manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await contextGlobalState.update(STATE_KEY, cfg.name);
    updateStatus(cfg.name);
    panel.webview.html = panelHtml(manifest, root);
    vscode.window.showInformationMessage(`CompileDB: active → ${cfg.name}`);
  });
}

export function activate(context: vscode.ExtensionContext) {
  extContext = context;
  contextGlobalState = context.globalState;
  outLog = vscode.window.createOutputChannel('CompileDB');
  context.subscriptions.push(outLog);
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'compiledb.switchConfig';
  context.subscriptions.push(statusBar);
  // dedicated Generate button — sits left of the config switcher
  const genBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  genBar.text = '$(gear) CompileDB';
  genBar.tooltip = 'CompileDB: (re)generate compile_commands.json for all discovered configs';
  genBar.command = 'compiledb.generate';
  genBar.show();
  context.subscriptions.push(genBar);
  context.subscriptions.push(
    vscode.commands.registerCommand('compiledb.generate', (uri?: vscode.Uri) => generate(uri)),
    vscode.commands.registerCommand('compiledb.generateAll', generateAll),
    vscode.commands.registerCommand('compiledb.rescan', () => rescanWorkspace(false)),
    vscode.commands.registerCommand('compiledb.switchConfig', switchConfig),
    vscode.commands.registerCommand('compiledb.refreshStatus', () => updateStatus()),
    vscode.commands.registerCommand('compiledb.installLint', installLint),
    vscode.commands.registerCommand('compiledb.ensureCMake', ensureCMake),
    vscode.commands.registerCommand('compiledb.writeCompileFlags', writeCompileFlags),
    vscode.commands.registerCommand('compiledb.showPanel', showPanel),
  );
  const watcher = vscode.workspace.createFileSystemWatcher('**/{Makefile,makefile,*.mk,*.uvprojx,*.ewp,platformio.ini,.cproject}');
  let rescanTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleRescan = () => {
    if (rescanTimer) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => { void rescanWorkspace(true); }, 500);
  };
  watcher.onDidCreate(scheduleRescan);
  watcher.onDidDelete(scheduleRescan);
  context.subscriptions.push(watcher);
  void rescanWorkspace(true);
  updateStatus();
}

export function deactivate() {}
