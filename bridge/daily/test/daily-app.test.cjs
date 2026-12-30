'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT, boot } = require('./app-harness.cjs');
const { createBoardServer, requestTool, conversationOf, workspacesOf, pageHtml, APP_URI } = require('../app/server.cjs');
const { pathToFileURL } = require('node:url');
const { WIN } = require('./platform.cjs');
const { grantAccess, revokeAccess } = require('../access.cjs');

function png(width, height, noise = false) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  const raw = noise ? crypto.randomBytes((width * 3 + 1) * height) : Buffer.alloc((width * 3 + 1) * height, 200);
  for (let y = 0; y < height; y += 1) raw[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

async function setup(t, options) {
  const env = await boot(options);
  t.after(() => env.close());
  const launched = [];
  const server = createBoardServer({ client: options?.client ?? 'agy', stateDir: env.stateDir, downloads: env.downloads, launch: (...args) => launched.push(args), pickFolder: async () => options?.pick ?? null });
  const call = async (name, args = {}, meta) => (await server.handle({ id: 1, method: 'tools/call',
    params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } })).result;
  const on = (name, args = {}, meta) => call(name, { project: env.project, ...args }, meta);
  return { env, server, call, on, launched };
}
const MODULES = [{ key: 'top', kind: 'hero', title: '十二月上线', sub: '三件事还没做完。' }];

test('同一块板：AGY 画的 Cindy 看得到，Cindy 写的 AGY 看得到，快照写进项目', async t => {
  const { env, on } = await setup(t);
  const open = await on('board_open');
  assert.equal(open.structuredContent.ok, true);
  assert.equal(open.structuredContent.host.project, env.project);
  const drawn = await on('board_draw', { modules: MODULES });
  assert.equal(drawn.structuredContent.ok, true, JSON.stringify(drawn.structuredContent));
  assert.equal(drawn.structuredContent.mdSync, 'written');
  assert.match(fs.readFileSync(path.join(env.project, 'docs/board.md'), 'utf8'), /十二月上线/);
  const seen = await env.cindyCall('board_read', { op: 'list' });
  assert.ok(seen.docs.some(doc => doc.data.key === 'top'));
  const wrote = await env.cindyCall('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e90', data: { type: 'text', x: 0, y: 5000, text: 'Cindy 写的' } }] });
  assert.equal(wrote.ok, true);
  const back = await on('board_read', { op: 'list' });
  assert.ok(back.structuredContent.docs.some(doc => doc.data.text === 'Cindy 写的'));
});

test('页面：改块、评论、长等待收到别处改动、撤回，选中内容 agent 读得到', async t => {
  const { on, env } = await setup(t);
  const drawn = (await on('board_draw', { modules: MODULES })).structuredContent;
  const { seq } = (await on('board_open')).structuredContent;
  const waiting = on('board_watch', { sinceSeq: seq, waitMs: 8000 });
  await new Promise(resolve => setTimeout(resolve, 150));
  // 长等待期间别的调用照样通
  const commit = (await on('board_page_commit', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e50', data: { type: 'text', x: 0, y: 4000, text: '页面上加的' } }] })).structuredContent;
  assert.equal(commit.ok, true, JSON.stringify(commit));
  assert.ok((await waiting).structuredContent.changes.some(change => change.doc_id === 'e50'));
  const comment = (await on('board_page_comment', { action: 'create', target: { doc_id: 'e50' }, text: '这里要改' })).structuredContent;
  assert.equal(comment.ok ?? false, comment.errorCode === undefined, JSON.stringify(comment));
  await on('board_sync_view', { viewContext: { selected: [{ id: 'e50' }].map(item => item.id), viewport: { x: 0, y: 0, w: 100, h: 100 }, selection: [], editing: null, edits: 0 } });
  const read = (await on('board_read', { op: 'list' })).structuredContent;
  assert.deepEqual(read.viewContext.selected, ['e50']);
  const undo = (await on('board_page_revert', { fromSeq: drawn.batch, toSeq: drawn.seq })).structuredContent;
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.ok(!(await env.cindyCall('board_read', { op: 'list' })).docs.some(doc => doc.data.key === 'top'));
});

test('大图：分片上传、原样读回，单条消息不超过宿主上限', async t => {
  const { env, on } = await setup(t);
  const bytes = png(1200, 1000, true);
  assert.ok(bytes.length > 3 * 1024 * 1024);
  const begin = (await on('board_page_asset', { action: 'begin', totalBytes: bytes.length })).structuredContent;
  for (let seq = 0, at = 0; at < bytes.length; seq += 1, at += 1024 * 1024) {
    const part = (await on('board_page_asset', { action: 'chunk', uploadId: begin.uploadId, seq, data: bytes.subarray(at, at + 1024 * 1024).toString('base64') })).structuredContent;
    assert.equal(part.ok, true, JSON.stringify(part));
  }
  const saved = (await on('board_page_asset', { action: 'commit', uploadId: begin.uploadId })).structuredContent;
  assert.equal(saved.width, 1200);
  assert.equal((await on('board_page_asset', { action: 'resolve', refs: [saved.src] })).structuredContent.ok, false);
  const read = (await on('board_page_asset', { action: 'read_data', src: saved.src })).structuredContent;
  assert.ok(Buffer.from(read.data, 'base64').equals(bytes));
  assert.ok(env.limits.maxParams < 256 * 1024, `params ${env.limits.maxParams}`);
  assert.ok(env.limits.maxLine < 1024 * 1024, `line ${env.limits.maxLine}`);
});

test('项目文件：能列、能预览、能导入图片；越界、点开头、符号链接都拒', async t => {
  const { env, on } = await setup(t);
  fs.writeFileSync(path.join(env.project, 'note.md'), '# 标题\n正文');
  fs.writeFileSync(path.join(env.project, 'pic.png'), png(700, 700, true));
  fs.writeFileSync(path.join(env.home, 'secret.txt'), 'x');
  fs.symlinkSync(path.join(env.home, 'secret.txt'), path.join(env.project, 'link.txt'));
  fs.symlinkSync(env.home, path.join(env.project, 'linkdir'));
  const list = (await on('board_page_workdir_file', { action: 'list', path: '' })).structuredContent;
  assert.deepEqual(list.entries.map(entry => entry.path).sort(), ['note.md', 'pic.png']);
  const preview = (await on('board_page_workdir_file', { action: 'preview', path: 'note.md' })).structuredContent;
  assert.equal(preview.title, '标题');
  const image = (await on('board_import_image', { path: 'pic.png' })).structuredContent;
  assert.equal(image.width, 700, JSON.stringify(image));
  for (const bad of ['../secret.txt', 'link.txt', 'linkdir/secret.txt', '.git/config']) {
    const res = (await on('board_page_workdir_file', { action: 'preview', path: bad })).structuredContent;
    assert.equal(res.ok, false, bad);
  }
});

test('授权：没允许的打不开；页面点允许后能用；撤销后立刻停；ro/rw 不给整套白板', async t => {
  const { env, call, on, server } = await setup(t, { full: false });
  const closed = await on('board_open');
  assert.equal(closed.structuredContent.errorCode, 'NOT_AUTHORIZED');
  assert.equal(closed.structuredContent.host.project, env.project);
  assert.equal(closed.isError, undefined); // 页面得显示出来才能点允许
  assert.equal((await on('board_read', { op: 'list' })).isError, true);
  for (const access of ['ro', 'rw']) {
    grantAccess({ client: 'agy', project: env.project, access, stateDir: env.stateDir });
    assert.equal((await on('board_read', { op: 'list' })).structuredContent.errorCode, 'NOT_AUTHORIZED');
  }
  assert.equal((await call('board_page_host', { action: 'allow', project: env.project })).structuredContent.ok, true);
  assert.equal((await on('board_open')).structuredContent.ok, true);
  assert.equal((await call('board_page_host', { action: 'projects' })).structuredContent.last, env.project);
  // 子目录、父目录不沾光
  assert.equal((await call('board_open', { project: env.home })).structuredContent.errorCode, 'NOT_AUTHORIZED');
  revokeAccess({ client: 'agy', project: env.project, stateDir: env.stateDir });
  assert.equal((await on('board_read', { op: 'list' })).structuredContent.errorCode, 'NOT_AUTHORIZED');
  assert.equal((await on('board_page_asset', { action: 'deposit_shot', data: png(9, 9).toString('base64') })).structuredContent.errorCode, 'NOT_AUTHORIZED');
  // 授权工具只给页面
  assert.deepEqual(server.tools.find(tool => tool.name === 'board_page_host')._meta.ui.visibility, ['app']);
});

test('外部传来的身份一律不认；不认识的工具名拒绝', async t => {
  const { env, on } = await setup(t);
  const res = await requestTool('agy', env.project, { tool: 'board_open', args: { session_context: { session_id: 'cindy-task', workdir: env.home } } }, env.stateDir);
  assert.equal(res.result.structuredContent.boardKey, (await on('board_open')).structuredContent.boardKey);
  assert.equal((await requestTool('agy', env.project, { tool: 'nope', args: {} }, env.stateDir)).errorCode, 'INVALID_ARGS');
  assert.equal((await requestTool('agy', env.project, { tool: 'board_open', args: {}, actor: 'x' }, env.stateDir)).errorCode, 'INVALID_ARGS');
});

test('不同对话各算一个任务：选中内容不串', async t => {
  const { on } = await setup(t);
  const meta = id => ({ 'com.google.antigravity/context': { conversationId: id } });
  await on('board_draw', { modules: MODULES, board: 'project' }, meta('c-1'));
  assert.equal(conversationOf(meta('c-1')), 'c-1');
  assert.equal((await on('board_open', {}, meta('c-1'))).structuredContent.host.chat, 'c-1');
  const view = id => ({ viewContext: { selected: [id], viewport: { x: 0, y: 0, w: 9, h: 9 }, selection: [], editing: null, edits: 0 } });
  await on('board_sync_view', { ...view('e1'), board: 'project', chat: 'c-1' });
  await on('board_sync_view', { ...view('e2'), board: 'project', chat: 'c-2' });
  assert.deepEqual((await on('board_read', { op: 'list', board: 'project' }, meta('c-1'))).structuredContent.viewContext.selected, ['e1']);
});

test('本机代做：截图暂存、另存 PNG、复制、只开 cindy 链接', async t => {
  const { env, on, call, launched } = await setup(t);
  const bytes = png(60, 40);
  const shot = await on('board_page_asset', { action: 'deposit_shot', data: bytes.toString('base64') });
  assert.ok(fs.readFileSync(shot.structuredContent.file).equals(bytes));
  assert.match(shot.content[1].uri, /^cindy-media:\/\/blobs\/[a-f0-9]{64}\.png$/);
  const { uploadId } = (await on('board_page_asset', { action: 'export_begin', totalBytes: bytes.length })).structuredContent;
  assert.equal((await on('board_page_asset', { action: 'export_chunk', uploadId, seq: 0, data: bytes.toString('base64') })).structuredContent.ok, true);
  const saved = (await on('board_page_asset', { action: 'export_save', uploadId })).structuredContent;
  assert.equal(path.dirname(saved.file), env.downloads);
  assert.ok(fs.readFileSync(saved.file).equals(bytes));
  await call('board_page_host', { action: 'copy_text', text: '你好' });
  assert.equal((await call('board_page_host', { action: 'open_link', url: 'file:///etc/passwd' })).structuredContent.ok, false);
  assert.equal((await call('board_page_host', { action: 'open_link', url: 'cindy://session/abc?device=1' })).structuredContent.ok, true);
  assert.deepEqual(launched.map(item => item[0]), ['open', 'pbcopy', 'open']);
});

test('手册与文案：每页都读得到，不再叫 agent 用 Cindy 的调用方式', async t => {
  const { server, call } = await setup(t);
  const pages = server.tools.find(tool => tool.name === 'board_manual').inputSchema.properties.path.enum;
  assert.ok(pages.includes('board/references/modules.md') && !pages.includes('board/references/bridge.md'));
  for (const page of pages) {
    const { text } = (await call('board_manual', { path: page })).content[0];
    assert.ok(text.length > 500);
    assert.doesNotMatch(text, /ghost_manual|ghost_call/, page);
  }
  for (const tool of server.tools) assert.doesNotMatch(tool.description, /ghost_/, tool.name);
  assert.doesNotMatch((await call('board_open', { project: '/x' })).content[0].text, /ghost_/);
});

test('真实进程：握手、列工具、读页面；长等待不挡别的请求', async t => {
  const { env, on } = await setup(t);
  await on('board_draw', { modules: MODULES });
  const child = spawn(process.execPath, [path.join(ROOT, 'bridge/daily/mcp.cjs'), '--client', 'agy'], { env: { HOME: env.home }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const waits = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    for (let at = buf.indexOf('\n'); at !== -1; at = buf.indexOf('\n')) {
      const msg = JSON.parse(buf.slice(0, at));
      buf = buf.slice(at + 1);
      if (msg.method === 'roots/list') child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: pathToFileURL(env.project).href }] } }) + '\n');
      else waits.get(msg.id)?.(msg.result);
    }
  });
  let id = 0;
  const ask = (method, params) => new Promise(resolve => { waits.set(++id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 't', version: '1' } });
  assert.ok(hello.capabilities.resources);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  assert.ok((await ask('tools/list')).tools.length > 15);
  const page = (await ask('resources/read', { uri: APP_URI })).contents[0];
  assert.equal(page.mimeType, 'text/html;profile=mcp-app');
  assert.equal(page.text, pageHtml());
  let done = false;
  const long = ask('tools/call', { name: 'board_watch', arguments: { project: env.project, sinceSeq: 9999, waitMs: 1500 } }).then(() => { done = true; });
  // 侧栏空手打开：当前工作区已允许，直接开
  const open = await ask('tools/call', { name: 'board_open', arguments: {} });
  assert.equal(open.structuredContent.host.project, env.project);
  assert.equal(done, false);
  await long;
});

test('Codex：同一套白板，和 Antigravity 各自授权；当前目录、对话都认得出', async t => {
  const { env, server, call, on } = await setup(t, { client: 'codex' });
  const meta = (cwd, thread = 't-1') => ({ 'codex/sandbox-state-meta': { sandboxCwd: cwd }, 'x-codex-turn-metadata': { thread_id: thread } });
  // 点入口打开时参数是空的：当前目录允许过就直接开
  const open = (await call('board_open', {}, meta(pathToFileURL(env.project).href))).structuredContent;
  assert.equal(open.host.project, env.project);
  assert.equal(open.host.chat, 't-1');
  const other = (await call('board_open', {}, meta(env.home))).structuredContent;
  assert.equal(other.errorCode, 'NOT_AUTHORIZED'); // 没允许过的当前项目：页面直接问允许，不让用户再找一遍
  assert.equal(other.host.project, env.home);
  // 大请求也放行
  const bytes = png(300, 300, true);
  const { uploadId } = (await on('board_page_asset', { action: 'begin', totalBytes: bytes.length })).structuredContent;
  assert.equal((await on('board_page_asset', { action: 'chunk', uploadId, seq: 0, data: bytes.toString('base64') })).structuredContent.ok, true);
  // Codex 有授权不等于 Antigravity 有
  const refused = await requestTool('agy', env.project, { tool: 'board_open', args: {} }, env.stateDir);
  assert.equal(refused.errorCode, 'NOT_AUTHORIZED');
  assert.match(refused.version, /^\d+\.\d+\.\d+$/); // 安装脚本靠它判断 Cindy 里的插件旧不旧
  const tool = server.tools.find(item => item.name === 'board_open');
  assert.deepEqual(tool._meta['openai/ui'].entrypoints.map(item => item.type), ['thread', 'global']);
  assert.ok(!tool.inputSchema.required.includes('project'));
  assert.match(pageHtml('codex'), /"label":"Codex"/);
  assert.deepEqual(workspacesOf({ 'codex/sandbox-state-meta': { sandboxCwd: '/a/../b' } }), []);
  assert.deepEqual(workspacesOf(undefined), []);
});

test('选文件夹：选到的路径交给页面，取消就当没选；没允许时命令行有话可说', async t => {
  const { env, call } = await setup(t, { full: false, pick: WIN ? 'C:\\tmp\\某个项目\\' : '/private/tmp/某个项目/' });
  assert.equal((await call('board_page_host', { action: 'choose_folder' })).structuredContent.project, WIN ? 'C:/tmp/某个项目' : '/private/tmp/某个项目');
  const closed = await call('board_open', { project: env.project });
  assert.match(closed.content[0].text, /access\.cjs" grant --client agy .*--access full/);
  const { call: none } = await setup(t, { full: false });
  assert.equal((await none('board_page_host', { action: 'choose_folder' })).structuredContent.cancelled, true);
});

test('Antigravity：按对话编号认出项目，点开就是那块板；远程对话、查不到的照旧让用户选', { skip: WIN && 'windows.test.cjs 里另测' }, async t => {
  const { env, call } = await setup(t);
  const db = path.join(env.home, 'conversation_summaries.db');
  const row = (id, uris) => `insert into conversation_summaries values('${id}','${JSON.stringify(uris)}');`;
  spawnSync('/usr/bin/sqlite3', [db, `pragma journal_mode=wal;create table conversation_summaries(conversation_id text, workspace_uris text);${row('c-1', [pathToFileURL(env.project).href])}${row('c-2', ['file:///a', 'file:///b'])}`]);
  const meta = id => ({ 'antigravity.google/conversation_id': id });
  // 和它空闲时一样：WAL 库，内容已收进主文件，没有 -wal、-shm
  spawnSync('/usr/bin/sqlite3', [db, 'pragma wal_checkpoint(truncate)']);
  for (const end of ['-wal', '-shm']) fs.rmSync(db + end, { force: true });
  assert.notEqual(spawnSync('/usr/bin/sqlite3', ['-readonly', db, 'select 1 from conversation_summaries']).status, 0);
  const find = id => workspacesOf(meta(id), { dataDir: env.home });
  assert.deepEqual(find('c-1'), [env.project]);
  assert.deepEqual(find('c-2'), ['/a', '/b']);
  assert.deepEqual(find('没有'), []);
  assert.deepEqual(find("x' or '1'='1"), []);
  assert.equal(conversationOf(meta('c-1')), 'c-1');
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.home;
  t.after(() => { delete process.env.ANTIGRAVITY_APP_DATA_DIR; });
  assert.equal((await call('board_open', {}, meta('c-1'))).structuredContent.host.project, env.project);
  assert.deepEqual((await call('board_open', {}, meta('c-2'))).structuredContent.host.workspaces, ['/a', '/b']);
  assert.equal((await call('board_open', {}, meta('c-9'))).structuredContent.host.pick, true);
});

test('更新项目进度：项目名写 projectName，不和文件夹路径撞名', async t => {
  const { env, on } = await setup(t, { client: 'codex' });
  const meta = { threadId: 'a' };
  const { boardKey, seq } = (await on('board_open', { board: 'project' }, meta)).structuredContent;
  const made = (await on('board_progress', { projectName: '演示', boardKey, expectedSeq: seq, goal: '跑通', specVersion: 'r1', stage: '分批做', conclusion: '第一批做完',
    nextStep: '第二批', owner: 'Codex', pending: '无', verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证' }, meta)).structuredContent;
  assert.equal(made.ok, true, JSON.stringify(made));
  assert.equal(made.project, '演示');
  assert.equal(made.where, `项目：${path.basename(env.project)}`);
});

test('每个对话默认一块自己的板：互不相见、不写项目快照；换到项目共用后记住，和 Cindy 是同一块', async t => {
  for (const client of ['agy', 'codex']) {
    const { env, on } = await setup(t, { client });
    const meta = id => (client === 'agy' ? { 'antigravity.google/conversation_id': id } : { threadId: id });
    const text = title => ({ modules: [{ key: 'top', kind: 'hero', title }] });
    const titles = async (id, extra = {}) => (await on('board_read', { op: 'list', ...extra }, meta(id))).structuredContent.docs.filter(doc => doc.data.key === 'top').map(doc => doc.data.content.title);
    assert.equal((await on('board_open', {}, meta('a'))).structuredContent.host.board, 'chat');
    const drawn = (await on('board_draw', text('甲对话'), meta('a'))).structuredContent;
    assert.equal(drawn.mdSync, 'skipped', JSON.stringify(drawn));
    await on('board_draw', text('乙对话'), meta('b'));
    assert.deepEqual([await titles('a'), await titles('b')], [['甲对话'], ['乙对话']]);
    assert.ok(!fs.existsSync(path.join(env.project, 'docs')));
    assert.equal((await env.cindyCall('board_read', { op: 'list' })).docs.length, 0);
    // 换到项目共用：agent 换，页面跟着；之后不写也还是这块
    assert.equal((await on('board_open', { board: 'project' }, meta('a'))).structuredContent.host.board, 'project');
    assert.equal((await on('board_draw', text('整个项目'), meta('a'))).structuredContent.mdSync, 'written');
    assert.deepEqual((await env.cindyCall('board_read', { op: 'list' })).docs.filter(doc => doc.data.key === 'top').map(doc => doc.data.content.title), ['整个项目']);
    assert.deepEqual([await titles('a'), await titles('a', { board: 'chat' }), await titles('b')], [['整个项目'], ['甲对话'], ['乙对话']]);
    assert.equal((await on('board_open', { board: 'chat' }, meta('a'))).structuredContent.host.board, 'chat');
    assert.deepEqual(await titles('a'), ['甲对话']);
    // 没有对话（左侧栏打开）就是项目共用
    assert.equal((await on('board_open')).structuredContent.host.board, 'project');
    // 同一个对话编号，另一端也看不到
    assert.equal((await requestTool(client, env.project, { tool: 'board_open', args: {}, board: 'chat' }, env.stateDir)).errorCode, 'INVALID_ARGS');
  }
});
