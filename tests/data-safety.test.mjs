import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const root = fileURLToPath(new URL('../', import.meta.url));
const bash = process.env.BASH_BIN ?? (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const backup = path.join(root, 'deploy/backup.sh');
const updater = fs.readFileSync(path.join(root, 'deploy/update-from-github.sh'), 'utf8');
const stage = updater.slice(updater.indexOf('take_lock\nif [ "$DO_BACKUP"'), updater.indexOf('# ── 9.'));
assert.ok(stage.startsWith('take_lock\n'), 'identify the actual updater backup stage');

// Git Bash's automatic argv conversion skips paths containing apostrophes.
// Adapt only the Windows harness; the production script remains POSIX-native.
const harness = process.platform === 'win32' ? fs.mkdtempSync(path.join(os.tmpdir(), 'morrow-bash-harness-')) : null;
if (harness) {
  fs.writeFileSync(path.join(harness, 'env.sh'), 'export PATH="$(cygpath -u "$TEST_BIN"):$PATH"\n');
  fs.writeFileSync(path.join(harness, 'node'), '#!/usr/bin/env bash\nif [ "$1" = - ]; then\n source_path="$(cygpath -m "$2")"\n target_path="$(cygpath -m "$3")"\n MSYS2_ARG_CONV_EXCL="*" exec "$REAL_NODE" - "$source_path" "$target_path"\nelse\n exec "$REAL_NODE" "$@"\nfi\n');
  process.on('exit', () => fs.rmSync(harness, { recursive: true, force: true }));
}

function run(command, args, env = {}, cwd = root) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];
    if (process.platform === 'win32' && command === bash) {
      childEnv.BASH_ENV = path.join(harness, 'env.sh').replaceAll('\\', '/');
      childEnv.TEST_BIN = harness;
      childEnv.REAL_NODE = process.execPath.replaceAll('\\', '/');
      for (const key of ['DB_PATH', 'DATA_DIR', 'BACKUP_DIR', 'APP_DIR']) {
        if (childEnv[key]) childEnv[key] = childEnv[key].replaceAll('\\', '/');
      }
    }
    const child = spawn(command, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('error', reject);
    child.on('exit', (status) => resolve({ status, output }));
  });
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "morrow safety 'quote-"));
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(filename, value = 'historical') {
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec('CREATE TABLE history(id INTEGER PRIMARY KEY, value TEXT, created_at TEXT, extension TEXT)');
  db.prepare('INSERT INTO history VALUES(?,?,?,?)').run(7, value, '2020-01-02T03:04:05Z', 'unknown-field');
  db.close();
}

function restoredSnapshot(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.db.gz') && fs.statSync(path.join(dir, f)).isFile());
  assert.ok(files.length > 0);
  const restored = path.join(dir, 'restored.db');
  fs.writeFileSync(restored, gunzipSync(fs.readFileSync(path.join(dir, files.at(-1)))));
  const db = new DatabaseSync(restored, { readOnly: true });
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  return db;
}

test('backup snapshots committed WAL during concurrent writes, preserves history and quoted paths', async (t) => {
  const dir = fixture(t);
  const source = path.join(dir, "custom db 'source.db");
  const backups = path.join(dir, "backups 'quoted");
  seed(source);
  const keeper = new DatabaseSync(source);
  keeper.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  keeper.prepare('INSERT INTO history VALUES(?,?,?,?)').run(8, 'WAL-only', '2021', 'extra');
  assert.ok(fs.statSync(`${source}-wal`).size > 0);
  const writer = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData);
    db.exec('PRAGMA busy_timeout=10000; PRAGMA wal_autocheckpoint=0');
    let id=100;
    const timer=setInterval(()=>{
      db.prepare('INSERT INTO history VALUES(?,?,?,?)').run(id++, 'parallel', '2026', 'kept');
      if(id===101) parentPort.postMessage('ready');
    }, 5);
    parentPort.on('message', ()=>{clearInterval(timer);db.close();parentPort.postMessage(id);parentPort.close();});
  `, { eval: true, workerData: source });
  writer.unref();
  t.after(async () => { await writer.terminate(); keeper.close(); });
  await once(writer, 'message');
  const before = keeper.prepare('SELECT count(*) n FROM history').get().n;
  const result = await run(bash, [backup], { DB_PATH: source, DATA_DIR: path.join(dir, 'wrong'), BACKUP_DIR: backups });
  assert.equal(result.status, 0, result.output);
  const count = keeper.prepare('SELECT count(*) n FROM history').get().n;
  assert.ok(count > before, 'writer commits while backup process runs');
  writer.postMessage('stop');
  await once(writer, 'message');
  const restored = restoredSnapshot(backups);
  try {
    assert.deepEqual({ ...restored.prepare('SELECT * FROM history WHERE id=7').get() },
      { id: 7, value: 'historical', created_at: '2020-01-02T03:04:05Z', extension: 'unknown-field' });
    assert.equal(restored.prepare('SELECT value FROM history WHERE id=8').get().value, 'WAL-only');
    assert.ok(restored.prepare('SELECT count(*) n FROM history').get().n >= before);
  } finally { restored.close(); }
  assert.ok(fs.existsSync(source));
});

test('DATA_DIR compatibility, unique backups, and retention only touches old backup files', async (t) => {
  const dir = fixture(t);
  const source = path.join(dir, 'calendar.db');
  const backups = path.join(dir, 'backups');
  seed(source);
  fs.mkdirSync(backups);
  for (const name of ['calendar-old.db.gz', 'keep.db', 'calendar-directory.db.gz']) {
    const filename = path.join(backups, name);
    if (name.includes('directory')) fs.mkdirSync(filename); else fs.writeFileSync(filename, 'canary');
    fs.utimesSync(filename, new Date('2000-01-01'), new Date('2000-01-01'));
  }
  const env = { DB_PATH: undefined, DATA_DIR: dir, BACKUP_DIR: backups, KEEP_DAYS: '30' };
  for (let i = 0; i < 2; i++) {
    const result = await run(bash, [backup], env);
    assert.equal(result.status, 0, result.output);
  }
  assert.equal(fs.readdirSync(backups).filter((name) => /^calendar-.*\.db\.gz$/.test(name) && !name.includes('directory')).length, 2);
  assert.ok(fs.existsSync(path.join(backups, 'keep.db')));
  assert.ok(fs.existsSync(path.join(backups, 'calendar-directory.db.gz')));
  assert.ok(!fs.existsSync(path.join(backups, 'calendar-old.db.gz')));
  const db = restoredSnapshot(backups);
  db.close();
});

test('missing, empty, invalid databases and invalid retention fail without publishing or creating DB', async (t) => {
  const dir = fixture(t);
  for (const kind of ['missing', 'empty', 'invalid']) {
    const source = path.join(dir, `${kind}.db`);
    if (kind !== 'missing') fs.writeFileSync(source, kind === 'empty' ? '' : 'not SQLite');
    const backups = path.join(dir, `${kind}-backups`);
    const result = await run(bash, [backup], { DB_PATH: source, BACKUP_DIR: backups });
    assert.notEqual(result.status, 0, result.output);
    assert.equal(fs.existsSync(source), kind !== 'missing');
    assert.deepEqual(fs.existsSync(backups) ? fs.readdirSync(backups) : [], []);
  }
  const source = path.join(dir, 'good.db');
  seed(source);
  const result = await run(bash, [backup], { DB_PATH: source, KEEP_DAYS: '-1', BACKUP_DIR: path.join(dir, 'invalid-days') });
  assert.notEqual(result.status, 0);
});

test('updater actual backup stage passes detected DB_PATH and fails closed without safe entry', async (t) => {
  const dir = fixture(t);
  const app = path.join(dir, 'app');
  fs.mkdirSync(path.join(app, 'deploy'), { recursive: true });
  const source = path.join(dir, 'deployed.db');
  seed(source);
  const script = path.join(dir, 'stage.sh');
  fs.writeFileSync(script, 'set -euo pipefail\nlog(){ :; }; die(){ echo "$*" >&2; exit 1; }; take_lock(){ :; }\n' + stage);
  const env = { DO_BACKUP: '1', APP_DIR: app, DB_PATH: source, DATA_DIR: path.join(dir, 'wrong'), BACKUP_DIR: path.join(dir, 'backups') };
  const missing = await run(bash, [script], env);
  assert.notEqual(missing.status, 0);
  assert.ok(!fs.existsSync(env.BACKUP_DIR));
  fs.copyFileSync(backup, path.join(app, 'deploy/backup.sh'));
  const result = await run(bash, [script], env);
  assert.equal(result.status, 0, result.output);
  const db = restoredSnapshot(env.BACKUP_DIR);
  assert.equal(db.prepare('SELECT value FROM history').get().value, 'historical');
  db.close();
  const absent = await run(bash, [script], { ...env, DB_PATH: path.join(dir, 'missing.db') });
  assert.notEqual(absent.status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'missing.db')));
  assert.ok(!stage.includes('cp -a'));
});

test('smoke rejects all remote bases before imports or requests and preserves inherited canary', async (t) => {
  const dir = fixture(t);
  const source = path.join(dir, 'canary.db');
  seed(source);
  const canary = fs.readFileSync(source);
  for (const base of ['http://127.0.0.1:1/api', 'https://example.invalid/api', '']) {
    const result = await run(process.execPath, ['--import', 'tsx', 'server/src/scripts/smoke.ts'], { DB_PATH: source, SCHEDULE_API_BASE: base });
    assert.notEqual(result.status, 0);
    assert.match(result.output, /SCHEDULE_API_BASE is blocked/);
    assert.deepEqual(fs.readFileSync(source), canary);
  }
});

test('full local smoke ignores inherited DB_PATH, auth and remote credentials; parent data canaries survive', async (t) => {
  const dir = fixture(t);
  const source = path.join(dir, 'canary.db');
  seed(source);
  const canary = fs.readFileSync(source);
  const cwd = path.join(dir, 'child');
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(dir, 'data'));
  const parentCanary = path.join(dir, 'data', 'smoke.db');
  fs.writeFileSync(parentCanary, 'parent-do-not-touch');
  const tsx = import.meta.resolve('tsx');
  const result = await run(process.execPath, ['--import', tsx, path.join(root, 'server/src/scripts/smoke.ts')], {
    DB_PATH: source, SCHEDULE_API_BASE: undefined, AUTH_ENABLED: 'false', COOKIE_SECURE: 'true',
    ADMIN_PASSWORD: 'inherited-invalid', REMOTE_USER: 'wrong', REMOTE_PASSWORD: 'wrong',
  }, cwd);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /全部通过/);
  assert.deepEqual(fs.readFileSync(source), canary);
  assert.equal(fs.readFileSync(parentCanary, 'utf8'), 'parent-do-not-touch');
  assert.deepEqual(fs.readdirSync(cwd), []);
});
