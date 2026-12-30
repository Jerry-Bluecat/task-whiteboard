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
const endpoint = state => { try { return access.endpointOf(state); } catch { return null; } };
const reaches = name => new Promise(done => net.connect(name).once('connect', function () { this.destroy(); done(true); }).once('error', () => done(false)));
test('Windows: a damaged, replaced or deleted board.pipe is repaired; exit leaves a newer name alone', { skip }, async t => {
  const home = temp(t); const state = path.join(home, '.cindy-whiteboard'); access.initState(state); const file = path.join(state, 'board.pipe');
  const only = worker(t, home); let name = await until(() => endpoint(state));
  const dead = '\\\\.\\pipe\\cindy-whiteboard-' + '0'.repeat(32);
  for (const [how, harm] of [['damaged', () => fs.writeFileSync(file, 'x')], ['stale name', () => fs.writeFileSync(file, dead)], ['deleted', () => fs.unlinkSync(file)],
    ['new file', () => { fs.writeFileSync(file + '2', 'junk'); fs.renameSync(file + '2', file); }]]) {
    harm(); const now = await until(() => { const next = endpoint(state); return next && next !== name && next !== dead && next; });
    assert.ok(now, how); assert.equal(await reaches(now), true, how); name = now;
  }
  fs.writeFileSync(file, dead); const gone = new Promise(done => only.child.once('exit', done)); only.child.stdin.end(); await gone;
  assert.equal(fs.readFileSync(file, 'utf8'), dead);
});
test('Windows: two workers starting together settle on one pipe, and the other takes over when it stops', { skip }, async t => {
  const home = temp(t); const state = path.join(home, '.cindy-whiteboard'); access.initState(state);
  const pair = [worker(t, home), worker(t, home)]; await until(() => endpoint(state)); await new Promise(done => setTimeout(done, 7000));
  const name = endpoint(state); assert.equal(await reaches(name), true);
  const live = await Promise.all(pair.map(item => item.ask('wb/attach', {}))); assert.deepEqual(live.map(item => item.listening).sort(), [false, true]);
  pair[live.findIndex(item => item.listening)].child.stdin.end();
  const next = await until(() => { const now = endpoint(state); return now && now !== name && now; }); assert.equal(await reaches(next), true);
});
test('Windows: a grant covers one folder in any letter case, and removing it in another case removes it', { skip }, async t => {
  const home = temp(t); const state = path.join(home, '.cindy-whiteboard'); access.initState(state); const dir = path.join(home, 'Work Docs'); fs.mkdirSync(dir);
  const project = dir.replaceAll('\\', '/'); const low = 'c' + project.toLowerCase().slice(1); worker(t, home); await until(() => endpoint(state));
  const { requestTool } = require('../app/server.cjs'); const code = async p => (await requestTool('codex', access.normalizeProject(p), { tool: 'board_open', args: {} }, state)).errorCode;
  access.grantAccess({ client: 'codex', project: dir, access: 'full', stateDir: state }); access.grantAccess({ client: 'codex', project: low, access: 'full', stateDir: state });
  assert.equal(access.readGrantsFile(state).grants.length, 1);
  assert.deepEqual([await code(project), await code(low)], ['HOST_NOT_READY', 'HOST_NOT_READY'], 'allowed; only Cindy is missing here');
  assert.equal(access.revokeAccess({ client: 'codex', project: dir.toUpperCase(), stateDir: state }).removed, true);
  assert.deepEqual([await code(project), await code(low)], ['NOT_AUTHORIZED', 'NOT_AUTHORIZED']);
});
test('Windows: where a folder is set to be case sensitive, a grant for Docs does not open a different folder named docs', { skip }, async t => {
  const home = temp(t); const state = path.join(home, '.cindy-whiteboard'); access.initState(state); const top = path.join(home, 'cs'); fs.mkdirSync(top);
  const set = spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', top, 'enable'], { encoding: 'utf8' });
  if (set.status !== 0) { t.skip(`this system cannot make a folder case sensitive: ${set.stdout}`); return; }
  fs.mkdirSync(path.join(top, 'Docs')); fs.mkdirSync(path.join(top, 'docs')); worker(t, home); await until(() => endpoint(state));
  const { requestTool } = require('../app/server.cjs'); const code = async p => (await requestTool('codex', access.normalizeProject(p), { tool: 'board_open', args: {} }, state)).errorCode;
  access.grantAccess({ client: 'codex', project: path.join(top, 'Docs'), access: 'full', stateDir: state });
  assert.deepEqual([await code(path.join(top, 'Docs')), await code(path.join(top, 'docs'))], ['HOST_NOT_READY', 'NOT_AUTHORIZED']);
  fs.renameSync(path.join(top, 'Docs'), path.join(home, 'away'));
  assert.equal(await code(path.join(top, 'docs')), 'NOT_AUTHORIZED', 'the allowed folder is gone; another folder does not take its place');
  fs.renameSync(path.join(home, 'away'), path.join(top, 'Docs'));
  assert.deepEqual([await code(path.join(top, 'Docs')), await code(path.join(top, 'docs'))], ['HOST_NOT_READY', 'NOT_AUTHORIZED']);
});
test('Windows: an allowed folder, or a folder above it, that later becomes a junction is no longer allowed', { skip }, async t => {
  const home = temp(t); const state = path.join(home, '.cindy-whiteboard'); access.initState(state); worker(t, home); await until(() => endpoint(state));
  const { requestTool } = require('../app/server.cjs'); const code = async p => (await requestTool('codex', access.normalizeProject(p), { tool: 'board_open', args: {} }, state)).errorCode;
  const top = path.join(home, 'dev'); const dir = path.join(top, 'app'); const grant = p => access.grantAccess({ client: 'codex', project: p, access: 'full', stateDir: state });
  fs.mkdirSync(dir, { recursive: true }); grant(dir); assert.equal(await code(dir), 'HOST_NOT_READY');
  fs.renameSync(dir, path.join(home, 'moved')); fs.symlinkSync(path.join(home, 'moved'), dir, 'junction');
  assert.equal(await code(dir), 'NOT_AUTHORIZED'); assert.throws(() => grant(dir), { code: 'SYMLINK_REJECTED' });
  fs.rmdirSync(dir); fs.renameSync(path.join(home, 'moved'), dir); assert.equal(await code(dir), 'HOST_NOT_READY', 'moved back');
  fs.renameSync(top, path.join(home, 'dev2')); fs.symlinkSync(path.join(home, 'dev2'), top, 'junction');
  assert.equal(await code(dir), 'NOT_AUTHORIZED'); assert.throws(() => grant(dir), { code: 'SYMLINK_REJECTED' });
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
  fs.symlinkSync(dir, path.join(home, 'Link'), 'junction'); const link = home.replaceAll('\\', '/') + '/Link';
  assert.deepEqual(await ask('wb/dir', { path: link.slice(0, -4) + 'link' }), { ok: true, path: link }, 'the name of the link itself, not its target');
  assert.equal((await ask('wb/dir', { path: project + '/none' })).errorCode, 'NOT_FOUND');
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
test('Windows: double-clicking Install.cmd works from a Chinese folder; a failed setup keeps the old entry; custom entries stay; a failed removal says so', { skip }, t => {
  const home = temp(t); const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/ghost.json'), 'utf8')).version;
  const cindy = path.join(home, `task-whiteboard-${version}.cindy`); fs.writeFileSync(cindy, 'x'); const pack = path.join(home, '下载 & 工具 (1)');
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'bridge/daily/package/build.cjs'), cindy, pack]).status, 0);
  const npm = path.join(home, 'npm 全局'); const fake = path.join(npm, 'node_modules/@openai/codex/bin/codex.js'); fs.mkdirSync(path.dirname(fake), { recursive: true }); fs.writeFileSync(path.join(path.dirname(fake), 'package.json'), '{"type":"commonjs"}'); const log = path.join(home, 'log'); const entryFile = path.join(home, 'entry');
  fs.writeFileSync(fake, `const fs=require('fs');const a=process.argv.slice(2).join(' ');fs.appendFileSync(${JSON.stringify(log)},a+'\\n');if(a.startsWith('mcp get'))console.log(fs.readFileSync(${JSON.stringify(entryFile)},'utf8'));if(process.env.FAIL&&a.startsWith(process.env.FAIL)){console.error('nope');process.exit(1)}`);
  const codexHome = path.join(home, '.codex'); fs.mkdirSync(codexHome); fs.writeFileSync(path.join(codexHome, 'config.toml'), 'keep = 1\n');
  const entry = (...args) => fs.writeFileSync(entryFile, JSON.stringify({ transport: { command: 'node', args } })); const old = ['C:\\old\\mcp.cjs', '--client', 'codex'];
  const env = { USERPROFILE: home, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATH: [npm, path.dirname(process.execPath)].join(';'), CODEX_HOME: codexHome };
  const run = (file, args, FAIL = '') => { fs.rmSync(log, { force: true });
    const res = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${path.join(pack, file)}" ${args}"`], { env: { ...env, FAIL }, input: '\r\n', encoding: 'utf8', windowsVerbatimArguments: true });
    return { ...res, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' }; };
  entry(...old); const failed = run('scripts/install.cmd', 'install --no-cindy --only codex', 'plugin add');
  assert.equal(failed.status, 1, failed.stdout + failed.stderr); assert.match(failed.stdout, /Existing MCP entry retained/); assert.doesNotMatch(failed.log, /mcp remove/);
  const clicked = run('Install.cmd', ''); assert.equal(clicked.status, 0, clicked.stdout + clicked.stderr); assert.match(clicked.stdout, /Codex: connected/); assert.match(clicked.log, /plugin add [^]*mcp remove/);
  assert.equal(fs.readdirSync(codexHome).filter(name => name.endsWith('.whiteboard-bak')).length, 1);
  for (const custom of [[...old, '--text-only'], ['D:\\mine\\mcp.cjs'], ['D:\\mine\\mcp.cjs', '--client', 'other']]) { entry(...custom); assert.doesNotMatch(run('scripts/install.cmd', 'install --no-cindy --only codex').log, /mcp remove/, custom.join(' ')); }
  const stuck = run('scripts/install.cmd', 'uninstall', 'plugin remove'); assert.equal(stuck.status, 1); assert.match(stuck.stdout, /removal incomplete/);
  assert.ok(fs.existsSync(path.join(home, '.cindy-whiteboard/codex')) && fs.existsSync(path.join(home, '.cindy-whiteboard/app')));
});
