'use strict';
// 0.21.0 Windows 的项目路径：Cindy 给 C:/a/b。在哪个系统上都能跑，只查白板怎么认路径
const test = require('node:test'); const assert = require('node:assert/strict'); const { randomUUID, createHash } = require('node:crypto');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');
const P = 'C:/Users/ann/dev/周报 2026'; const BOT = 'C:/Users/ann/AppData/Roaming/Cindy/owners/o1/bots/kabi/workspace';
function env(t) {
  const host = createFakeHost(); t.after(() => host.close());
  const asked = [];
  host.node = { request: async ({ method, params }) => { asked.push([method, params]);
    return method === 'wb/dir' && params.path.toLowerCase() === P.toLowerCase() ? { ok: true, path: P } : { ok: false, errorCode: 'NOT_FOUND' }; } };
  const backend = createBoardBackend(host, { taskBoards: true });
  const call = async (workdir, tool, args = {}, session = 's1') => { const callId = randomUUID(); host.activeCalls.add(callId);
    try { return await backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir, workdir_is_local: true, workdir_is_read_only: false } } }); } finally { host.activeCalls.delete(callId); } };
  return { call, asked };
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
