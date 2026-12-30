'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WIN = process.platform === 'win32';
const PACK = path.resolve(__dirname, '..');
const HOME = os.homedir();
const STATE = path.join(HOME, '.cindy-whiteboard');
const APP = path.join(STATE, 'app');
const NODE = (file => (/fnm_multishells|^(?:\/private)?\/(?:tmp|var\/folders)\//.test(file) ? fs.realpathSync(file) : file))(process.env.WB_NODE || process.execPath);
const NAME = 'cindy-whiteboard';
const MARKET = 'cindy-whiteboard-local';
const VERSION = JSON.parse(fs.readFileSync(path.join(PACK, 'runtime/plugin/ghost.json'), 'utf8')).version;
const DESC = 'Work on a private chat board or a shared project board. Move blocks and leave comments for your agent.';
const AGY_CONFIG = path.join(HOME, '.gemini/config');
const AGY_PLUGIN = path.join(AGY_CONFIG, 'plugins', NAME);
const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CODEX_MARKET = path.join(STATE, 'codex');
const LINK = `codex://plugins/${NAME}@${MARKET}/app/board_open`;
const say = text => console.log(text);
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); };
const serverFor = client => ({ command: NODE, args: [path.join(APP, 'mcp.cjs'), '--client', client], env: { WB_BUILD: String(Date.now()) } });
// Our earlier connector always ran mcp.cjs with "--client <this client>". Anything else under the same name is the user's own: keep it
const isOurs = (entry, client) => { const args = (entry?.args ?? []).map(String); const at = args.findIndex(item => /(?:^|[\\/])mcp\.cjs$/.test(item));
  return at !== -1 && args[at + 1] === '--client' && args[at + 2] === client && !args.includes('--text-only'); };

function backup(file) {
  const target = `${file}.${new Date().toISOString().replace(/[-:]|\..*/g, '')}.whiteboard-bak`;
  fs.copyFileSync(file, target);
  return target;
}

// Virus scanners can hold new files open for a moment on Windows
function moveDir(from, to) {
  for (let n = 0; ; n += 1) {
    try { fs.renameSync(from, to); return; } catch (error) {
      if (!WIN || n >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
function installRuntime() {
  const { initState } = require(path.join(PACK, 'runtime/access.cjs'));
  initState(STATE);
  const next = `${APP}.new`;
  const old = `${APP}.old`;
  for (const dir of [next, old]) fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(path.join(PACK, 'runtime'), next, { recursive: true });
  if (fs.existsSync(APP)) moveDir(APP, old);
  moveDir(next, APP);
  fs.rmSync(old, { recursive: true, force: true, maxRetries: 5 });
}

const older = version => {
  const [a, b] = [version, VERSION].map(text => String(text ?? '0').split('.').map(Number));
  for (let i = 0; i < 3; i += 1) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) < (b[i] || 0);
  return false;
};
async function cindyState() {
  const lib = [APP, path.join(PACK, 'runtime')].find(dir => fs.existsSync(path.join(dir, 'app/server.cjs')));
  const { requestTool } = require(path.join(lib, 'app/server.cjs'));

  const { errorCode, version } = await requestTool('codex', '/', { tool: 'board_open', args: {} }, STATE);
  if (errorCode === 'NOT_AUTHORIZED') return older(version) ? 'old' : 'ok';
  return ['SOCKET_UNAVAILABLE', 'KEY_MISSING', 'STATE_DIR_MISSING', 'STATE_DIR_INSECURE', 'SOCKET_ERROR', 'SOCKET_DISCONNECTED'].includes(errorCode) ? 'off' : 'old';
}
const winApps = () => [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles].filter(Boolean);
const winCindy = () => winApps().flatMap(dir => {
  try { return fs.readdirSync(dir).filter(name => /^cindy/i.test(name)).flatMap(name => ['Cindy.exe', `${name}.exe`].map(exe => path.join(dir, name, exe))); } catch { return []; }
}).find(file => fs.existsSync(file));
const cindyApp = () => WIN ? winCindy() : ['/Applications', path.join(HOME, 'Applications')].flatMap(dir => {
  try { return fs.readdirSync(dir).filter(name => /^Cindy.*\.app$/i.test(name)).map(name => path.join(dir, name)); } catch { return []; }
})[0];
const cindyFile = () => fs.readdirSync(path.join(PACK, 'assets')).filter(name => name.endsWith('.cindy')).map(name => path.join(PACK, 'assets', name))[0];

// ---------- Antigravity ----------
const hasAgy = () => fs.existsSync(AGY_CONFIG) || (WIN ? winApps().some(dir => fs.existsSync(path.join(dir, 'Antigravity'))) : fs.existsSync('/Applications/Antigravity.app'));
function installAgy() {
  writeJson(path.join(AGY_PLUGIN, 'plugin.json'), { $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: NAME, displayName: 'Task Whiteboard',
    version: VERSION, description: DESC, logo: 'assets/logo.svg', suggestedPrompts: ['Open the whiteboard', 'Show project progress on the whiteboard'] });
  writeJson(path.join(AGY_PLUGIN, 'mcp_config.json'), { mcpServers: { board: serverFor('agy') } });
  fs.mkdirSync(path.join(AGY_PLUGIN, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(PACK, 'assets/logo.svg'), path.join(AGY_PLUGIN, 'assets/logo.svg'));

  const file = path.join(AGY_CONFIG, 'mcp_config.json');
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return; }
  if (!isOurs(config.mcpServers?.[NAME], 'agy')) return;
  say(`  Replaced legacy connector. Configuration backup at ${backup(file)}`);
  delete config.mcpServers[NAME];
  writeJson(file, config);
}

// ---------- Codex ----------
// npm installs codex.cmd, which Node will not start without a shell: run the script it points to instead
const winCodex = () => [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'OpenAI/Codex/bin/codex.exe'),
  ...String(process.env.PATH ?? process.env.Path).split(';').filter(Boolean).flatMap(dir => [path.join(dir, 'codex.exe'), path.join(dir, 'node_modules/@openai/codex/bin/codex.js')])]
  .find(file => file && fs.existsSync(file));
const codexBin = () => WIN ? winCodex() : ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', '/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex',
  ...String(process.env.PATH).split(':').map(dir => path.join(dir, 'codex'))].find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } });
function codex(...args) {
  const bin = process.env.WB_CODEX || codexBin();
  const [exe, list] = /\.c?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  const run = spawnSync(exe, list, { windowsHide: true, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { ok: run.status === 0, out: `${run.stdout ?? ''}`.trim(), err: `${run.stderr ?? ''}`.trim() || String(run.error?.message ?? '') };
}
function installCodex() {
  writeJson(path.join(CODEX_MARKET, '.agents/plugins/marketplace.json'), { name: MARKET, interface: { displayName: 'Task Whiteboard (Local)' }, plugins: [{
    name: NAME, source: { source: 'local', path: `./plugins/${NAME}` }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }] });
  const dir = path.join(CODEX_MARKET, 'plugins', NAME);
  writeJson(path.join(dir, '.codex-plugin/plugin.json'), { name: NAME, version: VERSION, description: DESC, mcpServers: './.mcp.json', interface: {
    displayName: 'Task Whiteboard', shortDescription: 'Draw with your agent in a chat or shared project.', longDescription: DESC, developerName: 'Task Whiteboard', category: 'Productivity',
    capabilities: ['Interactive', 'Read', 'Write'], defaultPrompt: ['Open the whiteboard', 'Show project progress on the whiteboard'], brandColor: '#2F6FEB',
    composerIcon: './assets/logo.svg', logo: './assets/logo.svg' } });
  writeJson(path.join(dir, '.mcp.json'), { mcpServers: { board: { ...serverFor('codex'), startup_timeout_sec: 20, tool_timeout_sec: 180 } } });
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(PACK, 'assets/logo.svg'), path.join(dir, 'assets/logo.svg'));
  for (const args of [['plugin', 'marketplace', 'add', CODEX_MARKET], ['plugin', 'add', `${NAME}@${MARKET}`]]) {
    const run = codex(...args);
    if (!run.ok) throw new Error(`Existing MCP entry retained. Command failed: codex ${args.join(' ')} — ${run.err.slice(-400)}`);
  }

  let old;
  try { old = JSON.parse(codex('mcp', 'get', NAME, '--json').out); } catch { return; }
  if (!isOurs(old.transport ?? old, 'codex')) return;
  const saved = backup(path.join(CODEX_HOME, 'config.toml'));
  say(codex('mcp', 'remove', NAME).ok ? `  Replaced legacy connector. Configuration backup at ${saved}` : `  Legacy connector remains. Inspect before removing with codex mcp remove ${NAME}`);
}

function onlyOf(argv) {
  if (!argv.includes('--only')) return null;
  const only = argv[argv.indexOf('--only') + 1];
  if (!['codex', 'agy'].includes(only)) throw new Error('Use --only codex or --only agy');
  return only;
}
async function install(argv) {
  const only = onlyOf(argv);
  installRuntime();
  say(`Task Whiteboard ${VERSION}`);
  let failed = false;
  const done = [];
  for (const [client, label, has, run] of [['agy', 'Antigravity', hasAgy, installAgy], ['codex', 'Codex', codexBin, installCodex]]) {
    if (only && only !== client) continue;
    if (!has()) { say(`- ${label}: not found, skipped`); continue; }
    try { run(); done.push(client); say(`- ${label}: connected`); } catch (error) { failed = true; say(`- ${label}: setup failed. ${error.message}`); }
  }
  let cindy = await cindyState();
  if (cindy !== 'ok' && !argv.includes('--no-cindy')) {
    if (!cindyApp()) say('- Cindy: not found. Install Cindy first, then run this installer again.');
    else {
      if (WIN) spawn(cindyApp(), [cindyFile()], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
      else spawnSync('/usr/bin/open', ['-a', cindyApp(), cindyFile()]);
      say(`- Cindy: ${cindy === 'old' ? 'update needed' : 'plugin unavailable'}. Confirm installation in Cindy or open ${cindyFile()}`);
    }
  } else if (cindy === 'ok') say('- Cindy: plugin running');
  say('\nOpen your board (keep Cindy running):');
  if (done.includes('codex')) say(`- Codex: More → Task Whiteboard, or + in the chat sidebar. ${LINK}\n  After setup, quit ChatGPT / Codex${WIN ? ' completely, including its tray icon,' : ' (Cmd-Q)'} and reopen it.`);
  if (done.includes('agy')) say('- Antigravity: Plugins → Task Whiteboard in the chat sidebar.');
  say('- Cindy: Task Whiteboard next to the message box.');
  say('- Or ask your agent to open the whiteboard. Approve each project in the client before first use.');
  return failed ? 1 : 0;
}

async function status() {
  const file = path.join(APP, 'plugin/ghost.json');
  say(`Runtime: ${fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).version : 'not installed'} (installer ${VERSION})`);
  say(`Cindy plugin: ${{ ok: 'running', old: 'update required', off: 'unavailable (open Cindy and enable Task Whiteboard)' }[await cindyState()]}`);
  say(`Antigravity: ${fs.existsSync(path.join(AGY_PLUGIN, 'mcp_config.json')) ? 'connected' : 'not connected'}`);
  const bin = process.env.WB_CODEX || codexBin();
  say(`Codex: ${bin && fs.existsSync(CODEX_MARKET) && codex('plugin', 'marketplace', 'list').out.includes(MARKET) ? 'connected' : 'not connected'}`);
  return 0;
}

function uninstall(argv) {
  const only = onlyOf(argv);
  if (only !== 'codex') { fs.rmSync(AGY_PLUGIN, { recursive: true, force: true }); say('- Antigravity: removed'); }
  if (only !== 'agy' && fs.existsSync(CODEX_MARKET)) {
    const problems = [['plugin', 'remove', `${NAME}@${MARKET}`], ['plugin', 'marketplace', 'remove', MARKET]]
      .map(args => codex(...args)).filter(run => !run.ok).map(run => run.err.slice(-300));
    if (problems.length) { say(`- Codex: removal incomplete. Files retained for retry. ${problems.join('; ')}`); return 1; }
    fs.rmSync(CODEX_MARKET, { recursive: true, force: true });
    say('- Codex: removed');
  }

  if (!fs.existsSync(AGY_PLUGIN) && !fs.existsSync(CODEX_MARKET)) fs.rmSync(APP, { recursive: true, force: true });
  say('Your boards remain in Cindy. Manage the host plugin separately in Cindy.');
  return 0;
}

(async () => {
  if (process.platform !== 'darwin' && !WIN) throw new Error('This installer requires macOS or Windows.');
  const [command = 'install', ...argv] = process.argv.slice(2);
  const run = { install, status, uninstall }[command];
  if (!run) throw new Error(`Usage: ${WIN ? 'scripts\\install.cmd' : 'sh scripts/install.sh'} install|status|uninstall [--only codex|agy]`);
  process.exitCode = await run(argv);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
