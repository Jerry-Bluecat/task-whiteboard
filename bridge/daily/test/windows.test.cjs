'use strict';
// Real Windows only: named pipe, private folder, default app, clipboard, installer. Skipped elsewhere.
const test = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path'); const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const ROOT = path.resolve(__dirname, '../../..'); const skip = process.platform !== 'win32' && 'needs Windows';
const access = require('../access.cjs');
const temp = t => { const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wb-win-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 })); return dir; };
const until = async check => { for (let n = 0; n < 100; n += 1) { const got = check(); if (got) return got; await new Promise(done => setTimeout(done, 100)); } return null; };
function worker(t, home, stub) {
  const child = spawn(process.execPath, [...(stub ? ['-r', stub] : []), path.join(ROOT, 'plugin/node/worker.cjs')], { env: { USERPROFILE: home, SystemRoot: process.env.SystemRoot }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map(); let id = 0;
  require('node:readline').createInterface({ input: child.stdout }).on('line', line => { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg.result); });
  t.after(() => child.kill());
  return { child, ask: (method, params) => new Promise(done => { waiting.set(++id, done); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }) };
}
test('Windows: the worker listens on a random pipe that the client can find; a second worker waits; restart gets a new name', { skip }, async t => {
  const home = temp(t); const state = path.join(home, '.cindy-whiteboard'); access.initState(state);
  const first = worker(t, home);
  const name = await until(() => { try { return access.endpointOf(state); } catch { return null; } });
  assert.match(name, /^\\\\\.\\pipe\\cindy-whiteboard-[0-9a-f]{32}$/);
  const { requestTool } = require('../app/server.cjs');
  assert.equal((await requestTool('codex', 'C:/nowhere', { tool: 'board_open', args: {} }, state)).errorCode, 'NOT_AUTHORIZED');
  worker(t, home); await new Promise(done => setTimeout(done, 1500)); assert.equal(access.endpointOf(state), name);
  first.child.stdin.end();
  const next = await until(() => { try { const now = access.endpointOf(state); return now && now !== name && now; } catch { return null; } });
  assert.ok(next, 'the waiting worker takes over');
  await new Promise((done, fail) => net.connect(next).once('connect', function () { this.destroy(); done(); }).once('error', fail));
  fs.writeFileSync(path.join(state, 'board.pipe'), '\\\\.\\pipe\\someone-else'); assert.throws(() => access.endpointOf(state), { code: 'INVALID_SOCKET' });
});
test('Windows: project paths are stored the way Cindy stores them; drives, shares and reserved names are refused', { skip }, t => {
  const home = temp(t); const dir = path.join(home, '周报 2026'); fs.mkdirSync(dir); const want = dir.replaceAll('\\', '/');
  for (const same of [dir, dir + '\\', want, want[0].toLowerCase() + want.slice(1), '\\\\?\\' + dir]) assert.equal(access.normalizeProject(same), want);
  for (const bad of ['C:\\', 'C:', 'C:x', '\\\\server\\share\\x', dir + '\\..\\x', dir + '\\nul', dir + '\\a.', '/unix/path', 'C:\\a*']) assert.throws(() => access.normalizeProject(bad), { code: 'INVALID_PROJECT' }, bad);
  fs.symlinkSync(dir, path.join(home, 'link'), 'junction');
  const state = path.join(home, 's'); access.initState(state);
  assert.throws(() => access.grantAccess({ client: 'codex', project: path.join(home, 'link'), access: 'full', stateDir: state }), { code: 'SYMLINK_REJECTED' });
  access.grantAccess({ client: 'codex', project: dir, access: 'full', stateDir: state }); assert.equal(access.readGrantsFile(state).grants[0].project, want);
});
test('Windows: read, list and open files by name; streams, junctions and scripts are handled safely', { skip }, async t => {
  const home = temp(t); const log = path.join(home, 'log'); const stub = path.join(home, 'stub.cjs'); const dir = path.join(home, 'My 项目 & 100%'); const project = dir.replaceAll('\\', '/');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true }); fs.writeFileSync(path.join(dir, 'docs', '计划 & 说明.md'), '正文'); fs.writeFileSync(path.join(dir, 'run.bat'), ''); fs.symlinkSync(home, path.join(dir, 'out'), 'junction');
  fs.writeFileSync(stub, `const cp=require('node:child_process');cp.spawn=(exe,args)=>{require('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify([exe,...args])+'\\n');const e=new (require('node:events'))();e.unref=()=>{};setImmediate(()=>e.emit('spawn'));return e;};`);
  const { ask } = worker(t, home, stub); const file = (op, rel) => ask('wb/file', { op, project, path: rel });
  assert.equal(Buffer.from((await file('read', 'docs/计划 & 说明.md')).content, 'base64').toString(), '正文');
  assert.deepEqual((await file('list', '')).entries.map(entry => entry.path).sort(), ['docs', 'run.bat']);
  for (const bad of ['docs/计划 & 说明.md:x', 'out/log', 'docs\\计划 & 说明.md', 'run.bat.', 'nul', '../log']) assert.equal((await file('read', bad)).errorCode, 'PATH_INVALID', bad);
  assert.deepEqual([(await file('open', 'docs/计划 & 说明.md')).how, (await file('open', 'run.bat')).how, (await file('open', 'docs')).how], ['opened', 'revealed', 'revealed']);
  const exe = path.join(process.env.SystemRoot, 'explorer.exe').toLowerCase();
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)).map(([a, b]) => [a.toLowerCase(), b]), [[exe, `"${path.join(dir, 'docs', '计划 & 说明.md')}"`], [exe, `/select,"${path.join(dir, 'run.bat')}"`], [exe, `/select,"${path.join(dir, 'docs')}"`]]);
  const real = await ask('wb/dir', { path: project.toLowerCase().replace(/^c/, 'C') }); assert.deepEqual(real, { ok: true, path: project });
});
test('Windows: copied text reaches the clipboard unchanged', { skip }, async () => {
  const { winLaunch } = require('../app/server.cjs'); const text = '中文 "引号" & %PATH%\nsecond line 🎨';
  await new Promise(done => winLaunch('pbcopy', [], text).once('exit', done));
  const got = spawnSync('powershell.exe', ['-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Out.Write((Get-Clipboard -Raw))'], { encoding: 'utf8' });
  assert.equal(got.stdout.replaceAll('\r\n', '\n').replace(/\n$/, ''), text);
});
test('Windows: Antigravity folders are read from its database', { skip }, t => {
  const home = temp(t); const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(path.join(home, 'conversation_summaries.db'));
  db.exec('create table conversation_summaries(conversation_id text, workspace_uris text)'); db.prepare('insert into conversation_summaries values (?, ?)').run('c-1', JSON.stringify(['file:///c%3A/Users/ann/%E5%91%A8%E6%8A%A5', 'vscode-remote://x/y'])); db.close();
  const { workspacesOf } = require('../app/server.cjs'); const find = id => workspacesOf({ 'antigravity.google/conversation_id': id }, { dataDir: home });
  assert.deepEqual(find('c-1'), ['C:/Users/ann/周报']); assert.deepEqual(find('c-2'), []);
  assert.deepEqual(workspacesOf({ 'codex/sandbox-state-meta': { sandboxCwd: 'C:\\Users\\ann\\x' } }), ['C:/Users/ann/x']);
});
test('Windows: Install.cmd connects both clients, repeats safely and uninstalls cleanly', { skip }, t => {
  const home = temp(t); const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/ghost.json'), 'utf8')).version;
  const cindy = path.join(home, `task-whiteboard-${version}.cindy`); fs.writeFileSync(cindy, 'x'); const pack = path.join(home, 'pack & tools');
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'bridge/daily/package/build.cjs'), cindy, pack]).status, 0);
  assert.ok(fs.readFileSync(path.join(pack, 'Install.cmd'), 'utf8').includes('\r\n'));
  // An npm install of Codex: codex.cmd is only a wrapper around this script
  const npm = path.join(home, 'npm'); const script = path.join(npm, 'node_modules/@openai/codex/bin/codex.js'); fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(script), 'package.json'), '{"type":"commonjs"}'); fs.writeFileSync(script, `require('fs').appendFileSync(${JSON.stringify(path.join(home, 'log'))},process.argv.slice(2).join(' ')+'\\n');if(process.argv.includes('list'))console.log('cindy-whiteboard-local')`);
  const agyConfig = path.join(home, '.gemini/config/mcp_config.json'); fs.mkdirSync(path.dirname(agyConfig), { recursive: true });
  const other = { command: 'x', args: ['keep'] }; fs.writeFileSync(agyConfig, JSON.stringify({ mcpServers: { other, 'cindy-whiteboard': { command: 'node', args: ['C:\\old\\mcp.cjs', '--client', 'agy'] } } }));
  const env = { USERPROFILE: home, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATH: [npm, path.dirname(process.execPath)].join(';'), CODEX_HOME: path.join(home, '.codex') };
  const run = (...args) => spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${path.join(pack, 'scripts/install.cmd')}" ${args.join(' ')}"`], { env, encoding: 'utf8', windowsVerbatimArguments: true });
  for (let n = 0; n < 2; n += 1) { const done = run('install', '--no-cindy'); assert.equal(done.status, 0, done.stdout + done.stderr); assert.match(done.stdout, /Antigravity: connected[^]*Codex: connected/); }
  assert.deepEqual(JSON.parse(fs.readFileSync(agyConfig, 'utf8')).mcpServers, { other }, 'the old entry is replaced, other servers stay');
  const board = JSON.parse(fs.readFileSync(path.join(home, '.gemini/config/plugins/cindy-whiteboard/mcp_config.json'), 'utf8')).mcpServers.board;
  const hello = spawnSync(board.command, board.args, { env, encoding: 'utf8', input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{}}}\n' });
  assert.match(hello.stdout, /"serverInfo"/);
  assert.match(run('status').stdout, /Antigravity: connected\s+Codex: connected/); assert.equal(run('uninstall').status, 0); assert.ok(!fs.existsSync(path.join(home, '.cindy-whiteboard/app'))); assert.notEqual(run('nonsense').status, 0);
});
