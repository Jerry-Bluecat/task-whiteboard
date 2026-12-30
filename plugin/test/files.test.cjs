'use strict';
// 0.19.2 查看全文、打开原文件：中文名也行；只碰本项目，会运行的文件不直接打开
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const { randomUUID } = require('node:crypto');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');
const { startNode } = require('../../work/agy-preview/fake-node.cjs');
function env(t) {
  const host = createFakeHost(); const node = startNode();
  t.after(() => { node.stop(); host.close?.(); fs.rmSync(host.workdir, { recursive: true, force: true }); });
  host.node = node;
  const backend = createBoardBackend(host, { taskBoards: true });
  const call = async (tool, args, over = {}) => {
    const callId = randomUUID(); host.activeCalls.add(callId);
    try { return await backend.handle({ tool, callId, args: { ...args, session_context: { session_id: 'a', workdir: fs.realpathSync.native(host.workdir), workdir_is_local: true, workdir_is_read_only: false, ...over } } }); } finally { host.activeCalls.delete(callId); }
  };
  const put = (name, body) => { const to = path.join(host.workdir, name); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, body); return fs.realpathSync.native(to); };
  return { host, node, call, put, file: (action, name, over) => call('board_page_workdir_file', { expectedSession: 'a', action, path: name }, over) };
}
test('查看：中文名、带空格的都读得到全文，读的是磁盘上最新的', async t => {
  const { put, file } = env(t);
  put('docs/支点卡/1-客户 说明.md', '# 客户\n' + '字'.repeat(5000));
  const got = await file('text', 'docs/支点卡/1-客户 说明.md');
  assert.equal(got.ok, true); assert.equal(got.kind, 'markdown'); assert.equal(got.text.length, 5005);
  put('docs/支点卡/1-客户 说明.md', '改过了');
  assert.equal((await file('text', 'docs/支点卡/1-客户 说明.md')).text, '改过了');
  put('空.md', ''); assert.equal((await file('text', '空.md')).text, '');
});
test('查看：太长只给前面一段且不断在半个字上；看不了的类型只说看不了；读不到说清原因', async t => {
  const { host, put, file } = env(t);
  put('长.md', 'a' + '字'.repeat(300000));
  const long = await file('text', '长.md');
  assert.equal(long.cut, true); assert.ok(long.text.length > 170000 && !long.text.includes('\ufffd'));
  put('表.xlsx', Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 255])); put('页.html', '<h1>x</h1>');
  assert.equal((await file('text', '表.xlsx')).text, null); assert.equal((await file('text', '页.html')).text, null);
  assert.equal((await file('text', '没有.md')).errorCode, 'NOT_FOUND');
  for (const bad of ['../外面.md', '/etc/hosts', '.env', 'docs/.密钥.md']) assert.equal((await file('text', bad)).errorCode, 'PATH_INVALID', bad);
  fs.symlinkSync('/etc/hosts', path.join(host.workdir, '链接.md'));
  assert.equal((await file('text', '链接.md')).errorCode, 'PATH_INVALID');
  assert.equal((await file('text', '长.md', { workdir_is_local: false })).errorCode, 'WORKDIR_UNAVAILABLE');
});
test('打开原文件：文档直接打开；脚本、文件夹、没有默认应用的只在访达里选中；出项目的不开', { skip: process.platform === 'win32' && 'windows.test.cjs 里另测' }, async t => {
  const { host, node, put, file } = env(t);
  const md = put('docs/数据库.md', 'x'); const sh = put('跑.command', 'x'); const odd = put('没有应用.md', 'x');
  assert.deepEqual(await file('open', 'docs/数据库.md'), { ok: true, how: 'opened' });
  assert.deepEqual(await file('open', '跑.command'), { ok: true, how: 'revealed' });
  assert.deepEqual(await file('open', 'docs'), { ok: true, how: 'revealed' });
  assert.deepEqual(await file('open', '没有应用.md'), { ok: true, how: 'revealed' });
  const O = '/usr/bin/open';
  assert.deepEqual(node.opened(), [[O, md], [O, '-R', sh], [O, '-R', path.dirname(md)], [O, odd], [O, '-R', odd]]);
  fs.symlinkSync('/etc/hosts', path.join(host.workdir, '链接.md'));
  for (const bad of ['../x.md', '/etc/hosts', '链接.md']) assert.equal((await file('open', bad)).errorCode, 'PATH_INVALID', bad);
  assert.equal((await file('open', '没有.md')).errorCode, 'NOT_FOUND');
  assert.equal((await file('open', 'docs/数据库.md', { workdir_is_local: false })).errorCode, 'WORKDIR_UNAVAILABLE');
  assert.equal(node.opened().length, 5);
  host.node = null; assert.equal((await file('open', 'docs/数据库.md')).errorCode, 'NOT_SUPPORTED');
});
test('agent 放中文名文件卡、选文件列表都看得到中文名；后台进程不给 Cindy 任务写和删', async t => {
  const { host, node, call, put, file } = env(t);
  put('docs/数据库.md', '# 数据库\n616 条');
  assert.ok((await file('list', 'docs')).entries.some(entry => entry.path === 'docs/数据库.md'));
  const card = await call('board_file_card', { path: 'docs/数据库.md', x: 0, y: 0, board: undefined });
  assert.equal(card.ok, true, JSON.stringify(card));
  const saved = (await call('board_read', { op: 'get', collection: 'elements', doc_id: card.doc_id })).docs[0].data;
  assert.equal(saved.title, '数据库'); assert.match(saved.preview, /616 条/);
  const project = fs.realpathSync.native(host.workdir);
  for (const op of ['write', 'delete']) assert.equal((await node.request({ method: 'wb/file', params: { op, project, path: 'docs/board.md' } })).ok, false);
});
