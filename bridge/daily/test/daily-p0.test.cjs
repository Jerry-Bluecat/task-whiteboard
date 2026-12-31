'use strict';

// 0.12.1 P0 客户端补测（暂存客户端 work/p0/daily；全部在临时 HOME，不碰真实 ~/.cindy-whiteboard）：
// - initialize 带 instructions，手册与工具说明写清标准流程；
// - 按项目诊断：NOT_AUTHORIZED / READ_ONLY 只回本端 + 这一个项目的本机授权状态，不列其他项目；
// - read 投影带 own；write 文字认 snapshot: "deferred"（旧客户端错读 snapshotDeferred），带读回提示；冲突给下一步、不自动重试。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WIN, slash, assertMode } = require('./platform.cjs');
const { spawnSync } = require('node:child_process');

const ACCESS_CLI = path.resolve(__dirname, '../access.cjs');
const mcp = require('../mcp.cjs');

function tempRoot() {
  return process.platform === 'darwin' && fs.existsSync('/private/tmp') ? '/private/tmp' : fs.realpathSync(os.tmpdir());
}
function makeTempEnv(t) {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-p0-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.cindy-whiteboard');
  const env = { ...process.env, HOME: home };
  const runAccess = (...args) => spawnSync(process.execPath, [ACCESS_CLI, ...args], { env, encoding: 'utf8' });
  return { home, stateDir, runAccess };
}
function startMockUnixServer(t, sockPath, handler) {
  const server = net.createServer(socket => {
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const reply = handler(JSON.parse(buf.slice(0, nl)));
        socket.write(JSON.stringify(reply) + '\n');
        socket.end();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      if (!WIN) fs.chmodSync(sockPath, 0o600);
      t.after(() => new Promise(done => server.close(() => done())));
      resolve(server);
    });
  });
}

test('P0 client: initialize carries instructions; manual and tool descriptions spell out the standard flow', async () => {
  assert.equal(typeof mcp.SERVER_INSTRUCTIONS, 'string');
  for (const needle of ['whiteboard_manual', 'project', 'status', 'read', 'write', 'own', 'requestId', 'deferred', 'never retry blindly']) {
    assert.ok(mcp.SERVER_INSTRUCTIONS.includes(needle), `instructions mention ${needle}`);
  }
  const init = await mcp.handleJsonRpc('codex', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
  assert.equal(init.result.instructions, mcp.SERVER_INSTRUCTIONS);
  assert.equal(init.result.serverInfo.version, '0.23.0');
  for (const needle of ['freeSpot', 'own', 'snapshot', 'SEQ_CONFLICT', 'VERSION_CONFLICT', 'diagnosis']) {
    assert.ok(mcp.LOCAL_MANUAL.includes(needle), `manual mentions ${needle}`);
  }
  const byName = new Map(mcp.TOOLS.map(tool => [tool.name, tool]));
  assert.match(byName.get('whiteboard_status').description, /whiteboard_manual/);
  assert.match(byName.get('whiteboard_write').description, /own/);
  assert.match(byName.get('whiteboard_write').description, /deferred/);
  // 日常只读免确认、写入逐次由用户确认，模型不能代确认；隔离测试只是测试进程例外
  assert.match(byName.get('whiteboard_write').description, /explicit user confirmation for this specific write/i);
  assert.match(byName.get('whiteboard_write').description, /never confirm on the user's behalf/i);
  assert.match(mcp.SERVER_INSTRUCTIONS, /explicit user confirmation for that specific write/i);
  for (const needle of ['## Confirmation Rules', 'do not require per-call confirmation', "Never confirm on the user's behalf", 'test-only exceptions']) {
    assert.ok(mcp.LOCAL_MANUAL.includes(needle), `manual mentions ${needle}`);
  }
  // 客户端没有授权/撤销/列项目一类的管理工具
  assert.deepEqual([...byName.keys()].sort(), ['whiteboard_manual', 'whiteboard_read', 'whiteboard_status', 'whiteboard_write']);
});

test('P0 client: per-project diagnosis reports only this client + this project, never other projects; no board content without a grant', async t => {
  const { home, stateDir, runAccess } = makeTempEnv(t);
  assert.equal(runAccess('init').status, 0);
  const projA = slash(path.join(home, 'proj-a'));
  const projSecret = slash(path.join(home, 'proj-secret-name'));
  const projRo = slash(path.join(home, 'proj-ro'));
  for (const p of [projA, projSecret, projRo]) fs.mkdirSync(p);
  assert.equal(runAccess('grant', '--client', 'codex', '--project', projSecret, '--access', 'rw').status, 0);
  assert.equal(runAccess('grant', '--client', 'agy', '--project', projA, '--access', 'rw').status, 0);
  assert.equal(runAccess('grant', '--client', 'codex', '--project', projRo, '--access', 'ro').status, 0);

  assert.equal(mcp.localGrantFor('codex', projA, stateDir), 'none', 'other client grant does not count');
  assert.equal(mcp.localGrantFor('agy', projA, stateDir), 'rw');
  assert.equal(mcp.localGrantFor('codex', projRo, stateDir), 'ro');
  assert.equal(mcp.localGrantFor('codex', projA, path.join(home, 'missing-state')), 'unreadable');

  const sockPath = path.join(stateDir, 'board.sock');
  const seen = [];
  await startMockUnixServer(t, sockPath, req => {
    seen.push(req.project);
    if (req.project === projRo && req.op === 'write') return { ok: false, errorCode: 'READ_ONLY' };
    if (req.project === projRo) return { ok: true, access: 'ro', boardKey: 'aaaaaaaaaaaaaaaa', seq: 3, freeSpot: { x: 10, y: 250 } };
    return { ok: false, errorCode: 'NOT_AUTHORIZED' };
  });

  const denied = await mcp.handleToolCall('codex', { name: 'whiteboard_status', arguments: { project: projA } }, { stateDir });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.errorCode, 'NOT_AUTHORIZED');
  assert.deepEqual(denied.structuredContent.diagnosis, { localGrant: 'none' });
  assert.ok(denied.content[0].text.includes('none') && denied.content[0].text.includes('access.cjs grant'), denied.content[0].text);
  const deniedRead = await mcp.handleToolCall('codex', { name: 'whiteboard_read', arguments: { project: projA } }, { stateDir });
  assert.equal('elements' in deniedRead.structuredContent, false, 'no board content without a grant');
  for (const res of [denied, deniedRead]) {
    const dump = JSON.stringify(res);
    assert.ok(!dump.includes('proj-secret-name') && !dump.includes('proj-ro'), 'diagnosis never enumerates other projects');
  }

  const ro = await mcp.handleToolCall('codex', { name: 'whiteboard_status', arguments: { project: projRo } }, { stateDir });
  assert.equal(ro.isError, false);
  assert.ok(ro.content[0].text.includes('Read-only') && ro.content[0].text.includes('x=10, y=250'), ro.content[0].text);
  assert.equal('diagnosis' in ro.structuredContent, false, 'diagnosis only on refusals');
  const roWrite = await mcp.handleToolCall('codex', { name: 'whiteboard_write',
    arguments: { project: projRo, requestId: 'req_ro_write_1', expectedSeq: 3, text: 'x', x: 0, y: 0 } }, { stateDir });
  assert.deepEqual(roWrite.structuredContent.diagnosis, { localGrant: 'ro' });
  assert.deepEqual(seen, [projA, projA, projRo, projRo]);
});

test('P0 client: read projection keeps own; write text reads snapshot "deferred", marks replays, gives a read-back hint; conflicts give next steps', () => {
  const read = mcp.summarizeToolResult('whiteboard_read', { ok: true, boardKey: 'k', seq: 5, nextAfter: null, elements: [
    { id: 'e1', version: 2, type: 'text', text: '我的', x: 0, y: 0, own: true, actor: 'leak?' },
    { id: 'e2', version: 1, type: 'shape', text: '别人的', x: 0, y: 0 },
  ] });
  assert.ok(read.includes('"own":true') && read.includes('"own":false'), read);
  assert.ok(!read.includes('leak?'), 'extra fields are not projected');

  const write = mcp.summarizeToolResult('whiteboard_write', { ok: true, boardKey: 'k', seq: 9, id: 'e12', version: 1, snapshot: 'deferred' });
  assert.ok(write.includes('docs/board.md') && write.includes('trust whiteboard read-back'), write);
  assert.ok(write.includes('after=11 limit=1'), write);
  const legacyField = mcp.summarizeToolResult('whiteboard_write', { ok: true, boardKey: 'k', seq: 9, id: 'e12', version: 1, snapshotDeferred: true });
  assert.ok(!legacyField.includes('docs/board.md'), 'the old wrong field name is not what the plugin sends');
  const replay = mcp.summarizeToolResult('whiteboard_write', { ok: true, boardKey: 'k', seq: 9, id: 'e12', version: 1, snapshot: 'deferred', replayed: true });
  assert.ok(replay.includes('not written twice'), replay);

  for (const [code, needle] of [['SEQ_CONFLICT', 'Never retry blindly'], ['VERSION_CONFLICT', 'Never retry blindly'], ['NOT_OWNER', 'cannot be edited'],
    ['SOCKET_TIMEOUT', 'same requestId'], ['IDEMPOTENCY_CONFLICT', 'new requestId']]) {
    const text = mcp.summarizeToolResult('whiteboard_write', { ok: false, errorCode: code });
    assert.ok(text.includes(needle), `${code}: ${text}`);
  }
  const field = mcp.summarizeToolResult('whiteboard_write', { ok: false, errorCode: 'INVALID_ARGS', field: 'x', expected: 'safe integer coordinate' });
  assert.ok(field.includes('Field x: safe integer coordinate'), field);
});
