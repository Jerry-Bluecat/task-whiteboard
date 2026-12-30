'use strict';

// Antigravity、Codex 整套白板的离线环境：真实 node/worker.cjs + 真实 main.js + 内存假 Cindy，HOME 在临时目录，不碰真实授权和白板。
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { slash } = require('./platform.cjs');
const { createFakeHost } = require('../../../work/agy-preview/fake-host.cjs');
const { initState, grantAccess } = require('../access.cjs');

const ROOT = path.resolve(__dirname, '../../..');

// taskBoards：Cindy 任务要不要每个一块自己的板（真机是；默认关，方便测项目共用的板）
async function boot({ full = true, client = 'agy', taskBoards = false } = {}) {
  const home = slash(fs.mkdtempSync('/private/tmp/wb-app-'));
  const stateDir = path.join(home, '.cindy-whiteboard');
  const project = slash(path.join(home, '项目甲'));
  const downloads = path.join(home, 'Downloads');
  fs.mkdirSync(project);
  fs.mkdirSync(downloads);
  initState(stateDir);
  if (full) grantAccess({ client, project, access: 'full', stateDir });
  const fake = createFakeHost();
  let onMessage = null;
  let buf = '';
  let seq = 0;
  const rpc = new Map();
  const replies = new Map();
  const limits = { maxParams: 0, maxLine: 0 };
  const worker = spawn(process.execPath, [path.join(ROOT, 'plugin/node/worker.cjs')], { env: { HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
  worker.stdout.setEncoding('utf8');
  worker.stdout.on('data', chunk => {
    buf += chunk;
    for (let at = buf.indexOf('\n'); at !== -1; at = buf.indexOf('\n')) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      limits.maxLine = Math.max(limits.maxLine, Buffer.byteLength(line));
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        rpc.get(msg.id)?.(msg.error ? { ok: false, errorCode: 'RPC_ERROR' } : { ok: true, result: msg.result });
        rpc.delete(msg.id);
      } else onMessage({ type: 'event', name: 'node-notification', method: msg.method, params: msg.params });
    }
  });
  const cindy = {
    library: request => fake.library(request),
    fs: request => fake.fs(request),
    onHostMessage(fn) { onMessage = fn; },
    async send(msg) { if (msg.type === 'tool-result') { replies.get(msg.callId)?.(msg); replies.delete(msg.callId); } return { ok: true }; },
    node: { request({ method, params }) {
      const id = ++seq;
      const line = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      limits.maxParams = Math.max(limits.maxParams, Buffer.byteLength(JSON.stringify(params)));
      return new Promise(resolve => { rpc.set(id, resolve); worker.stdin.write(line + '\n'); });
    } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'plugin/main.js'), 'utf8').replace('{ taskBoards: true }', () => `{ taskBoards: ${taskBoards} }`),
    { cindy, TextEncoder, TextDecoder, URL, console, setTimeout, clearTimeout, crypto: globalThis.crypto }, { filename: 'main.js' });
  await onMessage({ type: 'event', name: 'node-status', state: 'running' });
  const sock = path.join(stateDir, 'board.sock');
  for (let i = 0; i < 100 && !fs.existsSync(sock); i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  let calls = 0;
  return { home, stateDir, project, downloads, limits, fake,
    // 同一块板在 Cindy 任务里的调用
    cindyCall(tool, args = {}, session = 'cindy-task') {
      const callId = `cindy-${++calls}`;
      fake.activeCalls.add(callId);
      return new Promise(resolve => {
        replies.set(callId, msg => resolve(msg.result.structuredContent));
        const session_context = { session_id: session, workdir: project, workdir_is_local: true, workdir_is_read_only: false };
        onMessage({ type: 'tool-call', callId, tool, args: { ...args, session_context } });
      });
    },
    async close() {
      worker.stdin.end();
      await new Promise(resolve => { worker.once('exit', resolve); setTimeout(() => { worker.kill('SIGKILL'); }, 1500).unref(); });
      fake.close();
      fs.rmSync(home, { recursive: true, force: true });
    } };
}

module.exports = { ROOT, boot };
