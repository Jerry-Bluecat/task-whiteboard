'use strict';
// 0.18.0：内容归谁，就写在谁的白板上——对话的、项目的、伙伴的；伙伴写别的项目要用户点一次「允许」
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { createBoardBackend, RESULT_TEXT_FOR_TEST: text } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const HOME = '/Users/x/Library/Application Support/Cindy/owners/o1/bots/kabi/workspace';
const OTHER_HOME = HOME.replace('kabi', 'mori');
const P = '/Users/x/dev/红人项目';
const keyOf = dir => createHash('sha256').update(dir).digest('hex').slice(0, 16);

function env(t) {
  const host = createFakeHost();
  t.after(() => host.close());
  const dirs = new Map([[P, P], [P.replace('/dev/', '/DEV/'), P], [OTHER_HOME, OTHER_HOME]]);
  host.node = { request: async ({ method, params }) => (method === 'wb/dir' && dirs.has(params.path) ? { ok: true, path: dirs.get(params.path) } : { ok: false, errorCode: 'NOT_FOUND' }) };
  let backend = createBoardBackend(host, { taskBoards: true });
  const callIn = workdir => async (session, tool, args = {}) => {
    const callId = randomUUID();
    host.activeCalls.add(callId);
    try {
      return await backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir, workdir_is_local: true, workdir_is_read_only: false } } });
    } finally { host.activeCalls.delete(callId); }
  };
  const bot = callIn(HOME);
  const page = (session, tool, args = {}, call = bot) => call(session, tool, { ...args, expectedSession: session });
  // 伙伴先要、用户再点
  const allow = async (session = 'k1', project = P) => { await bot(session, 'board_open', { project }); return page(session, 'board_page_project', { action: 'allow', project }); };
  return { host, bot, page, allow, dirs, callIn, inProject: callIn(P), restart(options = { taskBoards: true }) { backend = createBoardBackend(host, options); } };
}
const set = (id, value) => ({ writes: [{ op: 'set', collection: 'elements', doc_id: id, data: { type: 'shape', x: 0, y: 0, w: 200, h: 100, text: value } }] });
const texts = async (call, session, args = {}) => Object.fromEntries((await call(session, 'board_read', { op: 'list', ...args })).docs
  .filter(doc => doc.collection === 'elements').map(doc => [doc.doc_id, doc.data.text]));
const to = { project: P };

test('名字说清是谁的：只在这个对话、项目：X、伙伴自己的；写完的结果和文字都带上', async t => {
  const { bot, inProject } = env(t);
  assert.equal((await inProject('t1', 'board_open')).where, '只在这个对话');
  assert.equal((await inProject('t1', 'board_open', { board: 'project' })).where, '项目：红人项目');
  assert.equal((await bot('k1', 'board_open')).where, '伙伴自己的');
  const drawn = await inProject('t1', 'board_draw', { modules: [{ key: 'top', kind: 'hero', title: '结论' }] });
  assert.equal(drawn.where, '项目：红人项目');
  assert.equal((await inProject('t1', 'board_read', { op: 'handoff' })).where, '项目：红人项目');
});

test('每位伙伴只有一块自己的：几个对话是同一块，点名要对话的那块也还是它', async t => {
  const { bot, callIn } = env(t);
  const a = await bot('k1', 'board_open');
  assert.deepEqual([a.board, a.boardKey], ['project', keyOf(HOME)]);
  await bot('k1', 'board_write', set('e1', '卡比在忙什么'));
  assert.deepEqual(await texts(bot, 'k2'), { e1: '卡比在忙什么' });
  assert.equal((await bot('k2', 'board_open', { board: 'chat' })).boardKey, a.boardKey);
  assert.notEqual((await callIn(OTHER_HOME)('m1', 'board_open')).boardKey, a.boardKey);
});

test('0.17 时伙伴在对话里画过的不丢：默认回到自己那块，菜单里还能打开旧的', async t => {
  const { host, bot, page, restart } = env(t);
  // 按 0.17 的算法直接写进那块对话板
  const old = createHash('sha256').update(JSON.stringify(['chat', HOME, JSON.stringify(['cindy', 'k1'])])).digest('hex').slice(0, 16);
  assert.deepEqual((await page('k1', 'board_open')).places.map(place => place.title), ['伙伴自己的']);
  await page('k1', 'board_page_commit', { board: 'chat', ...set('e1', '旧内容') });
  restart();
  const now = await page('k1', 'board_open');
  assert.deepEqual([now.where, now.places.map(place => place.title)], ['伙伴自己的', ['伙伴自己的', '只在这个对话']]);
  const back = await page('k1', 'board_open', { board: 'chat' });
  assert.deepEqual([back.boardKey, back.where], [old, '只在这个对话']);
  assert.deepEqual(await texts(bot, 'k1'), { e1: '旧内容' });
  assert.ok(host.libraryCalls.length);
});

test('伙伴写别的项目：没允许前打不开、什么都不写；用户点一次就行，写进去的就是项目里那块', async t => {
  const { host, bot, page, inProject, allow, restart } = env(t);
  await inProject('t1', 'board_open', { board: 'project' });
  await inProject('t1', 'board_write', set('e1', '项目里写的'));
  const waiting = (await page('k1', 'board_open'), page('k1', 'board_watch', { board: 'project', sinceSeq: 0, waitMs: 20000 }));
  const from = Date.now();
  await new Promise(resolve => setTimeout(resolve, 50));
  const refused = await bot('k1', 'board_open', to);
  assert.deepEqual([refused.errorCode, refused.where, refused.project], ['PROJECT_GRANT_REQUIRED', '项目：红人项目', P]);
  assert.match(text('board_open', refused), /点顶上的「允许」/);
  assert.deepEqual((await waiting).ask, { project: P, where: '项目：红人项目' });
  assert.ok(Date.now() - from < 3000, '页面要马上看到');
  assert.deepEqual((await page('k1', 'board_open')).ask, { project: P, where: '项目：红人项目' });
  assert.equal((await bot('k1', 'board_open')).where, '伙伴自己的');
  assert.equal((await page('k1', 'board_page_commit', { board: 'project', ...to, ...set('e9', '没允许') })).errorCode, 'PROJECT_GRANT_REQUIRED');

  assert.equal((await allow()).ok, true);
  assert.equal((await page('k1', 'board_open')).ask, undefined);
  const opened = await bot('k1', 'board_open', to);
  assert.deepEqual([opened.boardKey, opened.where, opened.project], [keyOf(P), '项目：红人项目', P]);
  const wrote = await bot('k1', 'board_write', set('e2', '卡比写的'));
  assert.deepEqual([wrote.ok, wrote.where, wrote.mdSync, wrote.mdSyncReason], [true, '项目：红人项目', 'skipped', 'OTHER_PROJECT']);
  assert.equal(host.fsCalls.filter(item => item.op === 'write' && item.at > from).length, 0);
  assert.deepEqual(await texts(inProject, 't1'), { e1: '项目里写的', e2: '卡比写的' });
  // 记得住；他的别的对话也不用再点，但仍从自己那块开始
  restart();
  assert.equal((await bot('k1', 'board_open')).where, '项目：红人项目');
  assert.equal((await bot('k2', 'board_open')).where, '伙伴自己的');
  assert.equal((await bot('k2', 'board_open', to)).ok, true);
  assert.equal((await bot('k1', 'board_open', { board: 'project' })).where, '伙伴自己的');
  assert.deepEqual(await texts(bot, 'k1'), {});
});

test('项目进度能由伙伴更新；要读写那个项目文件夹的事说清做不了', async t => {
  const { bot, page, allow } = env(t);
  await allow();
  const { boardKey, seq } = await bot('k1', 'board_open', to);
  const made = await bot('k1', 'board_progress', { boardKey, expectedSeq: seq, project: '红人', goal: '跑通', specVersion: 'r1', stage: '分批做', conclusion: '第一批做完',
    nextStep: '第二批', owner: '卡比', pending: '无', verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证' });
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(made.where, '项目：红人项目');
  for (const [tool, args] of [['board_checkpoint', { action: 'enable' }], ['board_export', {}], ['board_file_card', { path: 'a.md', x: 0, y: 0 }]]) {
    const res = await bot('k1', tool, args);
    assert.equal(res.errorCode, 'PROJECT_TASK_REQUIRED', tool);
    assert.match(text(tool, res), /在那个项目里开任务/);
  }
  assert.equal((await page('k1', 'board_page_workdir_file', { board: 'project', ...to, action: 'list' })).errorCode, 'PROJECT_TASK_REQUIRED');
});

test('收回允许：马上写不进去，回到自己的板；写过的内容还在', async t => {
  const { bot, page, inProject, allow } = env(t);
  await allow();
  await bot('k1', 'board_open', to);
  await bot('k1', 'board_write', set('e1', '卡比写的'));
  const { seq } = await page('k1', 'board_open');
  const waiting = page('k1', 'board_watch', { board: 'project', ...to, sinceSeq: seq, waitMs: 20000 });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal((await page('k1', 'board_page_project', { action: 'revoke', project: P })).ok, true);
  const told = await waiting;
  assert.deepEqual([told.nowBoard, told.nowWhere, told.revoked], ['project', '伙伴自己的', true]);
  assert.equal((await page('k1', 'board_page_commit', { board: 'project', ...to, ...set('e2', '收回后') })).errorCode, 'PROJECT_GRANT_REQUIRED');
  assert.equal((await bot('k1', 'board_write', set('e2', '收回后'))).errorCode, 'BOARD_SWITCHED');
  assert.equal((await bot('k1', 'board_open')).where, '伙伴自己的');
  assert.equal((await bot('k1', 'board_open', to)).errorCode, 'PROJECT_GRANT_REQUIRED');
  await inProject('t1', 'board_open', { board: 'project' });
  assert.deepEqual(await texts(inProject, 't1'), { e1: '卡比写的' });
});

test('打不开的几种：普通任务换不到别的项目、别人的伙伴板、写错的路径；大小写按真的来', async t => {
  const { bot, page, inProject, allow } = env(t);
  assert.equal((await inProject('t1', 'board_open', { project: '/Users/x/dev/另一个' })).errorCode, 'PROJECT_NOT_ALLOWED');
  assert.equal((await inProject('t1', 'board_open', to)).where, '项目：红人项目'); // 点名自己的项目就是换到项目的板
  assert.equal((await page('t1', 'board_page_project', { action: 'allow', project: HOME }, inProject)).errorCode, 'PROJECT_NOT_ALLOWED');
  assert.equal((await bot('k1', 'board_open', { project: OTHER_HOME })).errorCode, 'PROJECT_NOT_ALLOWED');
  assert.equal((await allow('k1', OTHER_HOME)).errorCode, 'PROJECT_NOT_ALLOWED');
  assert.equal((await bot('k1', 'board_open', { project: '/Users/x/dev/没有这个' })).errorCode, 'PROJECT_NOT_FOUND');
  for (const project of ['dev/x', '/a/../b', '', 3]) assert.equal((await bot('k1', 'board_open', { project })).errorCode, 'INVALID_ARGS');
  assert.equal((await bot('k1', 'board_open', { board: 'chat', ...to })).errorCode, 'INVALID_ARGS');
  assert.equal((await bot('k1', 'board_open', { project: HOME + '/' })).where, '伙伴自己的');
  assert.equal((await bot('k1', 'board_open', { project: P.replace('/dev/', '/DEV/') + '/' })).project, P);
  assert.equal((await page('k1', 'board_page_project', { action: 'deny', project: P })).ok, true);
  assert.equal((await page('k1', 'board_open')).ask, undefined);
  assert.equal((await bot('k1', 'board_page_project', { action: 'allow', project: P, expectedSession: 'k2' })).errorCode, 'TASK_CONTEXT_CHANGED');
});

test('工作进程核文件夹：在才认，大小写换成真的，文件和不存在的不认', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dir-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const real = path.join(fs.realpathSync.native(home), 'My项目').replace(/^[A-Z]:.*/, dir => dir.replaceAll('\\', '/'));
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'a.txt'), 'x');
  const child = spawn(process.execPath, [path.join(__dirname, '../node/worker.cjs')], { env: { HOME: home, PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  const lines = require('node:readline').createInterface({ input: child.stdout });
  const replies = new Map();
  lines.on('line', line => { const msg = JSON.parse(line); replies.get(msg.id)?.(msg.result); });
  let id = 0;
  const ask = dir => new Promise(resolve => { replies.set(++id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'wb/dir', params: { path: dir } })}\n`); });
  assert.deepEqual(await ask(real), { ok: true, path: real });
  if (fs.existsSync(real.replace('My', 'my'))) assert.deepEqual(await ask(real.replace('My', 'my')), { ok: true, path: real });
  assert.equal((await ask(path.join(real, 'a.txt'))).ok, false);
  assert.equal((await ask(path.join(real, '没有'))).ok, false);
  assert.equal((await ask('../x')).ok, false);
});

test('收回和写入撞在一起：说收回成功以后，没有一条还能写进去', async t => {
  const { host, bot, page, inProject, allow } = env(t);
  await allow();
  await bot('k1', 'board_open', to);
  const library = host.library;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let held = false;
  host.library = async request => { // 第一笔卡在落盘前
    if (!held && request.op === 'db.batch' && request.dbPath.includes(keyOf(P))) { held = true; await gate; }
    return library(request);
  };
  const first = bot('k1', 'board_write', set('e1', '已经在写的'));
  while (!held) await new Promise(resolve => setTimeout(resolve, 5));
  let done = false;
  const revoking = page('k2', 'board_page_project', { action: 'revoke', project: P }).then(result => { done = true; return result; });
  const second = page('k1', 'board_page_commit', { board: 'project', ...to, ...set('e2', '排在后面的') });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(done, false, '还有一笔在写，不能说已经收回');
  release();
  assert.equal((await first).ok, true);
  assert.equal((await revoking).ok, true);
  assert.equal((await second).errorCode, 'PROJECT_GRANT_REQUIRED');
  await inProject('t1', 'board_open', { board: 'project' });
  assert.deepEqual(await texts(inProject, 't1'), { e1: '已经在写的' });
});

test('用户替伙伴换到项目后又收回：伙伴第一笔不会悄悄写进自己的板', async t => {
  const { bot, page, allow, restart } = env(t);
  await allow('k2');
  assert.equal((await page('k1', 'board_open', { board: 'project', ...to })).ok, true);
  await page('k2', 'board_page_project', { action: 'revoke', project: P });
  restart();
  for (let i = 0; i < 2; i += 1) assert.equal((await bot('k1', 'board_write', set('e1', '本来给项目的'))).errorCode, 'BOARD_SWITCHED');
  assert.equal((await bot('k1', 'board_read', { op: 'list' })).docs.length, 0);
  assert.equal((await bot('k1', 'board_write', set('e1', '看清了再写'))).where, '伙伴自己的');
});

test('允许只认这个对话正等着的那一个', async t => {
  const { bot, page, callIn } = env(t);
  const other = callIn(OTHER_HOME);
  await bot('k1', 'board_open', to);
  assert.equal((await page('m1', 'board_page_project', { action: 'allow', project: P }, other)).errorCode, 'ASK_EXPIRED');
  assert.equal((await page('k2', 'board_page_project', { action: 'allow', project: P })).errorCode, 'ASK_EXPIRED');
  assert.equal((await page('k1', 'board_page_project', { action: 'allow', project: P + '2' })).errorCode, 'ASK_EXPIRED');
  assert.equal((await other('m1', 'board_open', to)).errorCode, 'PROJECT_GRANT_REQUIRED');
  assert.equal((await page('k1', 'board_page_project', { action: 'allow', project: P })).ok, true);
});

test('只差大小写：项目的任务已经在用的那块优先，不另起一块', async t => {
  const { callIn, bot, page, dirs } = env(t);
  const typed = '/Users/x/dev/caseproject';
  dirs.set(typed, '/Users/x/dev/CaseProject');
  const task = callIn(typed);
  const shared = await task('t9', 'board_open', { board: 'project' });
  await task('t9', 'board_write', set('e1', '项目里写的'));
  assert.equal((await bot('k1', 'board_open', { project: typed })).project, typed);
  await page('k1', 'board_page_project', { action: 'allow', project: typed });
  assert.equal((await bot('k1', 'board_open', { project: typed })).boardKey, shared.boardKey);
});

test('没做成的不说「写在哪块」', async () => {
  const { toolReply } = require('../main.js');
  const reply = toolReply('board_file_card', { ok: false, errorCode: 'PROJECT_TASK_REQUIRED', where: '项目：红人项目' });
  assert.doesNotMatch(reply.content[0].text, /写在「/);
  assert.match(toolReply('board_write', { ok: true, seq: 1, where: '项目：红人项目' }).content[0].text, /写在「项目：红人项目」的白板上/);
});
