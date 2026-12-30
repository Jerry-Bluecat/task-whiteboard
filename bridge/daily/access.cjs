#!/usr/bin/env node
'use strict';

// Local external whiteboard authorization CLI (zero dependencies):
// - init: initializes ~/.cindy-whiteboard (0700) and missing codex.key / agy.key / grants.json (0600), never overwriting existing credentials
// - grant --client <codex|agy> --project </absolute/path> --access <ro|rw|full> [--progress yes]
// - list
// - revoke --client <codex|agy> --project </absolute/path>

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLIENTS = new Set(['codex', 'agy']);
const ACCESS_LEVELS = new Set(['ro', 'rw', 'full']);
const KEY_RE = /^[0-9a-f]{64}\n?$/;
const STATE_DIR_NAME = '.cindy-whiteboard';
const LOCK_FILE_NAME = '.access.lock';
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const WIN = process.platform === 'win32';
// Windows has no Unix sockets or 0600 modes. The worker listens on a randomly named pipe recorded in board.pipe,
// and privacy comes from the access rules Windows already puts on the user profile folder.
const PIPE_RE = /^\\\\\.\\pipe\\cindy-whiteboard-[0-9a-f]{32}$/;
const WIN_BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const tooOpen = st => !WIN && (st.mode & 0o077) !== 0;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

function acquireStateLock(dirPath, { lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS } = {}) {
  assertPrivateDir(dirPath);
  const lockPath = path.join(dirPath, LOCK_FILE_NAME);
  const lockId = crypto.randomBytes(12).toString('hex');
  const deadline = Date.now() + Math.max(10, lockTimeoutMs);
  let delay = 10;

  while (true) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      const meta = JSON.stringify({ pid: process.pid, lockId, createdAt: Date.now() }) + '\n';
      fs.writeFileSync(fd, meta, 'utf8');
      fs.fsyncSync(fd);
      const fst = fs.fstatSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.chmodSync(lockPath, 0o600);
      return { lockPath, lockId, ino: fst.ino, dev: fst.dev };
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      // A lock file being deleted by another process reports EPERM on Windows until its last handle closes
      if (WIN && WIN_BUSY.has(err?.code)) {
        if (Date.now() >= deadline) throw err;
        sleepSync(delay);
        continue;
      }
      if (!err || err.code !== 'EEXIST') throw err;

      let st = null;
      try {
        st = fs.lstatSync(lockPath);
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
        throw statErr;
      }
      if (st.isSymbolicLink()) throw errWithCode('SYMLINK_REJECTED', 'Lock file is a symlink; refused');
      if (!st.isFile()) throw errWithCode('INVALID_LOCK_FILE', 'Lock path is not a regular file');
      if (!isSelfOwned(st)) throw errWithCode('FILE_OWNER_MISMATCH', 'Lock file is not owned by the current user');
      if (tooOpen(st)) throw errWithCode('FILE_PERM_TOO_OPEN', 'Lock file permissions are too open (must be 0600)');

      if (Date.now() >= deadline) {
        throw errWithCode('LOCK_BUSY', 'Another authorization command is modifying configuration (or a previous command exited abnormally); retry shortly, or confirm no access.cjs process is running and remove ~/.cindy-whiteboard/.access.lock manually');
      }
      sleepSync(Math.min(delay, Math.max(1, deadline - Date.now())));
      delay = Math.min(delay * 2, 50);
    }
  }
}

function releaseStateLock(lock) {
  if (!lock) return;
  try {
    const st = fs.lstatSync(lock.lockPath);
    if (st.isSymbolicLink() || !st.isFile() || !isSelfOwned(st)) return;
    if (!sameFile(st, lock)) return;
    const raw = fs.readFileSync(lock.lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.lockId === lock.lockId && parsed.pid === process.pid) {
      whenFree(() => fs.unlinkSync(lock.lockPath));
    }
  } catch {
    // Never unlink another process's lock
  }
}

// An editor or virus scanner can briefly hold a file open on Windows
function whenFree(run) {
  for (let n = 0; ; n += 1) {
    try { return run(); } catch (err) {
      if (!WIN || n >= 10 || !WIN_BUSY.has(err.code)) throw err;
      sleepSync(40);
    }
  }
}
const sameFile = (a, b) => a.ino === b.ino && (WIN || a.dev === b.dev);

function withStateLock(dirPath, fn, opts = {}) {
  const lock = acquireStateLock(dirPath, opts);
  try {
    return fn();
  } finally {
    releaseStateLock(lock);
  }
}

function fileDigestOrNull(filePath) {
  const st = assertPrivateFile(filePath);
  if (!st) return null;
  const content = fs.readFileSync(filePath);
  return { ino: st.ino, dev: st.dev, sha256: crypto.createHash('sha256').update(content).digest('hex') };
}

function errWithCode(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function getStateDir() {
  return path.join(os.homedir(), STATE_DIR_NAME);
}

function isSelfOwned(st) {
  return typeof process.getuid !== 'function' || st.uid === process.getuid();
}

function assertPrivateDir(dirPath) {
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') throw errWithCode('STATE_DIR_MISSING', 'Private state directory does not exist; run init first');
    throw err;
  }
  if (st.isSymbolicLink()) throw errWithCode('SYMLINK_REJECTED', 'Refusing symlink as private state directory');
  if (!st.isDirectory()) throw errWithCode('INVALID_STATE_DIR', 'Private state directory path is not a directory');
  if (!isSelfOwned(st)) throw errWithCode('DIR_OWNER_MISMATCH', 'Private state directory is not owned by the current user');
  if (tooOpen(st)) throw errWithCode('DIR_PERM_TOO_OPEN', 'Private state directory permissions are too open (must be 0700)');
  return st;
}

function assertPrivateFile(filePath, { expectSocket = false } = {}) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) throw errWithCode('SYMLINK_REJECTED', `Refusing symlink: ${path.basename(filePath)}`);
  if (expectSocket) {
    if (!st.isSocket()) throw errWithCode('INVALID_SOCKET', 'Whiteboard socket path is not a valid Unix socket');
  } else if (!st.isFile()) {
    throw errWithCode('INVALID_FILE', `Not a regular file: ${path.basename(filePath)}`);
  }
  if (!isSelfOwned(st)) throw errWithCode('FILE_OWNER_MISMATCH', `File is not owned by the current user: ${path.basename(filePath)}`);
  if (tooOpen(st)) throw errWithCode('FILE_PERM_TOO_OPEN', `File permissions are too open (must be 0600): ${path.basename(filePath)}`);
  return st;
}

function assertNoSymlinkAncestors(targetPath) {
  const st = fs.lstatSync(targetPath);
  if (st.isSymbolicLink()) throw errWithCode('SYMLINK_REJECTED', 'Symlinks are not allowed');
}

function normalizeProject(rawProject, { rejectSymlinkOnDisk = false } = {}) {
  if (typeof rawProject !== 'string' || rawProject.length === 0) {
    throw errWithCode('INVALID_PROJECT', 'project must be a non-empty absolute path');
  }
  if (rawProject.length > 4096) throw errWithCode('INVALID_PROJECT', 'project path is too long (max 4096 characters)');
  if (rawProject.normalize('NFC') !== rawProject) {
    throw errWithCode('INVALID_PROJECT', 'project path must use NFC Unicode normalization to match Cindy; copy the project directory path from Cindy and retry');
  }
  if (/[\u0000-\u001f\u007f]/.test(rawProject)) {
    throw errWithCode('INVALID_PROJECT', 'project contains illegal control characters');
  }
  if (WIN) return normalizeWindowsProject(rawProject, rejectSymlinkOnDisk);
  if (rawProject.includes('*') || rawProject.includes('?') || rawProject.startsWith('~')) {
    throw errWithCode('INVALID_PROJECT', 'Wildcards and home shorthands are rejected; pass an exact absolute project path');
  }
  if (!rawProject.startsWith('/')) {
    throw errWithCode('INVALID_PROJECT', 'project must be an absolute path starting with /');
  }
  const stripped = rawProject.replace(/\/+$/, '');
  if (stripped.length === 0) {
    throw errWithCode('INVALID_PROJECT', 'Refusing to grant root directory /; specify a concrete project directory');
  }
  const parts = stripped.slice(1).split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') {
      throw errWithCode('INVALID_PROJECT', 'project must be a canonical absolute path without empty, ., or .. segments');
    }
  }
  if (rejectSymlinkOnDisk) assertRealDir(stripped);
  return stripped;
}

// Windows folder names ignore case: C:/Work and C:/work are one project
const sameProject = (a, b) => a === b || (WIN && typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase());

function assertRealDir(stripped) {
  try {
    // On Windows a parent folder can be a junction too, and could later lead somewhere else
    if (WIN) {
      for (let at = stripped.indexOf('/', 3); at !== -1; at = stripped.indexOf('/', at + 1)) {
        if (fs.lstatSync(stripped.slice(0, at)).isSymbolicLink()) throw errWithCode('SYMLINK_REJECTED', `${stripped.slice(0, at)} is a link; use the real folder path`);
      }
    }
    const leaf = fs.lstatSync(stripped);
    if (leaf.isSymbolicLink()) {
      throw errWithCode('SYMLINK_REJECTED', 'project path is a symlink; use the real directory path');
    }
    if (!leaf.isDirectory()) {
      throw errWithCode('INVALID_PROJECT', 'project path exists but is not a directory');
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

// Same form Cindy stores: C:/folder. Backslashes, a lowercase drive and the \\?\ prefix are accepted and converted.
function normalizeWindowsProject(raw, rejectSymlinkOnDisk) {
  let dir = raw.replace(/^\\\\\?\\(UNC\\)?/i, (_, unc) => (unc ? '\\\\' : '')).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-z]:/.test(dir)) dir = dir[0].toUpperCase() + dir.slice(1);
  if (/^[A-Z]:$/.test(dir)) throw errWithCode('INVALID_PROJECT', 'Refusing to grant a whole drive; specify a concrete project directory');
  if (dir.startsWith('//')) throw errWithCode('INVALID_PROJECT', 'Network share folders are not supported here; use a project on a local drive');
  if (!/^[A-Z]:\/[^/]/.test(dir)) throw errWithCode('INVALID_PROJECT', 'project must be an absolute path such as C:\\Users\\me\\project');
  for (const part of dir.slice(3).split('/')) {
    if (part === '' || /[<>:"|?*]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)) {
      throw errWithCode('INVALID_PROJECT', 'project must be a canonical absolute path without empty, ., .. or reserved segments');
    }
  }
  if (rejectSymlinkOnDisk) assertRealDir(dir);
  return dir;
}

function validateClient(client) {
  if (!CLIENTS.has(client)) throw errWithCode('INVALID_CLIENT', 'client must be codex or agy');
  return client;
}

function validateAccess(access) {
  if (!ACCESS_LEVELS.has(access)) throw errWithCode('INVALID_ACCESS', 'access must be ro, rw, or full');
  return access;
}


// Where the worker listens: the socket path, or the pipe name on Windows. Null when it is not running.
function endpointOf(stateDir) {
  if (!WIN) {
    const file = path.join(stateDir, 'board.sock');
    return assertPrivateFile(file, { expectSocket: true }) ? file : null;
  }
  const file = path.join(stateDir, 'board.pipe');
  if (!assertPrivateFile(file)) return null;
  const name = fs.readFileSync(file, 'utf8');
  if (!PIPE_RE.test(name)) throw errWithCode('INVALID_SOCKET', 'board.pipe does not contain a whiteboard pipe name');
  return name;
}

function writeFileAtomic0600(dirPath, fileName, content, expectedBefore = undefined) {
  const target = path.join(dirPath, fileName);
  assertPrivateDir(dirPath);
  const existing = assertPrivateFile(target);
  void existing;
  const tmpName = `.${fileName}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dirPath, tmpName);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(tmpPath, 0o600);
    if (expectedBefore !== undefined) {
      const nowSnap = fileDigestOrNull(target);
      const same = expectedBefore === null
        ? nowSnap === null
        : (nowSnap !== null && sameFile(nowSnap, expectedBefore) && nowSnap.sha256 === expectedBefore.sha256);
      if (!same) throw errWithCode('CONCURRENT_MODIFICATION', 'Grants file changed before commit; stale write rejected');
    }
    whenFree(() => fs.renameSync(tmpPath, target));
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function createMissingKeyFile(dirPath, fileName) {
  const filePath = path.join(dirPath, fileName);
  const st = assertPrivateFile(filePath);
  if (st) {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!KEY_RE.test(raw)) {
      throw errWithCode('INVALID_KEY_FILE', `Existing credential file is malformed: ${fileName} (not overwritten)`);
    }
    return { created: false };
  }
  const keyHex = crypto.randomBytes(32).toString('hex') + '\n';
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, keyHex, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.chmodSync(filePath, 0o600);
    return { created: true };
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    if (err && err.code === 'EEXIST') {
      assertPrivateFile(filePath);
      return { created: false };
    }
    throw err;
  }
}

function readGrantsFile(dirPath) {
  assertPrivateDir(dirPath);
  const grantsPath = path.join(dirPath, 'grants.json');
  const st = assertPrivateFile(grantsPath);
  if (!st) return { version: 1, grants: [] };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(grantsPath, 'utf8'));
  } catch {
    throw errWithCode('INVALID_GRANTS_FILE', 'grants.json is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.grants)) {
    throw errWithCode('INVALID_GRANTS_FILE', 'grants.json has invalid structure (requires version: 1 and grants array)');
  }
  const grants = [];
  for (const item of parsed.grants) {
    if (!item || typeof item !== 'object') throw errWithCode('INVALID_GRANTS_FILE', 'Invalid grant entry');
    if (item.progress !== undefined && item.progress !== true) throw errWithCode('INVALID_GRANTS_FILE', 'grant progress must be true or omitted');
    grants.push({
      project: normalizeProject(item.project),
      client: validateClient(item.client),
      access: validateAccess(item.access),
      ...(item.progress === true ? { progress: true } : {}),
    });
  }
  return { version: 1, grants };
}

function initState(stateDir = getStateDir(), opts = {}) {
  let createdDir = false;
  try {
    assertPrivateDir(stateDir);
  } catch (err) {
    if (err && err.code === 'STATE_DIR_MISSING') {
      try {
        fs.mkdirSync(stateDir, { mode: 0o700 });
        fs.chmodSync(stateDir, 0o700);
        createdDir = true;
      } catch (mkErr) {
        if (!mkErr || mkErr.code !== 'EEXIST') throw mkErr;
      }
      assertPrivateDir(stateDir);
    } else {
      throw err;
    }
  }
  return withStateLock(stateDir, () => {
    const codex = createMissingKeyFile(stateDir, 'codex.key');
    const agy = createMissingKeyFile(stateDir, 'agy.key');
    const grantsPath = path.join(stateDir, 'grants.json');
    let createdGrants = false;
    const beforeSnap = fileDigestOrNull(grantsPath);
    if (!beforeSnap) {
      writeFileAtomic0600(stateDir, 'grants.json', JSON.stringify({ version: 1, grants: [] }, null, 2) + '\n', null);
      createdGrants = true;
    } else {
      readGrantsFile(stateDir);
    }
    return {
      ok: true,
      createdDir,
      keys: { codex: codex.created ? 'created' : 'kept', agy: agy.created ? 'created' : 'kept' },
      grants: createdGrants ? 'created' : 'kept',
    };
  }, opts);
}

function grantAccess({ client, project, access, progress = false, stateDir = getStateDir(), lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS }) {
  const c = validateClient(client);
  const p = normalizeProject(project, { rejectSymlinkOnDisk: true });
  const a = validateAccess(access);
  assertPrivateDir(stateDir);
  return withStateLock(stateDir, () => {
    const grantsPath = path.join(stateDir, 'grants.json');
    const beforeSnap = fileDigestOrNull(grantsPath);
    const data = readGrantsFile(stateDir);
    const next = data.grants.filter(g => !(g.client === c && sameProject(g.project, p)));
    const grant = { project: p, client: c, access: a, ...(progress === true ? { progress: true } : {}) };
    next.push(grant);
    next.sort((x, y) => x.project.localeCompare(y.project) || x.client.localeCompare(y.client));
    writeFileAtomic0600(stateDir, 'grants.json', JSON.stringify({ version: 1, grants: next }, null, 2) + '\n', beforeSnap);
    return { ok: true, grant };
  }, { lockTimeoutMs });
}

function listGrants(stateDir = getStateDir()) {
  const data = readGrantsFile(stateDir);
  return { ok: true, grants: data.grants };
}

function revokeAccess({ client, project, stateDir = getStateDir(), lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS }) {
  const c = validateClient(client);
  const p = normalizeProject(project);
  assertPrivateDir(stateDir);
  return withStateLock(stateDir, () => {
    const grantsPath = path.join(stateDir, 'grants.json');
    const beforeSnap = fileDigestOrNull(grantsPath);
    const data = readGrantsFile(stateDir);
    const next = data.grants.filter(g => !(g.client === c && sameProject(g.project, p)));
    const removed = next.length !== data.grants.length;
    if (removed) {
      writeFileAtomic0600(stateDir, 'grants.json', JSON.stringify({ version: 1, grants: next }, null, 2) + '\n', beforeSnap);
    }
    return { ok: true, removed, project: p, client: c };
  }, { lockTimeoutMs });
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw errWithCode('INVALID_ARGS', `Unrecognized argument: ${token}`);
    const key = token.slice(2);
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) throw errWithCode('INVALID_ARGS', `Missing value for --${key}`);
    flags[key] = val;
    i += 1;
  }
  return flags;
}

function printUsage() {
  console.log([
    'Usage:',
    '  node bridge/daily/access.cjs init',
    '  node bridge/daily/access.cjs grant --client <codex|agy> --project </absolute/path> --access <ro|rw|full> [--progress yes]',
    '  node bridge/daily/access.cjs list',
    '  node bridge/daily/access.cjs revoke --client <codex|agy> --project </absolute/path>',
  ].join('\n'));
}

function main(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printUsage();
    return 0;
  }
  if (cmd === 'init') {
    if (argv.length > 1) throw errWithCode('INVALID_ARGS', 'init does not accept extra arguments');
    const res = initState();
    console.log(`Initialized: directory ${res.createdDir ? 'created' : 'kept'}, codex key ${res.keys.codex}, agy key ${res.keys.agy}, grants ${res.grants}.`);
    return 0;
  }
  if (cmd === 'grant') {
    const flags = parseFlags(argv.slice(1));
    const allowed = new Set(['client', 'project', 'access', 'progress']);
    for (const k of Object.keys(flags)) if (!allowed.has(k)) throw errWithCode('INVALID_ARGS', `Unsupported argument: --${k}`);
    if (flags.progress !== undefined && flags.progress !== 'yes' && flags.progress !== 'no') throw errWithCode('INVALID_ARGS', '--progress must be yes or no');
    const res = grantAccess({ client: flags.client, project: flags.project, access: flags.access, progress: flags.progress === 'yes' });
    console.log(`Granted: client=${res.grant.client} access=${res.grant.access} progress=${res.grant.progress ? 'read-only' : 'hidden'} project=${res.grant.project}`);
    return 0;
  }
  if (cmd === 'list') {
    if (argv.length > 1) throw errWithCode('INVALID_ARGS', 'list does not accept extra arguments');
    const res = listGrants();
    if (res.grants.length === 0) {
      console.log('No authorized projects yet.');
      return 0;
    }
    for (const g of res.grants) {
      console.log(`${g.client}\t${g.access}${g.progress ? '+progress' : ''}\t${g.project}`);
    }
    return 0;
  }
  if (cmd === 'revoke') {
    const flags = parseFlags(argv.slice(1));
    const allowed = new Set(['client', 'project']);
    for (const k of Object.keys(flags)) if (!allowed.has(k)) throw errWithCode('INVALID_ARGS', `Unsupported argument: --${k}`);
    const res = revokeAccess({ client: flags.client, project: flags.project });
    console.log(res.removed
      ? `Revoked: client=${res.client} project=${res.project}`
      : `No matching grant found (nothing to revoke): client=${res.client} project=${res.project}`);
    return 0;
  }
  throw errWithCode('UNKNOWN_COMMAND', `Unknown command: ${cmd}`);
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    const code = err && err.code ? err.code : 'ACCESS_ERROR';
    console.error(`[${code}] ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

module.exports = {
  CLIENTS,
  ACCESS_LEVELS,
  KEY_RE,
  getStateDir,
  assertPrivateDir,
  assertPrivateFile,
  endpointOf,
  assertNoSymlinkAncestors,
  normalizeProject,
  sameProject,
  validateClient,
  validateAccess,
  readGrantsFile,
  initState,
  grantAccess,
  listGrants,
  revokeAccess,
  acquireStateLock,
  releaseStateLock,
  withStateLock,
  LOCK_FILE_NAME,
};
