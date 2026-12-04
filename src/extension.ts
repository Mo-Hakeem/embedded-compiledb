import * as cp from 'child_process';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  CompileDbConfig, CompileDbEntry, extractMakefileTargets, findCmakeDb, findProjectFiles, parseCproject,
  parseEwp, parseMakeDryRunOutput, parseMakefile, parsePlatformIO, parseUvprojx, remapEntriesToRoot, sanitize, sanitizeClangdEntries, traceMakefileAsync, writeDb,
} from './projects';

let outLog: vscode.LogOutputChannel;
function log(msg: string): void {
  outLog?.info(msg);
}
function logWarn(msg: string): void {
  outLog?.warn(msg);
}
function logErr(ctx: string, err: unknown): void {
  const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
  outLog?.error(`[${ctx}] ${msg}`);
}

interface CustomPreset {
  name: string;
  type?: 'makefile' | 'custom';
  workingDirectory?: string;
  command?: string;
  args?: string[];
}

function getPresets(root: string): CustomPreset[] {
  const scope = vscode.Uri.file(root);
  const cfg = vscode.workspace.getConfiguration('compiledb', scope);
  const a = cfg.get<CustomPreset[]>('configurations', []);
  if (a.length) return a;
  return vscode.workspace.getConfiguration('embeddedCompiledb', scope).get<CustomPreset[]>('configurations', []);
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
  const scope = vscode.Uri.file(root);
  const cfg = vscode.workspace.getConfiguration('compiledb', scope);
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
  const target = (vscode.workspace.workspaceFolders?.length ?? 0) > 1
    ? vscode.ConfigurationTarget.WorkspaceFolder
    : vscode.ConfigurationTarget.Workspace;
  await cfg.update('configurations', next, target);
  const settingsUri = vscode.Uri.file(path.join(root, '.vscode', 'settings.json'));
  if (fs.existsSync(settingsUri.fsPath)) {
    const doc = await vscode.workspace.openTextDocument(settingsUri);
    await vscode.window.showTextDocument(doc);
  }
}

let statusBar: vscode.StatusBarItem;
const STATE_KEY = 'compiledb.activeConfig';
function stateKey(root?: string): string {
  return root ? `${STATE_KEY}:${normPath(root)}` : STATE_KEY;
}

function wsRoot(uri?: vscode.Uri): string | undefined {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (target) {
    const wf = vscode.workspace.getWorkspaceFolder(target);
    if (wf) return wf.uri.fsPath;
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function normPath(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h.toString(36).slice(0, 5);
}

function splitQuotedArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (q) {
      if (ch === '\\' && q === '"' && (raw[i + 1] === '"' || raw[i + 1] === '\\')) cur += raw[++i];
      else if (ch === q) q = null;
      else cur += ch;
    } else if (ch === '\\' && raw[i + 1] === '"') {
      cur += raw[++i];
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function compilerAndExtra(root?: string): [string, string[]] {
  const cfg = vscode.workspace.getConfiguration('compiledb', root ? vscode.Uri.file(root) : undefined);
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
  for (const ch of normPath(root)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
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
  try {
    for (const f of fs.readdirSync(root)) {
      if (/^compile_commands\..+\.json$/.test(f) || f === 'compiledb.manifest.json') {
        try { fs.unlinkSync(path.join(root, f)); } catch { /* ignore */ }
      }
    }
  } catch (err) { logErr('cleanLegacyRoot', err); }
}

async function registerSingleConfig(root: string, c: CompileDbConfig): Promise<void> {
  const store = storeDir(root);
  const existing = readManifest(store);
  // Drop stale 0-entry placeholders for the same source file and replace same-name entry
  const others = (existing?.configs ?? []).filter((x) => x.name !== c.name && !(x.entries === 0 && normPath(x.source) === normPath(c.source)));
  const suffix = `.${sanitize(c.name)}_${shortHash(c.name)}`;
  const detectedDirs = [...new Set(c.entries.map((e) => e.directory || '(none)'))];
  log(`[${c.name}] Detected working dir(s): ${detectedDirs.join(', ')} -> remapping to root "${root}"`);
  const remapped = remapEntriesToRoot(
    c.entries,
    root,
    (msg) => logWarn(`[${c.name}] ${msg}`),
    (checked, missing) => (missing > 0 ? logWarn : log)(`[${c.name}] Path check: ${checked} unique path(s) checked, ${missing} missing`)
  );
  const sanitized = sanitizeClangdEntries(remapped, root);
  if (sanitized.strippedFlags.length) log(`[${c.name}] Stripped unsupported clangd flags: ${sanitized.strippedFlags.join(', ')}`);
  if (sanitized.sysIncludes.length) log(`[${c.name}] Added compiler system includes: ${sanitized.sysIncludes.join(', ')}`);
  const writtenFile = writeDb(store, sanitized.entries, suffix);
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
  await contextGlobalState.update(stateKey(root), c.name);
  updateStatus(c.name);
  log(`registerSingleConfig: active="${c.name}" kind="${c.kind}" entries=${c.entries.length} source="${c.source}" storeFile="${writtenFile}" rootDb="${rootDb}" totalConfigs=${manifest.configs.length}`);
  vscode.window.showInformationMessage(`CompileDB: ${c.name} (${c.entries.length} entries) → ${rootDb}`);
}

function makeLabel(mkPath: string, root: string): string {
  const rel = path.relative(root, path.dirname(mkPath)).replace(/\\/g, '/');
  return (!rel || rel === '.') ? 'make' : `make:${rel}`;
}

function defaultMakeArgs(root?: string): string[] {
  const scope = root ? vscode.Uri.file(root) : undefined;
  const a = vscode.workspace.getConfiguration('compiledb', scope).get<string[]>('makeArgs', []);
  if (a.length) return a;
  return vscode.workspace.getConfiguration('embeddedCompiledb', scope).get<string[]>('makeArgs', []);
}

async function traceAndLog(
  cwd: string,
  command = 'make',
  args: string[] = [],
  extra: string[] = []
) {
  log(`traceMakefile start cwd="${cwd}" cmd="${command}" args=${JSON.stringify(args)}`);
  try {
    const traced = await traceMakefileAsync(cwd, command, args, extra, 180000, (sec, lines) => {
      log(`traceMakefile running... ${sec}s elapsed, ${lines} stdout lines so far`);
    });
    const msg = `traceMakefile cwd="${cwd}" cmd="${traced.cmdLine}" exit=${traced.exitCode} stdoutLines=${traced.stdoutLines} entries=${traced.entries.length} dirs=[${(traced.detectedDirs ?? []).join('; ')}]${traced.error ? ' err=' + traced.error.slice(0, 160) : ''}`;
    if (traced.error) logWarn(msg);
    else log(msg);
    return traced;
  } catch (err) {
    logErr('traceMakefile', err);
    return { entries: [], error: err instanceof Error ? err.message : String(err), exitCode: null, stdoutLines: 0, cmdLine: `${command} ${args.join(' ')}`, detectedDirs: [] };
  }
}

async function resolveMakefileConfig(
  mk: string,
  root: string,
  compiler: string,
  extra: string[],
  allowAutoTrace = true,
  preferredArgs: string[] = []
): Promise<{ configs: CompileDbConfig[]; error?: string }> {
  const mkDir = path.dirname(mk);
  const base = path.basename(mk);
  const fFlag = /^(?:makefile|gnumakefile)$/i.test(base) ? [] : ['-f', base];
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

  const defArgs = defaultMakeArgs(root);
  const candidates: string[][] = [];
  if (preferredArgs.length) candidates.push([...fFlag, ...preferredArgs]);
  if (defArgs.length) candidates.push([...fFlag, ...defArgs]);
  candidates.push(fFlag);
  for (const t of extractMakefileTargets(mk)) {
    if ((!defArgs.length || defArgs[0] !== t) && (!preferredArgs.length || preferredArgs[0] !== t)) {
      candidates.push([...fFlag, t]);
    }
  }
  let lastError: string | undefined;

  for (const args of candidates) {
    const traced = await traceAndLog(mkDir, 'make', args, extra);
    if (traced.entries.length) {
      return { configs: [{ name: label, source: mk, kind: 'make', entries: traced.entries }] };
    }
    if (traced.error && !lastError) lastError = traced.error;
  }
  return { configs: [], error: lastError };
}

let isGenerating = false;

function pauseSpinner(): void {
  updateStatus();
}

function stopSpinner(): void {
  isGenerating = false;
  updateStatus();
}

async function generate(clickedUri?: vscode.Uri): Promise<boolean> {
  if (isGenerating) {
    vscode.window.showInformationMessage('CompileDB: generation already in progress...');
    return false;
  }
  const root = wsRoot(clickedUri);
  if (!root) { vscode.window.showWarningMessage('CompileDB: no workspace folder'); return false; }
  isGenerating = true;
  statusBar.text = '$(sync~spin) CompileDB: generating...';
  try {
    return await runGenerate(root, clickedUri, false);
  } catch (err) {
    pauseSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    log(`Unhandled error in generate(): ${msg}`);
    const act = await vscode.window.showErrorMessage(`CompileDB: generation failed — ${msg}`, 'Show Output');
    if (act === 'Show Output') outLog.show(true);
    return false;
  } finally {
    stopSpinner();
    refreshOpenPanel(root);
  }
}

async function generateAll(): Promise<boolean> {
  if (isGenerating) {
    vscode.window.showInformationMessage('CompileDB: generation already in progress...');
    return false;
  }
  const root = wsRoot();
  if (!root) { vscode.window.showWarningMessage('CompileDB: no workspace folder'); return false; }
  isGenerating = true;
  statusBar.text = '$(sync~spin) CompileDB: generating all...';
  try {
    return await runGenerate(root, undefined, true);
  } catch (err) {
    pauseSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    log(`Unhandled error in generateAll(): ${msg}`);
    const act = await vscode.window.showErrorMessage(`CompileDB: generation failed — ${msg}`, 'Show Output');
    if (act === 'Show Output') outLog.show(true);
    return false;
  } finally {
    stopSpinner();
    refreshOpenPanel(root);
  }
}

async function runPreset(p: CustomPreset, root: string, extra: string[]): Promise<{ entries: CompileDbEntry[]; source: string; error?: string }> {
  const cwd = resolveWsPath(p.workingDirectory, root);
  const cmd = p.command || 'make';
  const args = Array.isArray(p.args) ? p.args : [];
  if (p.type === 'custom') {
    const res = cp.spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, shell: process.platform === 'win32' });
    const entries = parseMakeDryRunOutput(res.stdout || '', cwd, extra);
    return { entries, source: cwd, error: res.error?.message || (res.status !== 0 && !entries.length ? (res.stderr || res.stdout || `exit ${res.status}`).trim() : undefined) };
  }
  const traced = await traceAndLog(cwd, cmd, args, extra);
  return { entries: traced.entries, source: path.join(cwd, 'Makefile'), error: traced.error };
}

function parseSingleProjectFile(targetPath: string, root: string, compiler: string, extra: string[]): CompileDbConfig[] {
  const base = path.basename(targetPath);
  const lower = base.toLowerCase();
  const dir = path.dirname(targetPath);
  if (lower.endsWith('.uvprojx')) {
    return parseUvprojx(fs.readFileSync(targetPath, 'utf8'), dir, compiler, extra).map((c) => ({ ...c, source: targetPath }));
  }
  if (lower.endsWith('.ewp')) {
    return parseEwp(fs.readFileSync(targetPath, 'utf8'), dir, compiler, extra).map((c) => ({ ...c, source: targetPath }));
  }
  if (lower === 'platformio.ini') {
    return parsePlatformIO(dir, compiler, extra);
  }
  if (lower === '.cproject') {
    return parseCproject(fs.readFileSync(targetPath, 'utf8'), dir, root, compiler, extra).map((c) => ({ ...c, source: targetPath }));
  }
  if (lower === 'compile_commands.json') {
    try {
      const parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
      if (Array.isArray(parsed)) {
        const pioEnv = /\.pio[\\/]build[\\/]([^\\/]+)[\\/]/i.exec(targetPath)?.[1];
        return [{
          name: pioEnv ? `pio:${pioEnv}` : (path.basename(dir) || 'cmake'),
          source: targetPath,
          kind: pioEnv ? 'platformio' : 'cmake',
          entries: parsed,
        }];
      }
    } catch { /* ignore */ }
  }
  return [];
}

async function runGenerate(root: string, clickedUri: vscode.Uri | undefined, allConfigs: boolean, preferredName?: string): Promise<boolean> {
  const [compiler, extra] = compilerAndExtra(root);
  log(`--- generate() start root="${root}" all=${allConfigs} compiler="${compiler}" clicked="${clickedUri?.fsPath ?? ''}" ---`);

  // 1) Explorer right-click on a specific project file
  if (clickedUri && fs.existsSync(clickedUri.fsPath) && fs.statSync(clickedUri.fsPath).isFile()) {
    const targetPath = clickedUri.fsPath;
    const base = path.basename(targetPath);
    if (/^(?:GNUmakefile|Makefile(?:\.[^.]+)?|makefile(?:\.[^.]+)?)$|\.mk$/i.test(base)) {
      const mkDir = path.dirname(targetPath);
      const res = await resolveMakefileConfig(targetPath, root, compiler, extra, true);
      if (res.configs.length) {
        await registerSingleConfig(root, res.configs[0]);
        return true;
      }
      pauseSpinner();
      const rawArgs = await vscode.window.showInputBox({
        prompt: `Enter make arguments for ${path.relative(root, targetPath)} (e.g. all CONFIG=...)`,
        placeHolder: 'all CONFIG=... TARGET=...',
      });
      if (rawArgs === undefined) return false;
      const args = splitQuotedArgs(rawArgs);
      const fFlag = /^(?:makefile|gnumakefile)$/i.test(base) ? [] : ['-f', base];
      const traced = await traceAndLog(mkDir, 'make', [...fFlag, ...args], extra);
      if (traced.entries.length) {
        const label = makeLabel(targetPath, root) + (args.length ? ` (${args.join(' ')})` : '');
        await registerSingleConfig(root, { name: label, source: targetPath, kind: 'make', entries: traced.entries });
        const save = await vscode.window.showInformationMessage(
          `CompileDB: Save "${label}" as preset in settings.json?`, 'Save Preset', 'No'
        );
        if (save === 'Save Preset') {
          const relDir = path.relative(root, mkDir).replace(/\\/g, '/');
          await addPresetTemplate(root, [...fFlag, ...args], label, relDir ? `\${workspaceFolder}/${relDir}` : '${workspaceFolder}');
        }
        return true;
      }
      log(`Right-click trace failed in "${mkDir}": ${traced.error ?? '0 entries'}`);
      const act = await vscode.window.showWarningMessage(
        `CompileDB: make -n -B in ${mkDir} found 0 compile commands${traced.error ? ' — ' + traced.error.slice(0, 200) : ''}`,
        'Show Output'
      );
      if (act === 'Show Output') outLog.show(true);
      return false;
    }

    const singleCfgs = parseSingleProjectFile(targetPath, root, compiler, extra).filter((c) => c.entries.length > 0);
    if (singleCfgs.length) {
      const picked = preferredName ? (singleCfgs.find((c) => c.name === preferredName) ?? singleCfgs[0]) : singleCfgs[0];
      await registerSingleConfig(root, picked);
      return true;
    }
    vscode.window.showWarningMessage(`CompileDB: no compilable entries found in ${base}`);
    return false;
  }

  // 2) Primary Generate (not Generate All): if an active config exists, regenerate ONLY that active config
  if (!allConfigs && !clickedUri) {
    const store = storeDir(root);
    const manifest = readManifest(store);
    const activeCfg = manifest?.active ? manifest.configs.find((c) => c.name === manifest.active) : undefined;
    if (activeCfg) {
      const preset = getPresets(root).find((p) => p.name === activeCfg.name);
      if (preset) {
        const pr = await runPreset(preset, root, extra);
        if (pr.entries.length) {
          await registerSingleConfig(root, { name: preset.name, source: pr.source, kind: 'make', entries: pr.entries });
          return true;
        }
        pauseSpinner();
        const act = await vscode.window.showWarningMessage(
          `CompileDB: preset "${preset.name}" produced 0 entries${pr.error ? ' — ' + pr.error.slice(0, 160) : ''}`,
          'Show Output'
        );
        if (act === 'Show Output') outLog.show(true);
        return false;
      }
      if (activeCfg.kind === 'make' && fs.existsSync(activeCfg.source)) {
        const suffixArgsM = /\(([^)]+)\)$/.exec(activeCfg.name);
        const prefArgs = suffixArgsM ? splitQuotedArgs(suffixArgsM[1]) : [];
        const res = await resolveMakefileConfig(activeCfg.source, root, compiler, extra, true, prefArgs);
        if (res.configs.length) {
          await registerSingleConfig(root, { ...res.configs[0], name: activeCfg.name });
          return true;
        }
        pauseSpinner();
        const rawArgs = await vscode.window.showInputBox({
          prompt: `No commands found for "${activeCfg.name}". Enter make arguments (e.g. all CONFIG=...)`,
          placeHolder: 'all CONFIG=... TARGET=...',
        });
        if (rawArgs === undefined) return false;
        const args = splitQuotedArgs(rawArgs);
        const base = path.basename(activeCfg.source);
        const fFlag = /^(?:makefile|gnumakefile)$/i.test(base) ? [] : ['-f', base];
        const traced = await traceAndLog(path.dirname(activeCfg.source), 'make', [...fFlag, ...args], extra);
        if (traced.entries.length) {
          await registerSingleConfig(root, { name: activeCfg.name, source: activeCfg.source, kind: 'make', entries: traced.entries });
          return true;
        }
        const act = await vscode.window.showWarningMessage(
          `CompileDB: 0 entries found for "${activeCfg.name}"${traced.error ? ' — ' + traced.error.slice(0, 160) : ''}`,
          'Show Output'
        );
        if (act === 'Show Output') outLog.show(true);
        return false;
      }
      if (activeCfg.kind === 'cmake' && fs.existsSync(activeCfg.source)) {
        try {
          const entries = JSON.parse(fs.readFileSync(activeCfg.source, 'utf8'));
          if (Array.isArray(entries) && entries.length) {
            await registerSingleConfig(root, { name: activeCfg.name, source: activeCfg.source, kind: 'cmake', entries });
            return true;
          }
        } catch { /* corrupt json */ }
      }
      if (fs.existsSync(activeCfg.source)) {
        const parsed = parseSingleProjectFile(activeCfg.source, root, compiler, extra);
        const match = parsed.find((c) => c.name === activeCfg.name) ?? parsed.find((c) => c.entries.length > 0);
        if (match && match.entries.length) {
          await registerSingleConfig(root, { ...match, name: activeCfg.name });
          return true;
        }
      }
    }
  }

  const found = findProjectFiles(root);
  log(`Discovered: uvprojx=${found.uvprojx.length} ewp=${found.ewp.length} pio=${found.pio.length} cproject=${found.cproject.length} makefiles=${found.makefiles.length}`);
  if (found.makefiles.length) log(`Makefiles: ${found.makefiles.join(', ')}`);
  const configs: CompileDbConfig[] = [];

  for (const f of found.uvprojx) {
    try {
      const xml = fs.readFileSync(f, 'utf8');
      const res = parseUvprojx(xml, path.dirname(f), compiler, extra).map((c) => ({ ...c, source: f }));
      log(`parseUvprojx("${f}") -> ${res.length} target(s): ${res.map((c) => `${c.name}(${c.entries.length})`).join(', ')}`);
      configs.push(...res);
    } catch (err) { logErr(`parseUvprojx(${f})`, err); }
  }
  for (const f of found.ewp) {
    try {
      const xml = fs.readFileSync(f, 'utf8');
      const res = parseEwp(xml, path.dirname(f), compiler, extra).map((c) => ({ ...c, source: f }));
      log(`parseEwp("${f}") -> ${res.length} config(s): ${res.map((c) => `${c.name}(${c.entries.length})`).join(', ')}`);
      configs.push(...res);
    } catch (err) { logErr(`parseEwp(${f})`, err); }
  }
  for (const p of found.pio) {
    try {
      const res = parsePlatformIO(path.dirname(p), compiler, extra);
      log(`parsePlatformIO("${p}") -> ${res.length} env(s): ${res.map((c) => `${c.name}(${c.entries.length})`).join(', ')}`);
      configs.push(...res);
    } catch (err) { logErr(`parsePlatformIO(${p})`, err); }
  }
  for (const f of found.cproject) {
    try {
      const xml = fs.readFileSync(f, 'utf8');
      const res = parseCproject(xml, path.dirname(f), root, compiler, extra).map((c) => ({ ...c, source: f }));
      log(`parseCproject("${f}") -> ${res.length} config(s): ${res.map((c) => `${c.name}(${c.entries.length})`).join(', ')}`);
      configs.push(...res);
    } catch (err) { logErr(`parseCproject(${f})`, err); }
  }
  const presets = getPresets(root);
  const presetErrors: string[] = [];
  const presetDefaultMks = new Set<string>();
  for (const p of presets) {
    if (!p?.name) continue;
    const cwd = resolveWsPath(p.workingDirectory, root);
    presetDefaultMks.add(normPath(path.join(cwd, 'Makefile')));
    const pr = await runPreset(p, root, extra);
    log(`runPreset("${p.name}") type=${p.type ?? 'makefile'} cwd="${cwd}" cmd="${p.command || 'make'}" args=${JSON.stringify(p.args || [])} -> entries=${pr.entries.length}${pr.error ? ' err=' + pr.error.slice(0, 140) : ''}`);
    if (pr.entries.length) {
      configs.push({ name: p.name, source: pr.source, kind: 'make', entries: pr.entries });
    } else if (pr.error) {
      presetErrors.push(`${p.name}: ${pr.error.slice(0, 120)}`);
    }
  }

  for (const mk of found.makefiles) {
    if (presetDefaultMks.has(normPath(mk))) continue;
    const res = await resolveMakefileConfig(mk, root, compiler, extra, true);
    configs.push(...res.configs);
  }
  for (const db of findCmakeDb(root)) {
    if (fs.existsSync(db)) {
      try {
        const entries = JSON.parse(fs.readFileSync(db, 'utf8'));
        if (Array.isArray(entries)) {
          configs.push({
            name: path.basename(path.dirname(db)) === '.' ? 'cmake' : path.basename(path.dirname(db)),
            source: db, kind: 'cmake', entries,
          });
        }
      } catch { /* corrupt json */ }
    }
  }

  const usable = configs.filter((c) => c.entries.length > 0);
  if (!usable.length) {
    pauseSpinner();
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
          const args = splitQuotedArgs(rawArgs);
          const mkFile = found.makefiles[0];
          const mkDir = path.dirname(mkFile);
          const mkBase = path.basename(mkFile);
          const fFlag = /^(?:makefile|gnumakefile)$/i.test(mkBase) ? [] : ['-f', mkBase];
          const traced = await traceAndLog(mkDir, 'make', [...fFlag, ...args], extra);
          if (traced.entries.length) {
            const name = makeLabel(mkFile, root) + (args.length ? ` (${args.join(' ')})` : '');
            await registerSingleConfig(root, { name, source: mkFile, kind: 'make', entries: traced.entries });
            const save = await vscode.window.showInformationMessage(
              `CompileDB: Traced ${traced.entries.length} entries. Save as preset in settings.json?`,
              'Save Preset', 'No'
            );
            if (save === 'Save Preset') {
              const relDir = path.relative(root, mkDir).replace(/\\/g, '/');
              await addPresetTemplate(root, [...fFlag, ...args], name, relDir ? `\${workspaceFolder}/${relDir}` : '${workspaceFolder}');
            }
            return true;
          }
          vscode.window.showWarningMessage(`CompileDB: make -n -B found 0 compile commands${traced.error ? ' — ' + traced.error.slice(0, 200) : ''}`);
        }
      }
      return false;
    }
    const hints = configs.length
      ? 'project files found but no compilable entries (PlatformIO envs not built yet? run `pio run -t compiledb`)'
      : 'no .uvprojx/.ewp/platformio.ini/Makefile/CMake build DB found';
    vscode.window.showInformationMessage(`CompileDB: ${hints}`);
    return false;
  }

  // Deduplicate config names across multiple projects
  const nameCounts = new Map<string, number>();
  for (const c of usable) {
    const baseName = c.name;
    const cnt = (nameCounts.get(baseName) ?? 0) + 1;
    nameCounts.set(baseName, cnt);
    if (cnt > 1) c.name = `${baseName} (${path.basename(path.dirname(c.source)) || cnt}-${cnt})`;
  }

  // Write per-config files into extension storage, prune stale DB files, & pick active
  const store = storeDir(root);
  cleanLegacyRoot(root);
  const keepFiles = new Set<string>(['compiledb.manifest.json']);
  const written: { config: CompileDbConfig; file: string }[] = [];
  for (const c of usable) {
    const suffix = `.${sanitize(c.name)}_${shortHash(c.name)}`;
    const detectedDirs = [...new Set(c.entries.map((e) => e.directory || '(none)'))];
    log(`[${c.name}] Detected working dir(s): ${detectedDirs.join(', ')} -> remapping to root "${root}"`);
    const f = writeDb(
      store,
      sanitizeClangdEntries(
        remapEntriesToRoot(
          c.entries,
          root,
          (msg) => logWarn(`[${c.name}] ${msg}`),
          (checked, missing) => (missing > 0 ? logWarn : log)(`[${c.name}] Path check: ${checked} unique path(s) checked, ${missing} missing`)
        ),
        root
      ).entries,
      suffix
    );
    keepFiles.add(path.basename(f));
    written.push({ config: c, file: f });
  }
  for (const f of fs.readdirSync(store)) {
    if (/^compile_commands.*\.json$/.test(f) && !keepFiles.has(f)) {
      try { fs.unlinkSync(path.join(store, f)); } catch { /* ignore */ }
    }
  }
  const prev = readManifest(store)?.active || contextGlobalState.get<string>(stateKey(root));
  const chosen = written.find((w) => w.config.name === prev)
    ?? written.reduce((a, b) => (b.config.entries.length > a.config.entries.length ? b : a));
  const rootDb = path.join(root, 'compile_commands.json');
  fs.copyFileSync(chosen.file, rootDb);
  const manifest: Manifest = {
    active: chosen.config.name,
    configs: written.map((w) => ({
      name: w.config.name, kind: w.config.kind, source: w.config.source,
      file: path.basename(w.file), entries: w.config.entries.length,
    })),
  };
  fs.writeFileSync(path.join(store, 'compiledb.manifest.json'),
    JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await contextGlobalState.update(stateKey(root), chosen.config.name);
  updateStatus(chosen.config.name);
  vscode.window.showInformationMessage(
    `CompileDB: wrote ${usable.length} config(s); active = ${chosen.config.name} (${chosen.config.entries.length} entries) → ${rootDb}`);
  return true;
}

async function rescanWorkspace(silent = false): Promise<void> {
  if (isGenerating) { log('rescanWorkspace skipped (isGenerating=true)'); return; }
  const root = wsRoot();
  if (!root) return;
  try {
    const store = storeDir(root);
    const existing = readManifest(store);
    const found = findProjectFiles(root);
    const cmakeDbs = findCmakeDb(root);
    const presets = getPresets(root);
    const presetNames = new Set(presets.map((p) => p.name));
    const presetDefaultMks = new Set(presets.map((p) => normPath(path.join(resolveWsPath(p.workingDirectory, root), 'Makefile'))));
    log(`rescanWorkspace(root="${root}"): uvprojx=${found.uvprojx.length} ewp=${found.ewp.length} pio=${found.pio.length} cproject=${found.cproject.length} makefiles=${found.makefiles.length} cmake=${cmakeDbs.length} presets=${presets.length}`);

    // Keep built entries whose source exists (or active presets); drop deleted presets
    const kept = (existing?.configs ?? []).filter((c) => {
      if (presetNames.has(c.name)) return true;
      if (c.entries === 0) return false;
      if (c.kind === 'make' && !fs.existsSync(c.source)) return false;
      return fs.existsSync(c.source);
    });
    const bySource = new Set(kept.map((c) => normPath(c.source)));
    const discovered: ManifestConfig[] = [...kept];

    for (const p of presets) {
      if (!p?.name || discovered.some((c) => c.name === p.name)) continue;
      const cwd = resolveWsPath(p.workingDirectory, root);
      discovered.push({ name: p.name, kind: p.type === 'custom' ? 'custom' : 'make', source: path.join(cwd, 'Makefile'), file: '', entries: 0 });
    }
    for (const mk of found.makefiles) {
      if (!bySource.has(normPath(mk)) && !presetDefaultMks.has(normPath(mk))) {
        discovered.push({ name: makeLabel(mk, root), kind: 'make', source: mk, file: '', entries: 0 });
      }
    }
    const addIde = (files: string[], kind: string) => {
      for (const f of files) {
        if (!bySource.has(normPath(f))) {
          const rel = path.relative(root, path.dirname(f)).replace(/\\/g, '/');
          const label = `${kind}:${rel && rel !== '.' ? rel : path.basename(f)}`;
          discovered.push({ name: label, kind, source: f, file: '', entries: 0 });
        }
      }
    };
    addIde(found.uvprojx, 'keil');
    addIde(found.ewp, 'iar');
    addIde(found.pio, 'platformio');
    addIde(found.cproject, 'cdt');
    addIde(cmakeDbs, 'cmake');

    const active = existing?.active && discovered.some((c) => c.name === existing.active) ? existing.active : '';
    if (discovered.length || existing) {
      fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify({ active, configs: discovered }, null, 2) + '\n', 'utf8');
    }
    await contextGlobalState.update(stateKey(root), active || undefined);
    updateStatus(active || undefined);
    refreshOpenPanel(root);
    log(`rescanWorkspace done: discovered=${discovered.length} active="${active}"`);
    if (!silent) {
      vscode.window.showInformationMessage(`CompileDB: found ${found.makefiles.length} Makefile(s), ${found.uvprojx.length + found.ewp.length + found.pio.length + found.cproject.length} IDE project(s)`);
    }
  } catch (err) {
    logErr('rescanWorkspace', err);
    if (!silent) {
      const act = await vscode.window.showErrorMessage(`CompileDB: rescan failed — ${String(err)}`, 'Show Output');
      if (act === 'Show Output') outLog.show(true);
    }
  }
}

async function switchConfig(): Promise<void> {
  try {
    const root = wsRoot();
    if (!root) { log('switchConfig: no workspace root'); return; }
    const store = storeDir(root);
    const manifest = readManifest(store);
    log(`switchConfig(root="${root}"): manifestConfigs=${manifest?.configs.length ?? 0} active="${manifest?.active ?? ''}"`);
    const items: Array<vscode.QuickPickItem & { config?: ManifestConfig; action?: 'genActive' | 'rescan' | 'genAll' | 'logs' }> = [
      { label: '$(gear) Generate Active Configuration', description: manifest?.active ? `Regenerate ${manifest.active}` : 'Regenerate compile_commands.json', action: 'genActive' },
      { label: '$(refresh) Rescan Workspace Projects', description: 'Refresh discovered Makefiles & IDE projects', action: 'rescan' },
      { label: '$(output) Show CompileDB Output Logs', description: 'Open the CompileDB output channel', action: 'logs' },
      { label: '$(layers) Generate for All Configurations', description: 'Run generation across all discovered configs', action: 'genAll' },
      { label: 'Configurations', kind: vscode.QuickPickItemKind.Separator },
      ...(manifest?.configs ?? []).map((c) => ({
        label: `${c.name === manifest?.active ? '$(check) ' : ''}${c.name}`,
        description: `${c.kind} · ${c.entries ? c.entries + ' entries' : 'not generated yet'}`,
        config: c,
      })),
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Active compile DB for clangd' });
    if (!pick) { log('switchConfig: cancelled by user'); return; }
    if (pick.action === 'genActive') { await generate(); return; }
    if (pick.action === 'rescan') { await rescanWorkspace(false); return; }
    if (pick.action === 'genAll') { await generateAll(); return; }
    if (pick.action === 'logs') { outLog.show(true); return; }
    if (!pick.config || !manifest) return;
    const src = pick.config.file ? path.join(store, pick.config.file) : '';
    log(`switchConfig selected: name="${pick.config.name}" kind="${pick.config.kind}" source="${pick.config.source}" dbFile="${src}"`);
    if (!src || !fs.existsSync(src) || fs.statSync(src).isDirectory()) {
      await runSinglePickGenerate(root, pick.config);
      return;
    }
    const dst = path.join(root, 'compile_commands.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(src, 'utf8'));
      if (Array.isArray(parsed)) {
        const detectedDirs = [...new Set(parsed.map((e: CompileDbEntry) => e.directory || '(none)'))];
        log(`[${pick.config!.name}] Cached entry dir(s): ${detectedDirs.join(', ')} -> remapping to root "${root}"`);
        const remapped = remapEntriesToRoot(
          parsed,
          root,
          (msg) => logWarn(`[${pick.config!.name}] ${msg}`),
          (checked, missing) => (missing > 0 ? logWarn : log)(`[${pick.config!.name}] Path check: ${checked} unique path(s) checked, ${missing} missing`)
        );
        const body = JSON.stringify(remapped, null, 2) + '\n';
        fs.writeFileSync(src, body, 'utf8');
        fs.writeFileSync(dst, body, 'utf8');
      } else {
        fs.copyFileSync(src, dst);
      }
    } catch {
      fs.copyFileSync(src, dst);
    }
    manifest.active = pick.config.name;
    fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    await contextGlobalState.update(stateKey(root), pick.config.name);
    updateStatus(pick.config.name);
    refreshOpenPanel(root);
    log(`switchConfig applied: active="${pick.config.name}"`);
    vscode.window.showInformationMessage(`CompileDB: active config → ${pick.config.name}`);
  } catch (err) {
    logErr('switchConfig', err);
    const act = await vscode.window.showErrorMessage(`CompileDB: switch failed — ${String(err)}`, 'Show Output');
    if (act === 'Show Output') outLog.show(true);
  }
}

async function runSinglePickGenerate(root: string, cfg: ManifestConfig): Promise<boolean> {
  const preset = getPresets(root).find((p) => p.name === cfg.name);
  if (preset) {
    const [, extra] = compilerAndExtra(root);
    const pr = await runPreset(preset, root, extra);
    if (pr.entries.length) {
      await registerSingleConfig(root, { name: preset.name, source: pr.source, kind: 'make', entries: pr.entries });
      return true;
    }
    const act = await vscode.window.showWarningMessage(
      `CompileDB: preset "${preset.name}" produced 0 entries${pr.error ? ' — ' + pr.error.slice(0, 160) : ''}`,
      'Show Output'
    );
    if (act === 'Show Output') outLog.show(true);
    return false;
  }
  if (fs.existsSync(cfg.source)) {
    return generateWithTarget(root, vscode.Uri.file(cfg.source), cfg.name);
  }
  const store = storeDir(root);
  const manifest = readManifest(store);
  if (manifest) {
    const prevActive = manifest.active;
    manifest.active = cfg.name;
    fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    const ok = await generate();
    if (!ok) {
      const cur = readManifest(store);
      if (cur) {
        cur.active = prevActive;
        fs.writeFileSync(path.join(store, 'compiledb.manifest.json'), JSON.stringify(cur, null, 2) + '\n', 'utf8');
      }
    }
    return ok;
  }
  return false;
}

async function generateWithTarget(root: string, uri: vscode.Uri, preferredName: string): Promise<boolean> {
  if (isGenerating) {
    vscode.window.showInformationMessage('CompileDB: generation already in progress...');
    return false;
  }
  isGenerating = true;
  statusBar.text = '$(sync~spin) CompileDB: generating...';
  try {
    return await runGenerate(root, uri, false, preferredName);
  } catch (err) {
    pauseSpinner();
    const msg = err instanceof Error ? err.message : String(err);
    log(`Unhandled error in generateWithTarget(): ${msg}`);
    return false;
  } finally {
    stopSpinner();
    refreshOpenPanel(root);
  }
}

function updateStatus(name?: string) {
  const root = wsRoot();
  const active = name !== undefined ? name : (root ? (readManifest(storeDir(root))?.active || contextGlobalState.get<string>(stateKey(root))) : undefined);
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
  const cmakeSrcDir = (() => {
    const walk = (dir: string, d: number): string | undefined => {
      if (d > 3) return undefined;
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return undefined; }
      for (const e of ents) {
        if (e.name === 'CMakeLists.txt') return dir;
        if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'build') {
          const hit = walk(path.join(dir, e.name), d + 1);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    return walk(root, 0);
  })();
  if (!cmakeSrcDir) {
    vscode.window.showInformationMessage('CompileDB: no CMakeLists.txt found');
    return;
  }
  const buildDir = path.join(root, 'build');
  const db = path.join(buildDir, 'compile_commands.json');
  if (fs.existsSync(db)) {
    const pick = await vscode.window.showInformationMessage(
      'CompileDB: compile_commands.json already exists in build/. Adopt it now?', 'Adopt DB');
    if (pick === 'Adopt DB') await generateAll();
    return;
  }
  const go = await vscode.window.showInformationMessage(
    'CompileDB: configure CMake with CMAKE_EXPORT_COMPILE_COMMANDS=ON?', 'Configure');
  if (go !== 'Configure') return;
  const res = cp.spawnSync('cmake', ['-S', cmakeSrcDir, '-B', buildDir, '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON'],
    { cwd: root, encoding: 'utf8', timeout: 300000, shell: process.platform === 'win32' });
  if (res.status !== 0) {
    const errText = res.error?.message || res.stderr || res.stdout || `exit code ${res.status}`;
    vscode.window.showErrorMessage(`CompileDB: cmake failed — ${errText.slice(0, 300)}`);
    return;
  }
  await generateAll();
}

async function writeCompileFlags(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const dbPath = path.join(root, 'compile_commands.json');
  if (!fs.existsSync(dbPath)) {
    vscode.window.showWarningMessage('CompileDB: no compile_commands.json — run Generate first');
    return;
  }
  let entries: { directory?: string; arguments?: string[]; command?: string }[];
  try {
    entries = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    if (!Array.isArray(entries)) throw new Error('Expected JSON array');
  } catch (err) {
    vscode.window.showErrorMessage(`CompileDB: failed to parse compile_commands.json — ${String(err)}`);
    return;
  }
  const flags = new Set<string>();
  const twoTok = new Set(['-I', '-D', '-isystem', '-include', '--sysroot', '-target']);
  for (const e of entries) {
    const argv = e.arguments ?? (e.command ? splitQuotedArgs(e.command) : []);
    const dir = e.directory || root;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (twoTok.has(a) && i + 1 < argv.length) {
        const val = argv[++i];
        if ((a === '-I' || a === '-isystem') && !path.isAbsolute(val)) {
          flags.add(`${a}\n${path.resolve(dir, val).replace(/\\/g, '/')}`);
        } else if (a === '-I' || a === '-D') {
          flags.add(`${a}${val}`);
        } else {
          flags.add(`${a}\n${val}`);
        }
        continue;
      }
      if (/^(-I|-isystem)(.+)$/.test(a)) {
        const m = /^(-I|-isystem)(.+)$/.exec(a)!;
        const p = path.isAbsolute(m[2]) ? m[2] : path.resolve(dir, m[2]);
        flags.add(`${m[1]}${p.replace(/\\/g, '/')}`);
        continue;
      }
      if (/^(-D|--target=|-mcpu=|-mthumb|-mfloat|--sysroot=)/.test(a)) flags.add(a);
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

let activePanel: vscode.WebviewPanel | undefined;
let activePanelRoot: string | undefined;

function refreshOpenPanel(root: string): void {
  if (!activePanel || !activePanelRoot || normPath(activePanelRoot) !== normPath(root)) return;
  const manifest = readManifest(storeDir(root));
  activePanel.webview.html = panelHtml(manifest, root);
}

function panelHtml(manifest: Manifest | null, root: string): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const relSource = (src: string) => {
    const r = path.relative(root, src).replace(/\\/g, '/');
    return r && !r.startsWith('..') ? './' + r : src;
  };
  const rows = manifest?.configs.length ? manifest.configs.map((c) => {
    const active = c.name === manifest.active;
    return `<tr class="${active ? 'active' : ''}" data-name="${esc(c.name)}">
      <td>${active ? '● ' : ''}<b>${esc(c.name)}</b></td>
      <td><span class="kind">${esc(c.kind)}</span></td>
      <td class="mono dim">${esc(relSource(c.source))}</td>
      <td class="num">${c.entries}</td>
      <td class="dim">${esc(c.file || '(not generated)')}</td></tr>`;
  }).join('') : `<tr><td colspan="5" class="dim">No configs — run "CompileDB: Rescan" or "Generate"</td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';"><style>
  body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:12px;background:var(--vscode-editor-background)}
  h1{font-size:15px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}.dim{opacity:.55;font-size:11px}.mono{font-family:monospace;font-size:10px}
  .actions{margin-left:auto;display:flex;gap:6px}
  button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;padding:4px 10px;border-radius:3px;cursor:pointer;font-size:11px}
  button:hover{filter:brightness(1.1)}
  table{border-collapse:collapse;width:100%;font-size:12px;margin-top:8px}
  td,th{border:1px solid var(--vscode-panel-border);padding:5px 9px;text-align:left}
  th{background:var(--vscode-sideBar-background)}
  tr{cursor:pointer}tr:hover{background:var(--vscode-list-hoverBackground)}
  tr.active{background:var(--vscode-list-inactiveSelectionBackground)}
  .kind{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);border-radius:8px;padding:1px 8px;font-size:10px}
  .num{text-align:right}.hint{font-size:11px;opacity:.6;margin-top:10px}
  </style></head><body>
  <h1>CompileDB — Projects <span class="dim">${manifest?.active ? 'active: ' + esc(manifest.active) : ''}</span>
    <span class="actions">
      <button id="rescanBtn" type="button">Rescan</button>
      <button id="genAllBtn" type="button">Generate All</button>
    </span>
  </h1>
  <div class="hint">Click a row to activate (or generate) its compile_commands.json for clangd.</div>
  <table><tr><th>Config</th><th>Kind</th><th>Source</th><th>Entries</th><th>DB file</th></tr>${rows}</table>
  <script>
  const vscode = acquireVsCodeApi();
  document.getElementById('rescanBtn').addEventListener('click',function(){ vscode.postMessage({type:'rescan'}); });
  document.getElementById('genAllBtn').addEventListener('click',function(){ vscode.postMessage({type:'genAll'}); });
  document.querySelectorAll('tr[data-name]').forEach(function(r){
    r.addEventListener('click',function(){ vscode.postMessage({type:'select',name:r.getAttribute('data-name')}); });
  });
  </script></body></html>`;
}

async function showPanel(): Promise<void> {
  const root = wsRoot();
  if (!root) return;
  const store = storeDir(root);
  if (activePanel) {
    activePanelRoot = root;
    activePanel.webview.html = panelHtml(readManifest(store), root);
    activePanel.reveal(vscode.ViewColumn.One);
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'compiledb.panel', 'CompileDB Projects', vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true });
  activePanel = panel;
  activePanelRoot = root;
  panel.onDidDispose(() => { activePanel = undefined; activePanelRoot = undefined; });
  panel.webview.html = panelHtml(readManifest(store), root);
  panel.webview.onDidReceiveMessage(async (msg: { type: string; name?: string }) => {
    const curRoot = activePanelRoot || root;
    const curStore = storeDir(curRoot);
    if (msg.type === 'rescan') { await rescanWorkspace(false); return; }
    if (msg.type === 'genAll') { await generateAll(); return; }
    if (msg.type !== 'select' || !msg.name) return;
    const curManifest = readManifest(curStore);
    const cfg = curManifest?.configs.find((c) => c.name === msg.name);
    if (!cfg || !curManifest) return;
    const src = cfg.file ? path.join(curStore, cfg.file) : '';
    if (!src || !fs.existsSync(src) || fs.statSync(src).isDirectory()) {
      await runSinglePickGenerate(curRoot, cfg);
      return;
    }
    try {
      fs.copyFileSync(src, path.join(curRoot, 'compile_commands.json'));
      curManifest.active = cfg.name;
      fs.writeFileSync(path.join(curStore, 'compiledb.manifest.json'),
        JSON.stringify(curManifest, null, 2) + '\n', 'utf8');
      await contextGlobalState.update(stateKey(curRoot), cfg.name);
      updateStatus(cfg.name);
      panel.webview.html = panelHtml(readManifest(curStore), curRoot);
      vscode.window.showInformationMessage(`CompileDB: active → ${cfg.name}`);
    } catch (err) {
      vscode.window.showErrorMessage(`CompileDB: failed to switch config — ${String(err)}`);
    }
  });
}

export function activate(context: vscode.ExtensionContext) {
  extContext = context;
  contextGlobalState = context.globalState;
  outLog = vscode.window.createOutputChannel('CompileDB', { log: true });
  context.subscriptions.push(outLog);
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  statusBar.command = 'compiledb.switchConfig';
  context.subscriptions.push(statusBar);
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
    vscode.commands.registerCommand('compiledb.showLogs', () => outLog.show(true)),
  );
  const extVersion = String(context.extension?.packageJSON?.version ?? 'unknown');
  log(`CompileDB v${extVersion} activated (platform=${process.platform}, storage="${context.globalStorageUri.fsPath}")`);
  const watcher = vscode.workspace.createFileSystemWatcher('**/{Makefile,Makefile.*,makefile,makefile.*,GNUmakefile,*.mk,*.uvprojx,*.ewp,platformio.ini,.cproject,compile_commands.json}');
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
