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
