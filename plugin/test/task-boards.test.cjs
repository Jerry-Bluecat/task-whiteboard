'use strict';
// 0.17.0：每个 Cindy 任务默认一块自己的板，项目另有一块共用的
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createBoardBackend, RESULT_TEXT_FOR_TEST: text } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

function env(t) {
  const host = createFakeHost();
  t.after(() => host.close());
  let backend = createBoardBackend(host, { taskBoards: true });
  const call = async (session, tool, args = {}, over = {}) => {
    const callId = randomUUID();
    host.activeCalls.add(callId);
    const session_context = { session_id: session, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false, ...over };
    try { return await backend.handle({ tool, callId, args: { ...args, session_context } }); } finally { host.activeCalls.delete(callId); }
  };
  return { host, call, restart(options = { taskBoards: true }) { backend = createBoardBackend(host, options); } };
}
const set = (id, value) => ({ writes: [{ op: 'set', collection: 'elements', doc_id: id, data: { type: 'shape', x: 0, y: 0, w: 200, h: 100, text: value } }] });
const texts = async (call, session, args = {}) => Object.fromEntries((await call(session, 'board_read', { op: 'list', ...args })).docs
  .filter(doc => doc.collection === 'elements').map(doc => [doc.doc_id, doc.data.text]));

test('新任务各用各的板：互不相见、不写项目快照；换到项目共用后几个任务是同一块，重启后还记得', async t => {
  const { host, call, restart } = env(t);
  const a = await call('task-a', 'board_open');
  const b = await call('task-b', 'board_open');
  assert.equal(a.board, 'chat');
  assert.notEqual(a.boardKey, b.boardKey);
  assert.equal((await call('task-a', 'board_write', set('e1', '甲画的'))).mdSync, 'skipped');
  assert.deepEqual(await texts(call, 'task-b'), {});
  assert.equal(host.fsCalls.filter(item => item.op === 'write').length, 0);
  const shared = await call('task-a', 'board_open', { board: 'project' });
  assert.equal(shared.board, 'project');
  assert.equal((await call('task-a', 'board_write', set('e1', '共用的'))).mdSync, 'written');
  assert.equal((await call('task-b', 'board_open', { board: 'project' })).boardKey, shared.boardKey);
  assert.deepEqual(await texts(call, 'task-b'), { e1: '共用的' });
  restart();
  assert.equal((await call('task-a', 'board_open')).boardKey, shared.boardKey);
  const back = await call('task-a', 'board_open', { board: 'chat' });
  assert.equal(back.boardKey, a.boardKey);
  assert.deepEqual(await texts(call, 'task-a'), { e1: '甲画的' });
});

test('老任务：以前在共用板上写过的，升级后还打开那块；没写过的用自己的，并提示共用板有内容', async t => {
  const { call, restart } = env(t);
  restart({});
  const old = await call('old-task', 'board_open');
  assert.equal(old.board, undefined);
  await call('old-task', 'board_write', set('e1', '老内容'));
  restart();
  const again = await call('old-task', 'board_open');
  assert.deepEqual([again.board, again.boardKey], ['project', old.boardKey]);
  const fresh = await call('new-task', 'board_open');
  assert.deepEqual([fresh.board, fresh.elementCount, fresh.projectBoard], ['chat', 0, { elementCount: 1, progress: false }]);
  assert.match(text('board_open', fresh), /这个项目的白板有 1 个元素/);
  const handoff = await call('new-task', 'board_read', { op: 'handoff' });
  assert.equal(handoff.projectBoard.elementCount, 1);
  assert.match(text('board_read', handoff), /board_open\(\{ board: "project" \}\)/);
});

test('项目进度和接手只写在共用板：在自己的板上直接拒绝并说清怎么做', async t => {
  const { call } = env(t);
  for (const [tool, args] of [['board_progress', { boardKey: 'x', expectedSeq: 0 }], ['board_checkpoint', { action: 'enable' }]]) {
    const res = await call('task-a', tool, args);
    assert.equal(res.errorCode, 'PROJECT_BOARD_REQUIRED');
    assert.match(text(tool, res), /board: "project"/);
  }
  await call('task-a', 'board_open', { board: 'project' });
  assert.notEqual((await call('task-a', 'board_progress', { boardKey: 'x', expectedSeq: 0 })).errorCode, 'PROJECT_BOARD_REQUIRED');
});

test('用户在页面换板后，agent 没重新读就写会被拦；读过再写就进新的那块', async t => {
  const { call, restart } = env(t);
  await call('task-a', 'board_write', set('e1', '自己的'));
  const page = await call('task-a', 'board_open', { expectedSession: 'task-a', board: 'project' });
  assert.equal(page.board, 'project');
  const blocked = await call('task-a', 'board_write', set('e2', '写错地方'));
  assert.deepEqual([blocked.errorCode, blocked.board], ['BOARD_SWITCHED', 'project']);
  assert.match(text('board_write', blocked), /这次没有写入/);
  assert.equal((await call('task-a', 'board_write', set('e2', '还是没读'))).errorCode, 'BOARD_SWITCHED');
  // 没真的读到内容的调用都不算读过；插件重启也不算
  for (const [tool, args] of [['board_import_image', { path: 'no.png' }], ['board_export', {}], ['board_read_image', { doc_ids: ['e9'] }]]) {
    assert.equal((await call('task-a', tool, args)).errorCode, 'BOARD_SWITCHED', tool);
  }
  assert.equal((await call('task-a', 'board_read', { op: 'zzz' })).ok, false);
  restart();
  assert.equal((await call('task-a', 'board_write', set('e2', '重启后'))).errorCode, 'BOARD_SWITCHED');
  assert.deepEqual(await texts(call, 'task-a', { board: 'project' }), {});
  assert.equal((await call('task-a', 'board_read', { op: 'list' })).ok, true);
  assert.equal((await call('task-a', 'board_write', set('e2', '对了'))).ok, true);
  assert.deepEqual(await texts(call, 'task-a', { board: 'chat' }), { e1: '自己的' });
});

test('页面的每次调用都写明是哪块：agent 换了板，页面没存完的仍进原来那块，并马上知道换了', async t => {
  const { call } = env(t);
  const pin = { expectedSession: 'task-a', board: 'chat' };
  await call('task-a', 'board_open', { expectedSession: 'task-a' });
  const waiting = call('task-a', 'board_watch', { ...pin, sinceSeq: 0, waitMs: 20000 });
  const from = Date.now();
  await new Promise(resolve => setTimeout(resolve, 50));
  await call('task-a', 'board_open', { board: 'project' });
  const { nowBoard, nowWhere } = await waiting;
  assert.equal(nowBoard, 'project'); // 升级前就开着的页面只认这个字符串
  assert.match(nowWhere, /^项目：/);
  assert.ok(Date.now() - from < 3000);
  const saved = await call('task-a', 'board_page_commit', { ...pin, ...set('e1', '页面上没存完的') });
  assert.equal(saved.ok, true);
  assert.deepEqual(await texts(call, 'task-a', { board: 'chat' }), { e1: '页面上没存完的' });
  assert.deepEqual(await texts(call, 'task-a', { board: 'project' }), {});
  assert.equal((await call('task-a', 'board_open', { expectedSession: 'task-b', board: 'project' })).errorCode, 'TASK_CONTEXT_CHANGED');
});

test('没有项目文件夹的任务照旧；board 填错不写；记不住选择时报错，不会悄悄换到另一块', async t => {
  const { host, call, restart } = env(t);
  const loose = await call('task-x', 'board_open', {}, { workdir: null });
  assert.deepEqual([loose.boardKey, loose.board], ['s-task-x', undefined]);
  assert.equal((await call('task-a', 'board_open', { board: 'mine' })).errorCode, 'INVALID_ARGS');
  const library = host.library;
  restart();
  host.library = request => (request.dbPath === 'task-boards.sqlite' ? Promise.resolve({ ok: false, errorCode: 'DB_ERROR' }) : library(request));
  await assert.rejects(call('task-b', 'board_write', set('e1', 'x')));
  host.library = library;
  assert.equal((await call('task-b', 'board_write', set('e1', 'x'))).ok, true);
});

test('换到打不开的板：不记住、换得回来；共用板坏了不连累自己的板', async t => {
  const { host, call } = env(t);
  const { boardKey } = await call('task-b', 'board_open', { board: 'project' });
  await call('task-a', 'board_open', { board: 'chat' });
  const library = host.library;
  host.library = request => ((request.dbPath ?? request.path ?? '').includes(boardKey) ? Promise.resolve({ ok: false, errorCode: 'DB_ERROR' }) : library(request));
  await assert.rejects(call('task-a', 'board_open', { expectedSession: 'task-a', board: 'project' }));
  const own = await call('task-a', 'board_open');
  assert.deepEqual([own.ok, own.board, own.projectBoard], [true, 'chat', undefined]);
  assert.equal((await call('task-b', 'board_open', { board: 'chat' })).board, 'chat');
  assert.equal((await call('task-new', 'board_open', { board: 'chat' })).board, 'chat');
});

test('用户换过去又换回来、或 agent 还没碰过白板：不拦', async t => {
  const { call } = env(t);
  const flip = board => call('task-a', 'board_open', { expectedSession: 'task-a', board });
  await flip('project');
  await flip('chat');
  assert.equal((await call('task-a', 'board_write', set('e1', '第一次写'))).ok, true);
  await flip('project');
  await flip('chat');
  assert.equal((await call('task-a', 'board_write', set('e2', '接着写'))).ok, true);
});

test('几乎同时换两次，留下后一次；升级前就开着的旧页面（不写是哪块）仍存进共用板', async t => {
  const { call } = env(t);
  await call('task-a', 'board_open');
  await Promise.all(['project', 'chat'].map(board => call('task-a', 'board_open', { expectedSession: 'task-a', board })));
  assert.equal((await call('task-a', 'board_open')).board, 'chat');
  // 反过来也一样
  await Promise.all(['chat', 'project'].map(board => call('task-a', 'board_open', { expectedSession: 'task-a', board })));
  assert.equal((await call('task-a', 'board_open')).board, 'project');
  assert.equal((await call('task-c', 'board_page_commit', { expectedSession: 'task-c', ...set('e1', '旧页面写的') })).ok, true);
  assert.deepEqual(await texts(call, 'task-c', { board: 'project' }), { e1: '旧页面写的' });
});

test('对话里的卡：不知道是哪个对话时由后台告诉，之后照样核对；打开它不算 agent 看过', async t => {
  const { call } = env(t);
  const card = await call('task-a', 'board_open', { expectedSession: '' });
  assert.equal(card.ok, true);
  assert.equal(card.session, 'task-a');
  assert.ok(card.places.length);
  assert.equal((await call('task-a', 'board_open', { expectedSession: 'task-a' })).session, undefined);
  // 只有打开能用空的；别的页面操作和认错对话的照旧拦下
  for (const expectedSession of ['', 'task-b', undefined]) {
    assert.equal((await call('task-a', 'board_page_share', { expectedSession, action: 'text' })).errorCode, 'TASK_CONTEXT_CHANGED');
  }
  assert.equal((await call('task-a', 'board_open', { expectedSession: 'task-b' })).errorCode, 'TASK_CONTEXT_CHANGED');
  // agent 看着自己的板，用户换到项目板：卡片重开不能替 agent 解除「先读再写」
  await call('task-a', 'board_open');
  await call('task-a', 'board_open', { expectedSession: 'task-a', board: 'project' });
  await call('task-a', 'board_open', { expectedSession: '' });
  assert.equal((await call('task-a', 'board_write', set('e1', '没先看'))).errorCode, 'BOARD_SWITCHED');
});
