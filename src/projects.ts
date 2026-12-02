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
  kind: 'keil' | 'iar' | 'platformio' | 'cmake' | 'existing';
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
  const args = [compiler, '-c', file, '-o',
    process.platform === 'win32' ? 'nul' : '/dev/null'];
  for (const d of defines) args.push('-D' + d);
  for (const i of includes) {
    const ii = i.replace(/\$PROJ_DIR\$/g, projDir).replace(/\$PROJ_DIR\$[\\/]/g, '')
      .replace(/\\/g, '/');
    args.push('-I' + (path.isAbsolute(ii) ? ii : path.join(projDir, ii)));
  }
  args.push(...extra);
  return { directory: projDir, file, arguments: args };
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

export function findProjectFiles(root: string): { uvprojx: string[]; ewp: string[]; pio: string[] } {
  const uvprojx: string[] = []; const ewp: string[] = []; const pio: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === 'node_modules' || e.name.startsWith('.git')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (e.name.endsWith('.uvprojx')) uvprojx.push(p);
      else if (e.name.endsWith('.ewp')) ewp.push(p);
      else if (e.name === 'platformio.ini') pio.push(p);
    }
  };
  walk(root, 0);
  return { uvprojx, ewp, pio };
}

export function writeDb(dir: string, entries: CompileDbEntry[], suffix = ''): string {
  const file = path.join(dir, `compile_commands${suffix}.json`);
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n', 'utf8');
  return file;
}

export function sanitize(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]+/g, '_');
}
