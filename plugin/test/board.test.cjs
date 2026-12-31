const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const { existsSync, readFileSync, mkdirSync, writeFileSync, symlinkSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');
const { createFakeHost, LIBRARY_OPS, FS_OPS } = require('../../work/agy-preview/fake-host.cjs');

const pluginDir = join(__dirname, '..');
// 这里测的是项目共用的板；每个任务一块自己的板见 task-boards.test.cjs
const source = readFileSync(join(pluginDir, 'main.js'), 'utf8').replace('{ taskBoards: true }', '{}');
const manifest = JSON.parse(readFileSync(join(pluginDir, 'ghost.json'), 'utf8'));

const taskA = { session_id: 'task-a', workdir: '/projects/shared' };
const taskB = { session_id: 'task-b', workdir: '/projects/shared' };
const taskC = { session_id: 'task-c', workdir: '/projects/other' };
const view = { selected: ['e1'], selection: ['块文字'], viewport: { x: 0, y: 1, w: 200, h: 100 }, editing: null, edits: 0 };

function fakeHost(t) {
  const host = createFakeHost();
  const replies = new Map();
  const timers = new Set();
  const watchStarts = [];
  let receive;
  let callNumber = 0;
  let waitStarted;
  let lastResultText;
  let lastReply;
  const cindy = {
    library: host.library,
    fs: host.fs,
    onHostMessage(handler) { receive = handler; },
    async send(message) {
      if (message.type === 'tool-progress' || message.type === 'cindy-request') return host.send(message);
      const reply = structuredClone(message);
      assert.equal(reply.type, 'tool-result');
      assert.equal(reply.ok, true);
      assert.equal(reply.result.content[0].type, 'text');
      assert.ok(reply.result.content[0].text.length > 0);
      lastResultText = reply.result.content[0].text;
      lastReply = reply;
      assert.ok(replies.has(reply.callId));
      replies.get(reply.callId)(reply.result.structuredContent);
      replies.delete(reply.callId);
    },
  };

  function boot(crypto = webcrypto) {
    runInNewContext(source, {
      cindy, TextEncoder, TextDecoder, ...(crypto === null ? {} : { crypto }),
      setTimeout(callback, ms) {
        const timer = setTimeout(callback, ms);
        timers.add(timer);
        watchStarts.push(ms);
        if (waitStarted && watchStarts.length >= waitStarted.count) {
          waitStarted.resolve();
          waitStarted = undefined;
        }
        return timer;
      },
      clearTimeout(timer) {
        timers.delete(timer);
        clearTimeout(timer);
      },
    }, { filename: 'plugin/main.js' });
  }
  boot();

  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    host.close();
  });

  function call(tool, args = {}, context = taskA) {
    const callId = `call-${++callNumber}`;
    host.activeCalls.add(callId);
    return new Promise((resolve, reject) => {
      replies.set(callId, resolve);
      // Cindy replaces any caller-supplied session_context before dispatch.
      receive({ type: 'tool-call', tool, callId, args: { ...structuredClone(args), session_context: context } })
        .catch(reject);
    }).finally(() => host.activeCalls.delete(callId));
  }

  return Object.assign(host, {
    call, boot, watchStarts,
    resultText: () => lastResultText,
    resultEnvelope: () => lastReply,
    untilWatchesStart(count) {
      if (watchStarts.length >= count) return Promise.resolve();
      return new Promise(resolve => { waitStarted = { count, resolve }; });
    },
    write(writes, context) { return call('board_write', { writes }, context); },
    read(context, args = { op: 'list' }) { return call('board_read', args, context); },
    commit(writes, context = taskA) { return call('board_page_commit', { writes, expectedSession: context.session_id }, context); },
    watch(sinceSeq, waitMs, context = taskA) {
      return call('board_watch', { sinceSeq, waitMs, expectedSession: context.session_id }, context);
    },
  });
}

function edit(op, doc_id, data, if_version, collection = 'elements') {
  const change = { op, collection, doc_id };
  if (data !== undefined) change.data = data;
  if (if_version !== undefined) change.if_version = if_version;
  return change;
}

test('the fake Cindy Library rejects db.query as an unknown operation', async t => {
  const host = fakeHost(t);
  const { ok, errorCode, reason, message } = await host.library({ op: 'db.query', dbPath: 'test.sqlite', sql: 'SELECT 1' });
  assert.deepEqual({ ok, errorCode, reason }, { ok: false, errorCode: 'PATH_INVALID', reason: 'INVALID_REQUEST' });
  assert.ok(message);
});

const BOARD_READ_META_OPS = new Set(['handoff', 'outline', 'list', 'get', 'changes', 'resume', 'operation', 'needs']);
const BOARD_WRITE_INTERNAL_OPS = new Set(['set', 'update', 'delete']);

function stripJsComments(code) {
  let out = '';
  let inStr = null;
  let escaped = false;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 1;
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') inStr = ch;
    out += ch;
  }
  return out;
}

function inspectMainJsOps(src) {
  const code = stripJsComments(src);
  const hostLibraryOps = [];
  const hostFsOps = [];
  const readMetaOps = [];
  const writeBatchOps = [];

  for (const m of code.matchAll(/\b(?:host\.)?library\s*\(\s*\{[^}]*?(?:\bop|"op"|'op')\s*:\s*(['"`])([^'"`\r\n]*)\1/g)) {
    const op = m[2];
    assert.ok(LIBRARY_OPS.has(op), `disallowed host.library op: ${op}`);
    hostLibraryOps.push(op);
  }
  for (const m of code.matchAll(/\b(?:host\.fs|readProject|workdir)\s*\(\s*\{[^}]*?(?:\bop|"op"|'op')\s*:\s*(['"`])([^'"`\r\n]*)\1/g)) {
    const op = m[2];
    assert.ok(FS_OPS.has(op), `disallowed host.fs op: ${op}`);
    hostFsOps.push(op);
  }

  for (const m of code.matchAll(/(?:\bop|"op"|'op')\s*:\s*(['"`])([^'"`\r\n]*)\1/g)) {
    const op = m[2];
    const before = code.slice(Math.max(0, m.index - 80), m.index);
    const after = code.slice(m.index, Math.min(code.length, m.index + 80));
    const inHostLibrary = /\b(?:host\.)?library\s*\(\s*\{[^}]*$/.test(before);
    const inHostFs = /\b(?:host\.fs|readProject|workdir)\s*\(\s*\{[^}]*$/.test(before);
    if (inHostLibrary) {
      assert.ok(LIBRARY_OPS.has(op), `disallowed host.library op: ${op}`);
      continue;
    }
    if (inHostFs) {
      assert.ok(FS_OPS.has(op), `disallowed host.fs op: ${op}`);
      continue;
    }
    if (LIBRARY_OPS.has(op) || FS_OPS.has(op)) continue;
    if (BOARD_READ_META_OPS.has(op)) {
      readMetaOps.push(op);
      continue;
    }
    const inWriteBatch = /\bwriteBatch\s*\([^;]*$/.test(before) && /\bcollection\s*:/.test(after);
    const inExtWrite = /\bwrite\s*=\s*\{\s*$/.test(before)
      && /^(?:\bop|"op"|'op')\s*:\s*(['"`])(?:set|update)\1\s*,\s*collection\s*:\s*['"]elements['"]\s*,\s*doc_id\s*:/.test(after);
    if (BOARD_WRITE_INTERNAL_OPS.has(op) && (inWriteBatch || inExtWrite)) {
      writeBatchOps.push(op);
      continue;
    }
    assert.fail(`unexpected op literal outside Cindy Library/FS whitelist: ${op}`);
  }
  return { hostLibraryOps, hostFsOps, readMetaOps, writeBatchOps };
}

test('every op literal in main.js belongs to the Cindy Library or filesystem whitelist', () => {
  const { hostLibraryOps, hostFsOps, readMetaOps } = inspectMainJsOps(source);
  assert.ok(hostLibraryOps.includes('db.exec') && hostLibraryOps.includes('db.batch'));
  for (const op of FS_OPS) assert.ok(hostFsOps.includes(op), op);
  assert.ok(readMetaOps.includes('handoff'));
  const readOps = manifest.tools.find(t => t.name === 'board_read').parameters.properties.op.enum;
  assert.deepEqual([...BOARD_READ_META_OPS].sort(), [...readOps].sort());
  assert.throws(() => inspectMainJsOps("library({ op: 'resume' })"), /disallowed host.library op: resume/);
  // Negative self-checks: unknown ops and non-Library ops inside host calls must still be rejected
  assert.throws(() => inspectMainJsOps("library({ op: 'db.query' })"), /disallowed host\.library op: db\.query/);
  assert.throws(() => inspectMainJsOps("host.library({ op: 'handoff' })"), /disallowed host\.library op: handoff/);
  assert.throws(() => inspectMainJsOps("host.library({ op: 'set' })"), /disallowed host\.library op: set/);
  assert.throws(() => inspectMainJsOps("workdir({ op: 'chmod' })"), /disallowed host\.fs op: chmod/);
  assert.throws(() => inspectMainJsOps("const x = { op: 'set' };"), /unexpected op literal/);
  assert.throws(() => inspectMainJsOps("const x = { op: 'unknown_op' };"), /unexpected op literal/);
});

test('fake db.exec requires db.open, applies the SQL and binding gates, and returns host-shaped results', async t => {
  const host = fakeHost(t);
  const dbPath = 'test.sqlite';
  const exec = (sql, params) => host.library({ op: 'db.exec', dbPath, sql, params });
  assert.equal((await exec('SELECT 1')).errorCode, 'DB_NOT_OPEN');
  await host.library({ op: 'db.open', dbPath });
  for (const sql of ['PRAGMA user_version', 'ATTACH DATABASE ":memory:" AS extra', 'BEGIN', '/* not SQL */ -- comment', 'SELECTED 1']) {
    assert.equal((await exec(` \n-- line comment\n/* block comment */ ${sql}`)).errorCode, 'DB_STATEMENT_REJECTED', sql);
  }
  for (const params of [null, 'name', new Date(0), [true], [undefined], [[]], [new Uint16Array(1)], { value: {} }]) {
    assert.equal((await exec('SELECT :value', params)).errorCode, 'DB_PARAMS_INVALID');
  }
  assert.deepEqual(await exec(' /* block */ -- line\n WITH c AS (SELECT :value AS value) SELECT value FROM c', { value: '中文' }),
    { ok: true, op: 'db.exec', rows: [{ value: '中文' }] });
  assert.deepEqual(await exec('SELECT ? AS n, ? AS nil, length(?) AS bytes', [1n, null, new Uint8Array([7])]),
    { ok: true, op: 'db.exec', rows: [{ n: 1, nil: null, bytes: 1 }] });
  await exec('CREATE TABLE records (value)');
  assert.deepEqual(await exec('INSERT INTO records VALUES (?)', [42]),
    { ok: true, op: 'db.exec', changes: 1, lastInsertRowid: 1 });
});

test('fake db.exec caps reads at 2000 rows and 16 MiB', async t => {
  const host = fakeHost(t);
  const dbPath = 'test.sqlite';
  await host.library({ op: 'db.open', dbPath });
  const exec = (sql, params) => host.library({ op: 'db.exec', dbPath, sql, params });
  const countTo = 'WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?) SELECT n FROM c';
  const accepted = await exec(countTo, [2000]);
  assert.equal(accepted.rows.length, 2000);
  assert.deepEqual(accepted.rows.at(-1), { n: 2000 });
  assert.equal((await exec(countTo, [2001])).errorCode, 'DB_ROW_LIMIT');
  assert.equal((await exec("SELECT printf('%.*c', ?, 'x') AS data", [16 * 1024 * 1024])).errorCode, 'DB_ROW_LIMIT');
});

test('fake db.batch enforces the gates and 200-statement cap and rolls back SQLite failures', async t => {
  const host = fakeHost(t);
  const dbPath = 'test.sqlite';
  const exec = sql => host.library({ op: 'db.exec', dbPath, sql });
  const batch = statements => host.library({ op: 'db.batch', dbPath, statements });
  const insert = { sql: 'INSERT INTO records VALUES (1)' };
  assert.equal((await batch([insert])).errorCode, 'DB_NOT_OPEN');
  await host.library({ op: 'db.open', dbPath });
  await exec('CREATE TABLE records (value)');
  assert.equal((await batch([])).errorCode, 'DB_ERROR');
  assert.equal((await batch(Array(201).fill(insert))).errorCode, 'DB_ERROR');
  assert.equal((await batch([insert, { sql: '/* leading */ PRAGMA user_version' }])).errorCode, 'DB_STATEMENT_REJECTED');
  assert.equal((await batch([insert, { sql: 'INSERT INTO records VALUES (?)', params: [true] }])).errorCode, 'DB_PARAMS_INVALID');
  assert.equal((await batch([insert, { sql: 'INSERT INTO missing VALUES (1)' }])).errorCode, 'DB_ERROR');
  assert.deepEqual((await exec('SELECT COUNT(*) AS count FROM records')).rows, [{ count: 0 }]);
  assert.deepEqual(await batch(Array(200).fill(insert)), { ok: true, op: 'db.batch', applied: 200 });
  assert.deepEqual((await exec('SELECT COUNT(*) AS count FROM records')).rows, [{ count: 200 }]);
});

test('pure JavaScript SHA-256 matches Node crypto for UTF-8 paths and block boundaries', () => {
  const sandbox = { cindy: { onHostMessage() {} }, TextEncoder };
  runInNewContext(source, sandbox, { filename: 'plugin/main.js' });
  const encoder = new TextEncoder();
  const paths = [
    '', '/projects/shared', '/Users/example/工具开发/x', '/Users/example/My Project/board', '/projects/🎨/板',
    ...[55, 56, 63, 64, 65, 128].map(bytes => `/${'a'.repeat(bytes - 1)}`),
  ];
  for (const path of paths) {
    const expected = createHash('sha256').update(path).digest('hex');
    assert.equal(Buffer.from(sandbox.sha256(encoder.encode(path))).toString('hex'), expected, path);
  }
});

test('removing crypto.subtle or crypto keeps the board key and opens the same stored board', async t => {
  const host = fakeHost(t);
  const task = { session_id: 'hash-test', workdir: '/Users/example/工具开发/My Project/x' };
  const expected = createHash('sha256').update(task.workdir).digest('hex').slice(0, 16);
  let nativeDigests = 0;
  const crypto = {
    subtle: {
      digest(algorithm, bytes) {
        nativeDigests += 1;
        return webcrypto.subtle.digest(algorithm, bytes);
      },
    },
  };
  host.boot(crypto);
  assert.equal((await host.call('board_open', {}, task)).boardKey, expected);
  assert.equal(nativeDigests, 0); // 算编号不走异步加密接口：先算完的先排队会颠倒先后
  assert.equal((await host.write([edit('set', 'e1', { text: '原板' })], task)).ok, true);
  delete crypto.subtle;
  for (const sandboxCrypto of [crypto, null]) {
    host.boot(sandboxCrypto);
    assert.deepEqual(await host.call('board_open', {}, task), {
      ok: true, boardKey: expected, seq: 1, elementCount: 1, openComments: 0,
      progressHealth: { status: 'none', recordId: null },
    });
    assert.equal((await host.read(task)).docs[0].data.text, '原板');
  }
});

test('manifest binds page and model tools with only the sample permissions', () => {
  assert.equal(manifest.id, 'task-whiteboard');
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.minCindyVersion, '0.1.160');
  assert.equal(manifest.command, '任务白板');
  assert.equal(manifest.entry, 'main.js');
  assert.equal(manifest.launch, 'resident');
  assert.equal(manifest.sessionContext, true);
  assert.equal(manifest.library, true);
  assert.deepEqual(manifest.node, {
    entry: 'node/worker.cjs',
    protocol: 'json-rpc-stdio',
    lifecycle: 'resident',
  });
  assert.equal(Object.hasOwn(manifest.node, 'inheritEnv'), false, 'node must not declare inheritEnv');
  assert.deepEqual(manifest.subscribe, { topics: ['native-recovery'] }); // 0.22.0：只知道任务什么时候压缩了上下文
  for (const name of ['network', 'fs']) {
    assert.equal(Object.hasOwn(manifest, name), false, name);
  }
  // 0.19.0：只为「分享」多要这两项，不要后台、委派、查看任务
  // 0.22.0：要求清单要查当前对话里用户说过的话（docs/42-needs.md），只要这一组
  assert.deepEqual(manifest.agent, { tasks: true, targets: true, hostTools: ['history'] });
  // M3（docs/13-M3-spec.md 第 4 节）：只多要寄存截图这一项宿主能力
  assert.deepEqual(manifest.cindy, { media: ['deposit'] });
  assert.deepEqual(manifest.tools.map(tool => [tool.name, tool.approval]), [
    ['board_open', 'auto'], ['board_read', 'auto'], ['board_write', 'auto'],
    ['board_comment_reply', 'auto'], ['board_draw', 'auto'], ['board_export', 'auto'],
    ['board_watch', 'auto'], ['board_page_commit', 'auto'], ['board_sync_view', 'auto'],
    ['board_page_comment', 'auto'], ['board_page_revert', 'auto'],
    ['board_page_asset', 'auto'], ['board_page_workdir_file', 'auto'],
    ['board_read_image', 'auto'], ['board_import_image', 'auto'], ['board_file_card', 'auto'],
    ['board_revert', 'auto'], ['board_comment_action', 'auto'], ['board_progress', 'auto'],
    ['board_checkpoint', 'auto'], ['board_page_project', 'auto'], ['board_page_resume', 'auto'], ['board_page_history', 'auto'], ['board_page_share', 'auto'],
  ]);
  const startup = manifest.tools.filter(tool => tool.exposure === 'startup');
  assert.deepEqual(startup.map(tool => tool.name), ['board_read', 'board_write', 'board_comment_reply']);
  startup.forEach(tool => assert.ok(Buffer.byteLength(JSON.stringify(tool.parameters)) <= 4096));
  const { ui, host } = manifest.mcpApps;
  const resourceUri = 'ui://task-whiteboard/board';
  assert.deepEqual(ui.resources, [{ uri: resourceUri, file: 'ui/board.html' }]);
  assert.deepEqual(ui.tools, {
    board_open: { resourceUri, visibility: ['model', 'app'] },
    board_read: { visibility: ['model', 'app'] },
    board_watch: { visibility: ['app'] },
    board_page_commit: { visibility: ['app'] },
    board_sync_view: { visibility: ['app'] },
    board_page_comment: { visibility: ['app'] },
    board_page_revert: { visibility: ['app'] },
    board_page_asset: { visibility: ['app'] },
    board_page_workdir_file: { visibility: ['app'] },
    board_page_resume: { visibility: ['app'] },
    board_page_project: { visibility: ['app'] },
    board_page_history: { visibility: ['app'] },
    board_page_share: { visibility: ['app'] },
  });
  assert.deepEqual(host.views, [{ id: 'board', title: 'Task Whiteboard', resourceUri, scope: 'task' }]);
  assert.deepEqual(host.contributions.map(item => [item.position, item.view]), [
    ['composer.toolbar', 'board'], ['session.menu', 'board'],
  ]);
  assert.equal(Object.hasOwn(host, 'capabilities'), false);
});

test('a stale write rejects the whole batch, including its log rows', async t => {
  const host = fakeHost(t);
  const created = await host.write([edit('set', 'e1', { text: '原文' })]);
  const rejected = await host.write([
    edit('set', 'e2', { text: '不要写入' }), edit('update', 'e1', { text: '过期改动' }, 2),
  ]);
  assert.deepEqual(rejected, { ok: false, errorCode: 'VERSION_CONFLICT', conflicts: [
    { collection: 'elements', doc_id: 'e1', version: 1, data: { text: '原文' } },
  ] });
  const result = await host.read();
  assert.equal(result.seq, created.seq);
  assert.deepEqual(result.docs, rejected.conflicts);
  assert.deepEqual(await host.watch(created.seq, 0), { seq: created.seq, changes: [] });
  assert.equal(host.libraryCalls.filter(({ op }) => op === 'db.batch').length, 1);
});

test('a host-side SQL failure rolls back the batch and permits a later write', async t => {
  const host = fakeHost(t);
  const writes = [edit('set', 'e1', { x: 1 }), edit('set', 'e2', { x: 2 })];
  host.failNextBatch();
  assert.equal((await host.write(writes)).errorCode, 'DB_ERROR');
  assert.deepEqual(await host.watch(0, 0), { seq: 0, changes: [] });
  assert.equal((await host.read()).docs.length, 0);
  assert.equal((await host.write(writes)).seq, 2);
});

test('set, update and delete enforce if_version and retain the documented payloads', async t => {
  const host = fakeHost(t);
  const apply = (...args) => host.write([edit(...args)]);
  assert.equal((await apply('set', 'e1', { x: 1 }, 0)).errorCode, 'VERSION_CONFLICT');
  assert.equal((await apply('update', 'e1', { x: 1 }, 1)).errorCode, 'VERSION_CONFLICT');
  assert.deepEqual((await apply('set', 'e1', { text: '原文', x: 1 })).versions, { 'elements/e1': 1 });
  assert.equal((await apply('set', 'e1', { x: 2 })).errorCode, 'VERSION_CONFLICT');
  assert.equal((await apply('set', 'e1', { x: 2 }, 2)).errorCode, 'VERSION_CONFLICT');
  assert.deepEqual((await apply('set', 'e1', { text: '新文', y: 4 }, 1)).versions, { 'elements/e1': 2 });
  assert.equal((await apply('update', 'e1', { y: 6 })).errorCode, 'VERSION_CONFLICT');
  assert.equal((await apply('update', 'e1', { y: 6 }, 1)).errorCode, 'VERSION_CONFLICT');
  assert.deepEqual((await apply('update', 'e1', { y: 6 }, 2)).versions, { 'elements/e1': 3 });
  const result = await host.read(taskA, { op: 'get', collection: 'elements', doc_id: 'e1' });
  assert.deepEqual(result.docs[0], { collection: 'elements', doc_id: 'e1', version: 3, data: { text: '新文', y: 6 } });
  assert.equal((await apply('delete', 'e1')).errorCode, 'VERSION_CONFLICT');
  assert.equal((await apply('delete', 'e1', undefined, 2)).errorCode, 'VERSION_CONFLICT');
  assert.deepEqual((await apply('delete', 'e1', undefined, 3)).versions, { 'elements/e1': 4 });
  assert.equal((await apply('delete', 'e1', undefined, 4)).errorCode, 'VERSION_CONFLICT');
  const { changes } = await host.watch(0, 0);
  assert.deepEqual(changes.map(({ op, version, data }) => [op, version, data]), [
    ['set', 1, { text: '原文', x: 1 }], ['set', 2, { text: '新文', y: 4 }],
    ['update', 3, { text: '新文', y: 6 }], ['delete', 4, null],
  ]);
  assert.deepEqual((await host.read()).docs, []);
  // Re-creating a deleted id continues the version count, so the stale version 1 cannot touch it.
  assert.deepEqual((await apply('set', 'e1', { x: 10 })).versions, { 'elements/e1': 5 });
  assert.equal((await apply('delete', 'e1', undefined, 1)).errorCode, 'VERSION_CONFLICT');
  assert.equal((await apply('update', 'e1', { x: 11 }, 3)).errorCode, 'VERSION_CONFLICT');
  assert.deepEqual((await apply('update', 'e1', { x: 11 }, 5)).versions, { 'elements/e1': 6 });
});

test('delete and re-create inside one batch keep counting versions', async t => {
  const host = fakeHost(t);
  assert.deepEqual((await host.write([edit('set', 'e7', { x: 1 })])).versions, { 'elements/e7': 1 });
  const res = await host.write([edit('delete', 'e7', undefined, 1), edit('set', 'e7', { x: 2 })]);
  assert.deepEqual(res.versions, { 'elements/e7': 3 });
});

test('invalid element and board IDs return INVALID_ID without inserting any row', async t => {
  const host = fakeHost(t);
  for (const id of ['e0', 'e01', 'E1', 'e1/2', 'e1\n', 'title']) {
    assert.equal((await host.write([edit('set', id, { x: 1 })])).errorCode, 'INVALID_ID', id);
  }
  for (const id of ['e1', 'claim-a', 'claim-ABCDEFGH', 'claim-abcd12345']) {
    assert.equal((await host.write([edit('set', id, {}, undefined, 'board')])).errorCode, 'INVALID_ID', id);
  }
  assert.equal((await host.read()).seq, 0);
});

test('a commit wakes every waiting watcher on the board in under 100 ms with the correct changes', { timeout: 2000 }, async t => {
  const host = fakeHost(t);
  const first = host.watch(0, undefined, taskA);
  const second = host.watch(0, undefined, taskB);
  await host.untilWatchesStart(2);
  assert.ok(host.watchStarts.every(ms => ms > 24_000 && ms <= 25_000));

  const write = await host.write([edit('set', 'e1', { x: 10 }), edit('set', 'e2', { x: 20 })]);
  const [a, b] = await Promise.all([first, second]);
  const elapsed = performance.now() - host.lastCommitTime;
  t.diagnostic(`Fake host commit to both watch replies: ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed >= 0 && elapsed < 100, `${elapsed} ms`);
  assert.equal(write.seq, 2);
  assert.deepEqual(a, b);
  // writer 是会话的匿名标记，页面用它分清是不是同一个 agent
  const writer = a.changes[0].writer;
  assert.match(writer, /^ses:[a-f0-9]{16}$/);
  assert.deepEqual(a, { seq: write.seq, changes: [
    { seq: 1, collection: 'elements', doc_id: 'e1', op: 'set', version: 1, data: { x: 10 }, actor: 'agent', writer, committedAt: write.committedAt, batch: 1 },
    { seq: 2, collection: 'elements', doc_id: 'e2', op: 'set', version: 1, data: { x: 20 }, actor: 'agent', writer, committedAt: write.committedAt, batch: 1 },
  ] });
});

test('sinceSeq with existing changes returns immediately without starting a timer', { timeout: 2000 }, async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { x: 1 })]);
  const write = await host.commit([edit('update', 'e1', { x: 2 }, 1)]);
  const start = performance.now();
  const result = await host.watch(1, 25_000);
  const elapsed = performance.now() - start;
  t.diagnostic(`Fake host watch of existing changes: ${elapsed.toFixed(1)} ms`);
  assert.ok(elapsed < 100, `${elapsed} ms`);
  assert.deepEqual(host.watchStarts, []);
  assert.deepEqual(result, { seq: 2, changes: [
    { seq: 2, collection: 'elements', doc_id: 'e1', op: 'update', version: 2, data: { x: 2 }, actor: 'user', writer: '', committedAt: write.committedAt, batch: 2 },
  ] });
});

test('watch waits on its own board, returns empty on timeout, and requests reset beyond 500 changes', { timeout: 2000 }, async t => {
  const host = fakeHost(t);
  const waiting = host.watch(0, 35, taskC);
  await host.untilWatchesStart(1);
  await host.write([edit('set', 'e1', { x: 1 })]);
  assert.deepEqual(await waiting, { seq: 0, changes: [] });
  for (let version = 1; version <= 500; version += 50) {
    const writes = Array.from({ length: 50 }, (_, i) => edit('update', 'e1', { x: i }, version + i));
    assert.equal((await host.write(writes)).ok, true);
  }
  assert.deepEqual(await host.watch(0, 0), { seq: 501, changes: [], reset: true });
  const exact = await host.watch(1, 0);
  assert.equal(exact.reset, undefined);
  assert.equal(exact.changes.length, 500);
});

test('two tasks in one workdir share a board and selection, other workdirs and fallback tasks are isolated', async t => {
  const host = fakeHost(t);
  const opened = await host.call('board_open');
  const hash = createHash('sha256').update(taskA.workdir).digest('hex').slice(0, 16);
  assert.deepEqual(opened, {
    ok: true, boardKey: hash, seq: 0, elementCount: 0, openComments: 0,
    progressHealth: { status: 'none', recordId: null },
  });
  assert.ok(host.libraryCalls.some(({ dbPath }) => dbPath === `boards/${hash}/board.sqlite`));
  await host.write([edit('set', 'e1', { text: '块文字' })]);
  const before = Date.now();
  assert.deepEqual(await host.call('board_sync_view', { expectedSession: taskA.session_id, viewContext: view }), { ok: true });
  const shared = await host.read(taskB);
  assert.equal(shared.docs[0].data.text, '块文字');
  assert.equal(shared.viewContext.selected[0], 'e1');
  assert.deepEqual(shared.viewContext, { ...view, reportedAt: shared.viewContext.reportedAt });
  assert.equal(shared.viewContextFallback, true);
  assert.ok(shared.viewContext.reportedAt >= before);
  assert.deepEqual(await host.read(taskC), { ok: true, seq: 0, docs: [], hasMore: false, nextCursor: null, totalDocs: 0, viewContext: null,
    userChanges: [], comments: { open: 0, unreadByAgent: 0 }, votes: { byTarget: {}, loose: 0 } });
  const fallbackA = { session_id: 'no-dir-a' };
  const fallbackB = { session_id: 'no-dir-b' };
  await host.write([edit('set', 'e1', { x: 3 })], fallbackA);
  assert.deepEqual(await host.call('board_open', {}, fallbackA), {
    ok: true, boardKey: 's-no-dir-a', seq: 1, elementCount: 1, openComments: 0,
    progressHealth: { status: 'none', recordId: null },
  });
  assert.equal((await host.read(fallbackB)).docs.length, 0);

  host.boot();
  const reopened = await host.read(taskB);
  assert.deepEqual(reopened.docs, shared.docs);
  assert.equal(reopened.viewContext, null);
  assert.equal(reopened.viewContextFallback, undefined);
});

test('only one concurrent agent or page edit can use the same version', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { x: 0 })]);
  const results = await Promise.all([
    host.write([edit('update', 'e1', { x: 1 }, 1)]),
    host.commit([edit('update', 'e1', { x: 2 }, 1)], taskB),
  ]);
  const winner = results.findIndex(item => item.ok);
  assert.notEqual(winner, -1);
  assert.equal(results[1 - winner].errorCode, 'VERSION_CONFLICT');
  const read = await host.read();
  assert.equal(read.seq, 2);
  assert.equal(read.docs[0].data.x, winner + 1);
  assert.deepEqual(results[1 - winner].conflicts, read.docs);
});

test('board_read reports userChanges after the last successful agent write', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { x: 1, text: '初稿' })]);
  const moved = await host.commit([edit('update', 'e1', { x: 9 }, 1)], taskB);
  assert.equal(moved.seq, 2);
  assert.equal((await host.write([edit('update', 'e1', { text: '过期' }, 1)])).errorCode, 'VERSION_CONFLICT');
  const changes = [{ doc_id: 'e1', op: 'update', seq: moved.seq }];
  const read = await host.read();
  assert.equal(read.docs[0].data.x, 9);
  assert.deepEqual(read.userChanges, changes);
  assert.deepEqual((await host.read()).userChanges, changes);
  await host.write([edit('update', 'e1', { text: '修订' }, 2)]);
  assert.deepEqual((await host.read()).userChanges, []);
});

test('mismatched expectedSession is rejected for all page-only tools before storage access', async t => {
  const host = fakeHost(t);
  const expectedSession = taskB.session_id; // Same workdir still requires the correct session.
  for (const [tool, args] of [
    ['board_watch', { sinceSeq: 0, waitMs: 0 }],
    ['board_page_commit', { writes: [edit('set', 'e1', { x: 1 })] }],
    ['board_sync_view', { viewContext: view }],
  ]) {
    assert.deepEqual(await host.call(tool, { ...args, expectedSession, session_context: taskB }),
      { ok: false, errorCode: 'TASK_CONTEXT_CHANGED' });
  }
  assert.deepEqual(host.libraryCalls, []);
  assert.equal((await host.call('board_open', { workdir: taskC.workdir })).boardKey,
    createHash('sha256').update(taskA.workdir).digest('hex').slice(0, 16));
  assert.equal((await host.read()).viewContext, null);
});

test('metadata and claims round-trip and document limits use full UTF-8 JSON size and board count', async t => {
  const host = fakeHost(t);
  const claim = 'claim-abc123xy';
  const data = { v: 1, title: '小样', order: ['e1'] };
  assert.equal((await host.write([
    edit('set', 'meta', data, undefined, 'board'), edit('set', claim, { ids: ['e1'] }, undefined, 'board'),
  ])).ok, true);
  assert.equal((await host.write([edit('update', claim, { w: 10 }, 1, 'board')])).errorCode, 'INVALID_WRITE');
  assert.equal((await host.write([edit('set', claim, {}, 1, 'board')])).ok, true);
  assert.deepEqual((await host.read(taskA, { op: 'list', collection: 'board' })).docs, [
    { collection: 'board', doc_id: 'meta', version: 1, data },
    { collection: 'board', doc_id: claim, version: 2, data: {} },
  ]);
  assert.equal((await host.write([])).errorCode, 'LIMIT_EXCEEDED');
  const writes = Array.from({ length: 801 }, (_, i) => edit('set', `e${i + 1}`, { x: i }));
  assert.equal((await host.write(writes.slice(0, 51))).errorCode, 'LIMIT_EXCEEDED');
  const hugeText = '字'.repeat(67_000);
  assert.equal((await host.write([edit('set', 'e1', { text: hugeText })])).errorCode, 'LIMIT_EXCEEDED');
  for (let offset = 0; offset < 800; offset += 50) {
    assert.equal((await host.write(writes.slice(offset, offset + 50))).ok, true);
  }
  assert.equal((await host.write([writes.at(-1)])).errorCode, 'LIMIT_EXCEEDED');
  assert.equal((await host.call('board_open')).elementCount, 800);
  assert.equal((await host.read(taskA, { op: 'list', collection: 'elements', limit: 1 })).docs.length, 1);
  assert.equal((await host.read()).docs.length, 802);
});

const pageCall = (host, tool, args) => host.call(tool, { expectedSession: taskA.session_id, ...args });
const comment = (host, action, args) => pageCall(host, 'board_page_comment', { action, ...args });
const newComment = (host, args = {}) => comment(host, 'create', {
  at: { x: 15, y: 20 }, text: '原评论', ...args,
});
const agentReply = (host, thread_id, text = '已处理') => host.call('board_comment_reply', { thread_id, text });
const readComment = async (host, id = 'c1') =>
  (await host.read(taskA, { op: 'get', collection: 'comments', doc_id: id })).docs[0]?.data;
const revert = (host, fromSeq, toSeq = fromSeq) => pageCall(host, 'board_page_revert', { fromSeq, toSeq });
const localTask = { ...taskA, workdir_is_local: true, workdir_is_read_only: false };

test('M2 comments create with both anchor types, persist through deletion, and appear in counts and userChanges', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { x: 1, y: 2 })]);
  const pinned = await comment(host, 'create', { on: 'e1', at: { x: 41, y: 2 }, text: '发给 agent' });
  assert.equal(pinned.thread_id, 'c1', JSON.stringify(pinned));
  assert.equal((await newComment(host)).thread_id, 'c2');
  const delta = await host.watch(1, 0);
  assert.deepEqual(delta.changes.map(({ collection, doc_id, actor, op }) => [collection, doc_id, actor, op]),
    [['comments', 'c1', 'user', 'set'], ['comments', 'c2', 'user', 'set']]);
  const { comments, userChanges } = await host.read();
  assert.deepEqual(comments, { open: 2, unreadByAgent: 0 });
  assert.match(host.resultText(), /未解决评论 2 条/);
  assert.deepEqual(userChanges.map(change => change.doc_id), ['c1', 'c2']);
  assert.equal((await host.call('board_open')).openComments, 2);
  await host.commit([edit('delete', 'e1', undefined, 1)]);
  host.boot();
  const thread = await readComment(host);
  assert.deepEqual(thread, {
    on: 'e1', at: { x: 41, y: 2 }, by: 'user', text: '发给 agent', createdAt: thread.createdAt,
    toAgent: false, replies: [], reactions: {}, resolved: false, unread: false,
  });
  assert.ok(thread.createdAt > 0);
  assert.deepEqual((await readComment(host, 'c2')).at, { x: 15, y: 20 });
});

for (const [action, args, setup, check] of [
  ['reply', { text: '再问' }, null, thread => {
    assert.deepEqual(thread.replies[0], { id: 'r1', by: 'user', text: '再问', toAgent: false, createdAt: thread.replies[0].createdAt });
  }],
  ['edit', { text: '改完', expect: '原评论' }, null, thread => {
    assert.equal(thread.text, '改完');
    assert.ok(thread.editedAt >= thread.createdAt);
  }],
  ['react', { emoji: '👍', on: true }, null, thread => assert.deepEqual(thread.reactions, { '👍': ['user'] })],
  ['resolve', {}, null, thread => assert.equal(thread.resolved, true)],
  ['reopen', {}, host => comment(host, 'resolve', { thread_id: 'c1' }), thread => assert.equal(thread.resolved, false)],
  ['delete', {}, null, thread => assert.equal(thread, undefined)],
  ['delete reply', { reply_id: 'r1' }, host => comment(host, 'reply', { thread_id: 'c1', text: '回复' }),
    thread => assert.deepEqual(thread.replies, [])],
  ['sent', { reply_id: 'r1' }, host => comment(host, 'reply', { thread_id: 'c1', text: '补发' }),
    thread => assert.equal(thread.replies[0].toAgent, true)],
  ['seen', {}, host => agentReply(host, 'c1'), thread => assert.equal(thread.unread, false)],
]) {
  test(`M2 page comment action: ${action}`, async t => {
    const host = fakeHost(t);
    const created = await newComment(host);
    if (setup) await setup(host);
    const result = await comment(host, action.split(' ')[0], { thread_id: created.thread_id, ...args });
    assert.equal(result.ok, true, JSON.stringify(result));
    check(await readComment(host));
    if (action === 'delete') {
      assert.equal((await host.watch(1, 0)).changes[0].op, 'delete');
      assert.equal((await newComment(host)).thread_id, 'c2');
    }
  });
}

test('M2 agent and page replies use the latest thread in queue, including on resolved threads', async t => {
  const host = fakeHost(t);
  await newComment(host);
  await comment(host, 'resolve', { thread_id: 'c1' });
  const replies = await Promise.all([
    comment(host, 'reply', { thread_id: 'c1', text: '补充' }),
    agentReply(host, 'c1'),
    comment(host, 'reply', { thread_id: 'c1', text: '收到' }),
  ]);
  assert.ok(replies.every(result => result.ok), JSON.stringify(replies));
  const thread = await readComment(host);
  assert.equal(thread.unread, true);
  assert.equal(thread.resolved, true);
  assert.deepEqual(thread.replies.map(({ id, by, text }) => [id, by, text]),
    [['r1', 'user', '补充'], ['r2', 'agent', '已处理'], ['r3', 'user', '收到']]);
  assert.ok(thread.replies.every((reply, i) => !i || reply.createdAt >= thread.replies[i - 1].createdAt));
  assert.equal((await host.read()).comments.unreadByAgent, 1);
});

test('M2 editing with a stale expect leaves the thread and log untouched', async t => {
  const host = fakeHost(t);
  await newComment(host);
  await comment(host, 'edit', { thread_id: 'c1', expect: '原评论', text: '新版' });
  const changed = await comment(host, 'edit', { thread_id: 'c1', expect: '原评论', text: '过期' });
  assert.equal(changed.errorCode, 'COMMENT_CHANGED');
  assert.equal((await readComment(host)).text, '新版');
  assert.equal((await host.call('board_open')).seq, 2);
});

test('M2 reserves comments for comment actions and restricts agent to appending its own reply', async t => {
  const host = fakeHost(t);
  const raw = [edit('set', 'c1', {}, undefined, 'comments')];
  assert.equal((await host.write(raw)).errorCode, 'INVALID_WRITE');
  assert.equal((await host.commit(raw)).errorCode, 'INVALID_WRITE');
  assert.equal((await agentReply(host, 'c1')).errorCode, 'NOT_FOUND');
  for (const action of ['create', 'resolve', 'delete']) {
    assert.equal((await host.call('board_comment_reply', { thread_id: 'c1', text: '试改', action })).ok, false);
    assert.equal((await host.call('board_page_comment', { thread_id: 'c1', action })).errorCode, 'TASK_CONTEXT_CHANGED');
  }
  await newComment(host);
  await agentReply(host, 'c1');
  for (const action of ['edit', 'delete', 'sent']) {
    assert.equal((await comment(host, action, { thread_id: 'c1', reply_id: 'r1', text: '试改', expect: '已处理' })).ok, false);
  }
  assert.equal((await comment(host, 'react', { thread_id: 'c1', reply_id: 'r1', emoji: '👀', on: true })).ok, true);
  assert.deepEqual((await readComment(host)).replies[0].reactions, { '👀': ['user'] });
  await comment(host, 'react', { thread_id: 'c1', reply_id: 'r1', emoji: '👀', on: false });
  assert.deepEqual((await readComment(host)).replies[0].reactions, {});
});

for (const [limit, exercise] of [
  ['501 threads', async host => {
    for (let i = 0; i < 500; i += 1) assert.equal((await newComment(host)).ok, true);
    await comment(host, 'resolve', { thread_id: 'c1' });
    assert.equal((await newComment(host)).errorCode, 'COMMENT_LIMIT');
    await comment(host, 'delete', { thread_id: 'c1' });
    assert.equal((await newComment(host)).thread_id, 'c501');
  }],
  ['101 replies', async host => {
    assert.equal((await newComment(host)).ok, true);
    for (let i = 0; i < 100; i += 1) assert.equal((await agentReply(host, 'c1')).ok, true);
    assert.equal((await agentReply(host, 'c1')).errorCode, 'REPLY_LIMIT');
    assert.equal((await comment(host, 'reply', { thread_id: 'c1', text: '超额' })).errorCode, 'REPLY_LIMIT');
  }],
  ['2001 user characters and 501 agent characters', async host => {
    assert.equal((await newComment(host, { text: '字'.repeat(2001) })).errorCode, 'INVALID_COMMENT');
    assert.equal((await newComment(host, { text: '😀'.repeat(2000) })).ok, true);
    assert.equal((await agentReply(host, 'c1', '字'.repeat(501))).errorCode, 'INVALID_COMMENT');
  }],
  ['13 reactions', async host => {
    await newComment(host);
    for (const emoji of [...'😀😁😂🤣😃😄😅😆😉😊😋😎']) {
      assert.equal((await comment(host, 'react', { thread_id: 'c1', emoji, on: true })).ok, true);
    }
    assert.equal((await comment(host, 'react', { thread_id: 'c1', emoji: '👍', on: true })).ok, false);
    assert.equal(Object.keys((await readComment(host)).reactions).length, 12);
  }],
]) test(`M2 comment limit: ${limit}`, async t => exercise(fakeHost(t)));

async function revertFixture(host) {
  const before = await host.commit([edit('set', 'e1', { x: 1, text: '原字' }), edit('set', 'e2', { x: 2 })]);
  const first = await host.write([
    edit('set', 'claim-abc123xy', { ids: ['e1'] }, undefined, 'board'),
    edit('update', 'e1', { text: '改字', color: 'pink' }, 1),
    edit('set', 'e3', { x: 3 }),
  ]);
  const end = await host.write([edit('delete', 'e2', undefined, 1),
    edit('set', 'claim-abc123xy', {}, 1, 'board')]);
  return { fromSeq: before.seq + 1, firstSeq: first.seq, toSeq: end.seq };
}

test('M2 revert spans agent writes and restores exact docs in one atomic batch with increasing versions', async t => {
  const host = fakeHost(t);
  const { fromSeq, firstSeq, toSeq } = await revertFixture(host);
  const reversed = await revert(host, fromSeq, toSeq);
  assert.equal(reversed.ok, true, JSON.stringify(reversed));
  assert.deepEqual(reversed.versions, { 'elements/e1': 3, 'elements/e2': 3, 'elements/e3': 2 });
  const { docs } = await host.read(taskA, { op: 'list', collection: 'elements' });
  assert.deepEqual(docs.map(doc => [doc.doc_id, doc.data]), [['e1', { x: 1, text: '原字' }], ['e2', { x: 2 }]]);
  const { changes } = await host.watch(0, 0);
  assert.deepEqual(changes.slice(0, toSeq).map(row => row.batch), [1, 1, fromSeq, fromSeq, fromSeq, firstSeq + 1, firstSeq + 1]);
  assert.ok(changes.slice(toSeq).every(row => row.actor === 'user' && row.batch === toSeq + 1));
  const key = (await host.call('board_open')).boardKey;
  const revertedRows = await host.library({ op: 'db.exec', dbPath: `boards/${key}/board.sqlite`,
    sql: 'SELECT DISTINCT revert_of FROM board_changes WHERE seq > ?', params: [toSeq] });
  assert.deepEqual(revertedRows.rows, [{ revert_of: fromSeq }]);
});

for (const [code, prepare] of [
  ['REVERT_MIXED', async host => {
    const { fromSeq } = await revertFixture(host);
    const end = await host.commit([edit('set', 'e9', { x: 9 })]);
    return [fromSeq, end.seq];
  }],
  ['REVERT_BLOCKED', async host => {
    const { fromSeq, toSeq } = await revertFixture(host);
    await host.commit([edit('update', 'e1', { text: '用户的新字' }, 2)]);
    return [fromSeq, toSeq, 'e1'];
  }],
  ['DEPENDENCY_CONFLICT', async host => {
    const { fromSeq, toSeq } = await revertFixture(host);
    await host.commit([edit('set', 'e9', { type: 'arrow', from: 'e1', to: 'e3' })]);
    return [fromSeq, toSeq, 'e9'];
  }],
  ['ALREADY_REVERTED', async host => {
    const { fromSeq, toSeq } = await revertFixture(host);
    await revert(host, fromSeq, toSeq);
    return [fromSeq, toSeq];
  }],
  ['LIMIT_EXCEEDED', async host => {
    await host.commit([edit('set', 'e1', { x: 1 })]);
    const deleted = await host.write([edit('delete', 'e1', undefined, 1)]);
    for (let offset = 0; offset < 800; offset += 50) {
      await host.commit(Array.from({ length: 50 }, (_, i) => edit('set', `e${offset + i + 2}`, { x: i })));
    }
    return [deleted.seq, deleted.seq];
  }],
]) {
  test(`M2 revert refusal is atomic: ${code}`, async t => {
    const host = fakeHost(t);
    const [fromSeq, toSeq, conflict] = await prepare(host);
    const before = await host.read();
    const result = await revert(host, fromSeq, toSeq);
    assert.equal(result.errorCode, code);
    if (conflict) assert.deepEqual(result.conflicts.map(row => row.doc_id), [conflict]);
    if (code === 'LIMIT_EXCEEDED') assert.deepEqual([result.limitReason, result.current, result.limit], ['BOARD_FULL', 801, 800]);
    assert.deepEqual(await host.read(), before);
  });
}

test('M2 revert can undo more than 50 rows, and a failed host transaction leaves all rows intact', async t => {
  const host = fakeHost(t);
  const writes = Array.from({ length: 120 }, (_, i) => edit('set', `e${i + 1}`, { x: i }));
  for (let offset = 0; offset < writes.length; offset += 50) {
    await host.write(writes.slice(offset, offset + 50));
  }
  host.failNextBatch();
  assert.equal((await revert(host, 1, 120)).errorCode, 'DB_ERROR');
  assert.equal((await host.call('board_open')).elementCount, 120);
  const result = await revert(host, 1, 120);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal((await host.call('board_open')).elementCount, 0);
});

test('Astra r1 #9: off-spec field names are rejected for every known type; untouched legacy fields still round-trip', async t => {
  const host = fakeHost(t);
  const stroke = { type: 'stroke', x: 0, y: 0, points: [0, 0, 10, 10] };
  const typo = await host.write([edit('set', 'e1', { type: 'shape', x: 0, y: 0, w: 10, h: 10 }), edit('set', 'e2', { ...stroke, strokeWidth: 8 })]);
  assert.equal(typo.ok, false);
  assert.equal(typo.errorCode, 'INVALID_WRITE');
  assert.equal((await host.read()).docs.length, 0, '整批零写入');
  for (const bad of [
    { type: 'image', x: 0, y: 0, w: 10, h: 10, src: 'https://example.com/a.png', alt: '图', caption: 'x' },
    { type: 'shape', x: 0, y: 0, w: 10, h: 10, colour: 'blue' },
    { type: 'arrow', from: 'e8', to: 'e9', arrowhead: true },
    { type: 'link', x: 0, y: 0, href: 'https://example.com', url: 'https://example.com' },
    { type: 'blob', x: 0, y: 0 },
  ]) assert.equal((await host.write([edit('set', 'e3', bad)])).errorCode, 'INVALID_WRITE', JSON.stringify(bad));
  assert.equal((await host.write([edit('set', 'e4', { type: 'shape', x: 0, y: 0, w: 10, h: 10, text: 'ok', locked: true })])).ok, true);
  assert.equal((await host.write([edit('update', 'e4', { textAlign: 'left' }, 1)])).ok, true);
  assert.equal((await host.write([edit('update', 'e4', { textalign: 'left' }, 2)])).errorCode, 'INVALID_WRITE');
  // 旧库里已有一个清单外的字段：改别的字段、或原样 set 回去都照常通过，不清掉它
  const key = createHash('sha256').update(taskA.workdir).digest('hex').slice(0, 16);
  const dbPath = `boards/${key}/board.sqlite`;
  await host.library({ op: 'db.exec', dbPath, sql: "UPDATE board_changes SET data = json_set(data, '$.legacyNote', 'old') WHERE doc_id = 'e4' AND seq = (SELECT MAX(seq) FROM board_changes WHERE doc_id = 'e4')" });
  const legacy = (await host.read()).docs.find(doc => doc.doc_id === 'e4');
  assert.equal(legacy.data.legacyNote, 'old');
  assert.equal((await host.write([edit('update', 'e4', { text: '改字' }, legacy.version)])).ok, true);
  const after = (await host.read()).docs.find(doc => doc.doc_id === 'e4');
  assert.equal(after.data.legacyNote, 'old', '改别的字段不清掉旧字段');
  assert.equal((await host.write([edit('set', 'e4', after.data, after.version)])).ok, true, '原样 set 回去也通过');
  assert.equal((await host.write([edit('update', 'e4', { legacyNote: 'new' }, after.version + 1)])).errorCode, 'INVALID_WRITE', '改清单外的旧字段不行');
});

test('Astra r1 #10: link cards accept http, https and cindy://session everywhere; other schemes are rejected', async t => {
  const host = fakeHost(t);
  const link = href => ({ type: 'link', x: 0, y: 0, href, title: 'L' });
  for (const bad of ['javascript:alert(1)', 'file:///etc/hosts', 'data:text/html,x', 'ftp://a.b/c'])
    assert.equal((await host.write([edit('set', 'e9', link(bad))])).errorCode, 'INVALID_WRITE', bad);
  const ok = await host.write([
    edit('set', 'meta', { v: 1, title: '板', order: [] }, undefined, 'board'),
    edit('set', 'e1', link('http://example.com/a')),
    edit('set', 'e2', link('https://example.com/b')),
    edit('set', 'e3', link('cindy://session/abc')),
  ], localTask);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const md = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  for (const href of ['http://example.com/a', 'https://example.com/b', 'cindy://session/abc']) assert.ok(md.includes(href), `md 里缺 ${href}`);
});

test('Opus recheck #9: changing type checks every merged field; non-string type rejected; typeless→typed cannot smuggle fields', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write([edit('set', 'e1', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 10, h: 10, hollow: true })])).ok, true);
  assert.equal((await host.write([edit('update', 'e1', { type: 'text', text: '字' }, 1)])).errorCode, 'INVALID_WRITE', 'shape→text 留着 kind/w/h/hollow');
  assert.equal((await host.write([edit('set', 'e1', { type: 'text', x: 0, y: 0, text: '字' }, 1)])).ok, true, '整块 set 换类型可以');
  for (const type of [123, null, true, ['shape'], { a: 1 }])
    assert.equal((await host.write([edit('set', 'e2', { type, whatever: 1 })])).errorCode, 'INVALID_WRITE', JSON.stringify(type));
  assert.equal((await host.write([edit('set', 'e3', { x: 0, y: 0, strokeWidth: 8 })])).ok, true, '不带 type 的旧写法照收');
  assert.equal((await host.write([edit('update', 'e3', { type: 'stroke', points: [0, 0, 1, 1] }, 1)])).errorCode, 'INVALID_WRITE', '补 type 时清单外的 strokeWidth 要拦');
  assert.equal((await host.write([edit('update', 'e3', { type: 'stroke', points: [0, 0, 1, 1], strokeWidth: null }, 1)])).errorCode, 'INVALID_WRITE');
  assert.equal((await host.write([edit('set', 'e3', { type: 'stroke', x: 0, y: 0, points: [0, 0, 1, 1] }, 1)])).ok, true);
});

test('M2 migrates a v0 database idempotently without changing old data or versions', async t => {
  const host = fakeHost(t);
  const key = createHash('sha256').update(taskA.workdir).digest('hex').slice(0, 16);
  const dbPath = `boards/${key}/board.sqlite`;
  const exec = (sql, params) => host.library({ op: 'db.exec', dbPath, sql, params });
  await host.library({ op: 'db.open', dbPath });
  await exec(`CREATE TABLE board_changes (seq INTEGER PRIMARY KEY, collection TEXT, doc_id TEXT,
    op TEXT, version INTEGER, data TEXT, actor TEXT, committedAt INTEGER)`);
  await exec("INSERT INTO board_changes VALUES (1, 'elements', 'e1', 'set', 7, ?, 'user', 1)", ['{"x":1}']);
  assert.equal((await host.read()).docs[0].version, 7);
  assert.equal((await host.watch(0, 0)).changes[0].batch, null);
  host.boot();
  assert.equal((await host.write([edit('update', 'e1', { x: 2 }, 7)])).ok, true);
  assert.equal(host.libraryCalls.filter(call => call.op === 'db.migrate').length, 1);
  assert.deepEqual((await exec('SELECT batch, revert_of FROM board_changes ORDER BY seq')).rows, [
    { batch: null, revert_of: null }, { batch: 2, revert_of: null },
  ]);
});

const mdFixture = [
  edit('set', 'meta', { v: 1, title: '我的白板', order: [] }, undefined, 'board'),
  edit('set', 'e1', { type: 'container', x: 0, y: 0, w: 600, h: 270, text: '流程' }),
  edit('set', 'e2', { type: 'shape', x: 10, y: 20, w: 160, h: 60, text: '**结论 "A" (B)**\n详情' }),
  edit('set', 'e3', { type: 'text', x: 210, y: 20, wrap: 150, text: '下一步' }),
  edit('set', 'e4', { type: 'arrow', from: 'e2', to: 'e3' }),
  edit('set', 'e5', { type: 'table', x: 0, y: 350, cols: { c2: { at: 2, w: 100 }, c1: { at: 1, w: 100 } },
    rows: { r2: { at: 2, c1: '甲|乙', c2: '1\n2' }, r1: { at: 1, c1: '名称', c2: '值' } } }),
  edit('set', 'e6', { type: 'link', x: 0, y: 450, title: '原始资料', href: 'https://example.com/a' }),
];

test('M2 export writes lint-readable files, removes only stale element JSON, and runs board_lint', async t => {
  const host = fakeHost(t);
  await host.write(mdFixture);
  const result = await host.call('board_export', {}, localTask);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.dir, 'work/whiteboard');
  assert.equal(result.count, 6);
  assert.equal(result.md, 'written');
  assert.equal(result.lint, 'python3 <blueprint 技能目录>/scripts/board_lint.py work/whiteboard/elements');
  const fs = require('node:fs');
  const root = host.workdir;
  const elements = join(root, 'work/whiteboard/elements');
  for (const write of mdFixture.slice(1)) {
    assert.deepEqual(JSON.parse(fs.readFileSync(join(elements, `${write.doc_id}.json`), 'utf8')), { data: write.data });
  }
  fs.writeFileSync(join(elements, 'e999.json'), '{}');
  fs.writeFileSync(join(elements, 'e0.json'), '{}');
  fs.writeFileSync(join(elements, 'notes.json'), '{}');
  fs.mkdirSync(join(elements, 'e888.json'));
  assert.equal((await host.call('board_export', {}, localTask)).ok, true);
  assert.equal(fs.existsSync(join(elements, 'e999.json')), false);
  assert.equal(fs.existsSync(join(elements, 'e0.json')), false);
  assert.equal(fs.existsSync(join(elements, 'notes.json')), true);
  assert.equal(fs.statSync(join(elements, 'e888.json')).isDirectory(), true);
  fs.unlinkSync(join(elements, 'notes.json'));
  fs.rmdirSync(join(elements, 'e888.json'));
  // Self-contained portable check of exported element JSON files (works with empty isolated HOME)
  const exportedFiles = fs.readdirSync(elements).filter(f => f.endsWith('.json')).sort();
  assert.equal(exportedFiles.length, mdFixture.slice(1).length);
  const exportedById = new Map();
  for (const file of exportedFiles) {
    assert.match(file, /^e[1-9]\d*\.json$/, `unexpected exported file: ${file}`);
    const parsed = JSON.parse(fs.readFileSync(join(elements, file), 'utf8'));
    assert.ok(parsed && typeof parsed.data === 'object' && typeof parsed.data.type === 'string', `${file} must have { data: { type } }`);
    exportedById.set(file.replace(/\.json$/, ''), parsed.data);
  }
  for (const [id, data] of exportedById) {
    if (data.type === 'arrow') {
      for (const end of [data.from, data.to]) {
        if (typeof end === 'string') assert.ok(exportedById.has(end), `arrow ${id} references missing ${end}`);
        else assert.ok(Array.isArray(end) && end.length === 2 && end.every(Number.isFinite), `arrow ${id} invalid endpoint`);
      }
    } else if (['shape', 'container', 'table', 'image', 'file'].includes(data.type)) {
      assert.ok(Number.isFinite(data.x) && Number.isFinite(data.y), `${id} missing finite x/y`);
      if (data.w !== undefined) assert.ok(Number.isFinite(data.w) && data.w > 0, `${id} invalid w`);
      if (data.h !== undefined) assert.ok(Number.isFinite(data.h) && data.h > 0, `${id} invalid h`);
    }
  }
  // Optional external lint only when explicitly configured via BOARD_LINT_SCRIPT
  const extLint = process.env.BOARD_LINT_SCRIPT;
  if (extLint) {
    const lint = require('node:child_process').spawnSync('python3', [extLint, elements], { encoding: 'utf8' });
    assert.equal(lint.status, 0, lint.error?.message ?? lint.stdout + lint.stderr);
    t.diagnostic(`external board_lint (${extLint}): ${lint.stdout.trim()}`);
  } else {
    t.diagnostic('portable self-contained export check passed; external board_lint skipped (BOARD_LINT_SCRIPT not set)');
  }
});

test('M2 auto-sync writes the five Markdown sections and round-trips quotes, parentheses and newlines', async t => {
  const host = fakeHost(t);
  await host.commit([mdFixture[2]]);
  assert.equal((await newComment(host, { on: 'e2', text: '留个问题' })).ok, true);
  assert.equal((await agentReply(host, 'c1', '回复')).ok, true);
  const written = await host.write(mdFixture.filter(write => write.doc_id !== 'e2'), localTask);
  assert.equal(written.mdSync, 'written');
  const markdown = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  const d = new Date(written.committedAt);
  const pad = n => String(n).padStart(2, '0');
  const timestamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const key = (await host.call('board_open')).boardKey;
  const expected = [
    `<!-- task-whiteboard:auto-sync board=${key} seq=${written.seq} -->`,
    '<!-- 任务白板自动生成，改这里不会改回白板 -->',
    '# 我的白板', '', `同步到改动编号 ${written.seq}（${timestamp}）；之后在白板上的改动还没同步`, '',
    '## 流程', '', '- [e2] **结论 "A" (B)**：详情', '- [e3] 下一步', '',
    '## 流程图', '', '```mermaid', 'flowchart TD', '  e2["结论 #quot;A#quot; #40;B#41;"]',
    '  e3["下一步"]', '  e2 --> e3', '```', '',
    '## 表格与链接', '', '| 名称 | 值 |', '| --- | --- |', '| 甲\\|乙 | 1<br>2 |', '', '- [e5] 表格', '',
    '- [原始资料](https://example.com/a)', '', '## 未解决的评论', '', '- [c1 · e2] 留个问题', '  - agent：回复', '',
  ].join('\n');
  assert.equal(markdown, expected);
  await host.commit([edit('update', 'e2', { text: '页面刚改' }, 1)]);
  assert.equal(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), markdown);
  assert.equal((await host.write([edit('update', 'e3', { text: '同步一次' }, 1)], localTask)).mdSync, 'written');
  assert.match(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), /页面刚改/);
  const synced = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  const claim = await host.write([{ op: 'set', collection: 'board', doc_id: 'claim-mdskip01', data: { x: 0, y: 0, w: 10, h: 10 } }], localTask);
  assert.equal(claim.ok, true);
  assert.equal(claim.mdSync, 'skipped', '只写认领框不重写项目文件');
  assert.equal(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), synced);
});

test('Astra r1 #5: both docs/board.md and the sidecar handwritten → neither is overwritten, mdSync fails with a reason', async t => {
  const host = fakeHost(t);
  const fs = require('node:fs');
  fs.mkdirSync(join(host.workdir, 'docs'), { recursive: true });
  fs.writeFileSync(join(host.workdir, 'docs/board.md'), '# 手写主文件\n');
  fs.writeFileSync(join(host.workdir, 'docs/board.whiteboard.md'), '# human notes\n');
  const result = await host.write([edit('set', 'e1', { x: 1 })], localTask);
  assert.equal(result.ok, true, '白板照样写成');
  assert.equal(result.mdSync, 'failed');
  assert.equal(result.mdSyncReason, 'HANDWRITTEN');
  assert.equal(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), '# 手写主文件\n');
  assert.equal(readFileSync(join(host.workdir, 'docs/board.whiteboard.md'), 'utf8'), '# human notes\n');
  const exported = await host.call('board_export', { dir: 'work/x' }, localTask);
  assert.equal(readFileSync(join(host.workdir, 'docs/board.whiteboard.md'), 'utf8'), '# human notes\n', '导出也不覆盖');
  assert.equal(exported.md, 'failed');
});

test('M2 Markdown preserves handwritten files and sends the current callId to every filesystem operation', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { x: 1 })]);
  const initial = await host.call('board_export', { dir: 'work/test-export' }, localTask);
  assert.equal(initial.ok, true, JSON.stringify(initial));
  const path = join(host.workdir, 'docs/board.md');
  require('node:fs').writeFileSync(path, '# 手写\n');
  const before = host.fsCalls.length;
  const result = await host.write([edit('update', 'e1', { x: 2 }, 1)], localTask);
  assert.equal(result.mdSync, 'sidecar');
  assert.equal(readFileSync(path, 'utf8'), '# 手写\n');
  assert.match(readFileSync(join(host.workdir, 'docs/board.whiteboard.md'), 'utf8'), /^<!-- task-whiteboard:auto-sync /);
  const exportCalls = host.fsCalls.slice(0, before);
  const writeCalls = host.fsCalls.slice(before);
  assert.ok(exportCalls.length > 0 && writeCalls.length > 0);
  assert.ok(host.fsCalls.every(request => request.root === 'workdir' && request.callId));
  assert.equal(new Set(exportCalls.map(request => request.callId)).size, 1);
  assert.equal(new Set(writeCalls.map(request => request.callId)).size, 1);
  assert.notEqual(writeCalls[0].callId, exportCalls[0].callId);
  assert.equal((await host.call('board_export', { dir: '../secret' }, localTask)).ok, false);
  assert.equal((await host.call('board_export', { dir: 'work/.secret' }, localTask)).ok, false);
});

for (const [name, flags] of [
  ['remote', { workdir_is_local: false }],
  ['read-only', { workdir_is_read_only: true }],
]) {
  test(`M2 ${name} workdirs skip filesystem operations while board writes succeed`, async t => {
    const host = fakeHost(t);
    const context = { ...localTask, ...flags };
    const result = await host.write([edit('set', 'e1', { x: 1 })], context);
    assert.equal(result.ok, true);
    assert.equal(result.mdSync, 'failed');
    assert.ok(result.mdSyncReason);
    assert.equal((await host.call('board_export', {}, context)).ok, false);
    assert.deepEqual(host.fsCalls, []);
  });
}

test('M2 empty Markdown skips writing and file denial cannot undo a durable board write', async t => {
  const host = fakeHost(t);
  const empty = await host.write([edit('set', 'meta', { v: 1, title: '空板', order: [] }, undefined, 'board')], localTask);
  assert.equal(empty.mdSync, 'failed');
  assert.deepEqual(host.fsCalls.map(r => r.op), ['read', 'read']);
  assert.equal(existsSync(join(host.workdir, 'docs/board.md')), false);
  assert.equal(existsSync(join(host.workdir, 'docs/board.whiteboard.md')), false);
  host.failFsWrites();
  const result = await host.write([edit('set', 'e1', { x: 1 })], localTask);
  assert.equal(result.ok, true);
  assert.equal(result.mdSync, 'failed');
  assert.ok(result.mdSyncReason);
  assert.equal((await host.call('board_open')).elementCount, 1);
});

test('M2 large Markdown keeps the first three sections and marks omitted details', async t => {
  const host = fakeHost(t);
  const writes = [...mdFixture, edit('set', 'e7', { type: 'table', x: 0, y: 500, cols: { c1: { at: 1 } },
    rows: { r1: { at: 1, c1: '大'.repeat(50_000) } } }),
    edit('set', 'e8', { type: 'table', x: 0, y: 500, cols: { c1: { at: 1 } },
      rows: { r1: { at: 1, c1: '表'.repeat(50_000) } } })];
  const result = await host.write(writes, localTask);
  assert.equal(result.mdSync, 'written');
  const md = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  assert.match(md, /流程图/);
  assert.match(md, /太大，表格和评论没写进来/);
  assert.doesNotMatch(md, /甲|原始资料|未解决的评论/);
});

test('M2 exports over 100 elements with progress and no more than 16 writes in flight', async t => {
  const host = fakeHost(t);
  for (let offset = 0; offset < 101; offset += 50) {
    await host.write(Array.from({ length: Math.min(50, 101 - offset) },
      (_, i) => edit('set', `e${offset + i + 1}`, { x: i })));
  }
  const result = await host.call('board_export', { dir: 'work/many' }, localTask);
  assert.equal(result.count, 101);
  assert.ok(host.progress.length > 0);
  assert.ok(host.peakFsWrites > 0 && host.peakFsWrites <= 16);
});

const extraView = {
  pin: { thread: 'c3', on: null }, moving: ['e1'], dirty: true, issuesMore: 2,
  issues: [{ kind: 'arrow-cross', ids: ['e1', 'e2'], detail: '箭头穿块' }],
  imageLoad: { ok: 2, fallback: 1, failed: 0 },
  shot: { w: 640, h: 480, blank: false },
};

test('M2 valid viewContext fields round-trip with the existing fields', async t => {
  const host = fakeHost(t);
  assert.equal((await pageCall(host, 'board_sync_view', { viewContext: { ...view, ...extraView } })).ok, true);
  const { reportedAt, ...context } = (await host.read()).viewContext;
  assert.ok(reportedAt > 0);
  assert.deepEqual(context, { ...view, ...extraView });
});

for (const [key, invalid] of [
  ['pin', { thread: 'e1', on: null }], ['moving', Array(21).fill('e1')], ['issuesMore', -1], ['dirty', false],
  ['issues', Array(6).fill({ kind: 'overflow', ids: ['e1'], detail: '超出' })],
  ['imageLoad', { ok: -1, fallback: 0, failed: 0 }],
  ['shot', { w: 100, h: 100, blank: 'no' }],
  ['unknown', 'page'],
]) {
  test(`M2 rejects malformed viewContext ${key}`, async t => {
    const host = fakeHost(t);
    const result = await pageCall(host, 'board_sync_view', { viewContext: { ...view, [key]: invalid } });
    assert.equal(result.errorCode, 'INVALID_VIEW_CONTEXT');
  });
}

test('M2 rejects issue details over 80 characters and nested fields outside the schema', async t => {
  const host = fakeHost(t);
  for (const issue of [
    { kind: 'overflow', ids: ['e1'], detail: '字'.repeat(81) },
    { kind: 'overflow', ids: ['e1'], detail: '字', severity: 5 },
    { kind: 'unknown', ids: [], detail: '' },
    { kind: 'arrow-cross', ids: ['c1'], detail: '字' },
    { kind: 'overflow', ids: Array(6).fill('e1'), detail: '' },
  ]) {
    assert.equal((await pageCall(host, 'board_sync_view', { viewContext: { ...view, issues: [issue] } })).errorCode,
      'INVALID_VIEW_CONTEXT');
  }
});

test('M2 paginates an 800-element board over 16 MiB and watch catches an edit made between pages', async t => {
  const host = fakeHost(t);
  const writes = Array.from({ length: 800 }, (_, i) => edit('set', `e${i + 1}`, { text: 'x'.repeat(25_000) }));
  for (let offset = 0; offset < writes.length; offset += 50) await host.write(writes.slice(offset, offset + 50));
  const first = await host.read(taskA, { op: 'list', collection: 'elements' });
  assert.equal(first.totalDocs, 800, JSON.stringify({ errorCode: first.errorCode, totalDocs: first.totalDocs }));
  assert.equal(first.hasMore, true);
  assert.match(first.nextCursor, /^elements\/e\d+$/);
  const edited = await host.write([edit('update', first.docs[0].doc_id, { text: '分页中更新' }, 1)]);
  const ids = first.docs.map(doc => doc.doc_id);
  let page = first;
  while (page.hasMore) {
    page = await host.read(taskA, { op: 'list', collection: 'elements', cursor: page.nextCursor, maxBytes: 8 * 1024 * 1024 });
    assert.equal(page.ok, true);
    ids.push(...page.docs.map(doc => doc.doc_id));
  }
  assert.equal(page.nextCursor, null);
  assert.deepEqual(ids, writes.map(write => write.doc_id));
  const watched = await host.watch(first.seq, 0);
  assert.equal(watched.seq, edited.seq);
  assert.equal(watched.changes[0].data.text, '分页中更新');
});

test('M2 reads at least one document under a small budget and respects legacy limit and filtered cursors', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e2', { text: 'x'.repeat(100) }), edit('set', 'e10', {}), edit('set', 'e11', {})]);
  const first = await host.read(taskA, { op: 'list', collection: 'elements', maxBytes: 1 });
  assert.equal(first.docs.length, 1);
  assert.equal(first.nextCursor, 'elements/e2');
  const second = await host.read(taskA, { op: 'list', collection: 'elements', limit: 1, cursor: first.nextCursor });
  assert.equal(second.nextCursor, 'elements/e10');
  assert.equal(second.totalDocs, 3);
  assert.equal((await host.read(taskA, { op: 'list', collection: 'elements', cursor: 'comments/c1' })).errorCode, 'INVALID_READ');
});

test('M2 large watch results advance only to the final returned change', async t => {
  const host = fakeHost(t);
  const writes = Array.from({ length: 360 }, (_, i) => edit('set', `e${i + 1}`, { text: 'x'.repeat(55_000) }));
  for (let offset = 0; offset < writes.length; offset += 50) await host.write(writes.slice(offset, offset + 50));
  let seq = 0;
  const ids = [];
  while (seq < writes.length) {
    const watched = await host.watch(seq, 0);
    assert.ok(watched.changes?.length > 0, JSON.stringify(watched));
    assert.ok(Buffer.byteLength(JSON.stringify(watched)) <= 8 * 1024 * 1024);
    assert.equal(watched.changes[0].seq, seq + 1);
    assert.equal(watched.seq, watched.changes.at(-1).seq);
    seq = watched.seq;
    ids.push(...watched.changes.map(row => row.doc_id));
  }
  assert.deepEqual(ids, writes.map(write => write.doc_id));
});

test('M2 write limits provide the attempted count or UTF-8 size and the corresponding limit', async t => {
  const host = fakeHost(t);
  const writes = Array.from({ length: 801 }, (_, i) => edit('set', `e${i + 1}`, { x: i }));
  const batch = await host.write(writes.slice(0, 51));
  assert.deepEqual([batch.errorCode, batch.limitReason, batch.current, batch.limit],
    ['LIMIT_EXCEEDED', 'BATCH_TOO_LARGE', 51, 50]);
  const large = { text: '字'.repeat(67_000) };
  const element = await host.commit([edit('set', 'e1', large)]);
  assert.deepEqual([element.errorCode, element.limitReason, element.current, element.limit],
    ['LIMIT_EXCEEDED', 'ELEMENT_TOO_LARGE', Buffer.byteLength(JSON.stringify(large)), 200_000]);
  for (let offset = 0; offset < 800; offset += 50) await host.commit(writes.slice(offset, offset + 50));
  const full = await host.write(writes.slice(-1));
  assert.deepEqual([full.errorCode, full.limitReason, full.current, full.limit], ['LIMIT_EXCEEDED', 'BOARD_FULL', 801, 800]);
});

test('M2 workdir key is stable across trailing slashes and preserves the root hash', async t => {
  const host = fakeHost(t);
  const original = await host.call('board_open');
  for (const suffix of ['/', '///']) {
    assert.equal((await host.call('board_open', {}, { ...taskB, workdir: taskA.workdir + suffix })).boardKey,
      original.boardKey);
  }
  assert.equal((await host.call('board_open', {}, { ...taskA, workdir: '/' })).boardKey,
    createHash('sha256').update('/').digest('hex').slice(0, 16));
});

test('M2 agent schemas have no union types and all three startup tools fit within 4 KiB each', () => {
  assert.equal(manifest.version, '0.22.0');
  const startup = manifest.tools.filter(tool => tool.exposure === 'startup');
  assert.deepEqual(startup.map(tool => tool.name), ['board_read', 'board_write', 'board_comment_reply']);
  for (const tool of startup) assert.ok(Buffer.byteLength(JSON.stringify(tool.parameters)) <= 4096, tool.name);
  const agentTools = manifest.tools.filter(tool => !manifest.mcpApps.ui.tools[tool.name]
    || manifest.mcpApps.ui.tools[tool.name].visibility.includes('model'));
  const check = schema => {
    assert.ok(!Array.isArray(schema.type));
    for (const nested of Object.values(schema.properties ?? {})) check(nested);
    if (schema.items) check(schema.items);
  };
  for (const tool of agentTools) check(tool.parameters);
});

test('M2 Node can require the same backend used inside the Cindy sandbox', () => {
  assert.equal(typeof require('../main.js').createBoardBackend, 'function');
});

test('M2 r2 contract: toAgent is refused at create and reply, at is required on blocks too, reply returns reply_id', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { x: 1, y: 2 })]);
  assert.equal((await comment(host, 'create', { on: 'e1', text: '无位置' })).errorCode, 'INVALID_COMMENT');
  assert.equal((await comment(host, 'create', { at: { x: 1, y: 1 }, text: '带发送', toAgent: true })).errorCode, 'INVALID_COMMENT');
  const created = await comment(host, 'create', { on: 'e1', at: { x: 9, y: 2 }, text: '钉在块上' });
  assert.equal(created.thread_id, 'c1', JSON.stringify(created));
  assert.equal((await comment(host, 'reply', { thread_id: 'c1', text: '回复', toAgent: true })).errorCode, 'INVALID_COMMENT');
  const reply = await comment(host, 'reply', { thread_id: 'c1', text: '回复' });
  assert.deepEqual([reply.ok, reply.thread_id, reply.reply_id], [true, 'c1', 'r1']);
  const agent = await agentReply(host, 'c1');
  assert.equal(agent.reply_id, 'r2');
  assert.equal((await comment(host, 'sent', { thread_id: 'c1' })).ok, true);
  assert.equal((await readComment(host)).toAgent, true);
});

const MIB = 1024 * 1024;
const m3Fixture = ext => readFileSync(join(__dirname, 'fixtures', '.m3', 'm3-image.' + ext));
const m3Ref = (bytes, ext) => 'asset:' + createHash('sha256').update(bytes).digest('hex') + '.' + ext;
const m3Context = host => ({ ...taskA, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false });
const m3Asset = (host, action, args = {}, context = taskA) =>
  host.call('board_page_asset', { expectedSession: context.session_id, action, ...args }, context);
const m3Box = { x: 10, y: 20, w: 120, h: 80 };
const m3Image = fields => ({ type: 'image', ...m3Box, src: 'https://example.com/p.png', ...fields });

test('M3 A1 deduplicates PNG, streams and aborts, rejects invalid bytes, sizes and references', async t => {
  const host = fakeHost(t);
  const png = m3Fixture('png');
  const data = png.toString('base64');
  const src = m3Ref(png, 'png');
  assert.equal((await m3Asset(host, 'put', { data })).src, src);
  assert.equal((await m3Asset(host, 'put', { data }, taskC)).src, src);
  const { uploadId } = await m3Asset(host, 'begin', { totalBytes: png.length });
  for (const [seq, bytes] of [png.subarray(0, 10), png.subarray(10)].entries()) {
    assert.equal((await m3Asset(host, 'chunk', { uploadId, seq, data: bytes.toString('base64') })).ok, true);
  }
  assert.equal((await m3Asset(host, 'commit', { uploadId })).src, src);
  assert.equal(host.libraryFiles.size, 1);
  const gif = m3Fixture('gif');
  const fresh = await m3Asset(host, 'begin', { totalBytes: gif.length });
  assert.equal((await m3Asset(host, 'chunk', { uploadId: fresh.uploadId, seq: 0, data: gif.toString('base64') })).ok, true);
  assert.equal((await m3Asset(host, 'commit', { uploadId: fresh.uploadId })).src, m3Ref(gif, 'gif'));
  assert.ok(['writeBegin', 'writeChunk', 'writeCommit'].every(op => host.libraryCalls.some(call => call.op === op)));
  const gifComment = Buffer.concat([Buffer.from([0x21, 0xfe, 255]), Buffer.alloc(255, 65), Buffer.from([0])]);
  const largeGif = Buffer.concat([gif.subarray(0, -1), ...Array(8400).fill(gifComment), gif.subarray(-1)]);
  const large = await m3Asset(host, 'begin', { totalBytes: largeGif.length });
  for (let start = 0, seq = 0; start < largeGif.length; start += MIB, seq++) {
    const chunk = largeGif.subarray(start, start + MIB).toString('base64');
    assert.equal((await m3Asset(host, 'chunk', { uploadId: large.uploadId, seq, data: chunk })).ok, true);
  }
  const still = await m3Asset(host, 'commit', { uploadId: large.uploadId });
  assert.equal(still.notice, '超过 2MB 的 GIF 会按静态图放进来');
  const staticBytes = host.libraryFiles.get('assets/' + still.src.slice(6, 38) + '/' + still.src.slice(38));
  assert.ok(staticBytes.length < 2 * MIB);
  assert.equal(staticBytes.at(-1), 0x3b);
  const pending = await m3Asset(host, 'begin', { totalBytes: png.length });
  assert.equal((await m3Asset(host, 'abort', { uploadId: pending.uploadId })).ok, true);
  assert.equal((await m3Asset(host, 'commit', { uploadId: pending.uploadId })).errorCode, 'NOT_FOUND');
  const discardedPath = 'assets/discarded.png';
  const { streamId } = await host.library({ op: 'writeBegin', path: discardedPath, totalBytes: png.length });
  assert.equal((await host.library({ op: 'writeChunk', streamId, seq: 0, content: data, encoding: 'base64' })).errorCode, 'STREAM_INVALID');
  assert.equal((await host.library({ op: 'writeChunk', streamId, seq: 1, content: data, encoding: 'base64' })).accepted, png.length);
  assert.equal((await host.library({ op: 'writeAbort', streamId })).ok, true);
  assert.equal((await host.library({ op: 'stat', path: discardedPath })).errorCode, 'NOT_FOUND');
  for (const bad of ['PNG but actually text', '<svg xmlns="http://www.w3.org/2000/svg"/>']) {
    assert.equal((await m3Asset(host, 'put', { data: Buffer.from(bad).toString('base64') })).errorCode, 'INVALID_IMAGE');
  }
  for (const reply of [
    await m3Asset(host, 'begin', { totalBytes: 10 * MIB + 1 }),
    await m3Asset(host, 'put', { data: Buffer.alloc(MIB + 1).toString('base64') }),
  ]) assert.deepEqual([reply.errorCode, reply.limitReason], ['LIMIT_EXCEEDED', 'ASSET_TOO_LARGE']);
  for (const bad of ['asset:../a.png', 'asset:dir/a.png', src.replace(/png$/, 'svg')]) {
    assert.equal((await m3Asset(host, 'resolve', { refs: [bad] })).errorCode, 'PATH_INVALID');
  }
});

test('M3 A2 resolves Library links, reads data and reports missing files', async t => {
  const host = fakeHost(t);
  const png = m3Fixture('png');
  const src = m3Ref(png, 'png');
  assert.equal((await m3Asset(host, 'resolve', { refs: [src] })).errorCode, 'NOT_FOUND');
  await m3Asset(host, 'put', { data: png.toString('base64') });
  assert.equal((await m3Asset(host, 'resolve', { refs: [src] })).ok, true);
  assert.deepEqual(host.resultEnvelope().result.content.slice(1), [
    { type: 'resource_link', uri: 'library:assets/' + src.slice(6, 38) + '/' + src.slice(38), name: src.slice(6), mimeType: 'image/png' },
  ]);
  assert.equal((await m3Asset(host, 'read_data', { src })).data, png.toString('base64'));
  assert.equal((await m3Asset(host, 'resolve', { refs: Array(65).fill(src) })).errorCode, 'INVALID_READ');
});

test('M3 A3 reads original bytes as top-level images and reports crop metadata', async t => {
  const host = fakeHost(t);
  const png = m3Fixture('png');
  const jpg = m3Fixture('jpg');
  const { src } = await m3Asset(host, 'put', { data: png.toString('base64') });
  const crop = { zoom: 2, x: 0.5, y: 0.5 };
  const write = await host.commit([
    edit('set', 'e1', m3Image({ src, alt: '示例', crop })),
    edit('set', 'e2', m3Image({ src: 'data:image/jpeg;base64,' + jpg.toString('base64') })),
    edit('set', 'e3', { type: 'text', text: '不是图片' }),
    edit('set', 'e4', { type: 'sticker', ...m3Box, glyph: '🎨', art: 'custom', src }),
    edit('set', 'e5', { type: 'file', ...m3Box, path: 'picture.png', title: '图片文件', kind: 'image', thumb: src }),
  ]);
  assert.equal(write.ok, true, JSON.stringify(write));
  const read = (...doc_ids) => host.call('board_read_image', { doc_ids });
  assert.equal((await read('e1')).ok, true);
  assert.equal(host.resultEnvelope().images.length, 1);
  const result = await read('e1', 'e2');
  assert.deepEqual(host.resultEnvelope().images.map(img => Buffer.from(img.data, 'base64')), [png, jpg]);
  assert.equal(host.resultEnvelope().result.images, undefined);
  const { doc_id, width, height, alt, crop: visibleCrop, visibleRatio } = result.items[0];
  assert.deepEqual({ doc_id, width, height, alt, visibleCrop, visibleRatio },
    { doc_id: 'e1', width: 12, height: 8, alt: '示例', visibleCrop: crop, visibleRatio: 0.25 });
  assert.equal((await read('e4', 'e5')).ok, true);
  assert.equal(host.resultEnvelope().images.length, 2);
  assert.equal((await read('e1', 'e2', 'e3')).errorCode, 'INVALID_READ');
  assert.equal((await read('e3')).errorCode, 'INVALID_IMAGE');
  assert.equal((await read('e99')).errorCode, 'NOT_FOUND');
});

test('M3 A4 imports real PNG, JPEG, WebP and GIF using their headers and confines paths', async t => {
  const host = fakeHost(t);
  const context = m3Context(host);
  const call = path => host.call('board_import_image', { path }, context);
  for (const ext of ['png', 'jpg', 'webp', 'gif']) {
    const bytes = m3Fixture(ext);
    const name = ext + '.dat';
    writeFileSync(join(host.workdir, name), bytes);
    const { ok, src, width, height } = await call(name);
    assert.deepEqual({ ok, src, width, height }, { ok: true, src: m3Ref(bytes, ext), width: 12, height: 8 });
  }
  writeFileSync(join(host.workdir, 'renamed.svg'), m3Fixture('png'));
  symlinkSync('png.dat', join(host.workdir, 'link.png'));
  for (const path of ['../png.dat', '.env', '/png.dat', 'nested/./png.dat', 'link.png']) {
    assert.equal((await call(path)).errorCode, 'PATH_INVALID', path);
  }
  // Cindy 0.1.160 的 cindy.fs 只认英文段名；中文/空格路径靠后台进程读（files.test.cjs），没有后台进程时照实返回 PATH_INVALID
  for (const path of ['截图 素材/首屏 v2.png', '截图 素材\\首屏 v2.png']) {
    assert.equal((await call(path)).errorCode, 'PATH_INVALID', path);
  }
  assert.equal((await call('renamed.svg')).errorCode, 'INVALID_IMAGE');
  assert.equal((await call('missing.png')).errorCode, 'NOT_FOUND');
});

test('M3 A5 deposits and copies PNG only in the expected task', async t => {
  const host = fakeHost(t);
  const png = m3Fixture('png');
  const data = png.toString('base64');
  assert.equal((await m3Asset(host, 'deposit_shot', { data })).ok, true);
  assert.equal(host.resultEnvelope().result.content[1].uri,
    'cindy-media://blobs/' + m3Ref(png, 'png').slice(6));
  assert.equal((await m3Asset(host, 'deposit_shot', { data: m3Fixture('gif').toString('base64') })).errorCode, 'INVALID_IMAGE');
  assert.equal((await m3Asset(host, 'deposit_shot', { data, expectedSession: taskC.session_id })).errorCode, 'TASK_CONTEXT_CHANGED');
  assert.equal((await m3Asset(host, 'copy_png', { data })).ok, true);
  assert.deepEqual(host.clipboard, png);
});

test('M3 A6 previews and lists project files and writes a versioned file card with a claim', async t => {
  const host = fakeHost(t);
  const context = m3Context(host);
  const call = (action, path, ctx = context) => host.call('board_page_workdir_file',
    { expectedSession: ctx.session_id, action, path }, ctx);
  const md = '# 文件标题\n\n' + '字'.repeat(1100);
  mkdirSync(join(host.workdir, 'docs'));
  writeFileSync(join(host.workdir, 'docs', 'note.md'), md);
  writeFileSync(join(host.workdir, 'photo.png'), m3Fixture('png'));
  const { title, preview, kind } = await call('preview', 'docs/note.md', { ...context, workdir_is_read_only: true });
  assert.deepEqual({ title, preview, kind }, { title: '文件标题', preview: md.slice(0, 1000), kind: 'markdown' });
  assert.equal((await call('preview', 'photo.png')).thumb, m3Ref(m3Fixture('png'), 'png'));
  assert.deepEqual((await call('list')).entries.map(row => row.path).sort(), ['docs', 'photo.png']);
  assert.equal((await call('preview', '../note.md')).errorCode, 'PATH_INVALID');
  assert.equal((await call('preview', 'docs/missing.md')).errorCode, 'NOT_FOUND');
  assert.equal((await call('list', undefined, taskA)).errorCode, 'WORKDIR_UNAVAILABLE');
  writeFileSync(join(host.workdir, 'docs', 'synced.md'), '<!-- task-whiteboard:auto-sync board=0123456789abcdef seq=3 -->\n<!-- 自动生成 -->\n\n# 同步标题\n正文 <!-- 行内留着 -->\n');
  assert.equal((await call('preview', 'docs/synced.md')).preview, '# 同步标题\n正文 <!-- 行内留着 -->\n', 'md 开头的注释行不进预览');
  const write = await host.call('board_file_card', { path: 'docs/note.md', x: 10, y: 20 }, context);
  assert.equal(write.ok, true, JSON.stringify(write));
  assert.equal(write.mdSync, 'written');
  const { changes } = await host.watch(0, 0, context);
  assert.deepEqual(changes.map(row => row.collection), ['board', 'elements', 'board']);
  assert.match(changes[0].doc_id, /^claim-/);
  assert.deepEqual(changes[0].data, { x: 10, y: 20, w: 320, h: 180 });
  assert.equal(changes[1].doc_id, write.doc_id);
  assert.equal(changes[1].version, 1);
  assert.deepEqual(changes[2].data, {});
  assert.equal(changes[2].doc_id, changes[0].doc_id);
});

test('M3 A7 validates each stroke, image, sticker and file field on the write path', async t => {
  const host = fakeHost(t);
  const png = m3Fixture('png');
  const src = m3Ref(png, 'png');
  const cases = [
    [{ type: 'stroke', x: 0, y: 0, points: [0, 0, 3, 4] }, {
      x: '0', y: null, points: [1, 2, 3], brush: 'roller', width: 41, color: 'yellow', widths: 'x!',
    }],
    [m3Image({}), {
      x: '0', y: null, w: 0, h: -1, src: 'javascript:bad', crop: { zoom: 0.5, x: 0.5, y: 0.5 },
      alt: 'a'.repeat(501), href: 'http://example.com',
    }],
    [{ type: 'sticker', ...m3Box, glyph: '👍' }, {
      x: '0', y: null, w: 0, h: -1, glyph: '👍👍', art: 'custom', src: 'https://example.com/a.png',
      face: false, on: 'c1', onAt: [0],
    }],
    [{ type: 'file', ...m3Box, path: 'docs/note.md', title: 'Note', kind: 'markdown' }, {
      x: '0', y: null, w: 0, h: -1, path: '../note.md', title: 'a'.repeat(121), kind: 'png',
      preview: 'a'.repeat(1001), thumb: 'asset:../a.png',
    }],
  ];
  for (const [base, badFields] of cases) {
    for (const [field, value] of Object.entries(badFields)) {
      const reply = await host.commit([edit('set', 'e1', { ...base, [field]: value })]);
      assert.equal(reply.ok, false, base.type + '.' + field);
      assert.ok(['INVALID_WRITE', 'INVALID_IMAGE', 'PATH_INVALID'].includes(reply.errorCode));
    }
  }
  // 文件卡存的路径允许中文和空格（插件不读它，agent 自己读），. 开头的段和反斜杠照样拒
  const cnCard = { type: 'file', ...m3Box, path: '输出/M2-后台包A 交付说明.md', title: '交付说明', kind: 'markdown' };
  assert.equal((await host.commit([edit('set', 'e7', cnCard)])).ok, true);
  for (const bad of ['输出/.隐藏.md', '输出/../a.md', '输出\\a.md']) {
    assert.equal((await host.commit([edit('set', 'e8', { ...cnCard, path: bad })])).ok, false, bad);
  }
  for (const data of [
    { ...m3Image({}), crop: { zoom: 1, x: -0.1, y: 0 } },
    { ...m3Image({}), crop: { zoom: 1, x: 1, y: 1.1 } },
    { type: 'stroke', x: 0, y: 0, points: Array(8002).fill(0) },
    { type: 'stroke', x: 0, y: 0, points: [0, 0], widths: 'aa' },
  ]) assert.equal((await host.commit([edit('set', 'e1', data)])).ok, false);
  assert.equal((await host.commit([edit('set', 'e1', m3Image({ src }))])).errorCode, 'NOT_FOUND');
  assert.equal((await host.write([edit('set', 'e1', m3Image({}))])).errorCode, 'INVALID_WRITE');
  const loose = { type: 'sticker', ...m3Box, glyph: '👍', face: true, on: 'e99', onAt: [5, 6] };
  assert.equal((await host.commit([edit('set', 'e1', loose)])).ok, true);
  assert.deepEqual((await host.read()).docs[0].data, loose);
  assert.equal((await host.write([edit('update', 'e1', { x: 40 }, 1)])).errorCode, 'INVALID_WRITE');
});

test('M3 A8 counts target and loose votes across pages and renders the Markdown snapshot', async t => {
  const host = fakeHost(t);
  const context = m3Context(host);
  const card = { type: 'file', ...m3Box, path: 'docs/note.md', title: '工作文件', kind: 'markdown' };
  assert.deepEqual((await host.read(context)).votes, { byTarget: {}, loose: 0 }, '没票也返回 votes，好和没读到区分');
  const vote = (glyph, fields = {}) => ({ type: 'sticker', ...m3Box, glyph, face: true, ...fields });
  const anchor = { on: 'e1', onAt: [10, 20] };
  const result = await host.commit([
    edit('set', 'e1', { type: 'shape', ...m3Box, text: '选项' }),
    edit('set', 'e2', vote('👍', anchor)),
    edit('set', 'e3', vote('🔥', anchor)),
    edit('set', 'e4', vote('👍')),
    edit('set', 'e5', { type: 'sticker', ...m3Box, glyph: '🎨' }),
  ], context);
  assert.equal(result.ok, true);
  assert.deepEqual((await host.read(context, { op: 'list', limit: 1 })).votes,
    { byTarget: { e1: { total: 2, glyphs: { '👍': 1, '🔥': 1 } } }, loose: 1 });
  assert.equal((await host.write([
    edit('set', 'e6', m3Image({ alt: '发布截图' })),
    edit('set', 'e7', card),
  ], context)).mdSync, 'written');
  const md = readFileSync(join(host.workdir, 'docs', 'board.md'), 'utf8');
  assert.ok(md.includes('- 图片：发布截图'));
  assert.ok(md.includes('- 文件卡：工作文件（`docs/note.md`）'));
  assert.match(md, /\[e1\] 选项（👍×1、🔥×1）/);
  const duplicated = await host.commit([edit('set', 'e8', vote('👍', anchor))], context);
  assert.equal(duplicated.errorCode, 'INVALID_WRITE');
  assert.equal((await host.write([edit('update', 'e1', { x: 100, y: 50 }, 1)], context)).ok, true);
  assert.equal((await host.write([edit('delete', 'e1', undefined, 2)], context)).ok, true);
  const detached = await host.read(context, { op: 'get', collection: 'elements', doc_id: 'e2' });
  assert.deepEqual(detached.docs[0].data, { ...vote('👍'), x: 100, y: 50 });
  assert.deepEqual(detached.votes, { byTarget: {}, loose: 3 });
});

test('M3 A9 declares app and model tools with deposit only and preserves protocol red lines', () => {
  assert.deepEqual(manifest.cindy?.media, ['deposit']);
  const tools = new Map(manifest.tools.map(tool => [tool.name, tool]));
  for (const name of ['board_page_asset', 'board_page_workdir_file']) {
    assert.deepEqual(manifest.mcpApps.ui.tools[name].visibility, ['app']);
    assert.equal(tools.get(name).parameters.properties.action.type, 'string');
    assert.equal(tools.get(name).parameters.properties.op, undefined);
  }
  for (const name of ['board_read_image', 'board_import_image', 'board_file_card']) {
    assert.equal(tools.get(name).exposure, undefined);
    assert.ok(manifest.mcpApps.ui.tools[name]?.visibility.includes('model') || !manifest.mcpApps.ui.tools[name]);
    assert.doesNotMatch(JSON.stringify(tools.get(name).parameters), /"type":\[/);
  }
  const startup = manifest.tools.filter(tool => tool.exposure === 'startup');
  assert.equal(startup.length, 3);
  assert.ok(startup.every(tool => Buffer.byteLength(JSON.stringify(tool.parameters)) <= 4096));
  const { hostLibraryOps, hostFsOps } = inspectMainJsOps(source);
  assert.ok(hostLibraryOps.length > 0 && hostFsOps.length > 0);
});

test('Opus recheck suggestions: data: image prefix must match the real format; export reports why md failed', async t => {
  const host = fakeHost(t);
  const png = m3Fixture('png').toString('base64');
  const img = src => ({ type: 'image', x: 0, y: 0, w: 10, h: 10, src, alt: '图' });
  assert.equal((await host.write([edit('set', 'e1', img('data:image/png;base64,' + png))])).ok, true);
  assert.equal((await host.write([edit('set', 'e2', img('data:image/gif;base64,' + png))])).errorCode, 'INVALID_IMAGE', 'PNG 字节标成 gif 要拒');
  const fs = require('node:fs');
  fs.mkdirSync(join(host.workdir, 'docs'), { recursive: true });
  fs.writeFileSync(join(host.workdir, 'docs/board.md'), '# 手写\n');
  fs.writeFileSync(join(host.workdir, 'docs/board.whiteboard.md'), '# 也是手写\n');
  const exported = await host.call('board_export', { dir: 'work/x' }, localTask);
  assert.equal(exported.md, 'failed');
  assert.equal(exported.mdReason, 'HANDWRITTEN', '导出也带上 md 没写成的原因');
});

test('Opus recheck suggestion 6: read budget leaves room for the page envelope; userChanges capped with a count of the rest', async t => {
  const host = fakeHost(t);
  // 大表编号 e1–e22 排在最前，用接近单块上限的表把第一页塞满；之后再写 600 个小块凑出用户改动清单
  for (let i = 1; i <= 22; i++) {
    assert.equal((await host.commit([edit('set', 'e' + i, { type: 'table', x: 0, y: i * 10, cols: { c1: { at: 1 } },
      rows: { r1: { at: 1, c1: String.fromCharCode(0x4e00 + i).repeat(66_000) } } })])).ok, true);
  }
  const small = [];
  for (let i = 100; i < 700; i++) small.push(edit('set', 'e' + i, { x: i }));
  for (let i = 0; i < small.length; i += 50) assert.equal((await host.commit(small.slice(i, i + 50))).ok, true);
  const read = await host.read();
  assert.equal(read.userChanges.length, 500);
  assert.equal(read.userChangesMore, 122);
  assert.equal(read.userChanges.at(-1).doc_id, 'e699', '留的是最近的 500 条');
  assert.equal(read.hasMore, true, '大表放不进一页，应该分页');
  const envelope = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: read } }));
  assert.ok(envelope < 4 * 1024 * 1024 - 64 * 1024, `第一页回包 ${envelope} 字节，超过远程批次上限`);
});

// ---- M4（docs/14-M4-spec.md）
const outline = (host, args = {}) => host.read(taskA, { op: 'outline', ...args });
const outlineFixture = [
  edit('set', 'e1', { type: 'container', x: 0, y: 100, w: 900, h: 500, text: '目标树' }),
  edit('set', 'e2', { type: 'container', x: 20, y: 300, w: 400, h: 250, text: '子区' }),
  edit('set', 'e3', { type: 'shape', kind: 'rounded', x: 40, y: 340, w: 120, h: 60, text: '**子块**\n说明', codeRef: 'plugin/main.js:948' }),
  edit('set', 'e4', { type: 'shape', kind: 'rect', x: 500, y: 150, w: 120, h: 60, text: '右上' }),
  edit('set', 'e5', { type: 'shape', kind: 'rect', x: 40, y: 154, w: 120, h: 60, text: '左上' }),
  edit('set', 'e6', { type: 'text', x: 0, y: 0, text: '结论行' }),
  edit('set', 'e7', { type: 'arrow', from: 'e5', to: 'e4', label: '驱动', codeRef: 'plugin/main.js:1029-1040' }),
  edit('set', 'e9', { type: 'stroke', x: 950, y: 0, points: [0, 0, 10, 10], color: 'ink', width: 3 }),
  edit('set', 'e10', { type: 'arrow', from: [0, 0], to: [10, 10] }),
];

test('M4 N50 outline: nested sections, row-band order, edges, votes, comments, omitted counts', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write(outlineFixture)).ok, true);
  assert.equal((await host.commit([edit('set', 'e8', { type: 'sticker', x: 560, y: 140, w: 48, h: 48, glyph: '👍', face: true, on: 'e4', onAt: [500, 150] })])).ok, true);
  assert.equal((await newComment(host, { on: 'e4', text: '改成黄色' })).ok, true);
  assert.equal((await newComment(host, { text: '已经处理了' })).ok, true);
  assert.equal((await comment(host, 'resolve', { thread_id: 'c2', if_version: 1 })).ok, true);
  const result = await outline(host);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.sections.map(s => [s.id, s.parentId, s.title]), [['e1', null, '目标树'], ['e2', 'e1', '子区']]);
  assert.deepEqual(result.sections[0].blocks.map(b => b.id), ['e5', 'e4'], '同一行按 x 排，不因高 4px 先读右边');
  assert.deepEqual(result.sections[1].blocks.map(b => [b.id, b.summary, b.codeRef]), [['e3', '子块 说明', 'plugin/main.js:948']]);
  assert.deepEqual(result.loose.map(b => b.id), ['e6']);
  const e4 = result.sections[0].blocks[1];
  assert.deepEqual([e4.votes, e4.openComments, e4.version], [{ '👍': 1 }, ['c1'], 1]);
  assert.deepEqual(result.edges, [{ id: 'e7', version: 1, from: 'e5', to: 'e4', label: '驱动', codeRef: 'plugin/main.js:1029-1040' }]);
  assert.deepEqual(result.threads.map(c => c.id), ['c1']);
  assert.deepEqual((await outline(host, { includeResolved: true })).threads.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(result.omitted, { strokes: 1, stickers: 1, freeArrows: 1, blocksTruncated: 0, edgesTruncated: 0, threadsTruncated: 0 });
  assert.equal(result.elementCount, 10);
  for (const args of [{ cursor: 'elements/e1' }, { collection: 'elements' }, { limit: 5 }, { doc_id: 'e1' }]) {
    assert.equal((await outline(host, args)).errorCode, 'INVALID_READ', JSON.stringify(args));
  }
});

test('M4 N50 outline: 800 blocks stay within 64 KiB and report what was cut', async t => {
  const host = fakeHost(t);
  const writes = [];
  for (let i = 1; i <= 800; i++) writes.push(edit('set', `e${i}`, { type: 'shape', kind: 'rect', x: (i % 40) * 200, y: Math.floor(i / 40) * 120,
    w: 160, h: 80, text: `第${i}块：${'很长的说明文字'.repeat(10)}` }));
  for (let i = 0; i < writes.length; i += 50) assert.equal((await host.write(writes.slice(i, i + 50))).ok, true);
  const result = await outline(host);
  assert.equal(result.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 65536, `大纲 ${Buffer.byteLength(JSON.stringify(result))} 字节`);
  assert.equal(result.loose.length + result.omitted.blocksTruncated, 800, '列出的加截掉的等于全部块');
  assert.ok(result.loose.length >= 300, `至少列出 300 块，实际 ${result.loose.length}`);
  const bigger = await outline(host, { maxBytes: 262144 });
  assert.ok(bigger.loose.length > result.loose.length);
});

test('M4 N54 codeRef: allowed on shape/text/container/table/arrow, read back, synced to md; bad refs rejected', async t => {
  const host = fakeHost(t);
  const good = [
    edit('set', 'e1', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 100, h: 60, text: '后台读板', codeRef: 'plugin/main.js:948-1012' }),
    edit('set', 'e2', { type: 'text', x: 0, y: 100, text: '说明', codeRef: 'docs/中文 路径.md:10' }),
    edit('set', 'e3', { type: 'container', x: -20, y: -40, w: 400, h: 300, text: '区', codeRef: 'plugin' }),
    edit('set', 'e4', { type: 'table', x: 200, y: 0, cols: { c1: { at: 1 } }, rows: { r1: { at: 1, c1: 'x' } }, codeRef: 'a.py:1' }),
    edit('set', 'e5', { type: 'arrow', from: 'e1', to: 'e2', codeRef: 'plugin/ui/board.html:8618' }),
  ];
  const result = await host.write(good, localTask);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal((await host.read(taskA, { op: 'get', collection: 'elements', doc_id: 'e2' })).docs[0].data.codeRef, 'docs/中文 路径.md:10');
  const md = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  assert.match(md, /后台读板.*`plugin\/main\.js:948-1012`/);
  assert.match(md, /plugin\/ui\/board\.html:8618/);
  for (const bad of ['../a.js:1', '/etc/x:1', 'a.js:0', 'a.js:20-10', 'a\\b.js', '.git/config', 'https://x.com/a.js', '', 'a.js:'.padEnd(300, 'x'), 5]) {
    assert.equal((await host.write([edit('set', 'e9', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 10, h: 10, codeRef: bad })])).errorCode,
      'INVALID_WRITE', `codeRef ${JSON.stringify(bad)} 应该被拒`);
  }
  for (const type of ['sticker', 'stroke', 'link', 'image', 'file']) {
    const base = { sticker: { glyph: '👍' }, stroke: { points: [0, 0, 1, 1] }, link: { href: 'https://a.com', title: 'a' },
      image: { w: 10, h: 10, src: 'https://a.com/a.png', alt: 'a' }, file: { path: 'a.md', title: 'a', kind: 'markdown' } }[type];
    assert.equal((await host.write([edit('set', 'e9', { type, x: 0, y: 0, ...base, codeRef: 'a.js:1' })])).errorCode, 'INVALID_WRITE', type);
  }
});

test('M4 md sync: agent replying to a comment rewrites docs/board.md with the thread', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write(mdFixture, localTask)).mdSync, 'written');
  assert.equal((await newComment(host, { text: '请看看这里' })).ok, true);
  assert.doesNotMatch(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), /请看看这里/, '人新开评论不同步 md');
  const reply = await host.call('board_comment_reply', { thread_id: 'c1', text: '看到了' }, localTask);
  assert.equal(reply.ok, true);
  assert.equal(reply.mdSync, 'written');
  const md = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  assert.match(md, /请看看这里/);
  assert.match(md, /agent：看到了/);
});

test('M4 N51 Mermaid parser: supported subset, warnings, errors with line numbers', () => {
  const { parseMermaid } = require('../main.js').DRAW_FOR_TEST;
  const parsed = parseMermaid([
    'flowchart LR', '  %% 注释', '  A[起草] --> B{审查}', '  B -->|通过| C([上线])', '  B -. 打回 .-> A',
    '  C --- D((归档))', '  E[(数据库)] ==> F[/输入/] & G{{六边形}}', '  H["带(括号) 文字<br>第二行"] <--> A',
    '  subgraph S1 [发布区]', '    C', '    D', '  end', '  S1 --> I[[外部]]', '  style A fill:#f00', '  classDef x fill:#0f0',
    '  J --> K --> L; L -- 回到 --> J',
  ].join('\n'));
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.direction, 'LR');
  const kinds = Object.fromEntries(parsed.nodes.map(n => [n.id, [n.kind, n.text]]));
  assert.deepEqual(kinds, {
    A: ['rect', '起草'], B: ['diamond', '审查'], C: ['pill', '上线'], D: ['ellipse', '归档'], E: ['database', '数据库'],
    F: ['parallelogram', '输入'], G: ['hexagon', '六边形'], H: ['rect', '带(括号) 文字\n第二行'], I: ['rect', '外部'],
    J: ['rect', 'J'], K: ['rect', 'K'], L: ['rect', 'L'],
  });
  const edges = parsed.edges.map(e => `${e.from}${e.head === 'none' ? '---' : e.head === 'both' ? '<->' : '->'}${e.to}${e.dash ? '.' : ''}${e.label ? `|${e.label}` : ''}`);
  assert.deepEqual(edges, ['A->B', 'B->C|通过', 'B->A.|打回', 'C---D', 'E->F', 'E->G', 'H<->A', 'S1->I', 'J->K', 'K->L', 'L->J|回到']);
  assert.deepEqual(parsed.groups, [{ id: 'S1', title: '发布区', parent: null, nodes: ['C', 'D'] }]);
  assert.equal(parsed.warnings.length, 2);
  assert.equal(parseMermaid('graph\nA-->B').direction, 'TD');
  assert.equal(parseMermaid('sequenceDiagram\nA->>B: hi').errorCode, 'MERMAID_UNSUPPORTED');
  const cases = [['flowchart TD\nA --> B\nsubgraph X\nA', 3], ['flowchart TD\nA --> B\nA -> B', 3], ['flowchart TD', 1],
    ['flowchart TD\nA[没收尾 --> B', 2], ['flowchart TD\nsubgraph a\nsubgraph b\nsubgraph c\nX\nend\nend\nend', 4]];
  for (const [code, line] of cases) {
    const bad = parseMermaid(code);
    assert.equal(bad.errorCode, 'MERMAID_SYNTAX_ERROR', code);
    assert.equal(bad.line, line, `${code} 行号`);
    assert.ok(bad.detail);
  }
});

test('M4 N51/N52 layout: sizes fit board_lint, layered flow, groups enclose members, nothing overlaps', () => {
  const { parseMermaid, sizeBlock, layoutDiagram } = require('../main.js').DRAW_FOR_TEST;
  const box = sizeBlock('一段比较长的中文说明文字，需要折行才能放得下', 'rect');
  const inner = box.w - 24;
  const need = Math.ceil(textW('一段比较长的中文说明文字，需要折行才能放得下', 16) / inner) * 16 * 1.5 + 24;
  assert.ok(need <= box.h, `装不下：要 ${need}，高 ${box.h}`);
  assert.ok(box.w >= 152 && box.w <= 292);
  const parsed = parseMermaid('flowchart TD\nA[开始]-->B[步骤一]\nA-->C[步骤二]\nB-->D[合并]\nC-->D\nD-->A\nsubgraph G [中段]\nB\nC\nend');
  const laid = layoutDiagram(parsed);
  const pos = Object.fromEntries(laid.nodes.map(n => [n.id, n]));
  assert.ok(pos.A.y + pos.A.h + 64 <= laid.groups[0].y, '分层：A 在子图上方');
  assert.ok(laid.groups[0].y + laid.groups[0].h + 64 <= pos.D.y, 'D 在子图下方');
  for (const id of ['B', 'C']) {
    const n = pos[id];
    const g = laid.groups[0];
    assert.ok(n.x >= g.x + 28 && n.y >= g.y + 52 && n.x + n.w <= g.x + g.w - 28 && n.y + n.h <= g.y + g.h - 28, `${id} 在子图里`);
  }
  const rects = laid.nodes;
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) {
    const a = rects[i]; const b = rects[j];
    const apart = a.x + a.w + 64 <= b.x || b.x + b.w + 64 <= a.x || a.y + a.h + 64 <= b.y || b.y + b.h + 64 <= a.y;
    assert.ok(apart, `${a.id} 和 ${b.id} 间距不到 64`);
  }
  const lr = layoutDiagram(parseMermaid('flowchart LR\nA-->B-->C'));
  const [a, b, c] = lr.nodes;
  assert.ok(a.x < b.x && b.x < c.x && Math.abs(a.y + a.h / 2 - b.y - b.h / 2) < 1, 'LR 一行排开');
  assert.deepEqual(layoutDiagram(parseMermaid('flowchart LR\nA-->B-->C')), lr, '同样的输入排出同样的结果');
});

function textW(text, px) {
  let w = 0;
  for (const ch of text) w += /[　-鿿＀-￯]/.test(ch) ? px : px * 0.55;
  return w;
}

const draw = (host, args, context = taskA) => host.call('board_draw', args, context);
const boxesOf = docs => docs.filter(d => d.data.type !== 'arrow' && Number.isFinite(d.data.w))
  .map(d => ({ id: d.doc_id, type: d.data.type, x: d.data.x, y: d.data.y, w: d.data.w, h: d.data.h }));
const gap = (a, b) => Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), b.y - (a.y + a.h), a.y - (b.y + b.h));
const tenNodes = ['flowchart TD', 'A[需求进来] --> B{要不要做}', 'B -->|要| C[写规格]', 'B -->|不要| Z([关掉])',
  'C --> D[写测试] --> E[写代码] --> F[跑测试]', 'F -. 没过 .-> E', 'F --> G[审查] --> H[合并]',
  'subgraph 开发 [开发]', 'D', 'E', 'F', 'end', 'subgraph 收尾 [收尾]', 'G', 'H', 'end', 'H --> I[(发布记录)]'].join('\n');

test('M4 N51 board_draw mermaid: one write, ids returned, no overlap with old blocks, lint-clean, revertable', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write([edit('set', 'e1', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 300, h: 200, color: 'white', size: 'body', text: '旧块' }),
    edit('set', 'e2', { type: 'container', x: 400, y: 0, w: 600, h: 400, text: '旧分区' })], localTask)).ok, true);
  const before = (await host.call('board_open')).seq;
  const result = await draw(host, { mermaid: tenNodes, title: '开发流程' }, localTask);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.mdSync, 'written');
  assert.deepEqual(Object.keys(result.ids).sort(), ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'Z']);
  assert.deepEqual(Object.keys(result.containerIds).sort(), ['__title__', '开发', '收尾'].sort());
  assert.equal(result.arrowIds.length, 10);
  const docs = (await host.read()).docs.filter(d => d.collection === 'elements');
  assert.equal(docs.length, 2 + 10 + 3 + 10);
  const byId = new Map(docs.map(d => [d.doc_id, d.data]));
  assert.equal(byId.get(result.ids.B).kind, 'diamond');
  assert.equal(byId.get(result.ids.A).color, 'white');
  const arrow = docs.find(d => d.data.type === 'arrow' && d.data.dash);
  assert.deepEqual([arrow.data.from, arrow.data.to], [result.ids.F, result.ids.E]);
  assert.ok(!('bends' in arrow.data) && !('fromSide' in arrow.data), '路线交给页面');
  const fresh = boxesOf(docs).filter(b => !['e1', 'e2'].includes(b.id));
  for (const old of boxesOf(docs).filter(b => ['e1', 'e2'].includes(b.id))) {
    for (const box of fresh) assert.ok(gap(old, { ...box, y: box.type === 'container' ? box.y - 36 : box.y }) >= 64, `${box.id} 离 ${old.id} 不到 64`);
  }
  const shapes = fresh.filter(b => b.type === 'shape');
  for (let i = 0; i < shapes.length; i++) for (let j = i + 1; j < shapes.length; j++) assert.ok(gap(shapes[i], shapes[j]) >= 64);
  // Portable self-contained check of exported layout files; external board_lint only when BOARD_LINT_SCRIPT is explicitly set
  assert.equal((await host.call('board_export', {}, localTask)).ok, true);
  const dir = join(host.workdir, 'work/whiteboard/elements');
  for (const id of ['e1', 'e2']) require('node:fs').rmSync(join(dir, `${id}.json`));
  const exported = require('node:fs').readdirSync(dir).filter(f => f.endsWith('.json'))
    .map(f => ({ id: f.replace(/\.json$/, ''), data: JSON.parse(require('node:fs').readFileSync(join(dir, f), 'utf8')).data }));
  const expById = new Map(exported.map(item => [item.id, item.data]));
  assert.equal(exported.length, 10 + 3 + 10);
  const expShapes = exported.filter(item => item.data.type === 'shape');
  for (const { id, data } of exported) {
    if (data.type === 'arrow') {
      assert.ok(expById.has(data.from) && expById.has(data.to), `exported arrow ${id} dangling endpoint`);
    } else if (data.type === 'shape' || data.type === 'container') {
      assert.ok(Number.isFinite(data.x) && Number.isFinite(data.y) && data.w > 0 && data.h > 0, `exported ${id} invalid box`);
    }
  }
  for (let i = 0; i < expShapes.length; i++) {
    for (let j = i + 1; j < expShapes.length; j++) {
      const a = expShapes[i].data, b = expShapes[j].data;
      assert.equal(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h, false,
        `exported shapes overlap: ${expShapes[i].id} & ${expShapes[j].id}`);
    }
  }
  const extLint = process.env.BOARD_LINT_SCRIPT;
  if (extLint) {
    const out = require('node:child_process').spawnSync('python3', [extLint, dir], { encoding: 'utf8' });
    assert.match(out.stdout, /FAIL 0/, out.stdout);
    assert.doesNotMatch(out.stdout, /装不下/, out.stdout);
    t.diagnostic(`external board_lint (${extLint}): OK`);
  } else {
    t.diagnostic('portable self-contained layout export check passed; external board_lint skipped (BOARD_LINT_SCRIPT not set)');
  }
  const revert = await host.call('board_page_revert', { expectedSession: taskA.session_id, fromSeq: before + 1, toSeq: result.seq });
  assert.equal(revert.ok, true, JSON.stringify(revert));
  assert.equal((await host.call('board_open')).elementCount, 2);
});

test('M4 N52 board_draw blocks: auto/near/inside/at placement, dryRun, layouts, errors', async t => {
  const host = fakeHost(t);
  const empty = await draw(host, { blocks: [{ key: 'a', text: '第一块' }], dryRun: true });
  assert.equal(empty.ok, true, JSON.stringify(empty));
  assert.deepEqual([empty.planned[0].x, empty.planned[0].y], [0, 0], '空板放在原点');
  assert.equal((await host.call('board_open')).elementCount, 0, 'dryRun 不写');
  assert.equal((await host.write([edit('set', 'e1', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 200, h: 100, color: 'white', text: '参照' }),
    edit('set', 'e2', { type: 'container', x: 0, y: 600, w: 900, h: 500, text: '空分区' }),
    edit('set', 'e3', { type: 'container', x: 1200, y: 0, w: 300, h: 200, text: '小分区' })])).ok, true);
  const blocks = ['验收一', '验收二', '验收三', '验收四'].map((text, i) => ({ key: `s${i + 1}`, text }));
  const arrows = [{ from: 's1', to: 's2' }, { from: 's2', to: 's3' }, { from: 's3', to: 's4' }, { from: 'e1', to: 's1', label: '接着' }];
  const near = await draw(host, { blocks, arrows, place: 'near', target: 'e1', direction: 'LR' });
  assert.equal(near.ok, true, JSON.stringify(near));
  const docs = (await host.read()).docs.filter(d => d.collection === 'elements');
  const all = boxesOf(docs);
  const made = all.filter(b => Object.values(near.ids).includes(b.id));
  for (const box of made) for (const other of all.filter(b => !made.includes(b))) {
    assert.ok(gap(box, { ...other, y: other.type === 'container' ? other.y - 36 : other.y }) >= 64, `${box.id} 压到 ${other.id}`);
  }
  assert.ok(made.every(b => b.x >= 200), 'near 放在参照块右边');
  const ys = made.map(b => b.y + b.h / 2);
  assert.ok(Math.max(...ys) - Math.min(...ys) < 1, 'LR 一行');
  assert.ok(docs.some(d => d.data.type === 'arrow' && d.data.from === 'e1' && d.data.to === near.ids.s1 && d.data.label === '接着'));
  const inside = await draw(host, { blocks: [{ key: 'x', text: '放进去' }, { key: 'y', text: '也放进去' }], layout: 'row', place: 'inside', target: 'e2' });
  assert.equal(inside.ok, true, JSON.stringify(inside));
  const placed = (await host.read()).docs.filter(d => Object.values(inside.ids).includes(d.doc_id)).map(d => d.data);
  for (const b of placed) assert.ok(b.x >= 28 && b.y >= 652 && b.x + b.w <= 872 && b.y + b.h <= 1072, '在分区里');
  const tooBig = await draw(host, { blocks: Array.from({ length: 6 }, (_, i) => ({ key: `k${i}`, text: `块${i}` })), layout: 'row', place: 'inside', target: 'e3' });
  assert.equal(tooBig.errorCode, 'NO_SPACE');
  assert.ok(tooBig.needed.w > tooBig.available.w);
  const at = await draw(host, { blocks: [{ key: 'z', text: '指定位置' }], place: 'at', x: 10, y: 10 });
  assert.equal(at.ok, true);
  assert.match(at.warnings.join(), /e1/, '压到 e1 要提醒');
  const grid = await draw(host, { blocks: Array.from({ length: 5 }, (_, i) => ({ key: `g${i}`, text: `格${i}`, codeRef: `src/g${i}.js:${i + 1}` })), layout: 'grid', dryRun: true });
  assert.equal(new Set(grid.planned.map(p => p.x)).size, 3, '5 块排成 3 列');
  const bad = [
    [{}, 'INVALID_DRAW'], [{ mermaid: 'flowchart TD\nA-->B', blocks }, 'INVALID_DRAW'],
    [{ blocks: [{ key: 'a', text: '1' }, { key: 'a', text: '2' }] }, 'INVALID_DRAW'],
    [{ blocks, arrows: [{ from: 's1', to: 'nope' }] }, 'INVALID_DRAW'],
    [{ blocks, arrows: [{ from: 's1', to: 'e999' }] }, 'NOT_FOUND'],
    [{ blocks, place: 'at' }, 'INVALID_DRAW'], [{ blocks, place: 'near', target: 'e404' }, 'NOT_FOUND'],
    [{ blocks, place: 'inside', target: 'e1' }, 'INVALID_DRAW'],
    [{ blocks: [{ key: 'e5', text: '编号样的名字' }] }, 'INVALID_DRAW'],
    [{ blocks: [{ key: 'a', text: 'x', codeRef: '../x.js' }] }, 'INVALID_DRAW'],
    [{ mermaid: 'pie title x\n"a": 1' }, 'MERMAID_UNSUPPORTED'], [{ mermaid: 'flowchart TD\nA -> B' }, 'MERMAID_SYNTAX_ERROR'],
    [{ blocks: Array.from({ length: 61 }, (_, i) => ({ key: `b${i}`, text: 'x' })) }, 'LIMIT_EXCEEDED'],
  ];
  for (const [args, code] of bad) assert.equal((await draw(host, args)).errorCode, code, JSON.stringify(args).slice(0, 80));
});

test('M4 review r1: outline nextId/topOrder/edge fields; draw slots, heads, subgraph forms, >50 in one transaction, limits', async t => {
  const { parseMermaid } = require('../main.js').DRAW_FOR_TEST;
  for (const [line, id, title] of [['subgraph 两个 词', 'subgraph1', '两个 词'], ['subgraph "带引号"', 'subgraph1', '带引号'], ['subgraph s1["方括号"]', 's1', '方括号']]) {
    const parsed = parseMermaid(`flowchart TB\n${line}\nA-->B\nend`);
    assert.equal(parsed.ok, true, line);
    assert.equal(parsed.direction, 'TD');
    assert.deepEqual([parsed.groups[0].id, parsed.groups[0].title, parsed.groups[0].nodes], [id, title, ['A', 'B']], line);
  }
  const host = fakeHost(t);
  assert.equal((await host.write(outlineFixture)).ok, true);
  const o = await outline(host);
  assert.equal(o.nextId, 'e11');
  assert.deepEqual(o.topOrder, ['e6', 'e1'], '散块和顶层分区一起排');
  assert.deepEqual(o.edges[0], { id: 'e7', version: 1, from: 'e5', to: 'e4', label: '驱动', codeRef: 'plugin/main.js:1029-1040' });
  assert.equal((await host.write([edit('update', 'e7', { dash: true, head: 'both' }, 1)])).ok, true);
  assert.deepEqual((await outline(host)).edges[0].dash, true);
  assert.deepEqual((await outline(host)).edges[0].head, 'both');
  const slot = await draw(host, { blocks: [{ key: 'slot', text: '', w: 600, h: 300 }], dryRun: true });
  assert.equal(slot.ok, true, JSON.stringify(slot));
  assert.deepEqual([slot.planned[0].w, slot.planned[0].h], [600, 300]);
  assert.equal((await draw(host, { blocks: [{ key: 'a', text: '' }], dryRun: true })).errorCode, 'INVALID_DRAW', '没给尺寸时要有字');
  assert.equal((await draw(host, { blocks: [{ key: 'a', text: 'x', size: 'heading' }] })).errorCode, 'INVALID_DRAW');
  const heads = await draw(host, { blocks: [{ key: 'a', text: '甲' }, { key: 'b', text: '乙' }], arrows: [{ from: 'a', to: 'b', head: 'none' }] });
  assert.equal(heads.ok, true, JSON.stringify(heads));
  assert.equal((await host.read(taskA, { op: 'get', collection: 'elements', doc_id: heads.arrowIds[0] })).docs[0].data.head, 'none');
  const sub = await draw(host, { mermaid: 'flowchart LR\nsubgraph S [组]\nA-->B\nend\nS-->C', codeRefs: { S: 'src/s.js:3', A: 'src/a.js' } });
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const container = (await host.read(taskA, { op: 'get', collection: 'elements', doc_id: sub.containerIds.S })).docs[0].data;
  assert.equal(container.codeRef, 'src/s.js:3');
  const arrowToGroup = (await host.read()).docs.find(d => sub.arrowIds.includes(d.doc_id) && d.data.to === sub.ids.C).data;
  assert.equal(arrowToGroup.from, sub.containerIds.S, '连到子图名的箭头连到分区');
  // 一次超过 50 条：60 块 + 59 箭头一个事务写完，能整批撤回
  const before = (await host.call('board_open')).seq;
  const chain = await draw(host, { blocks: Array.from({ length: 60 }, (_, i) => ({ key: `n${i}`, text: `第${i}步` })),
    arrows: Array.from({ length: 59 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })), direction: 'LR' });
  assert.equal(chain.ok, true, JSON.stringify(chain).slice(0, 200));
  assert.equal(chain.seq - before, 60 + 59 + 2, '一个批次：块、箭头、认领框开和收');
  const elementsBefore = (await host.call('board_open')).elementCount;
  assert.equal((await host.call('board_page_revert', { expectedSession: taskA.session_id, fromSeq: before + 1, toSeq: chain.seq })).ok, true);
  assert.equal((await host.call('board_open')).elementCount, elementsBefore - 119);
  const many = ['flowchart TD', ...Array.from({ length: 80 }, (_, i) => `N${i} --> N${i + 1}`)].join('\n');
  assert.equal((await draw(host, { mermaid: many })).limitReason, 'BATCH_TOO_LARGE');
});

test('M4 review r1: outline stays within budget even with 500 user changes and many votes', async t => {
  const host = fakeHost(t);
  const writes = [];
  for (let i = 1; i <= 300; i++) writes.push(edit('set', `e${i}`, { type: 'shape', kind: 'rect', x: (i % 20) * 200, y: Math.floor(i / 20) * 120, w: 160, h: 80, text: `块${i}` }));
  for (let i = 0; i < writes.length; i += 50) assert.equal((await host.write(writes.slice(i, i + 50))).ok, true);
  const votes = [];
  for (let i = 1; i <= 300; i++) votes.push(edit('set', `e${300 + i}`, { type: 'sticker', x: 0, y: 0, w: 48, h: 48, glyph: '👍', face: true, on: `e${i}`, onAt: [(i % 20) * 200, Math.floor(i / 20) * 120] }));
  for (let i = 0; i < votes.length; i += 50) assert.equal((await host.commit(votes.slice(i, i + 50))).ok, true);
  for (let round = 0; round < 4; round++) {
    const moves = writes.slice(0, 50).map((w, i) => edit('update', w.doc_id, { text: `改${round}-${i}` }, round + 1));
    assert.equal((await host.commit(moves)).ok, true);
  }
  for (const maxBytes of [16384, 65536]) {
    const result = await outline(host, { maxBytes });
    assert.equal(result.ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= maxBytes, `maxBytes ${maxBytes}：实际 ${Buffer.byteLength(JSON.stringify(result))}`);
  }
});

test('M4 real-board finding: outline truncation follows reading order (top loose blocks kept before later sections)', async t => {
  const host = fakeHost(t);
  const writes = [edit('set', 'e1', { type: 'text', x: 0, y: -400, size: 'large', text: '结论：这一行在板顶，截断时必须留着' })];
  for (let s = 0; s < 4; s++) {
    writes.push(edit('set', `e${2 + s * 40}`, { type: 'container', x: s * 900, y: 0, w: 860, h: 4000, text: `分区${s}` }));
    for (let i = 1; i < 40; i++) writes.push(edit('set', `e${2 + s * 40 + i}`, { type: 'shape', kind: 'rect', x: s * 900 + 20, y: 60 + i * 90,
      w: 800, h: 60, text: `分区${s}的第${i}块：${'说明'.repeat(30)}` }));
  }
  for (let i = 0; i < writes.length; i += 50) assert.equal((await host.write(writes.slice(i, i + 50))).ok, true);
  const result = await outline(host, { maxBytes: 8192 });
  assert.ok(result.omitted.blocksTruncated > 0, '要真的截断');
  assert.deepEqual(result.loose.map(b => b.id), ['e1'], '板顶的结论行不能被截掉');
  assert.equal(result.topOrder[0], 'e1');
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 8192);
});

// ---- Opus M4 审查 r1 返修（work/opus-m4-review.log）
const pageBox = data => {
  if (data.type === 'table') {
    const w = Math.max(120, Object.values(data.cols).reduce((sum, c) => sum + (c.w || 120), 0));
    return { x: data.x, y: data.y, w, h: Object.keys(data.rows).length * 36 + 2 };
  }
  if (data.type === 'link') return { x: data.x, y: data.y, w: 320, h: 56 };
  if (data.type === 'stroke') return { x: data.x, y: data.y, w: 300, h: 80 };
  if (data.type === 'text') return { x: data.x, y: data.y, w: 300, h: 30 };
  return { x: data.x, y: data.y - (data.type === 'container' ? 36 : 0), w: data.w, h: data.h + (data.type === 'container' ? 36 : 0) };
};

test('Opus M4 #2 #3 #4: near avoids every kind of blocker sitting on its first choice (wide table, link, file, image, text, stroke, section title band)', async t => {
  const blockers = {
    shape: { type: 'shape', kind: 'rect', x: 264, y: 0, w: 200, h: 100, color: 'white', text: '挡' },
    text: { type: 'text', x: 264, y: 10, text: '挡路的一行字挡路的一行字' },
    table: { type: 'table', x: 264, y: 0, cols: { c1: { at: 1, w: 400 }, c2: { at: 2, w: 400 }, c3: { at: 3, w: 400 }, c4: { at: 4, w: 400 } },
      rows: { r1: { at: 1, c1: 'a' }, r2: { at: 2, c1: 'b' } } },
    link: { type: 'link', x: 264, y: 0, href: 'https://example.com', title: '链接' },
    file: { type: 'file', x: 264, y: 0, w: 320, h: 180, path: 'docs/a.md', title: 'a', kind: 'markdown' },
    image: { type: 'image', x: 264, y: 0, w: 200, h: 150, src: 'https://example.com/a.png', alt: '图' },
    stroke: { type: 'stroke', x: 264, y: 0, points: [0, 0, 300, 80], color: 'ink', width: 3 },
    container: { type: 'container', x: 264, y: 150, w: 600, h: 400, text: '下面的分区（标题带挡路）' },
  };
  for (const [kind, data] of Object.entries(blockers)) {
    const host = fakeHost(t);
    assert.equal((await host.write([edit('set', 'e1', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 200, h: 100, color: 'white', text: '参照' })])).ok, true);
    const put = kind === 'image' || kind === 'stroke' || kind === 'container' ? await host.commit([edit('set', 'e2', data)]) : await host.write([edit('set', 'e2', data)]);
    assert.equal(put.ok, true, `${kind}: ${JSON.stringify(put)}`);
    const plan = await draw(host, { blocks: [{ key: 'a', text: '新块' }], place: 'near', target: 'e1', dryRun: true });
    assert.equal(plan.ok, true);
    const b = pageBox(data);
    assert.ok(gap(plan.planned[0], b) >= 64, `${kind}：新块 ${JSON.stringify(plan.planned[0])} 压到/贴着 ${JSON.stringify(b)}`);
  }
});

test('Opus M4 #2: inside a nested section works; near a block inside a section stays in that section', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write([
    edit('set', 'e1', { type: 'container', x: 0, y: 0, w: 2000, h: 1500, text: '外层' }),
    edit('set', 'e2', { type: 'container', x: 100, y: 100, w: 900, h: 700, text: '内层' }),
    edit('set', 'e3', { type: 'shape', kind: 'rect', x: 128, y: 152, w: 300, h: 100, color: 'white', text: '已有' }),
    edit('set', 'e4', { type: 'shape', kind: 'rect', x: 1200, y: 300, w: 200, h: 100, color: 'white', text: '外层里的参照' }),
  ])).ok, true);
  const inner = await draw(host, { blocks: [{ key: 'a', text: '放内层' }], place: 'inside', target: 'e2', dryRun: true });
  assert.equal(inner.ok, true, JSON.stringify(inner));
  const p = inner.planned[0];
  assert.ok(p.x >= 128 && p.y >= 152 && p.x + p.w <= 972 && p.y + p.h <= 772, `在内层里：${JSON.stringify(p)}`);
  assert.ok(gap(p, { x: 128, y: 152, w: 300, h: 100 }) >= 64, '避开内层已有的块');
  const near = await draw(host, { blocks: [{ key: 'b', text: '旁边' }], place: 'near', target: 'e4', dryRun: true });
  const q = near.planned[0];
  assert.ok(q.x >= 28 && q.y >= 52 && q.x + q.w <= 1972 && q.y + q.h <= 1472, `参照块在外层分区里，新块也放在外层里：${JSON.stringify(q)}`);
  assert.ok(gap(q, { x: 1200, y: 300, w: 200, h: 100 }) >= 64 && gap(q, { x: 100, y: 64, w: 900, h: 736 }) >= 64);
});

test('Opus M4 #1 + suggestions 1-3, 6: bad Mermaid never reaches the board; lenient first line and fences', async t => {
  const { parseMermaid } = require('../main.js').DRAW_FOR_TEST;
  for (const [code, line, words] of [
    ['flowchart TD\nA-->B\nsubgraph S\nend', 3, 'S'],
    ['flowchart TD\nsubgraph S1 [一]\nA-->B\nend\nsubgraph S2 [二]\nA\nend', 5, 'S2'],
    ['flowchart TD\nA[\\梯形\\] --> B', 2, '梯形'],
    ['flowchart TD\nA & --> B', 2, '&'],
  ]) {
    const r = parseMermaid(code);
    assert.equal(r.errorCode, 'MERMAID_SYNTAX_ERROR', code);
    assert.equal(r.line, line, code);
    assert.ok(r.detail.includes(words), `${code}：${r.detail}`);
  }
  for (const code of ['graph TD; A-->B; B-->C', '```mermaid\nflowchart LR\nA-->B-->C\n```', '---\ntitle: 流程\n---\nflowchart TD\nA-->B\nB-->C']) {
    const r = parseMermaid(code);
    assert.equal(r.ok, true, `${code}：${r.detail}`);
    assert.equal(r.edges.length, 2, code);
  }
  const host = fakeHost(t);
  const bad = await draw(host, { mermaid: 'flowchart TD\nA-->B', codeRefs: { A: '../x.js' } });
  assert.deepEqual([bad.errorCode, /A/.test(bad.detail)], ['INVALID_DRAW', true]);
  const badKey = await draw(host, { blocks: [{ key: '甲块', text: 'x', codeRef: '/abs.js' }] });
  assert.deepEqual([badKey.errorCode, /甲块/.test(badKey.detail)], ['INVALID_DRAW', true]);
  assert.equal((await host.call('board_open')).elementCount, 0);
});

test('Opus M4 #4: docs/board.md sections hold exactly the blocks the outline puts in them', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write(outlineFixture, localTask)).ok, true);
  const md = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  const inMd = {};
  let current = null;
  for (const line of md.split('\n')) {
    const heading = /^## (.+)$/.exec(line);
    if (heading) current = heading[1];
    const block = /^- \[(e\d+)\]/.exec(line);
    if (block && current) (inMd[current] ??= []).push(block[1]);
  }
  const o = await outline(host);
  for (const section of o.sections) assert.deepEqual((inMd[section.title] ?? []).sort(), section.blocks.map(b => b.id).sort(), section.title);
  assert.deepEqual((inMd['其他'] ?? []).sort(), o.loose.map(b => b.id).sort());
});

test('Opus M4 #4 + suggestions 4, 5, 10: outline budget with big tables, strokes, many threads; tiny maxBytes clamps to 4096', async t => {
  const host = fakeHost(t);
  const writes = [];
  for (let i = 1; i <= 650; i++) writes.push(edit('set', `e${i}`, { type: 'shape', kind: 'rect', x: (i % 30) * 200, y: Math.floor(i / 30) * 120, w: 160, h: 80, text: `块${i}：${'说明'.repeat(20)}` }));
  for (let i = 651; i <= 700; i++) writes.push(edit('set', `e${i}`, { type: 'table', x: 8000, y: i * 300, cols: { c1: { at: 1 }, c2: { at: 2 }, c3: { at: 3 } },
    rows: Object.fromEntries(Array.from({ length: 6 }, (_, r) => [`r${r + 1}`, { at: r + 1, c1: '表'.repeat(200), c2: 'x'.repeat(300), c3: String(r) }])) }));
  for (let i = 701; i <= 750; i++) writes.push(edit('set', `e${i}`, { type: 'stroke', x: 0, y: -i, points: Array.from({ length: 400 }, (_, k) => k), color: 'ink', width: 3 }));
  for (let i = 0; i < writes.length; i += 50) assert.equal((await host.write(writes.slice(i, i + 50))).ok, true);
  for (let i = 0; i < 200; i++) assert.equal((await newComment(host, { text: `评论${i}：${'很长'.repeat(40)}` })).ok, true);
  const r = await outline(host);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 65536);
  assert.equal(r.omitted.strokes, 50);
  const blocks = r.loose.length;
  assert.ok(blocks >= r.threads.length, `块（${blocks}）不能被评论（${r.threads.length}）挤得一样少`);
  assert.ok(blocks >= 100, `至少列 100 块，实际 ${blocks}`);
  const tiny = await outline(host, { maxBytes: 1000 });
  assert.equal(tiny.ok, true, '小于 4096 按 4096 算');
  assert.ok(Buffer.byteLength(JSON.stringify(tiny)) <= 4096);
});

test('Opus M4 #3: near a wide table uses its real width (sum of column widths), not 140 per column', async t => {
  const host = fakeHost(t);
  const table = { type: 'table', x: 0, y: 0, cols: { c1: { at: 1, w: 400 }, c2: { at: 2, w: 400 }, c3: { at: 3, w: 400 }, c4: { at: 4, w: 400 } },
    rows: Object.fromEntries(Array.from({ length: 6 }, (_, r) => [`r${r + 1}`, { at: r + 1, c1: '很长的一格文字'.repeat(12) }])) };
  assert.equal((await host.write([edit('set', 'e1', table)])).ok, true);
  const plan = await draw(host, { blocks: [{ key: 'a', text: '表旁边' }], place: 'near', target: 'e1', dryRun: true });
  assert.ok(gap(plan.planned[0], { x: 0, y: 0, w: 1600, h: 6 * 36 + 2 }) >= 64, `新块 ${JSON.stringify(plan.planned[0])} 压到宽 1600 的表格`);
  const box = (await outline(host)).loose[0].box;
  assert.equal(box.w, 1600, '大纲里表格宽度按列宽求和');
  assert.ok(box.h > 6 * 36, '长文字会折行，行高要估进去');
});

// ---- Opus M4 第 2 轮复核返修（work/opus-m4-review.log「第 2 轮复核」）
const areaOf = c => ({ x0: c.x + 28, y0: c.y + 52, x1: c.x + c.w - 28, y1: c.y + c.h - 28 });
const insideArea = (p, a) => p.x >= a.x0 && p.y >= a.y0 && p.x + p.w <= a.x1 && p.y + p.h <= a.y1;

test('Opus M4 r2 #1: near a block inside a section avoids every kind of blocker on its first choice and stays in the section', async t => {
  const section = { type: 'container', x: 0, y: 0, w: 3000, h: 2000, text: '大分区' };
  const at = { x: 464, y: 200 };
  const blockers = {
    shape: { type: 'shape', kind: 'rect', ...at, w: 200, h: 100, color: 'white', text: '挡' },
    text: { type: 'text', ...at, text: '挡路的一行字挡路的一行字' },
    table: { type: 'table', ...at, cols: { c1: { at: 1, w: 400 }, c2: { at: 2, w: 400 } }, rows: { r1: { at: 1, c1: 'a' }, r2: { at: 2, c1: 'b' } } },
    link: { type: 'link', ...at, href: 'https://example.com', title: '链接' },
    file: { type: 'file', ...at, w: 320, h: 180, path: 'docs/a.md', title: 'a', kind: 'markdown' },
    image: { type: 'image', ...at, w: 200, h: 150, src: 'https://example.com/a.png', alt: '图' },
    stroke: { type: 'stroke', ...at, points: [0, 0, 300, 80], color: 'ink', width: 3 },
    container: { type: 'container', x: 464, y: 236, w: 600, h: 400, text: '子分区（标题带挡路）' },
  };
  for (const [kind, data] of Object.entries(blockers)) {
    const host = fakeHost(t);
    assert.equal((await host.write([edit('set', 'e1', section), edit('set', 'e3', { type: 'shape', kind: 'rect', x: 200, y: 200, w: 200, h: 100, color: 'white', text: '参照' })])).ok, true);
    const put = ['image', 'stroke', 'container'].includes(kind) ? await host.commit([edit('set', 'e2', data)]) : await host.write([edit('set', 'e2', data)]);
    assert.equal(put.ok, true, `${kind}: ${JSON.stringify(put)}`);
    const plan = await draw(host, { blocks: [{ key: 'a', text: '新块' }], place: 'near', target: 'e3', dryRun: true });
    const p = plan.planned[0];
    assert.ok(gap(p, pageBox(data)) >= 64, `${kind}：新块 ${JSON.stringify(p)} 压到/贴着挡路的东西`);
    assert.ok(insideArea(p, areaOf(section)), `${kind}：新块要留在参照块所在的分区里 ${JSON.stringify(p)}`);
  }
});

test('Opus M4 r2 suggestion 1: near in a crowded grid section stays close to the reference, not in a far corner', async t => {
  const host = fakeHost(t);
  const writes = [edit('set', 'e1', { type: 'container', x: 0, y: 0, w: 1600, h: 1400, text: '网格' })];
  let id = 2;
  for (let r = 0; r < 3; r++) for (let c = 0; c < 4; c++) {
    writes.push(edit('set', `e${id++}`, { type: 'shape', kind: 'rect', x: 40 + c * 340, y: 80 + r * 220, w: 240, h: 120, color: 'white', text: `格${r}${c}` }));
  }
  assert.equal((await host.write(writes)).ok, true);
  // e7 是第 2 行第 2 列（x 380，y 300），四个首选位都被邻居挡住
  const plan = await draw(host, { blocks: [{ key: 'a', text: '补一块' }], place: 'near', target: 'e7', dryRun: true });
  const p = plan.planned[0];
  const dist = Math.hypot(p.x + p.w / 2 - 500, p.y + p.h / 2 - 360);
  assert.ok(insideArea(p, areaOf({ x: 0, y: 0, w: 1600, h: 1400 })), JSON.stringify(p));
  assert.ok(dist <= 560, `新块离参照块 ${Math.round(dist)}，太远：${JSON.stringify(p)}`);
  for (const w of writes.slice(1)) assert.ok(gap(p, w.data) >= 64, `不压格子 ${w.doc_id}`);
});

test('Opus M4 r2 #1 + suggestion 5: near inside a nested section ignores the outer section chain; link boxes are 320×56', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write([
    edit('set', 'e1', { type: 'container', x: 0, y: 0, w: 2000, h: 1500, text: '外层' }),
    edit('set', 'e2', { type: 'container', x: 100, y: 100, w: 900, h: 700, text: '内层' }),
    edit('set', 'e3', { type: 'shape', kind: 'rect', x: 150, y: 170, w: 200, h: 100, color: 'white', text: '内层参照' }),
    edit('set', 'e4', { type: 'link', x: 0, y: 3000, href: 'https://example.com', title: '链接' }),
  ])).ok, true);
  const nested = (await draw(host, { blocks: [{ key: 'a', text: '旁边' }], place: 'near', target: 'e3', dryRun: true })).planned[0];
  assert.deepEqual([nested.x, nested.y], [414, 170], `内层里参照块右侧：${JSON.stringify(nested)}`);
  const byLink = (await draw(host, { blocks: [{ key: 'b', text: '链接旁' }], place: 'near', target: 'e4', dryRun: true })).planned[0];
  assert.deepEqual([byLink.x, byLink.y], [384, 3000], '链接卡宽 320，右侧首选位在 320 + 64');
});

test('Opus M4 r2 #1 ② + suggestions 2-4: table rows wrap like the page; text defaults to 16px; shapes without w/h count as 120×60', async t => {
  const host = fakeHost(t);
  const table = { type: 'table', x: 0, y: 0, cols: { c1: { at: 1, w: 400 }, c2: { at: 2, w: 400 } },
    rows: Object.fromEntries(Array.from({ length: 6 }, (_, r) => [`r${r + 1}`, { at: r + 1, c1: '很长的一格文字'.repeat(12) }])) };
  assert.equal((await host.write([
    edit('set', 'e1', table),
    edit('set', 'e2', { type: 'text', x: 0, y: 2000, text: '十个字十个字十个字十' }),
    edit('set', 'e3', { type: 'shape', kind: 'rect', x: 0, y: 3000, text: '没写宽高' }),
  ])).ok, true);
  const boxes = Object.fromEntries((await outline(host)).loose.map(b => [b.id, b.box]));
  // 每格 84 个全角字 ×16px = 1344，列内宽 400 - 21 → 4 行；每行 4×16×1.4 + 15 ≈ 105
  assert.ok(boxes.e1.h >= 6 * 100 && boxes.e1.h <= 6 * 110 + 2, `表高 ${boxes.e1.h} 要按折行估`);
  assert.equal(boxes.e2.w, 160, '文字不写 size 按 16px');
  assert.deepEqual(boxes.e3 && [boxes.e3.w, boxes.e3.h], [120, 60], '没写宽高的方块按页面的 120×60');
  const plan = await draw(host, { blocks: [{ key: 'a', text: '旁边' }], place: 'near', target: 'e3', dryRun: true });
  assert.equal(plan.planned[0].x, 184, '参照块按 120 宽算，右侧首选位 120 + 64');
});

// ---- M5 第一批（docs/15-M5-comments.md）：评论可靠发送、大纲待办与优先级、多会话视角与认领保护 ----
test('M5 #1: sent enforces expect, legacy omit-expect rejects edited messages, edit clears only changed message toAgent', async t => {
  const host = fakeHost(t);
  await newComment(host, { text: '主贴原文' });
  const r1 = await comment(host, 'reply', { thread_id: 'c1', text: '回复1原文' });
  const r2 = await comment(host, 'reply', { thread_id: 'c1', text: '回复2原文' });
  // 带正确 expect 标记主贴与两条回复已发
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', expect: '主贴原文' })).ok, true);
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', reply_id: r1.reply_id, expect: '回复1原文' })).ok, true);
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', reply_id: r2.reply_id, expect: '回复2原文' })).ok, true);
  // 非字符串 expect 拒收
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', expect: 123 })).errorCode, 'INVALID_COMMENT');
  // 编辑保存相同正文不清除 toAgent
  assert.equal((await comment(host, 'edit', { thread_id: 'c1', expect: '主贴原文', text: '主贴原文' })).ok, true);
  assert.equal((await readComment(host)).toAgent, true);
  // 改主贴正文：只清主贴 toAgent，回复不动
  assert.equal((await comment(host, 'edit', { thread_id: 'c1', expect: '主贴原文', text: '主贴新版' })).ok, true);
  let thread = await readComment(host);
  assert.equal(thread.toAgent, false);
  assert.equal(thread.replies[0].toAgent, true);
  assert.equal(thread.replies[1].toAgent, true);
  // 缺少 expect 的旧客户端不能标记已编辑的主贴，也不推进 seq
  const seqBeforeStale = (await host.call('board_open')).seq;
  assert.equal((await comment(host, 'sent', { thread_id: 'c1' })).errorCode, 'COMMENT_CHANGED');
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', expect: '主贴原文' })).errorCode, 'COMMENT_CHANGED');
  assert.equal((await host.call('board_open')).seq, seqBeforeStale);
  assert.equal((await readComment(host)).toAgent, false);
  // 带新版 expect 可重新标记已发
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', expect: '主贴新版' })).ok, true);
  assert.equal((await readComment(host)).toAgent, true);
  // 改回复1正文：只清回复1，主贴和回复2不动
  assert.equal((await comment(host, 'edit', { thread_id: 'c1', reply_id: r1.reply_id, expect: '回复1原文', text: '回复1新版' })).ok, true);
  thread = await readComment(host);
  assert.equal(thread.toAgent, true);
  assert.equal(thread.replies[0].toAgent, false);
  assert.equal(thread.replies[1].toAgent, true);
  // 缺少 expect 或带旧 expect 标记已编辑回复均返回 COMMENT_CHANGED 且不写入
  const seqBeforeReplyStale = (await host.call('board_open')).seq;
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', reply_id: r1.reply_id })).errorCode, 'COMMENT_CHANGED');
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', reply_id: r1.reply_id, expect: '回复1原文' })).errorCode, 'COMMENT_CHANGED');
  assert.equal((await host.call('board_open')).seq, seqBeforeReplyStale);
  assert.equal((await readComment(host)).replies[0].toAgent, false);
  // 带新版 expect 可重新标已发
  assert.equal((await comment(host, 'sent', { thread_id: 'c1', reply_id: r1.reply_id, expect: '回复1新版' })).ok, true);
  assert.equal((await readComment(host)).replies[0].toAgent, true);
});

test('M5 #2a: outline reads comments and title on empty board and after deleting all elements while empty board without snapshots still skips md', async t => {
  const host = fakeHost(t);
  const metaWrite = await host.write([edit('set', 'meta', { v: 1, title: '空板标题', order: [] }, undefined, 'board')], localTask);
  assert.equal(metaWrite.ok, true, JSON.stringify(metaWrite));
  assert.equal(metaWrite.mdSyncReason, 'BOARD_EMPTY');
  await newComment(host, { text: '空白处待办' });
  const emptyOutline = await outline(host);
  assert.equal(emptyOutline.elementCount, 0);
  assert.equal(emptyOutline.title, '空板标题');
  assert.equal(emptyOutline.comments.open, 1);
  assert.equal(emptyOutline.threads.length, 1);
  assert.equal(emptyOutline.threads[0].text, '空白处待办');
  // 空板上 agent 回复评论仍不写 docs/board.md
  const replyRes = await host.call('board_comment_reply', { thread_id: 'c1', text: '收到' }, localTask);
  assert.equal(replyRes.ok, true);
  assert.equal(replyRes.mdSync, 'failed');
  assert.equal(replyRes.mdSyncReason, 'BOARD_EMPTY');
  assert.equal(existsSync(join(host.workdir, 'docs/board.md')), false);

  // 写入元素后再全部删光，大纲依然保留标题和评论
  assert.equal((await host.write([edit('set', 'e1', { text: '临时块' })], localTask)).ok, true);
  await comment(host, 'create', { on: 'e1', at: { x: 40, y: 10 }, text: '钉在临时块上' });
  assert.equal((await host.write([edit('delete', 'e1', undefined, 1)], localTask)).ok, true);
  const wipedOutline = await outline(host);
  assert.equal(wipedOutline.elementCount, 0);
  assert.equal(wipedOutline.title, '空板标题');
  assert.deepEqual(wipedOutline.threads.map(th => [th.id, th.text]), [['c1', '空白处待办'], ['c2', '钉在临时块上']]);
});

test('M5 #2b: outline threads distinguish main toAgent, user/agent lastReply, and pendingAgent across lifecycle and level-2 truncation', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { text: '目标块' })]);
  // c1: 主贴发给 agent，无回复 -> pendingAgent 用 c 编号
  await comment(host, 'create', { on: 'e1', at: { x: 10, y: 10 }, text: '主贴待办' + '长'.repeat(150) });
  await comment(host, 'sent', { thread_id: 'c1', expect: '主贴待办' + '长'.repeat(150) });
  // c2: 主贴未发，r1 已发，r2 未发 -> toAgent=false, lastReply 含 id/toAgent=false, pendingAgent 仍指向 r1
  await comment(host, 'create', { on: 'e1', at: { x: 10, y: 10 }, text: '背景说明' });
  const r1 = await comment(host, 'reply', { thread_id: 'c2', text: '请改配色' });
  await comment(host, 'sent', { thread_id: 'c2', reply_id: r1.reply_id, expect: '请改配色' });
  const r2 = await comment(host, 'reply', { thread_id: 'c2', text: '顺便记一下本地备注' });
  // c3: 已解决但曾发给 agent -> 已解决不标 pendingAgent
  await comment(host, 'create', { on: 'e1', at: { x: 10, y: 10 }, text: '已结案需求' });
  await comment(host, 'sent', { thread_id: 'c3', expect: '已结案需求' });
  await comment(host, 'resolve', { thread_id: 'c3' });

  const o1 = await outline(host, { includeResolved: true });
  const byId = Object.fromEntries(o1.threads.map(th => [th.id, th]));
  assert.equal(byId.c1.toAgent, true);
  assert.equal(byId.c1.pendingAgent.id, 'c1');
  assert.equal([...byId.c1.pendingAgent.text].length, 120);
  assert.equal(byId.c2.toAgent, false);
  assert.deepEqual(byId.c2.lastReply, { id: r2.reply_id, by: 'user', text: '顺便记一下本地备注', toAgent: false });
  assert.deepEqual(byId.c2.pendingAgent, { id: r1.reply_id, text: '请改配色' });
  assert.equal(byId.c3.resolved, true);
  assert.equal(byId.c3.pendingAgent, undefined);

  // agent 回复 c2 后清除 pendingAgent，agent lastReply 不带 toAgent；之后用户未发回复不触发，用户已发回复重新挂起
  await agentReply(host, 'c2', '已改配色');
  const o2 = await outline(host);
  const c2AfterAgent = o2.threads.find(th => th.id === 'c2');
  assert.equal(c2AfterAgent.pendingAgent, undefined);
  assert.deepEqual(c2AfterAgent.lastReply, { by: 'agent', text: '已改配色' });
  await comment(host, 'reply', { thread_id: 'c2', text: '我自己留一条' });
  assert.equal((await outline(host)).threads.find(th => th.id === 'c2').pendingAgent, undefined);
  const r5 = await comment(host, 'reply', { thread_id: 'c2', text: '再调亮一点' });
  await comment(host, 'sent', { thread_id: 'c2', reply_id: r5.reply_id, expect: '再调亮一点' });
  const c2ReArmed = (await outline(host)).threads.find(th => th.id === 'c2');
  assert.deepEqual(c2ReArmed.pendingAgent, { id: r5.reply_id, text: '再调亮一点' });
  assert.deepEqual(c2ReArmed.lastReply, { id: r5.reply_id, by: 'user', text: '再调亮一点', toAgent: true });

  // level 2（去掉 lastReply）时仍保留截断后的 pendingAgent（≤50 字）
  for (let i = 0; i < 30; i++) await newComment(host, { text: `占位讨论${i}${'字'.repeat(40)}` });
  const compact = await outline(host, { maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 4096);
  const c1Compact = compact.threads.find(th => th.id === 'c1');
  const c2Compact = compact.threads.find(th => th.id === 'c2');
  assert.ok(c1Compact?.pendingAgent?.id === 'c1' && [...c1Compact.pendingAgent.text].length <= 50);
  assert.deepEqual(c2Compact?.pendingAgent, { id: r5.reply_id, text: '再调亮一点' });
  assert.equal(c2Compact?.lastReply, undefined);
});

test('M5 #2c: outline keeps old id order without truncation, prioritizes pending > unread > other (newer first) when truncated, never blocked by 20 cap or 500 userChanges', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { text: '块1' }), edit('set', 'e2', { text: '块2' })]);
  // 无截断时保持旧排序（c1, c2, c3），即使 c3 是 pending、c2 是 unread
  await newComment(host, { text: '普通1' });
  await newComment(host, { text: '未读2' });
  await agentReply(host, 'c2', 'agent 已回');
  await newComment(host, { text: '待办3' });
  await comment(host, 'sent', { thread_id: 'c3', expect: '待办3' });
  const noCut = await outline(host);
  assert.equal(noCut.omitted.threadsTruncated, 0);
  assert.deepEqual(noCut.threads.map(th => th.id), ['c1', 'c2', 'c3']);

  // 制造 >20 条待办（共 25 条 pending）+ 35 条普通 + 2 条未读，64 KiB 下全部 25 条 pending 都不应被 20 条上限挡住
  const pendingIds = ['c3'];
  for (let i = 0; i < 24; i++) {
    const txt = `待办项${i}-${'细'.repeat(30)}`;
    const created = await newComment(host, { text: txt });
    await comment(host, 'sent', { thread_id: created.thread_id, expect: txt });
    pendingIds.push(created.thread_id);
  }
  const unreadExtra = await newComment(host, { text: '新未读' + '文'.repeat(30) });
  await agentReply(host, unreadExtra.thread_id, '已复');
  for (let i = 0; i < 35; i++) await newComment(host, { text: `普通讨论${i}-${'聊'.repeat(30)}` });
  const totalThreads = 3 + 24 + 1 + 35;
  // 紧预算下截断，检验优先级：所有 25 条明确待办都能保留（不被 20 条上限挡住），待办排在未读前、未读排在普通前；同级更新的优先
  const tight = await outline(host, { maxBytes: 12288 });
  assert.ok(Buffer.byteLength(JSON.stringify(tight)) <= 12288);
  assert.equal(tight.threads.length + tight.omitted.threadsTruncated, totalThreads);
  assert.ok(tight.omitted.threadsTruncated > 0);
  const keptPending = tight.threads.filter(th => th.pendingAgent);
  assert.equal(keptPending.length, 25, '25 条明确待办不应被 20 条上限拦截');
  assert.equal(tight.threads[0].id, pendingIds.at(-1), '同级最新待办排最前');
  const firstNonPending = tight.threads.findIndex(th => !th.pendingAgent);
  assert.notEqual(firstNonPending, -1, '12288 字节下 25 条待办后还放得下未读');
  assert.ok(tight.threads.slice(firstNonPending).every(th => !th.pendingAgent));
  assert.equal(tight.threads[firstNonPending].unread, true, '待回复之后先保留未读');
  assert.equal(tight.threads[firstNonPending].id, unreadExtra.thread_id, '同级最新未读排前面');
  // 更紧预算（8192）仍装下 >20 条最新待办
  const tighter = await outline(host, { maxBytes: 8192 });
  assert.ok(Buffer.byteLength(JSON.stringify(tighter)) <= 8192);
  assert.ok(tighter.threads.length > 20 && tighter.threads.every(th => Boolean(th.pendingAgent)));
  assert.equal(tighter.threads.length + tighter.omitted.threadsTruncated, totalThreads);

  // 500 条 userChanges + 4096 最小预算仍应保住明确待办
  for (let i = 0; i < 500; i++) {
    await host.commit([edit('update', 'e1', { text: `改${i}` }, i + 1)]);
  }
  const tiny = await outline(host, { maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(tiny)) <= 4096);
  assert.equal(tiny.threads.length + tiny.omitted.threadsTruncated, totalThreads);
  assert.ok(tiny.threads.length >= 1 && tiny.threads.every(th => Boolean(th.pendingAgent)), '最小预算优先保留最新明确待办');
  assert.equal(tiny.threads[0].id, pendingIds.at(-1));
});

test('M5 #3a: per-session viewContext isolation, fallback flag without leaking session IDs, draw alignment, and cache bound', async t => {
  const host = fakeHost(t);
  await host.write([
    edit('set', 'e1', { x: 0, y: 0, w: 120, h: 60, text: '左块' }),
    edit('set', 'e2', { x: 4000, y: 0, w: 120, h: 60, text: '右块' }),
  ]);
  const taskAId = { session_id: 'secret-sess-alpha', workdir: taskA.workdir };
  const taskBId = { session_id: 'secret-sess-beta', workdir: taskA.workdir };
  const taskCId = { session_id: 'secret-sess-gamma', workdir: taskA.workdir };
  const viewA = { selected: ['e1'], selection: ['左块'], viewport: { x: 0, y: 0, w: 600, h: 400 }, editing: null, edits: 0 };
  const viewB = { selected: ['e2'], selection: ['右块'], viewport: { x: 3800, y: 0, w: 600, h: 400 }, editing: null, edits: 1 };
  assert.equal((await host.call('board_sync_view', { expectedSession: taskAId.session_id, viewContext: viewA }, taskAId)).ok, true);
  assert.equal((await host.call('board_sync_view', { expectedSession: taskBId.session_id, viewContext: viewB }, taskBId)).ok, true);

  // list / get / outline 各自取回自己的选区，无 fallback 标记
  for (const args of [{ op: 'list' }, { op: 'get', collection: 'elements', doc_id: 'e1' }, { op: 'outline' }]) {
    const rA = await host.read(taskAId, args);
    const rB = await host.read(taskBId, args);
    assert.deepEqual(rA.viewContext.selected, ['e1']);
    assert.equal(rA.viewContextFallback, undefined);
    assert.deepEqual(rB.viewContext.selected, ['e2']);
    assert.equal(rB.viewContextFallback, undefined);
  }

  // 未上报会话 C 回退到同板最近上报（B）并标注 viewContextFallback: true，且不泄露任何会话 ID
  for (const args of [{ op: 'list' }, { op: 'get', collection: 'elements', doc_id: 'e1' }, { op: 'outline' }]) {
    const rC = await host.read(taskCId, args);
    assert.deepEqual(rC.viewContext.selected, ['e2']);
    assert.equal(rC.viewContextFallback, true);
    const serialized = JSON.stringify(rC) + host.resultText();
    for (const sid of [taskAId.session_id, taskBId.session_id, taskCId.session_id]) {
      assert.equal(serialized.includes(sid), false, `不能泄露会话 ID ${sid}`);
    }
  }

  // board_draw 默认定位（place: auto）与读板视口一致
  const drawA = await host.call('board_draw', { blocks: [{ key: 'a', text: 'A新块' }], dryRun: true }, taskAId);
  const drawB = await host.call('board_draw', { blocks: [{ key: 'b', text: 'B新块' }], dryRun: true }, taskBId);
  const drawC = await host.call('board_draw', { blocks: [{ key: 'c', text: 'C新块' }], dryRun: true }, taskCId);
  assert.ok(Math.abs(drawA.planned[0].x - 300) < 600, `A 应定位在左视口附近：${JSON.stringify(drawA.planned[0])}`);
  assert.ok(Math.abs(drawB.planned[0].x - 4100) < 600, `B 应定位在右视口附近：${JSON.stringify(drawB.planned[0])}`);
  assert.deepEqual(
    [drawC.planned[0].x, drawC.planned[0].y, drawC.planned[0].w, drawC.planned[0].h],
    [drawB.planned[0].x, drawB.planned[0].y, drawB.planned[0].w, drawB.planned[0].h],
    '未上报会话 C 的 draw 默认定位与回退视口一致',
  );

  // 缓存数量限制（>32 个会话上报后，最早的会话被淘汰回退，不无限增长）
  for (let i = 1; i <= 40; i++) {
    const sess = { session_id: `evict-s-${i}`, workdir: taskA.workdir };
    const v = { selected: [i % 2 ? 'e1' : 'e2'], selection: [], viewport: { x: i * 100, y: 0, w: 500, h: 400 }, editing: null, edits: 0 };
    assert.equal((await host.call('board_sync_view', { expectedSession: sess.session_id, viewContext: v }, sess)).ok, true);
  }
  const evicted = await host.read({ session_id: 'evict-s-1', workdir: taskA.workdir }, { op: 'outline' });
  assert.equal(evicted.viewContextFallback, true, '最早会话超过缓存上限后被淘汰，改走共享回退');
  assert.equal(evicted.viewContext.viewport.x, 4000);
  const recent = await host.read({ session_id: 'evict-s-40', workdir: taskA.workdir }, { op: 'outline' });
  assert.equal(recent.viewContextFallback, undefined);
  assert.equal(recent.viewContext.viewport.x, 4000);
});

test('M5 #3b: pure claim and unclaim do not clear userChanges while substantive agent writes do', async t => {
  const host = fakeHost(t);
  await host.write([edit('set', 'e1', { text: '初始1' }), edit('set', 'e2', { text: '初始2' })]);
  await host.commit([edit('update', 'e1', { text: '用户改1' }, 1)]);
  const expected = (await outline(host)).userChanges;
  assert.deepEqual(expected.map(c => [c.doc_id, c.op]), [['e1', 'update']]);

  // 仅写认领框（按 ids / 按区域）与收起、删除认领框，均不能清空 userChanges
  assert.equal((await host.write([edit('set', 'claim-a1b2c3d4', { ids: ['e2'] }, undefined, 'board')])).ok, true);
  assert.deepEqual((await outline(host)).userChanges, expected);
  assert.equal((await host.write([edit('set', 'claim-a1b2c3d4', {}, 1, 'board')])).ok, true);
  assert.deepEqual((await outline(host)).userChanges, expected);
  assert.equal((await host.write([edit('delete', 'claim-a1b2c3d4', undefined, 2, 'board')])).ok, true);
  assert.deepEqual((await outline(host)).userChanges, expected);
  assert.equal((await host.read()).userChanges.length, 1);

  // 实质写入（改元素）清空之前的 userChanges
  assert.equal((await host.write([edit('update', 'e2', { text: 'agent 改2' }, 1)])).ok, true);
  assert.deepEqual((await outline(host)).userChanges, []);

  // 实质写入后的用户改动，再遇到 agent 仅收起旧认领框，也不能被吞掉
  assert.equal((await host.write([edit('set', 'claim-e5f6g7h8', { x: 0, y: 0, w: 100, h: 100 }, undefined, 'board')])).ok, true);
  await host.commit([edit('update', 'e1', { text: '用户改2' }, 2)]);
  const secondChange = (await outline(host)).userChanges;
  assert.equal(secondChange.length, 1);
  assert.equal((await host.write([edit('set', 'claim-e5f6g7h8', {}, 1, 'board')])).ok, true);
  assert.deepEqual((await outline(host)).userChanges, secondChange);

  // 改 board/meta 属于实质写入，会清空 userChanges
  assert.equal((await host.write([edit('set', 'meta', { v: 1, title: '改标题', order: ['e1', 'e2'] }, undefined, 'board')])).ok, true);
  assert.deepEqual((await outline(host)).userChanges, []);
});

test('M5 返修: re-sending main post or old reply re-arms pendingAgent and status (same-ms stable), delayed receipt does not false-trigger, resolve/reopen & legacy compatible', async t => {
  const host = fakeHost(t);
  const html = readFileSync(join(pluginDir, 'ui/board.html'), 'utf8');
  const getCommentStatus = runInNewContext('(' + html.slice(html.indexOf('function getCommentStatus('), html.indexOf('function getCommentAnchorTitle(')).trim() + ')');

  // 1) 主贴与旧回复：先发 → agent 回复 → 编辑（未发新文字不纳入且清 sentAt/sentSeq）→ 重发 → 再次成为待办 → 下一次 agent 回复后清除
  for (const isReply of [false, true]) {
    const created = await newComment(host, { text: '初稿' });
    const tid = created.thread_id;
    const target = { thread_id: tid };
    if (isReply) target.reply_id = (await comment(host, 'reply', { thread_id: tid, text: '初稿' })).reply_id;
    const msgOf = doc => (isReply ? doc.replies[0] : doc);

    const firstSent = await comment(host, 'sent', { ...target, expect: '初稿' });
    assert.equal(firstSent.ok, true);
    assert.ok(Number.isSafeInteger(firstSent.sentAt) && Number.isSafeInteger(firstSent.sentSeq));
    await agentReply(host, tid, '已处理初稿');

    // 编辑改字后：toAgent=false、sentAt/sentSeq 清除，未发新文字不纳入待办
    await comment(host, 'edit', { ...target, expect: '初稿', text: '新要求' });
    let doc = await readComment(host, tid);
    assert.equal(msgOf(doc).toAgent, false);
    assert.equal(msgOf(doc).sentAt, undefined);
    assert.equal(msgOf(doc).sentSeq, undefined);
    let item = (await outline(host)).threads.find(th => th.id === tid);
    assert.equal(item.pendingAgent, undefined);
    assert.equal(getCommentStatus(doc), 'replied');

    // 手动重发（可能与上一次 agent 回复同毫秒）：重新成为待办，大纲和页面状态一致
    await comment(host, 'sent', { ...target, expect: '新要求' });
    doc = await readComment(host, tid);
    item = (await outline(host)).threads.find(th => th.id === tid);
    assert.deepEqual(item.pendingAgent, { id: isReply ? target.reply_id : tid, text: '新要求' });
    assert.equal(getCommentStatus(doc), 'pending_agent');

    // 解决隐藏，重开恢复待办
    await comment(host, 'resolve', { thread_id: tid });
    doc = await readComment(host, tid);
    item = (await outline(host, { includeResolved: true })).threads.find(th => th.id === tid);
    assert.equal(item.pendingAgent, undefined);
    assert.equal(getCommentStatus(doc), 'resolved');
    await comment(host, 'reopen', { thread_id: tid });
    doc = await readComment(host, tid);
    item = (await outline(host)).threads.find(th => th.id === tid);
    assert.deepEqual(item.pendingAgent, { id: isReply ? target.reply_id : tid, text: '新要求' });
    assert.equal(getCommentStatus(doc), 'pending_agent');

    // 下一次 agent 回复后清除待办（即使与重发同毫秒）
    await agentReply(host, tid, '已按新要求处理');
    doc = await readComment(host, tid);
    item = (await outline(host)).threads.find(th => th.id === tid);
    assert.equal(item.pendingAgent, undefined);
    assert.equal(getCommentStatus(doc), 'replied');

    // 同一条消息不改字也可再次发出并成为待办
    await comment(host, 'sent', { ...target, expect: '新要求' });
    doc = await readComment(host, tid);
    item = (await outline(host)).threads.find(th => th.id === tid);
    assert.deepEqual(item.pendingAgent, { id: isReply ? target.reply_id : tid, text: '新要求' });
    assert.equal(getCommentStatus(doc), 'pending_agent');
  }

  // 2) 非法 sentAt 被拒收；回执晚于 agent 回复但发送时间在前时，不误报待办
  const delayed = await newComment(host, { text: '早发晚到' });
  for (const badSentAt of [-1, 1.5, '1000', null]) {
    assert.equal((await comment(host, 'sent', { thread_id: delayed.thread_id, expect: '早发晚到', sentAt: badSentAt })).errorCode, 'INVALID_COMMENT');
  }
  await agentReply(host, delayed.thread_id, 'agent 已先回复');
  const replyTime = (await readComment(host, delayed.thread_id)).replies[0].createdAt;
  const lateReceipt = await comment(host, 'sent', { thread_id: delayed.thread_id, expect: '早发晚到', sentAt: Math.max(0, replyTime - 50) });
  assert.equal(lateReceipt.ok, true);
  const delayedDoc = await readComment(host, delayed.thread_id);
  assert.equal(delayedDoc.toAgent, true);
  assert.equal(delayedDoc.sentAt, Math.max(0, replyTime - 50));
  assert.equal((await outline(host)).threads.find(th => th.id === delayed.thread_id).pendingAgent, undefined);
  assert.equal(getCommentStatus(delayedDoc), 'replied');

  // 3) 同一串里主贴比后建回复更晚重发时，pendingAgent 取最新发送事件（主贴）
  const multi = await newComment(host, { text: '主贴先建' });
  const rNew = await comment(host, 'reply', { thread_id: multi.thread_id, text: '回复后建' });
  await comment(host, 'sent', { thread_id: multi.thread_id, reply_id: rNew.reply_id, expect: '回复后建' });
  await comment(host, 'sent', { thread_id: multi.thread_id, expect: '主贴先建' });
  assert.deepEqual((await outline(host)).threads.find(th => th.id === multi.thread_id).pendingAgent, { id: multi.thread_id, text: '主贴先建' });

  // 4) 历史数据缺 sentAt / sentSeq / reply.seq 时按旧顺序兼容
  const legacyReplied = { by: 'user', text: '旧主贴', createdAt: 1000, toAgent: true, resolved: false, unread: false,
    replies: [{ id: 'r1', by: 'agent', text: '旧回复', createdAt: 2000 }] };
  const legacyPending = { by: 'user', text: '旧主贴', createdAt: 1000, toAgent: false, resolved: false, unread: false,
    replies: [{ id: 'r1', by: 'agent', text: '旧回复', createdAt: 2000 }, { id: 'r2', by: 'user', text: '旧追问', createdAt: 3000, toAgent: true }] };
  assert.equal(getCommentStatus(legacyReplied), 'replied');
  assert.equal(getCommentStatus(legacyPending), 'pending_agent');
  // 写入历史形态评论行验证后端大纲同样按旧顺序兼容
  const hostLegacy = fakeHost(t);
  await hostLegacy.call('board_open');
  const dbPath = `boards/${(await hostLegacy.call('board_open')).boardKey}/board.sqlite`;
  await hostLegacy.library({ op: 'db.batch', dbPath, statements: [{
    sql: `INSERT INTO board_changes(seq, collection, doc_id, op, version, data, actor, committedAt)
      VALUES (1, 'comments', 'c1', 'set', 1, ?, 'user', 2000), (2, 'comments', 'c2', 'set', 1, ?, 'user', 3000)`,
    params: [JSON.stringify({ on: null, at: { x: 1, y: 1 }, reactions: {}, ...legacyReplied }),
      JSON.stringify({ on: null, at: { x: 2, y: 2 }, reactions: {}, ...legacyPending })],
  }] });
  const legacyOutline = await outline(hostLegacy);
  assert.equal(legacyOutline.threads.find(th => th.id === 'c1').pendingAgent, undefined);
  assert.deepEqual(legacyOutline.threads.find(th => th.id === 'c2').pendingAgent, { id: 'r2', text: '旧追问' });

  // 5) 截断优先级一致：早建的 c1 重发后在紧预算下优先于后建的 29 条普通评论
  const hostPrio = fakeHost(t);
  await newComment(hostPrio, { text: '早建主贴' });
  await comment(hostPrio, 'sent', { thread_id: 'c1', expect: '早建主贴' });
  await agentReply(hostPrio, 'c1', '已看');
  for (let i = 0; i < 29; i++) await newComment(hostPrio, { text: `后续讨论${i}-${'文'.repeat(25)}` });
  await comment(hostPrio, 'edit', { thread_id: 'c1', expect: '早建主贴', text: '早建主贴重发新要求' });
  await comment(hostPrio, 'sent', { thread_id: 'c1', expect: '早建主贴重发新要求' });
  const prioOutline = await outline(hostPrio, { maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(prioOutline)) <= 4096);
  assert.equal(prioOutline.threads.length + prioOutline.omitted.threadsTruncated, 30);
  assert.equal(prioOutline.threads[0].id, 'c1');
  assert.deepEqual(prioOutline.threads[0].pendingAgent, { id: 'c1', text: '早建主贴重发新要求' });
});

test('M5 第二批: outline carries valid text/shape size across budgets and uses readable placeholders for alt-less images without leaking raw src', async t => {
  const host = fakeHost(t);
  assert.equal((await host.write([
    edit('set', 'e1', { type: 'text', x: 0, y: 0, text: '项目蓝图', size: 'title' }),
    edit('set', 'e2', { type: 'text', x: 0, y: 80, text: '当前结论', size: 'large' }),
    edit('set', 'e3', { type: 'shape', kind: 'rounded', x: 0, y: 160, w: 200, h: 80, text: '小字块', size: 'small' }),
    edit('set', 'e4', { type: 'shape', kind: 'rect', x: 240, y: 160, w: 200, h: 80, text: '默认字号块' }),
    edit('set', 'e5', { type: 'image', x: 0, y: 300, w: 200, h: 120, src: 'https://example.com/ok.png', alt: '架构截图' }),
  ])).ok, true);
  // 写入历史形态的无 alt 旧 /_blob/ 图、无 alt 普通图与非法 size 的旧文本，核对大纲不泄露原始串且过滤非法 size
  const { boardKey } = await host.call('board_open');
  const dbPath = `boards/${boardKey}/board.sqlite`;
  const curSeq = (await host.call('board_open')).seq;
  await host.library({ op: 'db.batch', dbPath, statements: [{
    sql: `INSERT INTO board_changes(seq, collection, doc_id, op, version, data, actor, committedAt)
      VALUES (?, 'elements', 'e6', 'set', 1, ?, 'user', 1000),
             (?, 'elements', 'e7', 'set', 1, ?, 'user', 1001),
             (?, 'elements', 'e8', 'set', 1, ?, 'user', 1002)`,
    params: [
      curSeq + 1, JSON.stringify({ type: 'image', x: 240, y: 300, w: 200, h: 120, src: '/_blob/legacy-secret-hash.png' }),
      curSeq + 2, JSON.stringify({ type: 'image', x: 480, y: 300, w: 200, h: 120, src: 'https://example.com/raw-secret.png' }),
      curSeq + 3, JSON.stringify({ type: 'text', x: 480, y: 0, text: '旧非法字号', size: 'giant' }),
    ],
  }] });

  const o = await outline(host);
  const byId = Object.fromEntries(o.loose.map(b => [b.id, b]));
  assert.equal(byId.e1.size, 'title');
  assert.equal(byId.e2.size, 'large');
  assert.equal(byId.e3.size, 'small');
  assert.equal('size' in byId.e4, false, '未写 size 不强加');
  assert.equal('size' in byId.e5, false, '非 text/shape 不带 size');
  assert.equal('size' in byId.e8, false, '非法 size 不带出');
  assert.equal(byId.e5.summary, '架构截图');
  assert.equal(byId.e6.summary, '图片（旧引用，原图未随板迁入）');
  assert.equal(byId.e7.summary, '图片（未写说明）');
  const rawJson = JSON.stringify(o);
  assert.equal(rawJson.includes('/_blob/'), false, '大纲不输出原始 /_blob/ 串');
  assert.equal(rawJson.includes('raw-secret.png'), false, '大纲不输出无 alt 图的原始地址');

  // 预算降级下仍保持在上限内且带出合法 size
  for (let i = 0; i < 40; i++) await newComment(host, { text: `长评论${i}${'字'.repeat(40)}` });
  const tight = await outline(host, { maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(tight)) <= 4096);
  const tightE1 = tight.loose.find(b => b.id === 'e1');
  if (tightE1) assert.equal(tightE1.size, 'title');
});

test('M5 N61: illustration & wireframe create, update, conflict, revert, read-back, outline, md, dryRun obstacle, and strict rejection', async t => {
  const host = fakeHost(t);
  const validSvg = [
    '<svg viewBox="0 0 420 260">',
    '  <g opacity="0.95" transform="translate(8, 6)">',
    '    <rect x="16" y="32" width="120" height="84" rx="10" fill="#dbeafe" stroke="#2563eb" stroke-width="2"/>',
    '    <circle cx="210" cy="74" r="32" fill="rgba(16,185,129,0.2)" stroke="#059669" stroke-width="2"/>',
    '    <ellipse cx="330" cy="74" rx="46" ry="28" fill="#fef3c7" stroke="#d97706" stroke-width="2"/>',
    '    <line x1="136" y1="74" x2="176" y2="74" stroke="#2563eb" stroke-width="2" stroke-dasharray="4 3"/>',
    '    <polyline points="244,74 264,74 282,74" fill="none" stroke="#059669" stroke-width="2"/>',
    '    <polygon points="278,68 286,74 278,80" fill="#059669"/>',
    '    <path d="M 32 180 Q 200 130 370 180" fill="none" stroke="#4f46e5" stroke-width="2.5" stroke-linecap="round"/>',
    '    <text x="76" y="78" font-size="14" font-weight="600" text-anchor="middle" fill="#1e3a8a">网关入口<tspan dx="4" font-weight="400">v2</tspan></text>',
    '    <text x="330" y="78" font-size="13" text-anchor="middle" fill="#92400e">本地存储</text>',
    '  </g>',
    '</svg>',
  ].join('\n');

  const validHtml = [
    '<div class="col gap-md">',
    '  <header class="topbar"><span class="title">发布审批台</span><div class="row gap-sm"><input type="search" placeholder="搜索变更单" /><button class="btn primary">新建发布</button></div></header>',
    '  <div class="split">',
    '    <aside class="sidebar"><div class="nav-item active">待审核</div><div class="nav-item">已通过</div></aside>',
    '    <main class="col grow gap-sm">',
    '      <section class="card"><h2>版本 0.8.3 验收</h2><p class="muted">检查前端与单测状态</p><ul class="col gap-xs"><li>插画三种风格</li><li>线框两种风格</li></ul></section>',
    '      <div class="row between"><input type="checkbox" checked value="通过自动回归" /><select value="生产环境"></select><button class="btn" disabled>归档</button></div>',
    '      <textarea rows="3" placeholder="填写审核意见"></textarea>',
    '      <table><thead><tr><th>模块</th><th>状态</th></tr></thead><tbody><tr><td>N61</td><td>就绪</td></tr></tbody></table>',
    '    </main>',
    '  </div>',
    '</div>',
  ].join('\n');

  // 1. Create both types + connecting arrow (using localTask so docs/board.md syncs)
  const created = await host.write([
    edit('set', 'e1', { type: 'illustration', x: 0, y: 0, w: 420, h: 260, style: 'blueprint', alt: '数据同步链路插画', svg: validSvg }),
    edit('set', 'e2', { type: 'wireframe', x: 500, y: 0, w: 520, h: 360, style: 'sketch', alt: '发布审批台线框', html: validHtml }),
    edit('set', 'e3', { type: 'arrow', from: 'e1', to: 'e2', label: '交互落位' }),
  ], localTask);
  assert.equal(created.ok, true);
  assert.equal(created.versions['elements/e1'], 1);
  assert.equal(created.versions['elements/e2'], 1);

  // 2. get / list preserve raw svg/html verbatim
  const g1 = await host.read(taskA, { op: 'get', collection: 'elements', doc_id: 'e1' });
  const g2 = await host.read(taskA, { op: 'get', collection: 'elements', doc_id: 'e2' });
  assert.equal(g1.docs[0].data.svg, validSvg);
  assert.equal(g2.docs[0].data.html, validHtml);

  // 3. outline contains alt + key visible text, style, and ZERO raw tags
  const o = await outline(host);
  const byId = Object.fromEntries(o.loose.map(b => [b.id, b]));
  assert.equal(byId.e1.type, 'illustration');
  assert.equal(byId.e1.style, 'blueprint');
  assert.ok(byId.e1.summary.includes('数据同步链路插画') && byId.e1.summary.includes('网关入口'));
  assert.equal(byId.e2.type, 'wireframe');
  assert.equal(byId.e2.style, 'sketch');
  assert.ok(byId.e2.summary.includes('发布审批台线框') && byId.e2.summary.includes('发布审批台'));
  const oJson = JSON.stringify(o);
  assert.equal(oJson.includes('<svg'), false, 'outline must not embed raw svg');
  assert.equal(oJson.includes('<div'), false, 'outline must not embed raw html');

  // Tight 4096-byte budget truncation stays within budget and leaks no markup
  const tight = await outline(host, { maxBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(tight)) <= 4096);
  assert.equal(JSON.stringify(tight).includes('<svg'), false);

  // 4. docs/board.md contains plain-text descriptions + visible text, NO raw tags, and arrow Mermaid labels
  const md = readFileSync(join(host.workdir, 'docs/board.md'), 'utf8');
  assert.ok(md && md.includes('插画：数据同步链路插画') && md.includes('网关入口'));
  assert.ok(md.includes('线框：发布审批台线框') && md.includes('发布审批台'));
  assert.ok(md.includes('e1["数据同步链路插画"]'));
  assert.ok(md.includes('e2["发布审批台线框"]'));
  assert.equal(md.includes('<svg'), false);
  assert.equal(md.includes('<button'), false);

  // 5. board_draw dryRun treats illustration & wireframe boxes as obstacles
  const planned = await draw(host, { dryRun: true, blocks: [{ key: 'n1', text: '', w: 300, h: 200 }] });
  assert.equal(planned.ok, true);
  const p = planned.planned[0];
  const overlaps = (a, b) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  assert.equal(overlaps(p, { x: 0, y: 0, w: 420, h: 260 }), false);
  assert.equal(overlaps(p, { x: 500, y: 0, w: 520, h: 360 }), false);

  // 6. Update with if_version, stale version conflict, and revert
  const seqBeforeUpdate = created.seq;
  const upd = await host.write([
    edit('update', 'e1', { style: 'paper', w: 460 }, 1),
    edit('update', 'e2', { style: 'clean', h: 400 }, 1),
  ]);
  assert.equal(upd.ok, true);
  assert.equal(upd.versions['elements/e1'], 2);
  const conflict = await host.write([edit('update', 'e1', { style: 'plain' }, 1)]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, 'VERSION_CONFLICT');

  const rev = await host.call('board_page_revert', { expectedSession: taskA.session_id, fromSeq: seqBeforeUpdate + 1, toSeq: upd.seq });
  assert.equal(rev.ok, true);
  const afterRev1 = await host.read(taskA, { op: 'get', collection: 'elements', doc_id: 'e1' });
  assert.equal(afterRev1.docs[0].data.style, 'blueprint');
  assert.equal(afterRev1.docs[0].data.w, 420);

  // 7. Reject invalid illustration inputs (all INVALID_WRITE)
  const badIllustrations = [
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '缺viewBox', svg: '<svg><rect x="0" y="0" width="10" height="10"/></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '脚本', svg: '<svg viewBox="0 0 100 100"><script>alert(1)</script></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: 'foreignObject', svg: '<svg viewBox="0 0 100 100"><foreignObject width="50" height="50"></foreignObject></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '外链image', svg: '<svg viewBox="0 0 100 100"><image href="https://evil.invalid/a.png"/></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '事件', svg: '<svg viewBox="0 0 100 100"><rect x="0" y="0" width="10" height="10" onload="alert(1)"/></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '任意style', svg: '<svg viewBox="0 0 100 100"><rect x="0" y="0" width="10" height="10" style="fill:red"/></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: 'url引用', svg: '<svg viewBox="0 0 100 100"><rect x="0" y="0" width="10" height="10" fill="url(#g)"/></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '动画', svg: '<svg viewBox="0 0 100 100"><animate attributeName="x" to="10"/></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '嵌套svg', svg: '<svg viewBox="0 0 100 100"><svg viewBox="0 0 10 10"></svg></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: 'DOCTYPE', svg: '<!DOCTYPE svg><svg viewBox="0 0 10 10"></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '未闭合', svg: '<svg viewBox="0 0 10 10"><g></svg>' },
    { type: 'illustration', x: 0, y: 500, w: 4097, h: 200, alt: '超宽', svg: validSvg },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 0, alt: '零高', svg: validSvg },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '   ', svg: validSvg },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: 'a'.repeat(501), svg: validSvg },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '非法风格', style: 'neon', svg: validSvg },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '超字节', svg: `<svg viewBox="0 0 100 100"><text x="0" y="10">${'a'.repeat(24001)}</text></svg>` },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '超节点', svg: `<svg viewBox="0 0 100 100">${'<rect x="0" y="0" width="1" height="1"/>'.repeat(251)}</svg>` },
    { type: 'illustration', x: 0, y: 500, w: 300, h: 200, alt: '超深度', svg: `<svg viewBox="0 0 100 100">${'<g>'.repeat(10)}${'</g>'.repeat(10)}</svg>` },
  ];
  for (const data of badIllustrations) {
    const res = await host.write([edit('set', 'e90', data)]);
    assert.equal(res.ok, false, `expected reject: ${data.alt}`);
    assert.equal(res.errorCode, 'INVALID_WRITE', `expected INVALID_WRITE: ${data.alt}`);
  }

  // 8. Reject invalid wireframe inputs (all INVALID_WRITE)
  const badWireframes = [
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '脚本', html: '<div><script>alert(1)</script></div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: 'iframe', html: '<div><iframe></iframe></div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '链接a', html: '<div><a href="https://example.com">x</a></div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '外链img', html: '<div><img src="https://evil.invalid/a.png"/></div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '内联style', html: '<div style="color:red">hi</div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '事件属性', html: '<button onclick="alert(1)">点</button>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '未知类名', html: '<div class="row unknown-hack">hi</div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '错误嵌套li', html: '<div><li>孤立项</li></div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '错误嵌套p含div', html: '<p><div>错</div></p>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '非法风格', style: 'glass', html: '<div>ok</div>' },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '超字节', html: `<div>${'x'.repeat(24001)}</div>` },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '超节点', html: `<div>${'<span>a</span>'.repeat(201)}</div>` },
    { type: 'wireframe', x: 0, y: 500, w: 300, h: 200, alt: '超深度', html: `${'<div>'.repeat(13)}x${'</div>'.repeat(13)}` },
  ];
  for (const data of badWireframes) {
    const res = await host.write([edit('set', 'e91', data)]);
    assert.equal(res.ok, false, `expected reject: ${data.alt}`);
    assert.equal(res.errorCode, 'INVALID_WRITE', `expected INVALID_WRITE: ${data.alt}`);
  }

  // 9. Update post-merge rejection & mixed-batch atomic rollback (writes ZERO rows)
  const vE1 = afterRev1.docs[0].version;
  const badUpdate = await host.write([
    edit('set', 'e92', { type: 'shape', kind: 'rect', x: 0, y: 600, w: 100, h: 60, text: '同批合法块' }),
    edit('update', 'e1', { svg: '<svg viewBox="0 0 10 10"><script>1</script></svg>' }, vE1),
  ]);
  assert.equal(badUpdate.ok, false);
  assert.equal(badUpdate.errorCode, 'INVALID_WRITE');
  const checkE92 = await host.read(taskA, { op: 'get', collection: 'elements', doc_id: 'e92' });
  assert.equal(checkE92.docs.length, 0, 'mixed batch failure must not write sibling shape');

  // 10. Existing image rule unchanged: SVG cannot be uploaded as image data URL
  const svgAsImg = await host.write([edit('set', 'e93', {
    type: 'image', x: 0, y: 700, w: 200, h: 120, alt: 'svg图',
    src: `data:image/svg+xml;base64,${Buffer.from(validSvg).toString('base64')}`,
  })]);
  assert.equal(svgAsImg.ok, false);
  assert.equal(svgAsImg.errorCode, 'INVALID_IMAGE');
});

test('M6 N84: 800-element multi-section outline enforces 64 KiB & 4 KiB budgets, reports sectionsTruncated only when truncated, trims bulky viewContext, preserves pendingAgent, and keeps full list/get', async t => {
  const host = fakeHost(t);
  const writes = [];
  let docNum = 1;
  const push = data => {
    const id = `e${docNum++}`;
    writes.push(edit('set', id, data));
    return id;
  };

  // Build 660 container sections (including 100 nested child sections inside first 100 parents) + 140 blocks = 800 elements
  // 660 sections exceed 64 KiB even after dropping box/codeRef -> forces real sectionsTruncated at default 64 KiB!
  const parentIds = [];
  for (let i = 0; i < 560; i++) {
    const col = i % 16;
    const row = Math.floor(i / 16);
    const sx = col * 480;
    const sy = row * 320;
    const pid = push({
      type: 'container', x: sx, y: sy, w: 420, h: 260, color: 'white',
      text: `多分区压力主区 P${String(i + 1).padStart(3, '0')}：用于验证默认64KiB与4KiB边界裁剪`,
      codeRef: `src/sections/sec_${String(i + 1).padStart(3, '0')}.js:${(i % 90) + 1}-${(i % 90) + 20}`,
    });
    parentIds.push({ id: pid, sx, sy });
  }
  const childIds = [];
  for (let i = 0; i < 100; i++) {
    const { sx, sy } = parentIds[i];
    const cid = push({
      type: 'container', x: sx + 20, y: sy + 50, w: 380, h: 180, color: 'blue',
      text: `嵌套子分区 C${String(i + 1).padStart(3, '0')}：父子归属不可拆散`,
    });
    childIds.push({ id: cid, sx: sx + 20, sy: sy + 50 });
  }
  // 140 blocks: 100 inside child sections, 40 inside later parent sections (e.g. P401..P440 which will be truncated at 64 KiB)
  const blockIds = [];
  for (let i = 0; i < 100; i++) {
    const { sx, sy } = childIds[i];
    blockIds.push(push({
      type: 'shape', kind: 'rounded', color: 'green', x: sx + 20, y: sy + 45, w: 180, h: 80,
      text: `子分区块 B${String(i + 1).padStart(3, '0')}`,
    }));
  }
  for (let i = 0; i < 40; i++) {
    const { sx, sy } = parentIds[400 + i];
    blockIds.push(push({
      type: 'shape', kind: 'rounded', color: 'yellow', x: sx + 20, y: sy + 60, w: 180, h: 80,
      text: `尾部主区块 T${String(i + 1).padStart(3, '0')}`,
    }));
  }
  assert.equal(writes.length, 800);
  for (let i = 0; i < writes.length; i += 50) {
    const res = await host.write(writes.slice(i, i + 50));
    assert.equal(res.ok, true, `seed batch ${i} failed: ${JSON.stringify(res)}`);
  }

  // 801st rejected with BOARD_FULL; normal update at exact 800/800 succeeds; stale-version batch rejects atomically
  const r801 = await host.write([edit('set', 'e801', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 80, h: 50, text: '801' })]);
  assert.equal(r801.ok, false);
  assert.equal(r801.errorCode, 'LIMIT_EXCEEDED');
  assert.equal(r801.limitReason, 'BOARD_FULL');

  const rEdit800 = await host.write([edit('update', blockIds[0], { text: '子分区块 B001（800满额可改）' }, 1)]);
  assert.equal(rEdit800.ok, true);
  assert.equal(rEdit800.versions[`elements/${blockIds[0]}`], 2);

  const rStale = await host.write([
    edit('update', blockIds[1], { text: '不应写入' }, 1),
    edit('update', blockIds[0], { text: '过期版本' }, 1),
  ]);
  assert.equal(rStale.ok, false);
  assert.equal(rStale.errorCode, 'VERSION_CONFLICT');
  const checkB1 = await host.read(taskA, { op: 'get', collection: 'elements', doc_id: blockIds[1] });
  assert.equal(checkB1.docs[0].version, 1);

  // Add 12 comments, 3 explicitly sent to agent (pendingAgent)
  for (let i = 0; i < 12; i++) {
    const text = `多分区评论 #${i + 1}：需要保留待办优先级`;
    const created = await host.call('board_page_comment', {
      expectedSession: taskA.session_id, action: 'create', on: blockIds[i], at: { x: 20, y: 20 }, text,
    }, taskA);
    assert.equal(created.ok, true);
    if (i === 0 || i === 5 || i === 11) {
      const sent = await host.call('board_page_comment', {
        expectedSession: taskA.session_id, action: 'sent', thread_id: created.thread_id, expect: text,
      }, taskA);
      assert.equal(sent.ok, true);
    }
  }

  // Sync a schema-valid oversized viewContext (Select All = 800 IDs ~ 5.5 KiB)
  const syncRes = await host.call('board_sync_view', {
    expectedSession: taskA.session_id,
    viewContext: {
      selected: Array.from({ length: 800 }, (_, i) => `e${i + 1}`),
      selection: ['e1', 'e2', 'e3', 'e4', 'e5'],
      viewport: { x: 0, y: 0, w: 1280, h: 800 },
      editing: null,
      edits: 0,
      issues: [{ kind: 'long-text', ids: [blockIds[0]], detail: '示例长文本提示' }],
      issuesMore: 8,
    },
  }, taskA);
  assert.equal(syncRes.ok, true);

  const checkInvariants = (res, maxBytes, expectSectionTrunc) => {
    assert.equal(res.ok, true);
    const bytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
    assert.ok(bytes <= maxBytes, `outline exceeded ${maxBytes} bytes: got ${bytes}`);
    const keptSecIds = new Set(res.sections.map(s => s.id));
    // Parent-child integrity: never keep a child section whose parent was truncated
    for (const s of res.sections) {
      if (s.parentId !== null) {
        assert.ok(keptSecIds.has(s.parentId), `orphan child section ${s.id} with dropped parent ${s.parentId}`);
      }
    }
    // Zero section blocks leaked into loose
    assert.equal(res.loose.length, 0, 'blocks inside truncated sections must NEVER leak into loose');
    // Exact block accounting
    const keptBlocks = res.sections.reduce((acc, s) => acc + s.blocks.length, 0) + res.loose.length;
    assert.equal(keptBlocks + res.omitted.blocksTruncated, 140, 'blocks kept + truncated must equal 140');
    // topOrder only references kept sections or kept loose
    for (const id of res.topOrder) {
      assert.ok(keptSecIds.has(id), `topOrder referenced truncated id ${id}`);
    }
    // Exact sectionsTruncated presence / absence
    const hasKey = Object.prototype.hasOwnProperty.call(res.omitted, 'sectionsTruncated');
    if (expectSectionTrunc) {
      assert.equal(hasKey, true, 'expected omitted.sectionsTruncated when sections are truncated');
      assert.ok(res.omitted.sectionsTruncated > 0);
      assert.equal(res.sections.length + res.omitted.sectionsTruncated, 660);
    } else {
      assert.equal(hasKey, false, 'omitted.sectionsTruncated MUST NOT appear when sections are not truncated');
      assert.equal(res.sections.length, 660);
    }
    // All 3 pendingAgent threads preserved
    const pending = res.threads.filter(t => t.pendingAgent);
    assert.equal(pending.length, 3, `expected 3 pendingAgent threads preserved, got ${pending.length}`);
    return bytes;
  };

  // Default 64 KiB -> MUST fit <= 65536, report sectionsTruncated > 0, trim viewContext, keep 3/3 pendingAgent
  const o64 = await host.read(taskA, { op: 'outline' });
  checkInvariants(o64, 65536, true);
  assert.equal(o64.viewContextTruncated, true);
  assert.ok(o64.viewContext.selected.length <= 5);

  // Small 4 KiB budget -> MUST fit <= 4096, report sectionsTruncated > 0, trim viewContext, keep 3/3 pendingAgent
  const o4 = await host.read(taskA, { op: 'outline', maxBytes: 4096 });
  checkInvariants(o4, 4096, true);
  assert.equal(o4.viewContextTruncated, true);

  // Max 256 KiB -> all 660 sections fit, NO sectionsTruncated key, NO viewContextTruncated key
  const o256 = await host.read(taskA, { op: 'outline', maxBytes: 262144 });
  checkInvariants(o256, 262144, false);
  assert.equal(Object.prototype.hasOwnProperty.call(o256, 'viewContextTruncated'), false);

  // Full list pagination still reads all 800 elements with zero drops/dupes
  let cursor;
  const seen = new Set();
  let pages = 0;
  while (true) {
    const page = await host.read(taskA, { op: 'list', collection: 'elements', maxBytes: 120000, ...(cursor ? { cursor } : {}) });
    assert.equal(page.ok, true);
    pages++;
    for (const d of page.docs) seen.add(d.doc_id);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  assert.ok(pages >= 2);
  assert.equal(seen.size, 800);
});

test('M6 N84 补充: 4 KiB outline preserves dirty & reportedAt when trimming 800-item selection, shortens oversized board/meta.title with omitted.titleTruncated=true without mutating storage', async t => {
  const host = fakeHost(t);
  for (let i = 0; i < 16; i++) {
    const res = await host.write(Array.from({ length: 50 }, (_, j) =>
      edit('set', `e${50 * i + j + 1}`, { type: 'shape', x: 200 * j, y: 100 * i, w: 140, h: 80, text: '项目' })));
    assert.equal(res.ok, true);
  }
  const syncRes = await host.call('board_sync_view', {
    expectedSession: taskA.session_id,
    viewContext: {
      selected: Array.from({ length: 800 }, (_, i) => `e${i + 1}`),
      selection: ['项目'],
      viewport: { x: 0, y: 0, w: 800, h: 600 },
      editing: null,
      edits: 2,
      dirty: true,
    },
  }, taskA);
  assert.equal(syncRes.ok, true);

  // 1. 4 KiB with 800 selected + dirty: trims viewContext while preserving dirty & reportedAt, no titleTruncated
  const o4 = await host.read(taskA, { op: 'outline', maxBytes: 4096 });
  assert.equal(o4.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(o4), 'utf8') <= 4096);
  assert.equal(o4.viewContextTruncated, true);
  assert.equal(o4.viewContext.dirty, true);
  assert.equal(typeof o4.viewContext.reportedAt, 'number');
  assert.ok(o4.viewContext.reportedAt > 0);
  assert.equal(Object.prototype.hasOwnProperty.call(o4.omitted, 'titleTruncated'), false);

  // 2. Oversized legal board/meta.title ('项目'.repeat(900) = 5400 UTF-8 bytes) under 4 KiB budget
  const longTitle = '项目'.repeat(900);
  const setMeta = await host.write([{ op: 'set', collection: 'board', doc_id: 'meta', data: { v: 1, title: longTitle, order: [] } }]);
  assert.equal(setMeta.ok, true);

  const o4Title = await host.read(taskA, { op: 'outline', maxBytes: 4096 });
  assert.equal(o4Title.ok, true);
  const o4TitleBytes = Buffer.byteLength(JSON.stringify(o4Title), 'utf8');
  assert.ok(o4TitleBytes <= 4096, `expected <= 4096 bytes with oversized title, got ${o4TitleBytes}`);
  assert.equal(o4Title.omitted.titleTruncated, true);
  assert.ok(typeof o4Title.title === 'string' && o4Title.title.endsWith('…') && o4Title.title.length < longTitle.length);
  assert.equal(o4Title.viewContextTruncated, true);
  assert.equal(o4Title.viewContext.dirty, true);
  assert.equal(typeof o4Title.viewContext.reportedAt, 'number');

  // 3. Stored board/meta.title is untouched (full read via get) and 64 KiB outline does NOT set titleTruncated
  const rawMeta = await host.read(taskA, { op: 'get', collection: 'board', doc_id: 'meta' });
  assert.equal(rawMeta.docs[0].data.title, longTitle);
  const o64Title = await host.read(taskA, { op: 'outline' });
  assert.equal(o64Title.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(o64Title), 'utf8') <= 65536);
  assert.equal(o64Title.title, longTitle);
  assert.equal(Object.prototype.hasOwnProperty.call(o64Title.omitted, 'titleTruncated'), false);
});

for (const mode of ['primary','sidecar','both','foreign','onlySidecar']) {
  test('N91 refresh owned snapshots after last delete: ' + mode, async t => {
    const host = fakeHost(t);
    const main = join(host.workdir, 'docs/board.md');
    const side = join(host.workdir, 'docs/board.whiteboard.md');
    const read = path => readFileSync(path, 'utf8');
    const foreign = '<!-- task-whiteboard:auto-sync board=0123456789abcdef seq=42 -->\n其他板';
    const protectedMain = mode === 'sidecar' ? '# 手写' : mode === 'foreign' ? foreign : null;
    mkdirSync(join(host.workdir, 'docs'), {recursive:true});
    if (protectedMain) writeFileSync(main, protectedMain);
    if (mode === 'primary') writeFileSync(side, foreign);
    const {boardKey} = await host.call('board_open');
    const add = await host.write([edit('set','e1',{type:'shape',x:0,y:0,text:'MDSYNC-TEST'})],localTask);
    assert.equal(add.mdSync, protectedMain ? 'sidecar' : 'written');
    const old = read(protectedMain ? side : main);
    assert.match(old,/MDSYNC-TEST/);
    if (mode === 'both') writeFileSync(side,old);
    if (mode === 'onlySidecar') require('node:fs').renameSync(main,side);
    const files = mode === 'both' ? [main,side] : [protectedMain || mode==='onlySidecar' ? side : main];
    const del = await host.write([edit('delete','e1',undefined,1)],localTask);
    assert.equal(del.ok,true);
    assert.equal(del.mdSync,files.includes(main) ? 'written' : 'sidecar');
    assert.equal((await host.call('board_open')).elementCount,0);
    assert.equal((await host.read(taskA,{op:'list',collection:'elements'})).docs.length,0);
    for (const path of files) {
      const md=read(path);
      assert.equal(md.split('\n')[0],`<!-- task-whiteboard:auto-sync board=${boardKey} seq=${del.seq} -->`);
      assert.match(md,/白板暂无元素/);
      assert.doesNotMatch(md,/MDSYNC-TEST/);
    }
    if (mode==='onlySidecar') assert.equal(existsSync(main),false);
    if (protectedMain) assert.equal(read(main),protectedMain);
    if (mode==='primary') assert.equal(read(side),foreign);
    await host.write([edit('set','e2',{type:'shape',x:0,y:0,text:'新内容'})],localTask);
    for (const path of files) assert.match(read(path),/新内容/);
  });
}

test('N91 batched clear keeps comments and claim-only skips; failed sync leaves board empty',async t=>{
  const host=fakeHost(t);
  const main=join(host.workdir,'docs/board.md');
  const read=()=>readFileSync(main,'utf8');
  await host.write([edit('set','claim-n91batch',{ids:['e1']},undefined,'board')],localTask);
  await newComment(host,{text:'仍待答复'});
  const ids=Array.from({length:50},(_,i)=>'e'+(i+1));
  for(const batch of [ids,['e51']]) await host.write(batch.map(id=>edit('set',id,{type:'shape',x:0,y:0,text:'旧数据'})),localTask);
  await host.write([edit('delete','e51',undefined,1)],localTask);
  assert.match(read(),/旧数据/);
  const del=await host.write(ids.map(id=>edit('delete',id,undefined,1)),localTask);
  assert.equal(del.mdSync,'written');
  assert.match(read(),/仍待答复/);
  assert.doesNotMatch(read(),/旧数据/);
  const clean=read();
  const release=await host.write([edit('delete','claim-n91batch',undefined,1,'board')],localTask);
  assert.equal(release.mdSync,'skipped');
  assert.equal(read(),clean);
  await host.write([edit('set','e52',{type:'shape',x:0,y:0,text:'旧数据'})],localTask);
  host.failFsWrites();
  const denied=await host.write([edit('delete','e52',undefined,1)],localTask);
  assert.equal(denied.ok,true);
  assert.equal(denied.mdSync,'failed');
  assert.notEqual(denied.mdSyncReason,'BOARD_EMPTY');
  assert.equal((await host.call('board_open')).elementCount,0);
});

test('N91 export refreshes a stale snapshot from an earlier empty board without creating a second file', async t => {
  const host = fakeHost(t);
  const main = join(host.workdir, 'docs/board.md');
  await host.write([edit('set', 'e1', { type: 'shape', x: 0, y: 0, text: '历史残留' })], localTask);
  const empty = await host.commit([edit('delete', 'e1', undefined, 1)]);
  assert.match(readFileSync(main, 'utf8'), /历史残留/);
  const result = await host.call('board_export', { dir: 'work/check-empty' }, localTask);
  assert.equal(result.md, 'written');
  assert.equal(result.count, 0);
  const text = readFileSync(main, 'utf8');
  assert.ok(text.split('\n')[0].endsWith(`seq=${empty.seq} -->`));
  assert.match(text, /白板暂无元素/);
  assert.doesNotMatch(text, /历史残留/);
  assert.equal(existsSync(join(host.workdir, 'docs/board.whiteboard.md')), false);
});

test('N91 an unreadable second path reports failure but does not block the owned snapshot', async t => {
  const host = fakeHost(t);
  const main = join(host.workdir, 'docs/board.md');
  const side = join(host.workdir, 'docs/board.whiteboard.md');
  await host.write([edit('set', 'e1', { type: 'shape', x: 0, y: 0, text: '待删除' })], localTask);
  mkdirSync(side);
  const result = await host.write([edit('delete', 'e1', undefined, 1)], localTask);
  assert.equal(result.ok, true);
  assert.equal(result.mdSync, 'failed');
  assert.ok(result.mdSyncReason);
  assert.match(readFileSync(main, 'utf8'), /白板暂无元素/);
  assert.doesNotMatch(readFileSync(main, 'utf8'), /待删除/);
  assert.ok(require('node:fs').statSync(side).isDirectory());
});
