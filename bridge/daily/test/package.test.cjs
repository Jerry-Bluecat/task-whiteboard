'use strict';
// 给别人用的安装包：在临时 HOME 里装、重复装、卸。装了 codex 程序就用真的（CODEX_HOME 也在临时目录），没有就跳过那一段。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { ROOT } = require('./app-harness.cjs');
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/ghost.json'), 'utf8'));

test('安装包：两端接上、旧接入换掉、重复装没有副作用、卸载干净，授权和别的配置不动', { skip: process.platform === 'win32' && 'macOS installer; see windows.test.cjs' }, async t => {
  const home = fs.mkdtempSync('/private/tmp/wb-pack-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cindy = path.join(home, `task-whiteboard-${version}.cindy`);
  fs.writeFileSync(cindy, 'x');
  const pack = path.join(home, '有 空格的 技能');
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'bridge/daily/package/build.cjs'), cindy, pack]).status, 0);
  assert.ok(!fs.readFileSync(path.join(pack, 'SKILL.md'), 'utf8').includes('{{'));
  // Skill Pilot 上架会整个跳过它觉得含密钥的文件（规则照抄自它的 team_hub.py），少一个文件别人装上就是坏的
  const looksSecret = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:sk-|ghp_|github_pat_|AKIA|xoxb-)[A-Za-z0-9_-]{16,}|(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?[^\s"',;\x00-\x1f]{16,}/i;
  const flagged = fs.readdirSync(pack, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
    .map(item => path.join(item.parentPath, item.name)).filter(file => looksSecret.test(fs.readFileSync(file, 'utf8')));
  assert.deepEqual(flagged, []);
  assert.ok(fs.statSync(path.join(pack, 'Install.command')).mode & 0o100);
  const guide = fs.readFileSync(path.join(pack, 'guide/README.md'), 'utf8');
  const images = [...guide.matchAll(/!\[[^\]]+\]\(([^)]+)\)/g)].map(match => match[1]);
  assert.ok(images.length >= 4 && images.every(file => fs.existsSync(path.join(pack, 'guide', file))), images.join());
  assert.match(fs.readFileSync(path.join(ROOT, 'plugin/node/worker.cjs'), 'utf8'), new RegExp(`const VERSION = '${version.replaceAll('.', '\\.')}'`));
  const agyConfig = path.join(home, '.gemini/config/mcp_config.json');
  fs.mkdirSync(path.dirname(agyConfig), { recursive: true });
  const other = { command: 'x', args: ['别的'] };
  fs.writeFileSync(agyConfig, JSON.stringify({ mcpServers: { other, 'cindy-whiteboard': { command: '/usr/bin/env', args: ['node', '/old/bridge/daily/mcp.cjs', '--client', 'agy'] } } }));
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-x"\n\n[mcp_servers.cindy-whiteboard]\ncommand = "/usr/bin/env"\nargs = ["node", "/old/bridge/daily/mcp.cjs", "--client", "codex"]\n\n[mcp_servers.keep]\ncommand = "keep"\n');
  const before = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  const env = { HOME: home, PATH: process.env.PATH, CODEX_HOME: codexHome };
  const run = (...args) => spawnSync('/bin/sh', [path.join(pack, 'scripts/install.sh'), ...args], { env, encoding: 'utf8' });
  const codexCli = spawnSync('/bin/sh', ['-c', 'command -v codex'], { env, encoding: 'utf8' }).stdout.trim();
  const only = codexCli ? [] : ['--only', 'agy'];
  const first = run('install', '--no-cindy', ...only);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const grants = path.join(home, '.cindy-whiteboard/grants.json');
  const key = fs.readFileSync(path.join(home, '.cindy-whiteboard/agy.key'), 'utf8');
  fs.writeFileSync(grants, JSON.stringify({ version: 1, grants: [{ project: '/a', client: 'agy', access: 'full' }] }), { mode: 0o600 });
  assert.equal(run('install', '--no-cindy', ...only).status, 0);
  assert.match(fs.readFileSync(grants, 'utf8'), /"\/a"/);
  assert.equal(fs.readFileSync(path.join(home, '.cindy-whiteboard/agy.key'), 'utf8'), key);
  assert.deepEqual(JSON.parse(fs.readFileSync(agyConfig, 'utf8')).mcpServers, { other });
  const { board } = JSON.parse(fs.readFileSync(path.join(home, '.gemini/config/plugins/cindy-whiteboard/mcp_config.json'), 'utf8')).mcpServers;
  // 照配置真的起一次
  const child = spawn(board.command, board.args, { env: { HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.end(['initialize', 'tools/list'].map((method, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method, params: {} })).join('\n') + '\n');
  let out = '';
  for await (const chunk of child.stdout) out += chunk;
  assert.match(out, /board_draw/);
  if (codexCli) {
    const list = spawnSync(codexCli, ['mcp', 'list', '--json'], { env, encoding: 'utf8' }).stdout;
    const names = JSON.parse(list).map(item => item.name);
    assert.ok(names.includes('keep') && !names.includes('cindy-whiteboard'), list);
    assert.match(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'), /cindy-whiteboard@cindy-whiteboard-local/);
    assert.match(run('status').stdout, /Codex: connected/);
  }
  // 只卸一端：另一端和共用的运行文件都留着
  if (codexCli) {
    assert.equal(run('uninstall', '--only', 'codex').status, 0);
    assert.ok(fs.existsSync(path.join(home, '.gemini/config/plugins/cindy-whiteboard')) && fs.existsSync(path.join(home, '.cindy-whiteboard/app/mcp.cjs')));
  }
  assert.equal(run('uninstall').status, 0);
  assert.ok(!fs.existsSync(path.join(home, '.gemini/config/plugins/cindy-whiteboard')) && !fs.existsSync(path.join(home, '.cindy-whiteboard/app')));
  assert.ok(fs.existsSync(grants));
  const config = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
  assert.match(config, /model = "gpt-x"/);
  if (codexCli) assert.doesNotMatch(config, /cindy-whiteboard/);
  else assert.equal(config, before, 'Antigravity-only setup must leave Codex settings unchanged');
});

test('安装包：Codex 装到一半失败，原来的接入一个字不少；--text-only 的接入不替换；卸不掉就说没卸掉', { skip: process.platform === 'win32' && 'macOS installer; see windows.test.cjs' }, t => {
  const home = fs.mkdtempSync('/private/tmp/wb-pack-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cindy = path.join(home, `task-whiteboard-${version}.cindy`);
  fs.writeFileSync(cindy, 'x');
  const pack = path.join(home, 'pack');
  spawnSync(process.execPath, [path.join(ROOT, 'bridge/daily/package/build.cjs'), cindy, pack]);
  // 替身：记下每次命令；FAIL 里的命令失败；mcp get 照 ENTRY 回
  const fake = path.join(home, 'codex');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${home}/log"\ncase "$*" in "mcp get"*) cat "${home}/entry";; esac\nif [ -n "$FAIL" ]; then case "$*" in $FAIL*) echo nope >&2; exit 1;; esac; fi\n`, { mode: 0o755 });
  const codexHome = path.join(home, '.codex');
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, 'config.toml'), 'keep = 1\n');
  const entry = (...args) => fs.writeFileSync(path.join(home, 'entry'), JSON.stringify({ transport: { command: 'node', args: ['/old/mcp.cjs', '--client', 'codex', ...args] } }));
  const run = (args, FAIL = '') => {
    fs.rmSync(path.join(home, 'log'), { force: true });
    const res = spawnSync('/bin/sh', [path.join(pack, 'scripts/install.sh'), ...args], { env: { HOME: home, PATH: [home, process.env.PATH].join(path.delimiter), CODEX_HOME: codexHome, WB_CODEX: fake, FAIL }, encoding: 'utf8' });
    return { ...res, log: fs.existsSync(path.join(home, 'log')) ? fs.readFileSync(path.join(home, 'log'), 'utf8') : '' };
  };
  entry();
  const failed = run(['install', '--no-cindy', '--only', 'codex'], 'plugin add');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /Existing MCP entry retained/);
  assert.doesNotMatch(failed.log, /mcp remove/);
  const good = run(['install', '--no-cindy', '--only', 'codex']);
  assert.match(good.log, /plugin add [^]*mcp remove/);
  assert.equal(fs.readdirSync(codexHome).filter(name => name.endsWith('.whiteboard-bak')).length, 1);
  entry('--text-only');
  assert.doesNotMatch(run(['install', '--no-cindy', '--only', 'codex']).log, /mcp remove/);
  fs.writeFileSync(path.join(home, 'entry'), JSON.stringify({ transport: { command: 'node', args: ['/mine/mcp.cjs'] } })); // 用户自己的同名接入：不动
  assert.doesNotMatch(run(['install', '--no-cindy', '--only', 'codex']).log, /mcp remove/);
  const stuck = run(['uninstall'], 'plugin remove');
  assert.equal(stuck.status, 1);
  assert.match(stuck.stdout, /removal incomplete/);
  assert.ok(fs.existsSync(path.join(home, '.cindy-whiteboard/codex')) && fs.existsSync(path.join(home, '.cindy-whiteboard/app')));
  assert.notEqual(run(['uninstall', '--only', 'x']).status, 0);
});
