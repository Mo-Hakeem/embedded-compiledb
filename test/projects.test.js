const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const FIX = path.join(__dirname, 'fixtures');

test('parseUvprojx: multi-target defines/includes/files', async () => {
  const { parseUvprojx } = await import('../out/projects.js');
  const xml = fs.readFileSync(path.join(FIX, 'project.uvprojx'), 'utf8');
  const cfgs = parseUvprojx(xml, FIX, 'arm-none-eabi-gcc', ['-mcpu=cortex-m33']);
  assert.strictEqual(cfgs.length, 2);
  const t1 = cfgs.find((c) => c.name === 'Debug');
  assert.strictEqual(t1.entries.length, 1);
  const e = t1.entries[0];
  assert.ok(e.arguments.some((a) => a === '-DDEBUG_BUILD'));
  assert.ok(e.arguments.some((a) => a.startsWith('-I') && a.includes('inc')));
  assert.ok(e.arguments.includes('-mcpu=cortex-m33'));
  assert.ok(e.file.endsWith('main.c'));
});

test('parseEwp: project-level defines/includes', async () => {
  const { parseEwp } = await import('../out/projects.js');
  const xml = fs.readFileSync(path.join(FIX, 'project.ewp'), 'utf8');
  const cfgs = parseEwp(xml, FIX, 'iccarm', []);
  assert.strictEqual(cfgs.length, 1);
  const e = cfgs[0].entries[0];
  assert.ok(e.arguments.some((a) => a === '-DEWP_FLAG'));
  assert.ok(e.arguments.some((a) => a.startsWith('-I')));
  assert.ok(e.file.endsWith('app.c'));
});

test('parsePlatformIO: envs with and without build DB', async () => {
  const { parsePlatformIO } = await import('../out/projects.js');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pio-'));
  fs.writeFileSync(path.join(dir, 'platformio.ini'),
    '[env:uno]\nboard=uno\n[env:nano_every]\nboard=nano_every\n');
  const bdir = path.join(dir, '.pio', 'build', 'uno');
  fs.mkdirSync(bdir, { recursive: true });
  fs.writeFileSync(path.join(bdir, 'compile_commands.json'),
    JSON.stringify([{ directory: dir, file: 'x.c', arguments: ['gcc'] }]));
  const cfgs = parsePlatformIO(dir, 'gcc', []);
  assert.strictEqual(cfgs.length, 2);
  assert.strictEqual(cfgs.find((c) => c.name === 'pio:uno').entries.length, 1);
  assert.strictEqual(cfgs.find((c) => c.name === 'pio:nano_every').entries.length, 0);
});

test('parseCproject: CDT configs with defines/includes/sources', async () => {
  const { parseCproject } = await import('../out/projects.js');
  const fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdt-'));
  fs.mkdirSync(path.join(dir, 'Core', 'Src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Core', 'Src', 'main.c'), 'int main(){return 0;}');
  const xml = `<?xml version="1.0"?><cproject><storageModule moduleId="cdtBuildSystem">
   <configuration name="Debug"><storageModule buildProperties="true"/><data>
    <tool id="x"><option id="y.GCC_SYMBOLS.x" value="STM32F407;USE_HAL_DRIVER;DEBUG" superClass="z"/>
     <option id="y.GCC_INCLUDES.x" superClass="z"><listOptionValue value="\${workspace_loc:/MyProj/Core/Inc}"/></option></tool>
    <sourceEntries><entry flags="0" kind="sourcePath" name="Core/Src"/><entry flags="1" kind="sourcePath" name="Drivers/Excluded"/></sourceEntries>
   </data></configuration>
   <configuration name="Release"><data><tool id="x"><option id="y.GCC_SYMBOLS.x" value="NDEBUG"/></tool>
    <sourceEntries><entry flags="0" kind="sourcePath" name="Core/Src"/></sourceEntries></data></configuration>
  </storageModule></cproject>`;
  const cfgs = parseCproject(xml, dir, dir, 'arm-none-eabi-gcc', []);
  assert.strictEqual(cfgs.length, 2);
  const dbg = cfgs.find((c) => c.name === 'Debug');
  assert.strictEqual(dbg.entries.length, 1);
  assert.ok(dbg.entries[0].arguments.includes('-DSTM32F407'));
  assert.ok(dbg.entries[0].arguments.some((a) => a.includes('Core/Inc')));
});

test('parseMakefile: CubeMX-style C_SOURCES/C_DEFS/C_INCLUDES', async () => {
  const { parseMakefile } = await import('../out/projects.js');
  const fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-'));
  fs.mkdirSync(path.join(dir, 'Core'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Core', 'a.c'), '');
  fs.writeFileSync(path.join(dir, 'Core', 'b.c'), '');
  const mk = path.join(dir, 'Makefile');
  fs.writeFileSync(mk, 'C_DEFS = -DUSE_HAL_DRIVER -DSTM32F4\nC_INCLUDES = Core;Drivers/STM32F4xx_HAL_Driver/Inc\nC_SOURCES = $(wildcard Core/*.c)\n');
  const cfgs = parseMakefile(mk, dir, 'arm-none-eabi-gcc', []);
  assert.strictEqual(cfgs.length, 1);
  assert.strictEqual(cfgs[0].entries.length, 2);
  assert.ok(cfgs[0].entries[0].arguments.includes('-DUSE_HAL_DRIVER'));
  assert.ok(cfgs[0].entries[0].arguments.some((a) => a.includes('STM32F4xx_HAL_Driver/Inc')));
});

test('parseMakefile: +=, $(VAR) expansion, include .mk, and CFLAGS', async () => {
  const { parseMakefile } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk2-'));
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'main.c'), '');
  fs.writeFileSync(path.join(dir, 'app', 'drv.cpp'), '');
  fs.writeFileSync(path.join(dir, 'sub.mk'), 'SRC += $(APP_DIR)/drv.cpp\nCFLAGS += -DSUB_MK -Iapp\n');
  const mk = path.join(dir, 'Makefile');
  fs.writeFileSync(mk, 'APP_DIR := app\nSRC = $(APP_DIR)/main.c\ninclude sub.mk\n');
  const cfgs = parseMakefile(mk, dir, 'arm-none-eabi-gcc', []);
  assert.strictEqual(cfgs.length, 1);
  assert.strictEqual(cfgs[0].entries.length, 2);
  assert.ok(cfgs[0].entries[0].arguments.includes('-DSUB_MK'));
});

test('parseMakeDryRunOutput: recursive Entering/Leaving directory and compiler parsing', async () => {
  const { parseMakeDryRunOutput } = await import('../out/projects.js');
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mktrace-'));
  const sub = path.join(root, 'hal');
  const stdout = [
    `arm-none-eabi-gcc -c -DAPP=1 -DMSG="hello world" -Iinc src/main.c -o build/main.o`,
    `make[1]: Entering directory '${sub}'`,
    `arm-none-eabi-g++ -c -DHAL=1 -I. uart.cpp -o uart.o`,
    `arm-none-eabi-ar rcs libhal.a uart.o`,
    `make[1]: Leaving directory '${sub}'`,
    `arm-none-eabi-objcopy -O ihex app.elf app.hex`,
  ].join('\n');
  const entries = parseMakeDryRunOutput(stdout, root, ['-mcpu=cortex-m4']);
  assert.strictEqual(entries.length, 2);
  assert.ok(entries[0].file.endsWith('src/main.c'));
  assert.ok(entries[0].arguments.includes('-DMSG=hello world'));
  assert.ok(entries[0].arguments.includes('-mcpu=cortex-m4'));
  assert.ok(entries[1].directory.endsWith('hal'));
  assert.ok(entries[1].file.endsWith('hal/uart.cpp'));
});

test('parseMakeDryRunOutput & parseMakefile: split comma-joined -I flags', async () => {
  const { parseMakeDryRunOutput, parseMakefile } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkinc-'));
  fs.writeFileSync(path.join(dir, 'main.c'), '');
  const mk = path.join(dir, 'Makefile');
  fs.writeFileSync(mk, 'C_INCLUDES = inc,../shared\nC_SOURCES = main.c\n');
  const cfgs = parseMakefile(mk, dir, 'arm-none-eabi-gcc', []);
  const args = cfgs[0].entries[0].arguments;
  assert.ok(args.some((a) => a.endsWith('/inc') && a.startsWith('-I')));
  assert.ok(args.some((a) => a.endsWith('/shared') && a.startsWith('-I')));
  assert.ok(!args.some((a) => a.includes(',')));

  const traced = parseMakeDryRunOutput('gcc -c -Iinc,../shared main.c -o main.o', dir, []);
  assert.strictEqual(traced.length, 1);
  assert.ok(traced[0].arguments.includes('-Iinc'));
  assert.ok(traced[0].arguments.includes('-I../shared'));
});

test('findProjectFiles: deep subfolder Makefiles and .mk deduplication', async () => {
  const { findProjectFiles } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkdeep-'));
  const deep = path.join(dir, 'apps', 'cpd', 'sub', 'v1');
  fs.mkdirSync(deep, { recursive: true });
  fs.writeFileSync(path.join(deep, 'Makefile'), 'all:\n');
  fs.writeFileSync(path.join(deep, 'rules.mk'), 'SRC += a.c\n');
  const found = findProjectFiles(dir);
  assert.strictEqual(found.makefiles.length, 1);
  assert.ok(found.makefiles[0].endsWith('Makefile'));
});

test('extractMakefileTargets: skips help/clean and prioritizes build targets', async () => {
  const { extractMakefileTargets } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mktargets-'));
  const mk = path.join(dir, 'Makefile');
  fs.writeFileSync(mk, '.DEFAULT_GOAL := help\n.PHONY: help clean\nhelp:\n\t@echo help\nclean:\n\trm -rf build\nfirmware:\n\tgcc -c a.c\nall:\n\tgcc -c b.c\n');
  const targets = extractMakefileTargets(mk);
  assert.deepStrictEqual(targets, ['all', 'firmware']);
});

test('parseMakeDryRunOutput: handles ccache/env wrappers', async () => {
  const { parseMakeDryRunOutput } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkwrap-'));
  const entries = parseMakeDryRunOutput('ccache arm-none-eabi-gcc -c -DFOO=1 main.c -o main.o', dir, []);
  assert.strictEqual(entries.length, 1);
  assert.ok(entries[0].arguments[0].endsWith('arm-none-eabi-gcc'));
  assert.ok(entries[0].arguments.includes('-DFOO=1'));
});

test('parseMakefile: Windows backslash paths, split -I/-D, and root wildcard', async () => {
  const { parseMakefile } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkwin-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'root.c'), '');
  fs.writeFileSync(path.join(dir, 'src', 'app.c'), '');
  const mk = path.join(dir, 'Makefile');
  fs.writeFileSync(mk, 'C_DEFS = -D FOO -DBAR=1\nC_INCLUDES = -I inc\nC_SOURCES = $(wildcard *.c) src\\app.c\n');
  const cfgs = parseMakefile(mk, dir, 'arm-none-eabi-gcc', []);
  assert.strictEqual(cfgs.length, 1);
  assert.strictEqual(cfgs[0].entries.length, 2);
  const args = cfgs[0].entries[0].arguments;
  assert.ok(args.includes('-DFOO'));
  assert.ok(args.includes('-DBAR=1'));
  assert.ok(args.some((a) => a.startsWith('-I') && a.endsWith('/inc')));
});

test('parseMakeDryRunOutput: versioned compilers, mingw32-make, cd, env, quotes, and @rsp', async () => {
  const { parseMakeDryRunOutput } = await import('../out/projects.js');
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mkadv-'));
  const sub = path.join(root, 'drv');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'flags.rsp'), '-DRSP_FLAG=1 -Iinc');
  const stdout = [
    `mingw32-make[1]: Entering directory '${sub}'`,
    `LC_ALL=C gcc-13 -c -DFOO=\\"bar\\" -D BAZ=qux.c @flags.rsp spi.c -o spi.o`,
    `cd sub2 && armcc -c main.c -o main.o`,
    `mingw32-make[1]: Leaving directory '${sub}'`,
  ].join('\n');
  const entries = parseMakeDryRunOutput(stdout, root, []);
  assert.strictEqual(entries.length, 2);
  assert.ok(entries[0].arguments.includes('-DRSP_FLAG=1'));
  assert.ok(!entries[0].file.endsWith('qux.c'));
  assert.ok(entries[1].directory.endsWith('drv/sub2'));
});

test('findCmakeDb & findProjectFiles: ignore root compile_commands.json and Makefile.in', async () => {
  const { findCmakeDb, findProjectFiles } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkfind-'));
  fs.writeFileSync(path.join(dir, 'compile_commands.json'), '[]');
  fs.writeFileSync(path.join(dir, 'Makefile.in'), '');
  fs.writeFileSync(path.join(dir, 'GNUmakefile'), '');
  assert.strictEqual(findCmakeDb(dir).length, 0);
  const found = findProjectFiles(dir);
  assert.strictEqual(found.makefiles.length, 1);
  assert.ok(found.makefiles[0].endsWith('GNUmakefile'));
});

test('parseUvprojx, parseEwp, parseCproject: edge cases (IncludeInBuild, state, self-closing option)', async () => {
  const { parseUvprojx, parseEwp, parseCproject } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ideedge-'));
  fs.writeFileSync(path.join(dir, 'root.c'), '');

  const uv = `<Targets><Target><TargetName>App</TargetName><Define>A,B C</Define><File><FilePath>a.c</FilePath></File><File><FilePath>skip.c</FilePath><IncludeInBuild>0</IncludeInBuild></File></Target></Targets>`;
  const uvCfgs = parseUvprojx(uv, dir, 'armclang', []);
  assert.strictEqual(uvCfgs[0].entries.length, 1);
  assert.ok(uvCfgs[0].entries[0].arguments.includes('-DA'));
  assert.ok(uvCfgs[0].entries[0].arguments.includes('-DB'));

  const ewp = `<project><configuration><name>Debug</name><option><name>CCDefines</name><state>EWP_ST=1</state></option><option><name>CCIncludePath</name><state>$PROJ_DIR$\\inc</state></option></configuration><file><name>$PROJ_DIR$\\src\\x.c</name></file></project>`;
  const ewpCfgs = parseEwp(ewp, dir, 'iccarm', []);
  assert.strictEqual(ewpCfgs[0].name, 'Debug');
  assert.ok(ewpCfgs[0].entries[0].file.endsWith('src/x.c'));
  assert.ok(ewpCfgs[0].entries[0].arguments.includes('-DEWP_ST=1'));

  const cdt = `<cproject><storageModule><configuration name="Cfg"><option id="GCC_SYMBOLS.1" value="S1"/><option id="GCC_INCLUDES.2" value="inc"/><sourceEntries><entry flags="0" kind="sourcePath" name=""/></sourceEntries></configuration></storageModule></cproject>`;
  const cdtCfgs = parseCproject(cdt, dir, dir, 'gcc', []);
  assert.strictEqual(cdtCfgs.length, 1);
  assert.ok(cdtCfgs[0].entries[0].arguments.includes('-DS1'));
});

test('parseMakefile & parseMakeDryRunOutput: -U, unexpanded $(VAR), /usr/bin/make, cd /d, -MM, space -I a,b', async () => {
  const { parseMakefile, parseMakeDryRunOutput } = await import('../out/projects.js');
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkedge2-'));
  fs.writeFileSync(path.join(dir, 'a.c'), '');
  const mk = path.join(dir, 'Makefile');
  fs.writeFileSync(mk, 'C_DEFS = -U DEBUG -DKEEP\nC_INCLUDES = -isystem sys\nC_SOURCES = a.c $(UNDEF)/b.o\n');
  const cfgs = parseMakefile(mk, dir, 'gcc', []);
  assert.strictEqual(cfgs[0].entries.length, 1);
  assert.ok(!cfgs[0].entries[0].arguments.includes('-DDEBUG'));
  assert.ok(!cfgs[0].entries[0].arguments.includes('-Isys'));

  const stdout = [
    `/usr/bin/make[1]: Entering directory '${dir}'`,
    `env -i gcc -MM a.c`,
    `cd /d sub && gcc -c -I a,b -DSTR="C:\\\\" a.c -o a.o`,
    `/usr/bin/make[1]: Leaving directory '${dir}'`,
  ].join('\n');
  const entries = parseMakeDryRunOutput(stdout, dir, []);
  assert.strictEqual(entries.length, 1);
  assert.ok(entries[0].arguments.includes('-Ia'));
  assert.ok(entries[0].arguments.includes('-Ib'));
});

test('remapEntriesToRoot: remaps subdirectory relative paths to workspace root', async () => {
  const { remapEntriesToRoot } = await import('../out/projects.js');
  const root = path.join('/workspace', 'repo');
  const subDir = path.join(root, 'sub', 'app');
  const remapped = remapEntriesToRoot(
    [
      {
        directory: subDir,
        file: 'src/main.c',
        arguments: [
          'arm-none-eabi-gcc',
          '-Iinc',
          '-I',
          '../shared',
          '-isystem',
          'sys',
          '-include',
          'cfg.h',
          '-D',
          'FOO=1',
          '-c',
          'src/main.c',
          '-o',
          'build/main.o',
        ],
      },
    ],
    root
  );

  assert.strictEqual(remapped.length, 1);
  const e = remapped[0];
  const norm = (p) => path.resolve(p).replace(/\\/g, '/');
  assert.strictEqual(e.directory, norm(root));
  assert.strictEqual(e.file, norm(path.join(subDir, 'src/main.c')));
  assert.ok(e.arguments.includes(`-I${norm(path.join(subDir, 'inc'))}`));
  const iIdx = e.arguments.indexOf('-I');
  assert.strictEqual(e.arguments[iIdx + 1], norm(path.join(subDir, '../shared')));
  const isysIdx = e.arguments.indexOf('-isystem');
  assert.strictEqual(e.arguments[isysIdx + 1], norm(path.join(subDir, 'sys')));
  const incIdx = e.arguments.indexOf('-include');
  assert.strictEqual(e.arguments[incIdx + 1], norm(path.join(subDir, 'cfg.h')));
  assert.ok(e.arguments.includes(norm(path.join(subDir, 'src/main.c'))));
  const oIdx = e.arguments.indexOf('-o');
  assert.strictEqual(e.arguments[oIdx + 1], norm(path.join(subDir, 'build/main.o')));
});

test('normalizeCygwinPath & remapEntriesToRoot: converts /cygdrive paths and reports missing paths', async () => {
  const { normalizeCygwinPath, parseMakeDryRunOutput, remapEntriesToRoot } = await import('../out/projects.js');
  const os = require('node:os');
  assert.strictEqual(normalizeCygwinPath('/cygdrive/d/Projects/foo', true), 'D:/Projects/foo');
  assert.strictEqual(normalizeCygwinPath('C:/cygdrive/c/D/Z-Platform/app', true), 'C:/D/Z-Platform/app');
  assert.strictEqual(normalizeCygwinPath('/cygdrive/c', true), 'C:/');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cdb-cyg-'));
  const sub = path.join(tmp, 'sub');
  const incDir = path.join(tmp, 'shared_inc');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(incDir, { recursive: true });
  const mainC = path.join(sub, 'main.c');
  fs.writeFileSync(mainC, 'int main(void) { return 0; }\n');

  if (process.platform === 'win32') {
    const toCyg = (p) => {
      const r = path.resolve(p).replace(/\\/g, '/');
      return '/cygdrive/' + r[0].toLowerCase() + r.slice(2);
    };
    const stdout = [
      `make[1]: Entering directory '${toCyg(sub)}'`,
      `arm-none-eabi-gcc -I${toCyg(incDir)} -Imissing_rel -c main.c -o build/main.o`,
      `make[1]: Leaving directory '${toCyg(sub)}'`,
    ].join('\n');
    const parsed = parseMakeDryRunOutput(stdout, toCyg(tmp), []);
    assert.strictEqual(parsed.length, 1);
    const missing = [];
    const remapped = remapEntriesToRoot(parsed, tmp, (msg) => missing.push(msg));
    assert.strictEqual(remapped[0].directory, path.resolve(tmp).replace(/\\/g, '/'));
    assert.strictEqual(remapped[0].file, path.resolve(mainC).replace(/\\/g, '/'));
    assert.ok(remapped[0].arguments.includes(`-I${path.resolve(incDir).replace(/\\/g, '/')}`));
    assert.strictEqual(missing.length, 1);
    assert.ok(missing[0].includes('missing_rel'));
  } else {
    const missing = [];
    remapEntriesToRoot([
      { directory: sub, file: 'main.c', arguments: ['gcc', '-I../shared_inc', '-Imissing_rel', '-c', 'main.c', '-o', 'build/main.o'] },
    ], tmp, (msg) => missing.push(msg));
    assert.strictEqual(missing.length, 1);
    assert.ok(missing[0].includes('missing_rel'));
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('parseMakeDryRunOutput: tracks sh -c cd and pushd/popd directory changes', async () => {
  const { parseMakeDryRunOutput } = await import('../out/projects.js');
  const root = path.join('/repo', 'apps', 'cpd');
  const stdout = [
    `sh -c "cd sub1 && mlx16-gcc -c src/a.c -I../inc -o obj/a.o"`,
    `pushd sub2 && mlx16-gcc -c b.c -o b.o && popd && mlx16-gcc -c c.c -o c.o`,
  ].join('\n');
  const entries = parseMakeDryRunOutput(stdout, root, []);
  assert.strictEqual(entries.length, 3);
  assert.ok(entries[0].directory.endsWith('cpd/sub1'));
  assert.ok(entries[1].directory.endsWith('cpd/sub2'));
  assert.ok(entries[2].directory.endsWith('cpd'));
});

test('parseMakeDryRunOutput: tracks make --no-print-directory -C <dir> transitions', async () => {
  const { parseMakeDryRunOutput } = await import('../out/projects.js');
  const root = path.join('/repo', 'app_template', 'apps', 'cpd');
  const stdout = [
    `make --no-print-directory -C ../../zplatform all`,
    `make --no-print-directory -C build -f /repo/Makefile.app.mk CONFIG=81332 all`,
    `mlx16-gcc -c -I../include -I../../../../include ../src/app_idle.c -o obj/app_idle.o`,
  ].join('\n');
  const seen = [];
  const entries = parseMakeDryRunOutput(stdout, root, [], (d, r) => seen.push(`${d}:${r}`));
  assert.strictEqual(entries.length, 1);
  assert.ok(entries[0].directory.endsWith('cpd/build'));
  assert.ok(seen.some((s) => s.includes('cpd/build:make -C')));
});

test('sanitizeClangdEntries: strips vendor-specific MCU flags while keeping standard flags', async () => {
  const { sanitizeClangdEntries } = await import('../out/projects.js');
  const res = sanitizeClangdEntries([
    {
      directory: '/repo',
      file: '/repo/src/app_idle.c',
      arguments: [
        'mlx16-gcc',
        '-c',
        '-mlx16-fx',
        '-mram-align-word',
        '-mdpage-explicit',
        '-mfix-dcc1293',
        '-Os',
        '-std=gnu99',
        '-DCHIP_PACKAGE=QFN24',
        '-I/repo/inc',
        '/repo/src/app_idle.c',
      ],
    },
  ], '/repo');
  const args = res.entries[0].arguments;
  assert.strictEqual(args[0], 'mlx16-gcc');
  assert.ok(!args.includes('-mlx16-fx'));
  assert.ok(!args.includes('-mram-align-word'));
  assert.ok(!args.includes('-mdpage-explicit'));
  assert.ok(!args.includes('-mfix-dcc1293'));
  assert.ok(args.includes('-Os'));
  assert.ok(args.includes('-std=gnu99'));
  assert.ok(args.includes('-DCHIP_PACKAGE=QFN24'));
  assert.strictEqual(res.strippedFlags.length, 4);
});
