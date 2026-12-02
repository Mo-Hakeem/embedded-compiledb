// compile_commands.json generators for embedded project formats.
import * as fs from 'fs';
import * as path from 'path';

export interface CompileDbEntry {
  directory: string;
  file: string;
  arguments: string[];
}
export interface CompileDbConfig {
  name: string;
  source: string;          // project file path
  kind: 'keil' | 'iar' | 'platformio' | 'cmake' | 'cdt' | 'make' | 'existing';
  entries: CompileDbEntry[];
}

export function splitFlags(s: string | undefined): string[] {
  return (s ?? '').split(/[;]+/).map((x) => x.trim()).filter(Boolean);
}

function cFiles(list: string[], projDir: string): string[] {
  const out: string[] = [];
  for (const f of list) {
    const p = f.replace(/^\.\//, '').replace(/\\/g, '/');
    if (/\.(c|cc|cpp|cxx)$/i.test(p)) {
      out.push(path.isAbsolute(p) ? p : path.join(projDir, p));
    }
  }
  return out;
}

function entryFor(file: string, projDir: string, compiler: string,
                 defines: string[], includes: string[], extra: string[]): CompileDbEntry {
  file = file.replace(/\\/g, '/');
  projDir = projDir.replace(/\\/g, '/');
  const args = [compiler, '-c', file, '-o',
    process.platform === 'win32' ? 'nul' : '/dev/null'];
  for (const d of defines) args.push('-D' + d);
  for (const i of includes) {
    const ii = i.replace(/\$PROJ_DIR\$/g, projDir).replace(/\$PROJ_DIR\$[\\/]/g, '')
      .replace(/\\/g, '/');
    const abs = path.isAbsolute(ii) ? ii : path.join(projDir, ii);
    args.push('-I' + abs.replace(/\\/g, '/'));
  }
  args.push(...extra);
  return {
    directory: projDir.replace(/\\/g, '/'),
    file: file.replace(/\\/g, '/'),
    arguments: args,
  };
}

// ---------- Keil .uvprojx ----------
export function parseUvprojx(xml: string, projDir: string,
                              compiler: string, extra: string[]): CompileDbConfig[] {
  const targets: CompileDbConfig[] = [];
  // split into <Target>...</Target> blocks
  const targetRe = /<Target>\s*<TargetName>([^<]*)<\/TargetName>([\s\S]*?)(?=<Target>|<\/Targets>)/g;
  let tm: RegExpExecArray | null;
  while ((tm = targetRe.exec(xml))) {
    const name = tm[1].trim() || 'target';
    const body = tm[2];
    // <Define>/<IncludePath> may repeat; collect all occurrences
    const all = (tag: string): string[] => {
      const out: string[] = [];
      const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(body))) out.push(m[1]);
      return out;
    };
    const defines = all('Define').flatMap(splitFlags);
    const includes = all('IncludePath').flatMap(splitFlags);
    const files = cFiles(
      [...body.matchAll(/<FileName>([^<]+)<\/FileName>/g)].map((m) => m[1].trim()),
      projDir);
    targets.push({
      name, source: path.join(projDir, 'project.uvprojx'), kind: 'keil',
      entries: files.map((f) => entryFor(f, projDir, compiler, defines, includes, extra)),
    });
  }
  return targets;
}

// ---------- IAR .ewp ----------
export function parseEwp(xml: string, projDir: string,
                         compiler: string, extra: string[]): CompileDbConfig[] {
  const grabOpt = (name: string): string => {
    const re = new RegExp(
      `<option>\\s*<name>${name}</name>\\s*<state>[^<]*</state>\\s*<data>([\\s\\S]*?)</data>`, 'g');
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml))) out.push(m[1]);
    return out.join(';');
  };
  const defines = splitFlags(grabOpt('CCDefines').replace(/;/g, ';'));
  const includes = splitFlags(grabOpt('CCIncludePath'));
  const files = cFiles(
    [...xml.matchAll(/<file>\s*<name>([^<]+)<\/name>/g)].map((m) => m[1].trim()),
    projDir);
  const name = /<name>([^<]+)<\/name>/.exec(xml)?.[1]?.trim() ?? 'project';
  return [{
    name, source: path.join(projDir, 'project.ewp'), kind: 'iar',
    entries: files.map((f) => entryFor(f, projDir, compiler, defines, includes, extra)),
  }];
}

// ---------- PlatformIO ----------
export function parsePlatformIO(projectDir: string,
                               compiler: string, extra: string[]): CompileDbConfig[] {
  const ini = path.join(projectDir, 'platformio.ini');
  if (!fs.existsSync(ini)) return [];
  const text = fs.readFileSync(ini, 'utf8');
  const envs = [...text.matchAll(/^\[env:([^\]]+)\]/gm)].map((m) => m[1].trim());
  const configs: CompileDbConfig[] = [];
  const pioDir = path.join(projectDir, '.pio', 'build');
  for (const env of envs) {
    const db = path.join(pioDir, env, 'compile_commands.json');
    if (fs.existsSync(db)) {
      configs.push({
        name: `pio:${env}`, source: db, kind: 'platformio',
        entries: JSON.parse(fs.readFileSync(db, 'utf8')),
      });
    } else {
      configs.push({
        name: `pio:${env}`, source: ini, kind: 'platformio', entries: [],
      });
    }
  }
  return configs;
}

// ---------- Eclipse CDT .cproject (STM32CubeIDE, e2studio, generic CDT) ----------
export function parseCproject(xml: string, projDir: string, workspaceRoot: string,
                              compiler: string, extra: string[]): CompileDbConfig[] {
  const configs: CompileDbConfig[] = [];
  const blocks = [...xml.matchAll(/<configuration\b[^>]*>([\s\S]*?)<\/configuration>/g)];
  const nameRe = /<configuration\b[^>]*\bname="([^"]+)"/;
  for (const b of blocks) {
    const head = b[0].slice(0, 300);
    const nm = nameRe.exec(head) ?? /name="([^"]+)"/.exec(head);
    const name = nm?.[1] ?? 'default';
    const body = b[1];
    const optVal = (idPart: string): string[] => {
      // <option id="...GCC_SYMBOLS..." value="A;B"/> or listOptionValue children
      const out: string[] = [];
      const re = new RegExp(`<option\\b[^>]*id="[^"]*${idPart}[^"]*"[^>]*>([\\s\\S]*?)</option>|<option\\b[^>]*id="[^"]*${idPart}[^"]*"[^>]*/>`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(body))) {
        const seg = m[0];
        const vm = /\bvalue="([^"]*)"/.exec(seg);
        if (vm) out.push(...splitFlags(vm[1]));
        for (const lv of seg.matchAll(/<listOptionValue\b[^>]*\bvalue="([^"]*)"/g)) {
          out.push(...splitFlags(lv[1]));
        }
      }
      return out;
    };
    const defines = optVal('GCC_SYMBOLS');
    const includes = optVal('GCC_INCLUDES');
    // source entries: <entry flags=".." kind="sourcePath" name="src" .../>
    const srcDirs: string[] = [];
    for (const em of body.matchAll(/<entry\b[^>]*>/g)) {
      const tag = em[0];
      if (!/sourcePath/.test(tag)) continue;
      const flags = parseInt(/\bflags="(\d+)"/.exec(tag)?.[1] ?? '0', 10);
      if (flags & 0x1) continue; // excluded from build
      const nm2 = /\bname="([^"]+)"/.exec(tag)?.[1];
      if (nm2) srcDirs.push(nm2);
    }
    const files = collectCDTSources(srcDirs, projDir, workspaceRoot);
    const entries = files.map((f) => entryFor(f, projDir, compiler, defines, includes.map(resolveCdtPath.bind(null, projDir, workspaceRoot)), extra));
    if (entries.length) {
      configs.push({ name, source: path.join(projDir, '.cproject'), kind: 'cdt', entries });
    }
  }
  return configs;
}

function resolveCdtPath(projDir: string, workspaceRoot: string, p: string): string {
  return p
    .replace(/\$\{workspace_loc:([^}]+)\}/g, (_m, inner: string) => {
      const parts = inner.split('/').filter(Boolean);
      // ${workspace_loc:/ProjName/path} -> workspaceRoot/ProjName/path? Actually
      // workspace_loc:/name means project named 'name' in workspace; best effort:
      // treat first segment as project dir if it exists under workspaceRoot.
      const projName = parts[0];
      const rest = parts.slice(1).join('/');
      const cand = path.join(workspaceRoot, projName, rest);
      return fs.existsSync(cand) || fs.existsSync(path.dirname(cand)) ? cand : path.join(projDir, rest || projName);
    })
    .replace(/\$\{ProjDirPath\}/g, projDir)
    .replace(/\\/g, '/');
}

function collectCDTSources(srcDirs: string[], projDir: string, workspaceRoot: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walkDir = (dir: string, depth: number) => {
    if (depth > 8 || out.length > 2000) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (/^(\.git|build|Debug|Release|obj|cmake-build)/i.test(e.name)) continue;
        walkDir(p, depth + 1);
      } else if (/\.(c|cc|cpp|cxx)$/i.test(e.name)) {
        if (!seen.has(p)) { seen.add(p); out.push(p); }
      }
    }
  };
  for (const d of srcDirs) {
    const resolved = resolveCdtPath(projDir, workspaceRoot, d);
    const abs = path.isAbsolute(resolved) ? resolved : path.join(projDir, resolved);
    try {
      if (fs.statSync(abs).isDirectory()) walkDir(abs, 0);
      else if (/\.(c|cc|cpp|cxx)$/i.test(abs)) out.push(abs);
    } catch { /* missing dir */ }
  }
  return out;
}

// ---------- GNU Make / STM32CubeMX Makefile ----------
export function parseMakefile(makePath: string, projDir: string,
                             compiler: string, extra: string[]): CompileDbConfig[] {
  const text = fs.readFileSync(makePath, 'utf8');
  const vars = new Map<string, string>();
  for (const m of text.matchAll(/^([A-Za-z_][\w]*)\s*[:+]?=\s*(.*)$/gm)) {
    vars.set(m[1], m[2].trim());
  }
  const get = (...names: string[]): string => {
    for (const n of names) { const v = vars.get(n); if (v) return v; }
    return '';
  };
  // C_SOURCES may use $(wildcard dir/*.c) or explicit lists / line continuations
  let srcExpr = get('C_SOURCES', 'C_SRCS', 'SRC', 'SRCS', 'OBJS');
  // join line-continued assignments crudely: matchAll already per-line; re-scan multiline
  const mm = /^(?:C_SOURCES|C_SRCS|SRC|SRCS|OBJS)\s*[:+]?=\s*([\s\S]*?)(?=^[A-Za-z_][\w]*\s*[:+]?=|\n\S)/m.exec(text);
  if (mm) srcExpr = mm[1];
  const files = expandMakeSources(srcExpr, projDir);
  if (!files.length) return [];
  const defs = get('C_DEFS', 'DEFS', 'CPPDEFS').split(/[;\s]+/).filter(Boolean)
    .map((d) => d.replace(/^-D/i, ''));
  const incs = get('C_INCLUDES', 'INCLUDES', 'C_INCS').split(/[;\s]+/).filter(Boolean)
    .map((i) => i.replace(/^-I/i, ''));
  const entries = files.map((f) => entryFor(f, projDir, compiler, defs, incs, extra));
  return [{ name: 'make', source: makePath, kind: 'make', entries }];
}

function expandMakeSources(expr: string, projDir: string): string[] {
  const out: string[] = [];
  // $(wildcard path/*.c) expansions
  for (const wm of expr.matchAll(/\$\(wildcard\s+([^)]+)\)/g)) {
    const pat = wm[1].trim();
    // naive glob: dir/*.ext
    const gm = /^(.*)[\\/]\*\.(c|cc|cpp|cxx|s|S)$/i.exec(pat);
    if (!gm) continue;
    const dir = path.join(projDir, gm[1]);
    const ext = '.' + gm[2].toLowerCase();
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.toLowerCase().endsWith(ext)) out.push(path.join(dir, f));
      }
    } catch { /* dir missing */ }
  }
  // explicit paths (strip $(VAR) refs and flags)
  for (const tok of expr.split(/[\s\\]+/)) {
    const t = tok.replace(/\$\([^)]*\)/g, '').replace(/^['"]|['"]$/g, '');
    if (/\.(c|cc|cpp|cxx)$/i.test(t)) {
      const p = path.isAbsolute(t) ? t : path.join(projDir, t);
      if (fs.existsSync(p)) out.push(p);
    }
  }
  return [...new Set(out)];
}

// ---------- CMake / existing ----------
export function findCmakeDb(projectDir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(projectDir)) return out;
  for (const e of fs.readdirSync(projectDir, { withFileTypes: true })) {
    if (e.isDirectory() && /^(build|cmake-build|out)/i.test(e.name)) {
      const db = path.join(projectDir, e.name, 'compile_commands.json');
      if (fs.existsSync(db)) out.push(db);
    }
  }
  const root = path.join(projectDir, 'compile_commands.json');
  if (fs.existsSync(root)) out.push(root);
  return out;
}

export function findProjectFiles(root: string): { uvprojx: string[]; ewp: string[]; pio: string[]; cproject: string[]; makefiles: string[] } {
  const uvprojx: string[] = []; const ewp: string[] = []; const pio: string[] = [];
  const cproject: string[] = []; const makefiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        walk(p, depth + 1);
        continue;
      }
      if (e.name === 'node_modules') continue;
      if (e.name.endsWith('.uvprojx')) uvprojx.push(p);
      else if (e.name.endsWith('.ewp')) ewp.push(p);
      else if (e.name === 'platformio.ini') pio.push(p);
      else if (e.name === '.cproject') cproject.push(p);
      else if (/^makefile$|^makefile\.|\.mk$/i.test(e.name) || e.name === 'Makefile') makefiles.push(p);
    }
  };
  walk(root, 0);
  return { uvprojx, ewp, pio, cproject, makefiles };
}

export function writeDb(dir: string, entries: CompileDbEntry[], suffix = ''): string {
  const file = path.join(dir, `compile_commands${suffix}.json`);
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n', 'utf8');
  return file;
}

export function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]+/g, '_');
}
