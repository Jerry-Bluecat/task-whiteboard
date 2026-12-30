'use strict';
// 0.21.0 Windows 的项目路径：Cindy 给 C:/a/b。在哪个系统上都能跑，只查白板怎么认路径
const test = require('node:test'); const assert = require('node:assert/strict'); const { randomUUID, createHash } = require('node:crypto');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');
const P = 'C:/Users/ann/dev/周报 2026'; const BOT = 'C:/Users/ann/AppData/Roaming/Cindy/owners/o1/bots/kabi/workspace';
function env(t, shared) {
  const host = shared ?? createFakeHost(); if (!shared) t.after(() => host.close());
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
  assert.deepEqual(asked.filter(([method]) => method === 'wb/file').map(([method, params]) => [method, params.op, params.project]), [['wb/file', 'read', P], ['wb/file', 'open', P]]);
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
// 照 0.20 的样子造老板：编号写死成旧算法的结果，内容用别的文件夹写好再搬过去，不经过新的认写法
const LEGACY = { 'c:/Work/Docs': 'e0b7fdd7e7a29755', 'C:/Work/Docs': '10d64965340a85a0', 'c:/work/docs': '044d3565e2d853c1' };
async function legacy(host, dir, text, chat) {
  const folder = '/seed-' + randomUUID(); const to = chat ? key(JSON.stringify(['chat', dir, chat])) : LEGACY[dir] ?? key(dir);
  const moved = Object.create(host, { library: { value: request => host.library(JSON.parse(JSON.stringify(request).replaceAll(key(folder), to))) } });
  const callId = randomUUID(); host.activeCalls.add(callId);
  const { board, ...args } = note(text);
  const done = await createBoardBackend(moved, {}).handle({ tool: 'board_write', callId, args: { ...args, session_context: { session_id: 'old', workdir: folder, workdir_is_local: false, workdir_is_read_only: false } } });
  assert.equal(done.ok, true, JSON.stringify(done)); return to;
}
const textOf = async (call, dir, session) => JSON.stringify(await call(dir, 'board_read', { ...project, op: 'list' }, session));
test('0.20 的老板都找得回：小写盘符、只差大小写、磁盘上才是原来的写法', async t => {
  for (const [old, ...opens] of [['c:/Work/Docs', 'c:/Work/Docs', 'C:/Work/Docs', 'c:\\Work\\Docs', 'C:/Work/Docs/'], ['C:/Work/Docs', 'C:/Work/Docs', 'c:/Work/Docs']]) for (const first of opens) {
    const { call, host } = env(t); const id = await legacy(host, old, '老内容');
    assert.equal(id, LEGACY[old]);
    for (const dir of [first, ...opens]) assert.equal((await call(dir, 'board_open', project, 's-' + dir)).boardKey, id, `${old} ← ${first} ${dir}`);
    assert.match(await textOf(call, first, 's-' + first), /老内容/);
    const again = createBoardBackend(host, { taskBoards: true });
    assert.equal((await again.externalOp({ client: 'codex', project: 'C:/Work/Docs', access: 'ro', op: 'status', args: {}, deadlineAt: Date.now() + 9000 })).boardKey, id, '外部端、重启后也是它');
  }
  // 第一次就用另一种大小写打开：问一下磁盘上的真名，直接接到老板
  const { call, host } = env(t); const id = await legacy(host, P, '老内容');
  assert.equal((await call(P.toLowerCase(), 'board_open', project)).boardKey, id);
});
const DOWN = { '没起来': async () => { throw new Error('down'); }, '超时': async () => ({ ok: false, errorCode: 'TIMEOUT' }), '没权限': async () => ({ ok: false, errorCode: 'WORKDIR_FS_FAILED' }), '没回话': async () => undefined };
test('磁盘真名一时查不到：不拿空板顶上、也不让写；恢复后同一个路径接回老板，写入和重启后都在', async t => {
  for (const [why, down] of Object.entries(DOWN)) {
    const { call, host, backend } = env(t); const old = 'C:/Work/Docs'; const low = 'C:/work/docs'; const id = await legacy(host, old, 'OLD');
    host.node = { request: down };
    for (const [tool, args] of [['board_open', project], ['board_read', { ...project, op: 'list' }], ['board_write', note('NEW')]]) {
      const got = await call(low, tool, args).catch(error => ({ errorCode: error.code })); assert.equal(got.errorCode, 'PROJECT_UNCONFIRMED', why + tool);
    }
    const ask = () => backend.externalOp({ client: 'codex', project: low, access: 'ro', op: 'status', args: {}, deadlineAt: Date.now() + 9000 });
    assert.equal((await ask()).errorCode, 'PROJECT_UNCONFIRMED');
    // 对话自己的板不受连累；写过东西的项目板不用问磁盘
    assert.equal((await call(low, 'board_open', {}, 'fresh')).board, 'chat'); assert.equal((await call(low, 'board_open', { board: 'chat' }, 'fresh')).ok, true);
    assert.equal((await call(old, 'board_open', project, 'same')).boardKey, id);
    // 换一个后台（没见过老写法），先断后通，从头到尾只用同一个路径
    const second = env(t); const same = await legacy(second.host, old, 'OLD'); const real = async ({ method }) => (method === 'wb/dir' ? { ok: true, path: old } : { ok: false, errorCode: 'NOT_FOUND' });
    second.host.node = { request: down }; await assert.rejects(second.call(low, 'board_open', project), { code: 'PROJECT_UNCONFIRMED' });
    second.host.node = { request: real };
    assert.equal((await second.call(low, 'board_open', project)).boardKey, same, why);
    const { doc_id, ...rest } = note('NEW').writes[0]; assert.equal((await second.call(low, 'board_write', { ...project, writes: [{ ...rest, doc_id: 'e2' }] })).ok, true);
    const again = env(t, second.host); second.host.node = { request: down };
    const text = await textOf(again.call, low); assert.match(text, /OLD/); assert.match(text, /NEW/);
  }
});
test('文件夹暂时不在（盘没插上）：能用，但不记死；回来后同一个路径接回老板', async t => {
  const { call, host } = env(t); const id = await legacy(host, 'C:/Work/Docs', 'OLD');
  assert.equal((await call('C:/work/docs', 'board_open', project)).ok, true);
  host.node = { request: async () => ({ ok: true, path: 'C:/Work/Docs' }) };
  assert.equal((await call('C:/work/docs', 'board_open', project)).boardKey, id);
});
test('伙伴：查不到文件夹时说再试，不说没有；允许过的查不到也收得回', async t => {
  const { call, host } = env(t); const up = host.node; const ask = { board: 'project', project: P };
  host.node = { request: DOWN['没起来'] }; await assert.rejects(call(BOT, 'board_open', ask, 'k'), { code: 'PROJECT_UNCONFIRMED' });
  host.node = up; await call(BOT, 'board_open', ask, 'k'); const allow = action => call(BOT, 'board_page_project', { action, project: P, expectedSession: 'k' }, 'k');
  assert.equal((await allow('allow')).ok, true);
  const later = env(t, host); host.node = { request: DOWN['没起来'] };
  assert.equal((await later.call(BOT, 'board_page_project', { action: 'revoke', project: P, expectedSession: 'k' }, 'k')).ok, true);
  assert.equal((await later.call(BOT, 'board_read', { ...ask, op: 'list' }, 'k')).errorCode, 'PROJECT_GRANT_REQUIRED');
});
test('0.20 时两种写法各有内容：两块都留着，各按原来的写法打开，重启后也一样', async t => {
  const { call, host } = env(t); const ids = [];
  for (const dir of ['c:/Work/Docs', 'C:/Work/Docs', 'c:/work/docs']) ids.push([dir, await legacy(host, dir, '写在 ' + dir)]);
  for (const [dir, id] of [...ids, ...ids.toReversed()]) assert.equal((await call(dir, 'board_open', project, 's-' + dir)).boardKey, id, dir);
  const again = createBoardBackend(host, { taskBoards: true }); const callId = randomUUID(); host.activeCalls.add(callId);
  assert.equal((await again.handle({ tool: 'board_open', callId, args: { ...project, session_context: { session_id: 'z', workdir: 'c:/Work/Docs', workdir_is_local: true, workdir_is_read_only: false } } })).boardKey, LEGACY['c:/Work/Docs']);
});
test('0.20 时对话自己的板：小写盘符的也接得上', async t => {
  for (const dir of ['c:/Work/Docs', 'C:/Work/Docs']) {
    const { call, host } = env(t); const id = await legacy(host, dir, '对话里的老内容', JSON.stringify(['cindy', 'talk']));
    assert.equal((await call(dir, 'board_open', { board: 'chat' }, 'talk')).boardKey, id);
    assert.match(JSON.stringify(await call(dir, 'board_read', { board: 'chat', op: 'list' }, 'talk')), /对话里的老内容/);
  }
});
test('两个后台同时第一次打开同一个文件夹，用的是同一块', async t => {
  const { host } = env(t); const open = (backend, dir, n) => { const callId = randomUUID(); host.activeCalls.add(callId);
    return backend.handle({ tool: 'board_open', callId, args: { ...project, session_context: { session_id: 'b' + n, workdir: dir, workdir_is_local: true, workdir_is_read_only: false } } }); };
  const both = await Promise.all(['C:/Work/Docs', 'C:/work/docs'].map((dir, n) => open(createBoardBackend(host, { taskBoards: true }), dir, n)));
  assert.equal(both[0].boardKey, both[1].boardKey);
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
