// compile_commands.json generators for embedded project formats.
import * as cp from 'child_process';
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

function splitKeilDefines(s: string | undefined): string[] {
  return (s ?? '').split(/[;,\s]+/).map((x) => x.trim()).filter(Boolean);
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
  const cleanXml = xml.replace(/<!--[\s\S]*?-->/g, '');
  const targets: CompileDbConfig[] = [];
  const targetRe = /<Target\b[^>]*>([\s\S]*?)<\/Target>/g;
  let tm: RegExpExecArray | null;
  while ((tm = targetRe.exec(cleanXml))) {
    const body = tm[1];
    const name = /<TargetName>([^<]*)<\/TargetName>/.exec(body)?.[1]?.trim() || 'target';
    const all = (tag: string): string[] => {
      const out: string[] = [];
      const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(body))) out.push(m[1]);
      return out;
    };
    const defines = all('Define').flatMap(splitKeilDefines);
    const includes = all('IncludePath').flatMap(splitFlags);
    const rawFiles: string[] = [];
    for (const fm of body.matchAll(/<File>([\s\S]*?)<\/File>/g)) {
      const fBody = fm[1];
      if (/<IncludeInBuild>\s*0\s*<\/IncludeInBuild>/.test(fBody)) continue;
      const fp = /<FilePath>([^<]+)<\/FilePath>/.exec(fBody)?.[1]?.trim();
      const fn = /<FileName>([^<]+)<\/FileName>/.exec(fBody)?.[1]?.trim();
      if (fp || fn) rawFiles.push((fp || fn)!);
    }
    if (!rawFiles.length) {
      for (const fm of body.matchAll(/<FileName>([^<]+)<\/FileName>/g)) rawFiles.push(fm[1].trim());
    }
    const files = cFiles(rawFiles, projDir);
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
  const cleanXml = xml.replace(/<!--[\s\S]*?-->/g, '');
  const cfgBlocks = [...cleanXml.matchAll(/<configuration\b[^>]*>([\s\S]*?)<\/configuration>/g)];
  const blocks = cfgBlocks.length ? cfgBlocks.map((b) => b[1]) : [cleanXml];
  const filePaths = [...cleanXml.matchAll(/<file>\s*<name>([^<]+)<\/name>/g)]
    .map((m) => m[1].trim().replace(/\$PROJ_DIR\$[\\/]?/g, '').replace(/\\/g, '/'));
  const files = cFiles(filePaths, projDir);
  const out: CompileDbConfig[] = [];

  for (const body of blocks) {
    const grabOpt = (optName: string): string[] => {
      const res: string[] = [];
      const re = new RegExp(`<option>\\s*<name>${optName}</name>([\\s\\S]*?)</option>`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(body))) {
        const inner = m[1];
        const dataMatches = [...inner.matchAll(/<data>([\s\S]*?)<\/data>/g)];
        if (dataMatches.length) {
          for (const d of dataMatches) res.push(...splitFlags(d[1]));
        } else {
          for (const st of inner.matchAll(/<state>([^<]*)<\/state>/g)) res.push(...splitFlags(st[1]));
        }
      }
      return res;
    };
    const defines = grabOpt('CCDefines');
    const includes = grabOpt('CCIncludePath');
    const name = /<name>([^<]+)<\/name>/.exec(body)?.[1]?.trim() ?? 'project';
    out.push({
      name, source: path.join(projDir, 'project.ewp'), kind: 'iar',
      entries: files.map((f) => entryFor(f, projDir, compiler, defines, includes, extra)),
    });
  }
  return out;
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
    let entries: CompileDbEntry[] = [];
    if (fs.existsSync(db)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(db, 'utf8'));
        entries = Array.isArray(parsed) ? parsed : [];
      } catch { entries = []; }
      configs.push({ name: `pio:${env}`, source: db, kind: 'platformio', entries });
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
    const headEnd = b[0].indexOf('>');
    const head = headEnd >= 0 ? b[0].slice(0, headEnd + 1) : b[0].slice(0, 300);
    const nm = nameRe.exec(head) ?? /name="([^"]+)"/.exec(head);
    const name = nm?.[1] ?? 'default';
    const body = b[1];
    const optVal = (idPart: string): string[] => {
      const out: string[] = [];
      const re = new RegExp(`<option\\b[^>]*id="[^"]*${idPart}[^"]*"[^>]*(?:/>|>([\\s\\S]*?)</option>)`, 'g');
      let m: RegExpExecArray | null;
      while ((m = re.exec(body))) {
        const seg = m[0];
        const vm = /\bvalue="([^"]*)"/.exec(seg);
        if (vm) out.push(...splitFlags(vm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')));
        for (const lv of seg.matchAll(/<listOptionValue\b[^>]*\bvalue="([^"]*)"/g)) {
          out.push(...splitFlags(lv[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')));
        }
      }
      return out;
    };
    const defines = [...new Set([...optVal('GCC_SYMBOLS'), ...optVal('GXX_SYMBOLS')])];
    const includes = [...new Set([...optVal('GCC_INCLUDES'), ...optVal('GXX_INCLUDES')])];
    const srcDirs: string[] = [];
    for (const em of body.matchAll(/<entry\b[^>]*>/g)) {
      const tag = em[0];
      if (!/sourcePath/.test(tag)) continue;
      const flags = parseInt(/\bflags="(\d+)"/.exec(tag)?.[1] ?? '0', 10);
      if (flags & 0x1) continue;
      const nm2 = /\bname="([^"]*)"/.exec(tag)?.[1];
      if (nm2 !== undefined) srcDirs.push(nm2 || '.');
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
        if (/^(\.git|build|Debug|Release|obj|cmake-build)$/i.test(e.name)) continue;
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

// ---------- GNU Make / STM32CubeMX / Parameterized Makefile ----------
function collectMakeVars(text: string, projDir: string, depth = 0, vars = new Map<string, string>(), rootDir = projDir): Map<string, string> {
  const joined = text.replace(/\\\r?\n/g, ' ');
  for (const rawLine of joined.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (depth < 2) {
      const incM = /^-?include\s+(.+)$/.exec(line);
      if (incM) {
        const expandedInc = expandMakeVars(incM[1].trim(), vars);
        for (const f of expandedInc.split(/\s+/)) {
          if (!f || f.includes('$(') || f.includes('${')) continue;
          let incPath = path.isAbsolute(f) ? f : path.join(rootDir, f);
          if (!fs.existsSync(incPath) && projDir !== rootDir) {
            incPath = path.join(projDir, f);
          }
          try {
            collectMakeVars(fs.readFileSync(incPath, 'utf8'), path.dirname(incPath), depth + 1, vars, rootDir);
          } catch { /* missing include */ }
        }
        continue;
      }
    }
    const m = /^(?:(?:export|override)\s+)?([A-Za-z_][\w]*)\s*(\+=|:=|\?=|=)\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, name, op, val] = m;
    if (op === '+=') {
      const prev = vars.get(name) ?? '';
      vars.set(name, prev ? `${prev} ${val.trim()}` : val.trim());
    } else if (op === '?=') {
      if (!vars.has(name)) vars.set(name, val.trim());
    } else {
      vars.set(name, val.trim());
    }
  }
  return vars;
}

function expandMakeVars(expr: string, vars: Map<string, string>): string {
  let cur = expr;
  for (let pass = 0; pass < 4; pass++) {
    const next = cur.replace(/\$\(([A-Za-z_][\w]*)\)|\$\{([A-Za-z_][\w]*)\}/g, (full, a, b) => {
      const v = vars.get(a || b);
      return v !== undefined ? v : full;
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function extractFlagValues(tokens: string[], flag: '-I' | '-D'): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === flag && i + 1 < tokens.length) {
      const next = tokens[++i];
      if (flag === '-I') out.push(...next.split(',').filter(Boolean));
      else out.push(next);
    } else if (t.startsWith(flag) && t.length > 2) {
      const rest = t.slice(2);
      if (flag === '-I') out.push(...rest.split(',').filter(Boolean));
      else out.push(rest);
    }
  }
  return out;
}

export function parseMakefile(makePath: string, projDir: string,
                             compiler: string, extra: string[]): CompileDbConfig[] {
  const text = fs.readFileSync(makePath, 'utf8');
  const vars = collectMakeVars(text, projDir);
  const get = (...names: string[]): string => {
    const parts: string[] = [];
    for (const n of names) {
      const v = vars.get(n);
      if (v) parts.push(expandMakeVars(v, vars));
    }
    return parts.join(' ');
  };
  const srcExpr = get('C_SOURCES', 'CXX_SOURCES', 'CPP_SOURCES', 'C_SRCS', 'SRC', 'SRCS', 'SOURCES', 'OBJS');
  const files = expandMakeSources(srcExpr, projDir);
  if (!files.length) return [];

  const cflags = get('CFLAGS', 'CPPFLAGS', 'CXXFLAGS').split(/\s+/).filter(Boolean);
  const defTokens = get('C_DEFS', 'DEFS', 'CPPDEFS').split(/[;\s]+/).filter(Boolean);
  const defs = [
    ...extractFlagValues(defTokens, '-D'),
    ...defTokens.filter((d, idx, arr) => !d.startsWith('-') && (idx === 0 || arr[idx - 1] !== '-U')),
    ...extractFlagValues(cflags, '-D'),
  ];
  const incTokens = get('C_INCLUDES', 'INCLUDES', 'C_INCS').split(/[;,\s]+/).filter(Boolean);
  const incs = [
    ...extractFlagValues(incTokens, '-I'),
    ...incTokens.filter((i, idx, arr) => !i.startsWith('-') && (idx === 0 || !/^-(?:isystem|iquote|idirafter)$/.test(arr[idx - 1]))),
    ...extractFlagValues(cflags, '-I'),
  ];
  const entries = files.map((f) => entryFor(f, projDir, compiler, [...new Set(defs)], [...new Set(incs)], extra));
  return [{ name: 'make', source: makePath, kind: 'make', entries }];
}

function expandMakeSources(expr: string, projDir: string): string[] {
  const out: string[] = [];
  for (const wm of expr.matchAll(/\$\(wildcard\s+([^)]+)\)/g)) {
    for (const pat of wm[1].trim().split(/\s+/)) {
      const gm = /^(?:(.*)[\\/])?\*\.(c|cc|cpp|cxx)$/i.exec(pat);
      if (!gm) continue;
      const dir = gm[1] ? path.join(projDir, gm[1]) : projDir;
      const ext = '.' + gm[2].toLowerCase();
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.toLowerCase().endsWith(ext)) out.push(path.join(dir, f));
        }
      } catch { /* dir missing */ }
    }
  }
  for (const tok of expr.split(/\s+/)) {
    if (/\$\([^)]*\)|\$\{[^}]*\}/.test(tok)) continue;
    const t = tok.replace(/^['"]|['"]$/g, '');
    if (/\.(c|cc|cpp|cxx)$/i.test(t)) {
      const p = path.isAbsolute(t) ? t : path.join(projDir, t);
      if (fs.existsSync(p)) out.push(p);
    } else if (/\.o$/i.test(t)) {
      const stem = t.slice(0, -2);
      for (const ext of ['.c', '.cpp', '.cc', '.cxx']) {
        const p = path.isAbsolute(stem + ext) ? (stem + ext) : path.join(projDir, stem + ext);
        if (fs.existsSync(p)) { out.push(p); break; }
      }
    }
  }
  return [...new Set(out)];
}

function splitShellCommands(line: string): string[] {
  const cmds: string[] = [];
  let cur = '';
  let q: string | null = null;
  let bs = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      cur += ch;
      if (ch === q && (q === "'" || bs % 2 === 0)) q = null;
      bs = (ch === '\\') ? bs + 1 : 0;
    } else if ((ch === '"' || ch === "'") && bs % 2 === 0) {
      q = ch;
      cur += ch;
      bs = 0;
    } else if (ch === ';') {
      if (cur.trim()) cmds.push(cur.trim());
      cur = '';
      bs = 0;
    } else if (ch === '&' && line[i + 1] === '&') {
      if (cur.trim()) cmds.push(cur.trim());
      cur = '';
      bs = 0;
      i++;
    } else if (ch === '|' && line[i + 1] === '|') {
      if (cur.trim()) cmds.push(cur.trim());
      cur = '';
      bs = 0;
      i++;
    } else {
      cur += ch;
      bs = (ch === '\\') ? bs + 1 : 0;
    }
  }
  if (cur.trim()) cmds.push(cur.trim());
  return cmds;
}

function tokenizeCmd(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && q === '"' && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
        cur += cmd[++i];
      } else if (ch === q) {
        q = null;
      } else {
        cur += ch;
      }
    } else if (ch === '\\' && cmd[i + 1] === '"') {
      cur += cmd[++i];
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

function isCompilerExe(tok: string): boolean {
  const base = path.basename(tok).replace(/\.exe$/i, '').toLowerCase();
  if (/^(ar|ld|objcopy|objdump|size|nm|strip|ranlib|rm|echo|mkdir|cp|mv|python|python3)$/.test(base)) return false;
  return /(?:^|-)(?:gcc|g\+\+|clang|clang\+\+|cc|c\+\+|armclang|tiarmclang|armcc|iccarm|iccrx|ccrx|sdcc|cl)(?:-[\d.]+)?$/.test(base);
}

export function normalizeCygwinPath(p: string, win32 = process.platform === 'win32'): string {
  if (!p || !win32) return p;
  const m = /^(?:[A-Za-z]:)?[\\/]cygdrive[\\/]([a-zA-Z])(?:[\\/](.*))?$/.exec(p);
  if (!m) return p;
  const drive = m[1].toUpperCase();
  const rest = (m[2] ?? '').replace(/\\/g, '/');
  return rest ? `${drive}:/${rest}` : `${drive}:/`;
}

export function remapEntriesToRoot(
  entries: CompileDbEntry[],
  rootDir: string,
  onMissingPath?: (msg: string) => void,
  onSummary?: (checkedCount: number, missingCount: number) => void
): CompileDbEntry[] {
  const rootNorm = path.resolve(normalizeCygwinPath(rootDir)).replace(/\\/g, '/');
  const checked = new Set<string>();
  const reported = new Set<string>();
  const checkExists = (kind: string, rawVal: string, resolved: string, baseDir: string): void => {
    if (!resolved) return;
    const key = `${kind}|${resolved}`;
    if (checked.has(key)) return;
    checked.add(key);
    if (!fs.existsSync(resolved)) {
      reported.add(key);
      onMissingPath?.(`Missing ${kind} path: "${resolved}" (from "${rawVal}", base "${baseDir.replace(/\\/g, '/')}")`);
    }
  };
  const resolveRel = (baseDir: string, val: string): string => {
    const v = normalizeCygwinPath(val);
    if (!v) return v;
    if (path.isAbsolute(v) || /^[A-Za-z]:[\\/]/.test(v)) return path.resolve(v).replace(/\\/g, '/');
    return path.resolve(baseDir, v).replace(/\\/g, '/');
  };
  const pathTwoTok = new Set(['-I', '-isystem', '-iquote', '-idirafter', '-include', '-imacros', '-isysroot', '--sysroot', '-o', '-L']);
  const pathJoined = /^(-I|-isystem|-iquote|-idirafter|-include|-imacros|-isysroot|--sysroot=|-L)(.+)$/;
  const nonPathTwoTok = new Set(['-D', '-U', '-MF', '-MT', '-MQ', '-target', '-Xclang', '-arch', '-x', '-T']);

  const out = entries.map((e) => {
    const entryDir = e.directory ? normalizeCygwinPath(e.directory) : '';
    const baseDir = entryDir ? path.resolve(rootNorm, entryDir) : path.resolve(rootNorm);
    const fileAbs = resolveRel(baseDir, e.file);
    checkExists('source', e.file, fileAbs, baseDir);
    const argv = e.arguments ? [...e.arguments] : [];
    const outArgs: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (nonPathTwoTok.has(a) && i + 1 < argv.length) {
        outArgs.push(a, argv[++i]);
        continue;
      }
      if (pathTwoTok.has(a) && i + 1 < argv.length) {
        const val = argv[++i];
        if (a === '-o' && (val === 'nul' || val === '/dev/null')) {
          outArgs.push(a, val);
        } else {
          const resolved = resolveRel(baseDir, val);
          if (a !== '-o') checkExists(a, val, resolved, baseDir);
          outArgs.push(a, resolved);
        }
        continue;
      }
      const jm = pathJoined.exec(a);
      if (jm) {
        const resolved = resolveRel(baseDir, jm[2]);
        checkExists(jm[1].replace(/=$/, ''), jm[2], resolved, baseDir);
        outArgs.push(`${jm[1]}${resolved}`);
        continue;
      }
      if (!a.startsWith('-') && /\.(c|cc|cpp|cxx|s|S)$/i.test(a)) {
        const resolved = resolveRel(baseDir, a);
        checkExists('source', a, resolved, baseDir);
        outArgs.push(resolved);
        continue;
      }
      outArgs.push(a);
    }
    return { directory: rootNorm, file: fileAbs, arguments: outArgs };
  });
  onSummary?.(checked.size, reported.size);
  return out;
}

export function parseMakeDryRunOutput(
  stdout: string,
  initialDir: string,
  extra: string[],
  onDirChange?: (dir: string, reason: string) => void
): CompileDbEntry[] {
  const dirStack: string[] = [path.resolve(normalizeCygwinPath(initialDir))];
  let activeSubMakeDir: string | null = null;
  const byFile = new Map<string, CompileDbEntry>();
  const joined = stdout.replace(/\\\r?\n/g, ' ');

  const unwrapSubshell = (cmds: string[], depth = 0): string[] => {
    if (depth >= 4) return cmds;
    const out: string[] = [];
    for (const c of cmds) {
      const toks = tokenizeCmd(c.replace(/^\(\s*|\s*\)$/g, ''));
      if (toks.length >= 3) {
        const exe = path.basename(toks[0]).replace(/\.exe$/i, '').toLowerCase();
        if ((exe === 'sh' || exe === 'bash' || exe === 'ash' || exe === 'dash') && toks[1] === '-c') {
          out.push(...unwrapSubshell(splitShellCommands(toks.slice(2).join(' ')), depth + 1));
          continue;
        }
        if (exe === 'cmd' && toks[1].toLowerCase() === '/c') {
          out.push(...unwrapSubshell(splitShellCommands(toks.slice(2).join(' ')), depth + 1));
          continue;
        }
      }
      out.push(c);
    }
    return out;
  };

  for (const rawLine of joined.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const enterM = /^[^\s:]*(?:make(?:\.exe)?(?:\[\d+\])?):\s+Entering directory\s+[`'"]([^`'"]+)[`'"]/.exec(line);
    if (enterM) {
      activeSubMakeDir = null;
      const d = path.resolve(normalizeCygwinPath(enterM[1]));
      dirStack.push(d);
      onDirChange?.(d.replace(/\\/g, '/'), 'Entering directory');
      continue;
    }
    const leaveM = /^[^\s:]*(?:make(?:\.exe)?(?:\[\d+\])?):\s+Leaving directory\s+[`'"]([^`'"]+)[`'"]/.exec(line);
    if (leaveM) {
      activeSubMakeDir = null;
      if (dirStack.length > 1) dirStack.pop();
      continue;
    }

    let curDir = activeSubMakeDir ?? dirStack[dirStack.length - 1];
    const pushdStack: string[] = [];
    for (const cmd of unwrapSubshell(splitShellCommands(line))) {
      let tokens = tokenizeCmd(cmd.replace(/^\(\s*|\s*\)$/g, ''));
      while (tokens.length > 1 && (/^[A-Za-z_]\w*=/.test(tokens[0]) || /^(ccache|sccache|distcc|time|env)$/i.test(path.basename(tokens[0]).replace(/\.exe$/i, '')))) {
        const w = path.basename(tokens[0]).replace(/\.exe$/i, '').toLowerCase();
        tokens = tokens.slice(1);
        if ((w === 'env' || w === 'time') && tokens.length > 1 && tokens[0].startsWith('-')) tokens = tokens.slice(1);
      }
      if (!tokens.length) continue;
      const head = tokens[0].toLowerCase();
      const headExe = path.basename(tokens[0]).replace(/\.exe$/i, '').toLowerCase();
      if (/^(?:make|gmake|mingw32-make)(?:-[\d.]+)?$/.test(headExe)) {
        let subC: string | undefined;
        for (let i = 1; i < tokens.length; i++) {
          const t = tokens[i];
          if (t === '-C' && i + 1 < tokens.length) { subC = tokens[++i]; }
          else if (t.startsWith('-C') && t.length > 2) { subC = t.slice(2); }
          else if (t === '--directory' && i + 1 < tokens.length) { subC = tokens[++i]; }
          else if (t.startsWith('--directory=')) { subC = t.slice('--directory='.length); }
        }
        if (subC) {
          const subNorm = normalizeCygwinPath(subC);
          const base = dirStack[dirStack.length - 1];
          activeSubMakeDir = path.isAbsolute(subNorm) ? path.resolve(subNorm) : path.resolve(base, subNorm);
          curDir = activeSubMakeDir;
          onDirChange?.(curDir.replace(/\\/g, '/'), 'make -C');
          continue;
        }
      }
      if ((head === 'cd' || head === 'pushd') && tokens.length >= 2) {
        const cdTarget = (tokens[1].toLowerCase() === '/d' && tokens.length >= 3) ? tokens[2] : tokens[1];
        if (cdTarget && !cdTarget.startsWith('-')) {
          if (head === 'pushd') pushdStack.push(curDir);
          const cdNorm = normalizeCygwinPath(cdTarget);
          curDir = path.isAbsolute(cdNorm) ? cdNorm : path.resolve(curDir, cdNorm);
          onDirChange?.(curDir.replace(/\\/g, '/'), head);
          continue;
        }
      }
      if (head === 'popd') {
        if (pushdStack.length) curDir = pushdStack.pop()!;
        continue;
      }
      if (!tokens.length || !isCompilerExe(tokens[0])) continue;
      // Skip dependency-only / preprocess-only calls so they don't overwrite real -c entries
      if (tokens.some((t) => t === '-M' || t === '-MM') && !tokens.includes('-c')) continue;

      // Expand @response files if present
      const expanded: string[] = [];
      for (const t of tokens) {
        if (t.startsWith('@') && t.length > 1) {
          const rspRaw = normalizeCygwinPath(t.slice(1));
          const rsp = path.isAbsolute(rspRaw) ? rspRaw : path.join(curDir, rspRaw);
          try {
            expanded.push(...tokenizeCmd(fs.readFileSync(rsp, 'utf8').replace(/\r?\n/g, ' ')));
            continue;
          } catch { /* keep literal @arg */ }
        }
        expanded.push(t);
      }
      tokens = expanded;

      const skipNext = new Set(['-o', '-MF', '-MT', '-MQ', '-I', '-D', '-U', '-isystem', '-iquote', '-idirafter', '-include', '-imacros', '-isysroot', '--sysroot', '-target', '-Xclang', '-arch', '-x', '-T', '-L']);
      const sources: string[] = [];
      for (let i = 1; i < tokens.length; i++) {
        const t = tokens[i];
        if (skipNext.has(t)) { i++; continue; }
        if (!t.startsWith('-') && /\.(c|cc|cpp|cxx)$/i.test(t)) {
          sources.push(t);
        }
      }
      if (!sources.length) continue;

      const dirNorm = curDir.replace(/\\/g, '/');
      // Split malformed comma-joined -I flags (e.g. -Ipath1,../include or -I path1,../include) unless literal path exists
      const normalizedTokens: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === '-I' && i + 1 < tokens.length && tokens[i + 1].includes(',')) {
          const rest = tokens[++i];
          const restNorm = normalizeCygwinPath(rest);
          const literal = path.isAbsolute(restNorm) ? restNorm : path.resolve(curDir, restNorm);
          if (!fs.existsSync(literal)) {
            for (const part of rest.split(',')) {
              if (part.trim()) normalizedTokens.push('-I' + part.trim());
            }
            continue;
          }
          normalizedTokens.push('-I', rest);
          continue;
        }
        if (t.startsWith('-I') && t.length > 2 && t.includes(',')) {
          const rest = t.slice(2);
          const restNorm = normalizeCygwinPath(rest);
          const literal = path.isAbsolute(restNorm) ? restNorm : path.resolve(curDir, restNorm);
          if (!fs.existsSync(literal)) {
            for (const part of rest.split(',')) {
              if (part.trim()) normalizedTokens.push('-I' + part.trim());
            }
            continue;
          }
        }
        normalizedTokens.push(t);
      }
      const argsNorm = [...normalizedTokens, ...extra];
      for (const src of sources) {
        const srcNorm = normalizeCygwinPath(src);
        const abs = (path.isAbsolute(srcNorm) ? srcNorm : path.resolve(curDir, srcNorm)).replace(/\\/g, '/');
        byFile.set(abs, { directory: dirNorm, file: abs, arguments: argsNorm });
      }
    }
  }
  return [...byFile.values()];
}

export function extractMakefileTargets(makePath: string): string[] {
  let text = '';
  try { text = fs.readFileSync(makePath, 'utf8'); } catch { return []; }
  const skip = new Set(['help', 'clean', 'distclean', 'mrproper', 'install', 'uninstall', 'flash', 'erase', 'reset', 'debug', 'test', 'check', 'format', 'lint', 'docs', 'info', 'list', 'all-clean']);
  const found: string[] = [];
  const seen = new Set<string>();
  const defGoalM = /^\s*\.DEFAULT_GOAL\s*[:?]?=\s*([^\s#]+)/m.exec(text);
  const defGoal = defGoalM?.[1];
  for (const m of text.matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)) {
    const t = m[1];
    if (t.startsWith('.') || t.includes('%') || skip.has(t.toLowerCase()) || t === defGoal) continue;
    if (!seen.has(t)) { seen.add(t); found.push(t); }
  }
  // Prioritize common build target names first, then remaining file-order targets
  const priority = ['all', 'build', 'default', 'app', 'firmware', 'elf', 'hex', 'bin', 'release', 'debug'];
  found.sort((a, b) => {
    const ia = priority.indexOf(a.toLowerCase());
    const ib = priority.indexOf(b.toLowerCase());
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return 0;
  });
  return found.slice(0, 4);
}

export type TraceResult = {
  entries: CompileDbEntry[];
  error?: string;
  exitCode?: number | null;
  stdoutLines?: number;
  cmdLine?: string;
  detectedDirs?: string[];
};

const compilerIncCache = new Map<string, string[]>();

export function queryCompilerIncludes(compiler: string, cwd: string): string[] {
  if (!compiler) return [];
  const key = compiler.trim();
  const cached = compilerIncCache.get(key);
  if (cached) return cached;
  const out: string[] = [];
  try {
    const res = cp.spawnSync(key, ['-E', '-Wp,-v', '-x', 'c', '-'], {
      cwd, input: '', encoding: 'utf8', timeout: 5000, shell: process.platform === 'win32',
    });
    const text = (res.stderr || '') + '\n' + (res.stdout || '');
    let inside = false;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (line.includes('#include <...> search starts here:')) { inside = true; continue; }
      if (line.includes('End of search list.')) { inside = false; break; }
      if (inside && line) {
        const norm = normalizeCygwinPath(line);
        const abs = path.resolve(norm).replace(/\\/g, '/');
        if (fs.existsSync(abs) && !out.includes(abs)) out.push(abs);
      }
    }
  } catch { /* compiler not runnable or missing */ }
  compilerIncCache.set(key, out);
  return out;
}

const UNSUPPORTED_CLANGD_FLAG = /^-m(?:lx16|ram-align|dpage|fix-|no-dp|tiny|near|far|big-endian|little-endian|no-unaligned-access)/i;

export function sanitizeClangdEntries(
  entries: CompileDbEntry[],
  cwd: string
): { entries: CompileDbEntry[]; strippedFlags: string[]; sysIncludes: string[] } {
  const strippedSet = new Set<string>();
  const sysIncSet = new Set<string>();
  const out = entries.map((e) => {
    const argv = e.arguments ? [...e.arguments] : [];
    const filtered: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (i > 0 && UNSUPPORTED_CLANGD_FLAG.test(a)) {
        strippedSet.add(a);
        continue;
      }
      filtered.push(a);
    }
    const comp = filtered[0] || '';
    const sysIncs = queryCompilerIncludes(comp, cwd);
    for (const inc of sysIncs) {
      sysIncSet.add(inc);
      const already = filtered.some((x, idx) =>
        x === `-I${inc}` || x === `-isystem${inc}` || (x === '-isystem' && filtered[idx + 1] === inc)
      );
      if (!already) filtered.push('-isystem', inc);
    }
    return { ...e, arguments: filtered };
  });
  return { entries: out, strippedFlags: [...strippedSet], sysIncludes: [...sysIncSet] };
}

function runSpawnAsync(
  cmd: string,
  args: string[],
  cwd: string,
  shell: boolean,
  timeoutMs: number,
  onProgress?: (elapsedSec: number, lines: number) => void
): Promise<{ status: number | null; stdout: string; stderr: string; error?: Error; timedOut?: boolean }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let lineCount = 0;
    let settled = false;
    let timedOut = false;
    const start = Date.now();
    let child: cp.ChildProcess;
    try {
      child = cp.spawn(cmd, args, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ status: null, stdout: '', stderr: '', error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    const progressTimer = onProgress ? setInterval(() => {
      onProgress(Math.round((Date.now() - start) / 1000), lineCount);
    }, 10000) : undefined;
    const killTimer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    const finish = (res: { status: number | null; stdout: string; stderr: string; error?: Error; timedOut?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (progressTimer) clearInterval(progressTimer);
      resolve(res);
    };
    child.stdout?.on('data', (d: Buffer) => {
      const s = d.toString('utf8');
      stdout += s;
      for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) lineCount++;
    });
    child.stderr?.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => finish({ status: null, stdout, stderr, error: err, timedOut }));
    child.on('close', (code) => finish({ status: code, stdout, stderr, timedOut }));
  });
}

export async function traceMakefileAsync(
  cwd: string,
  command = 'make',
  args: string[] = [],
  extra: string[] = [],
  timeoutMs = 180000,
  onProgress?: (elapsedSec: number, lines: number) => void
): Promise<TraceResult> {
  const fullArgs = ['-n', '-B', '-w', ...args];
  const candidates = command === 'make' ? ['make', 'mingw32-make', 'gmake'] : [command];
  let cmdUsed = command;
  let cmdLine = `${cmdUsed} ${fullArgs.join(' ')}`;
  let usedShell = false;
  let res = await runSpawnAsync(cmdUsed, fullArgs, cwd, false, timeoutMs, onProgress);
  if (res.error) {
    for (const alt of candidates.slice(1)) {
      const r2 = await runSpawnAsync(alt, fullArgs, cwd, false, timeoutMs, onProgress);
      if (!r2.error) { res = r2; cmdUsed = alt; cmdLine = `${alt} ${fullArgs.join(' ')}`; break; }
    }
  }
  if (res.error && process.platform === 'win32') {
    for (const alt of candidates) {
      const r2 = await runSpawnAsync(alt, fullArgs, cwd, true, timeoutMs, onProgress);
      if (!r2.error && (r2.status === 0 || r2.stdout.trim())) {
        res = r2; cmdUsed = alt; cmdLine = `${alt} ${fullArgs.join(' ')}`; usedShell = true; break;
      }
    }
  }
  if (res.status !== 0 && /unknown|invalid|unrecognized/i.test(res.stderr) && /-w/.test(res.stderr)) {
    const fallbackArgs = ['-n', '-B', ...args];
    cmdLine = `${cmdUsed} ${fallbackArgs.join(' ')}`;
    res = await runSpawnAsync(cmdUsed, fallbackArgs, cwd, usedShell, timeoutMs, onProgress);
  }
  const stdout = res.stdout || '';
  const stdoutLines = stdout ? stdout.split(/\r?\n/).length : 0;
  const dirSeen = new Set<string>();
  const entries = parseMakeDryRunOutput(stdout, cwd, extra, (d, reason) => dirSeen.add(`${d} (${reason})`));
  const detectedDirs = [...dirSeen];
  if (entries.length > 0) {
    const errNote = res.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s (partial output)` : undefined;
    return { entries, exitCode: res.status, stdoutLines, cmdLine, detectedDirs, error: errNote };
  }
  if (res.timedOut) {
    return { entries: [], error: `make dry-run timed out after ${Math.round(timeoutMs / 1000)}s`, exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
  }
  if (res.error) return { entries: [], error: res.error.message, exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
  if (res.status !== 0) {
    return { entries: [], error: (res.stderr || stdout || `exit code ${res.status}`).trim(), exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
  }
  return { entries: [], exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
}

export function traceMakefile(
  cwd: string,
  command = 'make',
  args: string[] = [],
  extra: string[] = []
): { entries: CompileDbEntry[]; error?: string; exitCode?: number | null; stdoutLines?: number; cmdLine?: string; detectedDirs?: string[] } {
  const fullArgs = ['-n', '-B', '-w', ...args];
  const candidates = command === 'make' ? ['make', 'mingw32-make', 'gmake'] : [command];
  let cmdUsed = command;
  let cmdLine = `${cmdUsed} ${fullArgs.join(' ')}`;
  let usedShell = false;
  let res = cp.spawnSync(cmdUsed, fullArgs, {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, shell: false,
  });
  if (res.error) {
    for (const alt of candidates.slice(1)) {
      const r2 = cp.spawnSync(alt, fullArgs, {
        cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, shell: false,
      });
      if (!r2.error) { res = r2; cmdUsed = alt; cmdLine = `${alt} ${fullArgs.join(' ')}`; break; }
    }
  }
  if (res.error && process.platform === 'win32') {
    for (const alt of candidates) {
      const r2 = cp.spawnSync(alt, fullArgs, {
        cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, shell: true,
      });
      if (!r2.error && (r2.status === 0 || (r2.stdout || '').trim())) {
        res = r2; cmdUsed = alt; cmdLine = `${alt} ${fullArgs.join(' ')}`; usedShell = true; break;
      }
    }
  }
  if (res.status !== 0 && /unknown|invalid|unrecognized/i.test(res.stderr || '') && /-w/.test(res.stderr || '')) {
    const fallbackArgs = ['-n', '-B', ...args];
    cmdLine = `${cmdUsed} ${fallbackArgs.join(' ')}`;
    res = cp.spawnSync(cmdUsed, fallbackArgs, {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, shell: usedShell,
    });
  }
  const stdout = res.stdout || '';
  const stdoutLines = stdout ? stdout.split(/\r?\n/).length : 0;
  const dirSeen = new Set<string>();
  const entries = parseMakeDryRunOutput(stdout, cwd, extra, (d, reason) => dirSeen.add(`${d} (${reason})`));
  const detectedDirs = [...dirSeen];
  if (entries.length > 0) return { entries, exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
  if (res.error) return { entries: [], error: res.error.message, exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
  if (res.status !== 0) {
    return { entries: [], error: (res.stderr || stdout || `exit code ${res.status}`).trim(), exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
  }
  return { entries: [], exitCode: res.status, stdoutLines, cmdLine, detectedDirs };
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
  return out;
}

export function findProjectFiles(root: string): { uvprojx: string[]; ewp: string[]; pio: string[]; cproject: string[]; makefiles: string[] } {
  const uvprojx: string[] = []; const ewp: string[] = []; const pio: string[] = [];
  const cproject: string[] = []; const makefiles: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      const isDir = e.isDirectory() || (e.isSymbolicLink() && (() => { try { return fs.statSync(p).isDirectory(); } catch { return false; } })());
      if (isDir) {
        if (e.name === 'node_modules' || e.name.startsWith('.') || /^(build|out|dist|vsix_stage)$/i.test(e.name)) continue;
        walk(p, depth + 1);
        continue;
      }
      if (e.name.endsWith('.uvprojx')) uvprojx.push(p);
      else if (e.name.endsWith('.ewp')) ewp.push(p);
      else if (e.name === 'platformio.ini') pio.push(p);
      else if (e.name === '.cproject') cproject.push(p);
      else if (/^(?:GNUmakefile|Makefile(?:\.[^.]+)?|makefile(?:\.[^.]+)?)$/i.test(e.name) && !/\.(in|am)$/i.test(e.name)) makefiles.push(p);
      else if (/\.mk$/i.test(e.name)) makefiles.push(p);
    }
  };
  walk(root, 0);
  // Prefer primary Makefiles over .mk fragments when both exist in the same directory
  const mkDirs = new Set(makefiles.filter((m) => !/\.mk$/i.test(path.basename(m))).map((m) => path.dirname(m)));
  const filteredMake = makefiles.filter((m) => !/\.mk$/i.test(path.basename(m)) || !mkDirs.has(path.dirname(m)));
  return { uvprojx, ewp, pio, cproject, makefiles: filteredMake };
}

export function writeDb(dir: string, entries: CompileDbEntry[], suffix = ''): string {
  const file = path.join(dir, `compile_commands${suffix}.json`);
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n', 'utf8');
  return file;
}

export function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]+/g, '_');
}
