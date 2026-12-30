'use strict';
// 0.21.0 Windows 的项目路径：Cindy 给 C:/a/b。在哪个系统上都能跑，只查白板怎么认路径
const test = require('node:test'); const assert = require('node:assert/strict'); const { randomUUID, createHash } = require('node:crypto');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');
const P = 'C:/Users/ann/dev/周报 2026'; const BOT = 'C:/Users/ann/AppData/Roaming/Cindy/owners/o1/bots/kabi/workspace';
function env(t, host = createFakeHost()) {
  t.after(() => host.close());
  const asked = [];
  host.node = { request: async ({ method, params }) => { asked.push([method, params]);
    return method === 'wb/dir' && params.path.toLowerCase() === P.toLowerCase() ? { ok: true, path: P } : { ok: false, errorCode: 'NOT_FOUND' }; } };
  const backend = createBoardBackend(host, { taskBoards: true });
  const call = async (workdir, tool, args = {}, session = 's1') => { const callId = randomUUID(); host.activeCalls.add(callId);
    try { return await backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir, workdir_is_local: true, workdir_is_read_only: false } } }); } finally { host.activeCalls.delete(callId); } };
  return { call, asked, backend, host };
}
const project = { board: 'project' };
test('同一个 Windows 文件夹的几种写法是同一块板，名字只写最后一段；0.20 用过的板接得上', async t => {
  const { call } = env(t);
  const first = await call(P, 'board_open', project);
  assert.equal(first.where, '项目：周报 2026');
  assert.equal(first.boardKey, createHash('sha256').update(P).digest('hex').slice(0, 16));
  for (const same of [P + '/', P.replaceAll('/', '\\'), P.replaceAll('/', '\\') + '\\', 'c' + P.slice(1), '\\\\?\\' + P.replaceAll('/', '\\')]) assert.equal((await call(same, 'board_open', project, 's-' + same)).boardKey, first.boardKey, same);
  assert.notEqual((await call('D' + P.slice(1), 'board_open', project, 'd')).boardKey, first.boardKey);
  const chat = await call(P, 'board_open', { board: 'chat' }); assert.equal((await call(P.replaceAll('/', '\\'), 'board_open', { board: 'chat' })).boardKey, chat.boardKey);
});
test('伙伴在 Windows 上认得出来，能请求写某个项目，允许以后记得住', async t => {
  const { call } = env(t);
  assert.equal((await call(BOT.replaceAll('/', '\\'), 'board_open', {}, 'k')).where, '伙伴自己的');
  const back = P.replaceAll('/', '\\').toLowerCase();
  const asked = await call(BOT, 'board_open', { board: 'project', project: back }, 'k');
  assert.deepEqual([asked.errorCode, asked.project, asked.where], ['PROJECT_GRANT_REQUIRED', P, '项目：周报 2026']);
  assert.equal((await call(BOT, 'board_page_project', { action: 'allow', project: P, expectedSession: 'k' }, 'k')).ok, true);
  assert.equal((await call(BOT, 'board_open', { board: 'project', project: P }, 'k')).project, P);
  assert.equal((await call(BOT, 'board_open', {}, 'k')).project, P);
  for (const bad of ['C:', 'C:/', 'C:foo', 'C:/a/../b', 'C:/a//b', 'C:/a./b', 'C:/a:b', '//server/share/x', '\\\\server\\share\\x']) assert.equal((await call(BOT, 'board_open', { board: 'project', project: bad }, 'k')).errorCode, 'INVALID_ARGS', bad);
});
test('中文名文件交给后台进程时，用的是同一种项目写法', async t => {
  const { call, asked } = env(t);
  await call(P.replaceAll('/', '\\'), 'board_page_workdir_file', { expectedSession: 's1', action: 'text', path: 'docs/计划.md' });
  await call(P.replaceAll('/', '\\'), 'board_page_workdir_file', { expectedSession: 's1', action: 'open', path: 'docs/计划.md' });
  assert.deepEqual(asked.map(([method, params]) => [method, params.op, params.project]), [['wb/file', 'read', P], ['wb/file', 'open', P]]);
});
const key = dir => createHash('sha256').update(dir).digest('hex').slice(0, 16);
const note = text => ({ ...project, writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'text', x: 0, y: 0, text } }] });
test('只差大小写是同一个项目：同一块板，外部端也一样；重启后还是同一块', async t => {
  const { call, backend, host } = env(t); const low = P.toLowerCase().replace(/^c/, 'C');
  const first = await call(P, 'board_open', project);
  assert.equal((await call(low, 'board_open', project, 's2')).boardKey, first.boardKey);
  assert.equal((await call(low, 'board_write', note('小写进来写的'), 's2')).ok, true);
  assert.ok(JSON.stringify(await call(P, 'board_read', { ...project, op: 'list' })).includes('小写进来写的'));
  const ask = dir => backend.externalOp({ client: 'codex', project: dir, access: 'ro', op: 'status', args: {}, deadlineAt: Date.now() + 9000 });
  assert.equal((await ask(P.toUpperCase())).boardKey, first.boardKey);
  const again = createBoardBackend(host, { taskBoards: true });
  assert.equal((await again.externalOp({ client: 'codex', project: low, access: 'ro', op: 'status', args: {}, deadlineAt: Date.now() + 9000 })).boardKey, first.boardKey);
});
test('0.20 时两种写法各写过东西：升级后两块都在；只写过一块的，另一种写法也接到那块', async t => {
  const { call, host } = env(t); const Q = 'C:/Work/Docs'; const low = 'C:/work/docs'; const other = 'C:/WORK/docs';
  // 照 0.20 的样子：两块板都有内容，还没有写法登记
  const put = async (dir, text) => { const old = createBoardBackend(host, {}); const callId = randomUUID(); host.activeCalls.add(callId); const { board, ...args } = note(text);
    const done = await old.handle({ tool: 'board_write', callId, args: { ...args, session_context: { session_id: 'old', workdir: dir, workdir_is_local: true, workdir_is_read_only: false } } }); assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal((await host.library({ op: 'db.exec', dbPath: 'task-boards.sqlite', sql: 'DELETE FROM project_dir' })).ok, true); };
  await put(Q, 'x');
  assert.equal((await call(low, 'board_open', project)).boardKey, key(low), '还没见过另一种写法');
  assert.equal((await call(Q, 'board_open', project, 's2')).boardKey, key(Q));
  assert.equal((await call(low, 'board_open', project)).boardKey, key(Q), '空的那块并到有内容的那块');
  assert.equal((await call(other, 'board_open', project, 's3')).boardKey, key(Q));
  const two = ['C:/Two/Boards', 'C:/two/boards']; for (const dir of two) await put(dir, dir);
  for (const dir of [...two, ...two]) assert.equal((await call(dir, 'board_open', project, 's4')).boardKey, key(dir), '各有内容，都留着');
});
test('伙伴点名项目时只差大小写：已允许的不再问一遍', async t => {
  const { call } = env(t);
  await call(BOT, 'board_open', { board: 'project', project: P }, 'k');
  await call(BOT, 'board_page_project', { action: 'allow', project: P, expectedSession: 'k' }, 'k');
  assert.equal((await call(BOT, 'board_open', { board: 'project', project: P.toUpperCase() }, 'k')).project, P);
  assert.equal((await call(BOT, 'board_open', { board: 'project', project: BOT.toLowerCase().replace(/^c/, 'C') }, 'k')).where, '伙伴自己的');
});
test('普通任务：写法不规范的文件夹不开板；盘符根和网络共享里的任务照样能用', async t => {
  const { call } = env(t);
  for (const bad of ['C:/nul', 'C:/a/../b', 'C:/a//b', 'C:\\a\\.\\b', 'C:/a./b', 'C:/a:b', 'C:/x/COM1.txt', '//server/share/..', '\\\\?\\C:\\a\\..\\b']) for (const board of ['project', 'chat']) assert.equal((await call(bad, 'board_open', { board })).errorCode, 'WORKDIR_UNAVAILABLE', bad);
  for (const good of ['D:/', 'D:\\', '//server/share/x', '\\\\server\\share\\x']) assert.equal((await call(good, 'board_open', project)).ok, true, good);
  assert.equal((await call('//Server/share/X', 'board_open', project)).boardKey, key('//server/share/x'));
});
test('交接检查工具：同一个 Windows 文件夹的几种写法算出同一个编号', () => {
  const { computeBoardKey } = require('../../handoff/verifier.cjs'); const back = P.replaceAll('/', '\\');
  for (const same of [P, P + '/', back, back + '\\', 'c' + P.slice(1), '\\\\?\\' + back]) assert.equal(computeBoardKey(same), key(P), same);
});
