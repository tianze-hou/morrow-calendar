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
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('../', import.meta.url));
const bash = process.env.BASH_BIN ?? (process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash');
const backup = path.join(root, 'deploy/backup.sh');
const updater = fs.readFileSync(path.join(root, 'deploy/update-from-github.sh'), 'utf8');
const downloadStart = updater.indexOf('# ── 8.');
const backupStart = updater.indexOf('# ── 9.');
const cacheStart = updater.indexOf('# ── 10.');
assert.ok(downloadStart >= 0 && backupStart > downloadStart && cacheStart > backupStart,
  'identify download, backup and cache stages in the actual updater');
const downloadStage = updater.slice(downloadStart, backupStart);
const stage = updater.slice(backupStart, cacheStart);
const targetPreflight = downloadStage.split('\n').filter((line) => line.startsWith('[ -f "$TMP/src/deploy/')).join('\n');
assert.match(targetPreflight, /backup\.sh/, 'target archive must contain the safe backup entry');
assert.match(stage, /take_lock\n/, 'backup happens after acquiring the lock');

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
      for (const key of ['DB_PATH', 'DATA_DIR', 'BACKUP_DIR', 'APP_DIR', 'TMP', 'VERSION_FILE', 'BACKUP_MARKER']) {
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

test('first upgrade uses target backup, not installed legacy backup, and fails closed without target entry', async (t) => {
  // Keep this particular fixture free of apostrophes so the historical script
  // can execute successfully; quoted-path safety is covered by the backup tests.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'morrow-first-upgrade-'));
  process.once('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'app');
  fs.mkdirSync(path.join(app, 'deploy'), { recursive: true });
  // Historical backup implementation: DATA_DIR only, ignoring DB_PATH. Keep its
  // actual unsafe Node path interpolation so this regression includes the old entry.
  const legacyBackup = `#!/usr/bin/env bash
set -euo pipefail
DATA_DIR="\${DATA_DIR:-/var/lib/morrow-calendar}"
BACKUP_DIR="\${BACKUP_DIR:-/var/backups/morrow-calendar}"
KEEP_DAYS="\${KEEP_DAYS:-30}"
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
if command -v sqlite3 >/dev/null 2>&1; then
  sqlite3 "$DATA_DIR/calendar.db" ".backup '\${BACKUP_DIR}/calendar-\${STAMP}.db'"
else
  node -e "
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync('$DATA_DIR/calendar.db');
    db.exec(\\"VACUUM INTO '$BACKUP_DIR/calendar-$STAMP.db'\\");
    db.close();
  "
fi
gzip -f "\${BACKUP_DIR}/calendar-\${STAMP}.db"
find "$BACKUP_DIR" -name 'calendar-*.db.gz' -mtime "+\${KEEP_DAYS}" -delete
echo "$(date '+%Y-%m-%d %H:%M:%S') 备份完成：\${BACKUP_DIR}/calendar-\${STAMP}.db.gz"
`;
  const installedBackup = path.join(app, 'deploy/backup.sh');
  fs.writeFileSync(installedBackup, legacyBackup);
  const tmp = path.join(dir, 'target');
  const targetDeploy = path.join(tmp, 'src/deploy');
  fs.mkdirSync(targetDeploy, { recursive: true });
  fs.writeFileSync(path.join(targetDeploy, 'deploy.sh'), '#!/usr/bin/env bash\nexit 99\n');
  const source = path.join(dir, 'deployed.db');
  const wrongDir = path.join(dir, 'wrong');
  const wrongSource = path.join(wrongDir, 'calendar.db');
  seed(source, 'actual-runtime-database');
  seed(wrongSource, 'wrong-DATA_DIR-database');
  const sourceCanary = fs.readFileSync(source);
  const wrongCanary = fs.readFileSync(wrongSource);
  const script = path.join(dir, 'stage.sh');
  fs.writeFileSync(script, 'set -euo pipefail\nlog(){ :; }; die(){ echo "$*" >&2; exit 1; }; take_lock(){ :; }\n' + targetPreflight + '\n' + stage);
  const env = {
    DO_BACKUP: '1', APP_DIR: app, TMP: tmp, DB_PATH: source, DATA_DIR: wrongDir,
    BACKUP_DIR: path.join(dir, 'backups'), VERSION_FILE: path.join(dir, 'version'),
    TARGET_SHA: 'target-release', DO_FORCE: '0', CURRENT_SHA: 'before-lock',
  };
  const legacyBackups = path.join(dir, 'legacy-backups');
  const legacyResult = await run(bash, [installedBackup], { ...env, BACKUP_DIR: legacyBackups });
  assert.equal(legacyResult.status, 0, legacyResult.output);
  const legacyDb = restoredSnapshot(legacyBackups);
  try {
    assert.equal(legacyDb.prepare('SELECT value FROM history').get().value, 'wrong-DATA_DIR-database',
      'historical installed backup really ignores the detected runtime DB_PATH');
  } finally { legacyDb.close(); }
  const missing = await run(bash, [script], env);
  assert.notEqual(missing.status, 0);
  assert.match(missing.output, /deploy\/backup\.sh/);
  assert.ok(!fs.existsSync(env.BACKUP_DIR));
  fs.copyFileSync(backup, path.join(targetDeploy, 'backup.sh'));
  fs.copyFileSync(path.join(root, 'deploy/check-node.cjs'), path.join(targetDeploy, 'check-node.cjs'));
  const result = await run(bash, [script], env);
  assert.equal(result.status, 0, result.output);
  const db = restoredSnapshot(env.BACKUP_DIR);
  try {
    assert.equal(db.prepare('SELECT value FROM history').get().value, 'actual-runtime-database');
    assert.equal(db.prepare("SELECT count(*) n FROM history WHERE value='wrong-DATA_DIR-database'").get().n, 0);
  } finally { db.close(); }
  assert.equal(fs.readFileSync(installedBackup, 'utf8'), legacyBackup);
  assert.deepEqual(fs.readFileSync(source), sourceCanary);
  assert.deepEqual(fs.readFileSync(wrongSource), wrongCanary);
  const absent = await run(bash, [script], { ...env, DB_PATH: path.join(dir, 'missing.db') });
  assert.notEqual(absent.status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'missing.db')));
  fs.rmSync(path.join(targetDeploy, 'backup.sh'));
  const missingAgain = await run(bash, [script], { ...env, BACKUP_DIR: path.join(dir, 'missing-target-backups') });
  assert.notEqual(missingAgain.status, 0);
  assert.ok(!fs.existsSync(path.join(dir, 'missing-target-backups')));
  assert.ok(!stage.includes('cp -a'));
});

test('updater refreshes version under lock, skips installed target, and force still backs up', async (t) => {
  const dir = fixture(t);
  const targetDeploy = path.join(dir, 'target/src/deploy');
  fs.mkdirSync(targetDeploy, { recursive: true });
  const marker = path.join(dir, 'backup-called');
  fs.writeFileSync(path.join(targetDeploy, 'backup.sh'), '#!/usr/bin/env bash\nprintf "called\\n" >> "$BACKUP_MARKER"\n');
  const source = path.join(dir, 'source.db');
  seed(source);
  const version = path.join(dir, 'version');
  const script = path.join(dir, 'locked-stage.sh');
  // The fake lock changes the version file exactly at lock acquisition, after
  // CURRENT_SHA was read by the caller. Everything after it is production text.
  fs.writeFileSync(script, `set -euo pipefail
log(){ echo "$*"; }
die(){ echo "$*" >&2; exit 1; }
take_lock(){ printf '%s\\n' "$LOCKED_SHA" > "$VERSION_FILE"; }
${stage}
printf 'CURRENT_SHA=%s\\n' "$CURRENT_SHA"
`);
  const env = {
    DO_BACKUP: '1', DB_PATH: source, TMP: path.join(dir, 'target'),
    VERSION_FILE: version, TARGET_SHA: 'target-release', DO_FORCE: '0',
    CURRENT_SHA: 'stale-before-lock', LOCKED_SHA: 'installed-while-downloading',
    BACKUP_MARKER: marker, BACKUP_DIR: path.join(dir, 'backups'),
  };
  fs.writeFileSync(version, 'stale-before-lock\n');
  const refreshed = await run(bash, [script], env);
  assert.equal(refreshed.status, 0, refreshed.output);
  assert.match(refreshed.output, /CURRENT_SHA=installed-while-downloading/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'called\n');
  fs.rmSync(marker);

  const skipped = await run(bash, [script], { ...env, LOCKED_SHA: env.TARGET_SHA });
  assert.equal(skipped.status, 0, skipped.output);
  assert.match(skipped.output, /无需重复部署/);
  assert.ok(!fs.existsSync(marker), 'same target without force must not invoke backup');
  assert.ok(!skipped.output.includes('CURRENT_SHA='), 'skip exits before later deployment stages');

  const forced = await run(bash, [script], { ...env, LOCKED_SHA: env.TARGET_SHA, DO_FORCE: '1' });
  assert.equal(forced.status, 0, forced.output);
  assert.match(forced.output, /CURRENT_SHA=target-release/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'called\n', 'force continues to backup even for installed target');
});

test('package and four deployment entries share the Node 22.13 or 24+ runtime rule', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.engines.node, '^22.13.0 || >=24.0.0');
  assert.equal(lock.packages[''].engines.node, pkg.engines.node);
  const checker = path.join(root, 'deploy/check-node.cjs');
  const require = createRequire(import.meta.url);
  const { supportsNode } = require(checker);
  for (const name of ['backup.sh', 'deploy.sh', 'update.sh', 'update-from-github.sh']) {
    const text = fs.readFileSync(path.join(root, 'deploy', name), 'utf8');
    assert.match(text, /node "[^\n]*check-node\.cjs"/, `${name} invokes the shared checker`);
    assert.ok(!text.includes('process.versions.node'), `${name} does not duplicate the runtime predicate`);
  }
  for (const [version, expected] of [
    ['20.99.0', false], ['22.4.9', false], ['22.5.0', false], ['22.12.0', false],
    ['22.13.0', true], ['22.23.0', true], ['23.0.0', false], ['23.99.0', false],
    ['24.0.0', true], ['24.12.0', true], ['25.0.0', true], ['26.12.1', true],
  ]) {
    assert.equal(supportsNode(version), expected, `shared predicate: Node ${version}`);
    const result = await run(process.execPath, ['-e', `
      Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version)} });
      process.argv = [process.execPath, ${JSON.stringify(checker)}];
      require('node:module').runMain();
    `]);
    assert.equal(result.status, expected ? 0 : 1, `shared CLI: Node ${version}\n${result.output}`);
  }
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
