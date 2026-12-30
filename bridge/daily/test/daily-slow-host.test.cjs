'use strict';

// 0.13.0 外部连接的收尾（work/b13/verdict.md、recheck-verdict.md）：真实 worker 进程、真实 Unix 套接字。
// worker 每条连接分三段（收请求、等宿主、发回复），每段一个固定时限；为了跑得快，用例里把时限缩短。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { slash } = require('./platform.cjs');
const { spawn } = require('node:child_process');
const { initState, grantAccess } = require('../access.cjs');
const { sendUnixRequest } = require('../mcp.cjs');

const workerPath = process.env.WB_WORKER ?? path.join(__dirname, '../../../plugin/node/worker.cjs');
const wait = ms => new Promise(done => setTimeout(done, ms));

// limits：把源码里的时限常量换成短的；outcome：宿主给的结果；hostDelay：宿主拖多久
async function start(t, { limits = {}, outcome = { ok: true, access: 'ro', boardKey: '0123456789abcdef', seq: 7 }, hostDelay = 0 } = {}) {
  const home = fs.mkdtempSync('/tmp/wbs-');
  const stateDir = path.join(home, '.cindy-whiteboard');
  const project = slash(path.join(home, 'p'));
  fs.mkdirSync(project);
  initState(stateDir);
  grantAccess({ client: 'codex', project, access: 'ro', stateDir });
  let source = fs.readFileSync(workerPath, 'utf8');
  for (const [name, ms] of Object.entries(limits)) source = source.replace(new RegExp(`const ${name} = [\\d_]+`), `const ${name} = ${ms}`);
  const file = path.join(home, 'worker.cjs');
  fs.writeFileSync(file, source);
  const child = spawn(process.execPath, [file], { env: { HOME: home, PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { child.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      if (message.method === 'wb/op') setTimeout(() => send({ id: 2, method: 'wb/op_result', params: { opId: message.params.opId, outcome } }), hostDelay);
    }
  });
  send({ id: 1, method: 'wb/attach', params: {} });
  const sockPath = path.join(stateDir, 'board.sock');
  for (let i = 0; i < 60 && !fs.existsSync(sockPath); i++) await wait(50);
  // reading: false 从一开始就不读，回包积在 worker 那边，才是真的慢读
  const connect = async ({ reading = true } = {}) => {
    const socket = net.connect({ path: sockPath, allowHalfOpen: true });
    if (!reading) socket.pause();
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    await new Promise(done => socket.once('connect', done));
    return socket;
  };
  return { stateDir, project, connect };
}

// 对端彻底关闭后再写会失败；还开着时写得进去
const closedByPeer = socket => new Promise(done => { if (socket.destroyed) done(true); else socket.write('x', error => done(Boolean(error))); });

// 旧版本的常量名也一起缩，方便拿旧 worker 对照
const SHORT = { CONN_IDLE_MS: 400, CONN_CLOSE_MS: 400, CONN_RECV_MS: 400, CONN_SEND_MS: 400, CONN_LINGER_MS: 200 };

test('宿主慢：比收请求时限久也拿得到结果，不断线', { timeout: 10_000 }, async t => {
  const { stateDir, project } = await start(t, { limits: SHORT, hostDelay: 1000 });
  const result = await sendUnixRequest({ client: 'codex', project, op: 'status', args: {}, stateDir, timeoutMs: 5000 });
  assert.deepEqual(result, { ok: true, access: 'ro', boardKey: '0123456789abcdef', seq: 7 });
});

test('回复后对方不关：自己收掉', { timeout: 10_000 }, async t => {
  const { connect } = await start(t, { limits: SHORT });
  const socket = await connect();
  let reply = '';
  socket.on('data', chunk => { reply += chunk; });
  socket.write('{"bad":true}\n');
  await wait(1000);
  assert.equal(JSON.parse(reply).ok, false);
  assert.equal(await closedByPeer(socket), true);
});

for (const [name, first] of [['超长请求被拒后', Buffer.alloc(65_537, 97)], ['正常回复后', Buffer.from('{"bad":true}\n')], ['请求一直不发完', Buffer.from('{')]]) {
  test(`零碎数据不能续命：${name}继续一点点发，也按时关掉`, { timeout: 10_000 }, async t => {
    const { connect } = await start(t, { limits: SHORT });
    const socket = await connect();
    socket.on('data', () => {});
    socket.write(first);
    let closedAt = null;
    const begun = Date.now();
    while (closedAt === null && Date.now() - begun < 2500) {
      await wait(100);
      if (await closedByPeer(socket)) closedAt = Date.now() - begun;
    }
    assert.ok(closedAt !== null && closedAt < 1500, `关闭用时 ${closedAt}`);
  });
}

test('大回包、对方很久才读：发送时限内一个字节都不少', { timeout: 10_000 }, async t => {
  const elements = Array.from({ length: 50 }, (_, i) => ({ id: `e${i + 1}`, version: 1, type: 'text', text: '长文字'.repeat(90), x: i, y: 0, own: false }));
  // 除发送时限用正式值外都缩短：对方开始读之前，其他时限早已过去好几轮（上一版在这里截断成 8 KB）
  const { stateDir, project, connect } = await start(t, { limits: { CONN_CLOSE_MS: 300, CONN_RECV_MS: 300, CONN_LINGER_MS: 300 }, outcome: { ok: true, boardKey: '0123456789abcdef', seq: 7, elements, nextAfter: null } });
  // 借正式客户端的签名：拦下它要发的那一行，改由一个慢读的连接发出去
  const real = net.createConnection;
  let line = '';
  net.createConnection = () => {
    const fake = new (require('node:events'))();
    fake.write = data => { line = data; };
    fake.destroy = () => {};
    setImmediate(() => { fake.emit('connect'); fake.emit('close'); });
    return fake;
  };
  try { await sendUnixRequest({ client: 'codex', project, op: 'read', args: { limit: 50 }, stateDir }); } finally { net.createConnection = real; }
  assert.ok(line.endsWith('\n'));
  const socket = await connect({ reading: false });
  socket.write(line);
  await wait(1500);
  let text = '';
  socket.on('data', chunk => { text += chunk; });
  const ended = new Promise(done => { socket.once('end', done); socket.once('close', done); });
  socket.resume();
  await ended;
  assert.ok(Buffer.byteLength(text) > 40_000, `只收到 ${Buffer.byteLength(text)} 字节`);
  assert.equal(JSON.parse(text).elements.length, 50);
});

test('对方一直不读回复：到时限就关，不一直占着', { timeout: 10_000 }, async t => {
  const { connect } = await start(t, { limits: SHORT });
  const socket = await connect({ reading: false });
  socket.write(Buffer.alloc(65_537, 97));
  await wait(1500);
  assert.equal(await closedByPeer(socket), true);
});
