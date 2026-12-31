const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const { types } = require('node:util');
const { mkdtempSync, rmSync } = require('node:fs');
const fs = require('node:fs/promises');
const { join, resolve, dirname } = require('node:path');

// Cindy 0.1.160's Library op list and the documented staging operations.
const LIBRARY_OPS = new Set([
  'open', 'status', 'capabilities', 'read', 'write', 'writeBegin', 'writeChunk',
  'writeCommit', 'writeAbort', 'list', 'stat', 'mkdir', 'delete', 'rename',
  'db.open', 'db.exec', 'db.batch', 'db.migrate', 'db.backup', 'db.check',
  'db.userVersion', 'reveal', 'saveAs', 'clipboardWrite',
  'staging.begin', 'staging.chunk', 'staging.commit', 'staging.read', 'staging.release',
]);
const FS_OPS = new Set(['read', 'list', 'write', 'delete']);
const SQL_FIRST_WORDS = new Set([
  'SELECT', 'WITH', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'CREATE',
  'DROP', 'ALTER', 'REINDEX', 'ANALYZE',
]);
const MAX_DB_ROWS = 2_000;
const MAX_DB_RESULT_BYTES = 16 * 1024 * 1024;
const MAX_DB_BATCH = 200;
const MIB = 1024 * 1024;
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fileBytes(content, encoding) {
  if (typeof content !== 'string') return null;
  if (encoding === undefined || encoding === 'utf8') return Buffer.from(content);
  if (encoding !== 'base64' || content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) return null;
  return Buffer.from(content, 'base64');
}

function libraryError(errorCode, message) {
  return { ok: false, errorCode, message };
}

function isNamedParams(value) {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

function validateStatement({ sql, params = [] } = {}) {
  const firstWord = typeof sql === 'string'
    ? sql.replace(/^(?:\s|--[^\r\n]*|\/\*[\s\S]*?\*\/)*/, '').match(/^[a-z_]\w*/i)?.[0].toUpperCase()
    : undefined;
  if (!SQL_FIRST_WORDS.has(firstWord)) {
    return libraryError('DB_STATEMENT_REJECTED', 'SQL first word is not allowed');
  }
  if (!Array.isArray(params) && !isNamedParams(params)) {
    return libraryError('DB_PARAMS_INVALID', 'SQL parameters must be an array or named object');
  }
  const values = Array.isArray(params) ? Array.from(params) : Object.values(params);
  if (!values.every(value => value === null || ['number', 'bigint', 'string'].includes(typeof value)
    || types.isUint8Array(value))) {
    return libraryError('DB_PARAMS_INVALID', 'Unsupported SQL parameter value');
  }
}

function boundParams(params = []) {
  return Array.isArray(params) ? params : [params];
}

// This file is shared by the VM tests and preview server and lives outside plugin/.
function createFakeHost() {
  const databases = new Map();
  const libraryFiles = new Map();
  const streams = new Map();
  const deposited = new Map();
  const savedAs = [];
  const libraryCalls = [];
  const fsCalls = [];
  const activeCalls = new Set();
  const progress = [];
  let failBatch = false;
  let failWrites = false;
  let failLibraryDelete = false;
  let saveAsBehavior = 'ok';
  let lastCommitTime;
  let workdir;
  let fsWrites = 0;
  let peakFsWrites = 0;
  let nextStream = 0;
  let clipboard;
  let libraryOpened = false;

  function fileReceipt(path, bytes) {
    return { ok: true, path, bytes: bytes.length, sha256: digest(bytes) };
  }

  async function libraryFile(request) {
    const { op, path, content, encoding, streamId, seq, totalBytes, sha256, name } = request;
    if (op !== 'clipboardWrite' && !libraryOpened) return libraryError('LIBRARY_UNAVAILABLE', 'Open the Library first');
    if (['read', 'write', 'stat', 'delete', 'saveAs', 'writeBegin'].includes(op) && (
      typeof path !== 'string' || path.length > 512 || path.split('/').length > 32
      // 照 Cindy 0.1.160 validateLibraryRelPath → isSafeGhostRelativePath：每段最多 64 字符
      || path.split('/').some(part => !/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(part) || part.endsWith('.'))
    )) return libraryError('PATH_INVALID', 'Invalid Library path');
    if (op === 'delete') {
      if (failLibraryDelete) {
        failLibraryDelete = false;
        return libraryError('FS_ERROR', 'Simulated delete failure');
      }
      if (!libraryFiles.has(path)) return libraryError('NOT_FOUND', 'Library file does not exist');
      libraryFiles.delete(path);
      return { ok: true, path };
    }
    if (op === 'saveAs') {
      const bytes = libraryFiles.get(path);
      if (!bytes) return libraryError('NOT_FOUND', 'Library file does not exist');
      if (typeof saveAsBehavior === 'function') {
        return await saveAsBehavior(request, Buffer.from(bytes));
      }
      if (saveAsBehavior === 'cancel') return { ok: true, cancelled: true };
      if (saveAsBehavior === 'busy') return libraryError('BUSY', 'Simulated busy saveAs');
      if (saveAsBehavior === 'error') return libraryError('EXPORT_FAILED', 'Simulated saveAs failure');
      if (saveAsBehavior && typeof saveAsBehavior === 'object') return structuredClone(saveAsBehavior);
      const copy = Buffer.from(bytes);
      const hash = digest(copy);
      savedAs.push({ path, name: typeof name === 'string' ? name : 'download', bytes: copy, sha256: hash });
      return { ok: true, cancelled: false, bytes: copy.length, sha256: hash };
    }
    if (op === 'stat' && databases.has(path)) return { ok: true, path, bytes: 4096, kind: 'file' };
    if (op === 'read' || op === 'stat') {
      const bytes = libraryFiles.get(path);
      if (!bytes) return libraryError('NOT_FOUND', 'Library file does not exist');
      if (op === 'stat') return { ok: true, path, bytes: bytes.length, kind: 'file' };
      if (bytes.length > 16 * MIB) return libraryError('TOO_LARGE', 'Read exceeds 16 MiB');
      if (![undefined, 'utf8', 'base64'].includes(encoding)) return libraryError('PATH_INVALID', 'Invalid encoding');
      return { ...fileReceipt(path, bytes), content: bytes.toString(encoding ?? 'utf8') };
    }
    if (op === 'write') {
      const bytes = fileBytes(content, encoding);
      if (!bytes) return libraryError('PATH_INVALID', 'Invalid content or encoding');
      if (bytes.length > 16 * MIB) return libraryError('TOO_LARGE', 'Write exceeds 16 MiB');
      libraryFiles.set(path, bytes);
      return fileReceipt(path, bytes);
    }
    if (op === 'clipboardWrite') {
      const bytes = encoding === 'base64' ? fileBytes(content, encoding) : null;
      if (!bytes?.subarray(0, 8).equals(PNG_MAGIC)) return libraryError('INVALID_IMAGE', 'Expected PNG base64');
      if (bytes.length > 20_000_000) return libraryError('TOO_LARGE', 'Clipboard exceeds 20 MB');
      clipboard = bytes;
      return { ok: true, bytes: bytes.length };
    }
    if (op === 'writeBegin') {
      if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || (sha256 !== undefined && !/^[a-f0-9]{64}$/.test(sha256))) {
        return libraryError('PATH_INVALID', 'Invalid stream metadata');
      }
      const id = 'stream-' + (++nextStream);
      streams.set(id, { path, totalBytes, sha256, received: 0, chunks: [] });
      return { ok: true, streamId: id };
    }
    const stream = streams.get(streamId);
    if (!stream) return libraryError('STREAM_INVALID', 'Unknown stream');
    if (op === 'writeAbort') {
      streams.delete(streamId);
      return { ok: true };
    }
    if (op === 'writeChunk') {
      const bytes = fileBytes(content, encoding);
      if (!bytes?.length || bytes.length > 16 * MIB || seq !== stream.chunks.length + 1 || stream.received + bytes.length > stream.totalBytes) {
        return libraryError('STREAM_INVALID', 'Invalid stream chunk');
      }
      stream.chunks.push(bytes);
      stream.received += bytes.length;
      return { ok: true, accepted: bytes.length };
    }
    streams.delete(streamId);
    if (stream.received !== stream.totalBytes) return libraryError('STREAM_INVALID', 'Incomplete stream');
    const bytes = Buffer.concat(stream.chunks, stream.received);
    const receipt = fileReceipt(stream.path, bytes);
    if (stream.sha256 && stream.sha256 !== receipt.sha256) return libraryError('STREAM_INVALID', 'Stream hash mismatch');
    libraryFiles.set(stream.path, bytes);
    return receipt;
  }

  async function library(request) {
    const { op, dbPath, sql, params, statements } = request;
    libraryCalls.push({ op, dbPath });
    if (!LIBRARY_OPS.has(op)) {
      return { ...libraryError('PATH_INVALID', 'Unknown Library operation'), reason: 'INVALID_REQUEST' };
    }
    const db = databases.get(dbPath);
    if (['db.exec', 'db.batch', 'db.migrate', 'db.userVersion'].includes(op) && !db) {
      return libraryError('DB_NOT_OPEN', 'Open the database first');
    }
    switch (op) {
      case 'open':
        libraryOpened = true;
        return { ok: true, state: 'ready' };
      case 'read':
      case 'write':
      case 'stat':
      case 'delete':
      case 'saveAs':
      case 'writeBegin':
      case 'writeChunk':
      case 'writeCommit':
      case 'writeAbort':
      case 'clipboardWrite':
        return libraryFile(request);
      case 'db.open':
        if (!db) databases.set(dbPath, new DatabaseSync(':memory:'));
        return { ok: true, op };
      case 'db.exec': {
        const invalid = validateStatement(request);
        if (invalid) return invalid;
        try {
          const statement = db.prepare(sql);
          const bindings = boundParams(params);
          if (statement.columns().length === 0) {
            return { ok: true, op, ...statement.run(...bindings) };
          }
          const rows = [];
          let bytes = 2; // JSON array brackets.
          for (const row of statement.iterate(...bindings)) {
            bytes += Buffer.byteLength(JSON.stringify(row)) + (rows.length > 0 ? 1 : 0);
            if (rows.length === MAX_DB_ROWS || bytes > MAX_DB_RESULT_BYTES) {
              return libraryError('DB_ROW_LIMIT', 'SQLite result exceeds the row or byte limit');
            }
            rows.push({ ...row });
          }
          return { ok: true, op, rows };
        } catch (error) {
          return libraryError('DB_ERROR', error.message);
        }
      }
      case 'db.userVersion':
        return { ok: true, op, version: db.prepare('PRAGMA user_version').get().user_version };
      case 'db.migrate': {
        const { steps, targetVersion } = request;
        const { user_version: current } = db.prepare('PRAGMA user_version').get();
        if (!Number.isSafeInteger(targetVersion) || targetVersion < current || !Array.isArray(steps)) {
          return libraryError('DB_MIGRATION_CONFLICT', 'Invalid database migration target');
        }
        if (targetVersion === current) return { ok: true, op, fromVersion: current, toVersion: current };
        db.exec('BEGIN IMMEDIATE');
        try {
          for (let version = current + 1; version <= targetVersion; version += 1) {
            const step = steps.find(item => item.toVersion === version);
            if (!Array.isArray(step?.sql) || !step.sql.length || step.sql.length > MAX_DB_BATCH) {
              throw Object.assign(new Error('Missing migration step'), { code: 'DB_MIGRATION_CONFLICT' });
            }
            for (const sql of step.sql) {
              const invalid = validateStatement({ sql });
              if (invalid) throw Object.assign(new Error(invalid.message), { code: invalid.errorCode });
              db.prepare(sql).run();
            }
          }
          db.exec('PRAGMA user_version = ' + targetVersion);
          db.exec('COMMIT');
          return { ok: true, op, fromVersion: current, toVersion: targetVersion };
        } catch (error) {
          db.exec('ROLLBACK');
          return libraryError(error.code?.startsWith('DB_') ? error.code : 'DB_ERROR', error.message);
        }
      }
      case 'db.batch': {
        if (!Array.isArray(statements) || statements.length < 1 || statements.length > MAX_DB_BATCH) {
          return libraryError('DB_ERROR', 'Expected 1 to 200 SQL statements');
        }
        for (const item of statements) {
          const invalid = validateStatement(item ?? {});
          if (invalid) return invalid;
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          for (const item of statements) db.prepare(item.sql).run(...boundParams(item.params));
          if (failBatch) {
            failBatch = false;
            db.prepare('INSERT INTO nonexistent VALUES (1)').run();
          }
          db.exec('COMMIT');
          lastCommitTime = performance.now();
          return { ok: true, op, applied: statements.length };
        } catch (error) {
          db.exec('ROLLBACK');
          return libraryError('DB_ERROR', error.message);
        }
      }
      default:
        return libraryError('UNSUPPORTED', 'Library operation is outside the board test fixture');
    }
  }

  function getWorkdir() {
    workdir ??= mkdtempSync(resolve(__dirname, '../.m2-workdir-')).replace(/^[A-Za-z]:.*/, dir => dir.replaceAll('\\', '/')); // Windows 上 Cindy 给的是正斜杠
    return workdir;
  }

  async function file(request) {
    const { op, path = '', root, callId, content, encoding } = request;
    fsCalls.push({ op, path, root, callId });
    if (root !== 'workdir' || !activeCalls.has(callId)) return libraryError('PERMISSION_DENIED', 'No active tool call');
    if (!FS_OPS.has(op) || (path === '' && op !== 'list')) return libraryError('PATH_INVALID', 'Invalid file operation');
    const parts = path ? path.split('/') : [];
    if (path.length > 256 || parts.length > 16 || parts.some(part =>
      !/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(part) || part.endsWith('.')
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part))) {
      return libraryError('PATH_INVALID', 'Invalid workdir path');
    }
    let target = getWorkdir();
    try {
      for (const part of parts) {
        target = join(target, part);
        const info = await fs.lstat(target).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        if (info?.isSymbolicLink()) return { ok: false, message: '目标是符号链接' };
      }
      switch (op) {
        case 'write':
          if (failWrites) return libraryError('PERMISSION_DENIED', 'Simulated user denial');
          // 照 Cindy 文档：单次写入上限 16MB，超了要拆多个文件
          if (Buffer.byteLength(content ?? '', encoding === 'base64' ? 'base64' : 'utf8') > 16 * MIB) {
            return libraryError('TOO_LARGE', 'Write exceeds 16 MB');
          }
          fsWrites += 1;
          peakFsWrites = Math.max(fsWrites, peakFsWrites);
          try {
            await fs.mkdir(dirname(target), { recursive: true });
            await fs.writeFile(target, content, 'utf8');
          } finally {
            fsWrites -= 1;
          }
          return { ok: true, op, path, bytes: Buffer.byteLength(content) };
        case 'read': {
          if (![undefined, 'utf8', 'base64'].includes(encoding)) return libraryError('PATH_INVALID', 'Invalid encoding');
          const info = await fs.stat(target);
          if (!info.isFile()) return libraryError('FS_ERROR', 'Expected a regular file');
          if (info.size > 16 * MIB) return libraryError('TOO_LARGE', 'Read exceeds 16 MiB');
          return { ok: true, op, path, content: await fs.readFile(target, encoding ?? 'utf8') };
        }
        case 'list': {
          const entries = (await fs.readdir(target, { withFileTypes: true }))
            .filter(entry => (entry.isFile() || entry.isDirectory()) && !entry.name.startsWith('.'));
          // 照 Cindy 文档：返回相对路径、type、bytes、mtime，不返回隐藏路径和符号链接
          return { ok: true, op, entries: await Promise.all(entries.map(async entry => {
            const info = await fs.stat(join(target, entry.name));
            return { path: path ? path + '/' + entry.name : entry.name, type: entry.isFile() ? 'file' : 'directory',
              bytes: entry.isFile() ? info.size : 0, mtime: info.mtimeMs };
          })) };
        }
        case 'delete':
          await fs.rm(target, { recursive: true });
          return { ok: true, op, path };
      }
    } catch (error) {
      return libraryError(error.code === 'ENOENT' ? 'NOT_FOUND' : 'FS_ERROR', error.message);
    }
  }

  // 假的 Cindy 对话记录（0.23.0 要求清单）：字段、排序、from、游标和每页 64 KB 的预算照真的来
  const chats = new Map();
  const say = (session, text, { origin, agentMeta, ...extra } = {}) => {
    const list = chats.get(session) ?? chats.set(session, []).get(session);
    list.push({ id: `${session}-${list.length + 1}`, sessionId: session, role: 'user', createdAt: new Date().toISOString(), content: { text, images: [], files: [] },
      agentMeta: { delivery: 'turn', ...agentMeta, ...(origin ? { origin } : {}) }, ...extra });
  };
  const hostTools = { async call(server, tool, args) {
    if (server !== 'cindy_helper' || tool !== 'get_chat_history') return { isError: true, content: [{ type: 'text', text: '{"ok":false}' }] };
    const order = (chats.get(args.session_ids[0]) ?? []).map((item, i) => ({ item, i, at: Date.parse(item.createdAt) })).sort((a, b) => a.at - b.at || a.i - b.i);
    if (args.order !== 'asc') order.reverse();
    const since = args.from ? Date.parse(args.from) : -Infinity;
    const all = order.filter(({ item, at }) => at >= since && !item.rewindAt);
    const start = args.cursor ? all.findIndex(({ item }) => item.id === args.cursor) + 1 : 0;
    const page = [];
    for (let bytes = 2, i = start; i < all.length && page.length < args.limit; i += 1) {
      bytes += Buffer.byteLength(JSON.stringify(all[i].item)) + 1;
      if (page.length && bytes > 64 * 1024) break;
      page.push(all[i].item);
    }
    const hasMore = start + page.length < all.length;
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, messages: page, hasMore, nextCursor: hasMore ? page.at(-1).id : null }) }] };
  } };

  return {
    say, chats, host: hostTools,
    library, fs: file, libraryCalls, fsCalls, progress, activeCalls, libraryFiles, savedAs,
    async send(message) {
      if (message.type === 'cindy-request' && message.kind === 'deposit_media') {
        if (!activeCalls.has(message.callId)) return libraryError('PERMISSION_DENIED', 'No active tool call');
        const bytes = fileBytes(message.data, 'base64');
        if (!bytes?.subarray(0, 8).equals(PNG_MAGIC)) return libraryError('INVALID_IMAGE', 'Expected PNG base64');
        if (bytes.length > 50_000_000) return libraryError('TOO_LARGE', 'Deposit exceeds 50 MB');
        const hash = digest(bytes);
        const deduplicated = deposited.has(hash);
        deposited.set(hash, bytes);
        return { ok: true, url: 'cindy-media://blobs/' + hash + '.png', hash, ext: '.png', bytes: bytes.length, deduplicated };
      }
      if (message.type !== 'tool-progress' || !activeCalls.has(message.callId)) throw new Error('Invalid progress heartbeat');
      progress.push(structuredClone(message));
    },
    get workdir() { return getWorkdir(); },
    get clipboard() { return clipboard; },
    get peakFsWrites() { return peakFsWrites; },
    get lastCommitTime() { return lastCommitTime; },
    // 测试用：把一份改动记录整个放进当前这块板
    load(rows) {
      for (const db of databases.values()) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'board_changes'").get()) continue;
        const known = db.prepare('PRAGMA table_info(board_changes)').all().map(item => item.name);
        for (const row of rows) { const keys = Object.keys(row).filter(key => known.includes(key)); db.prepare(`INSERT OR REPLACE INTO board_changes (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map(key => row[key])); }
      }
    },
    // 测试用：把板上某个元素改成旧版存下的样子
    plant(id, data) {
      for (const db of databases.values()) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'board_docs'").get()) continue;
        db.prepare("UPDATE board_changes SET data = ? WHERE seq = (SELECT MAX(seq) FROM board_changes WHERE collection = 'elements' AND doc_id = ?)").run(JSON.stringify(data), id);
      }
    },
    failNextBatch() { failBatch = true; },
    failFsWrites() { failWrites = true; },
    failNextLibraryDelete() { failLibraryDelete = true; },
    setSaveAsBehavior(behavior) { saveAsBehavior = behavior; },
    close() {
      for (const db of databases.values()) db.close();
      if (workdir) rmSync(workdir, { recursive: true, force: true });
    },
  };
}

module.exports = { createFakeHost, LIBRARY_OPS, FS_OPS };
