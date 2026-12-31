'use strict';

// 任务白板 0.12.0 常驻 Node worker：本机外部 Codex / AGY 入口。
// - 只监听私有目录里的 Unix socket（~/.cindy-whiteboard/board.sock，0600），不开网络端口、不读写白板文件或 SQLite。
// - Windows 没有这种 socket 和 0600：改用本机命名管道，管道名每次随机，写在私有目录的 board.pipe 里；私有目录靠用户文件夹自带的权限只给本人。
// - 每条连接一行 JSON 请求：HMAC-SHA256 验签（每端一把 32 字节密钥，0600 文件），±30 秒时间窗，nonce 防重放，
//   每次现读 grants.json 按「项目 + 端」逐条授权；通过后用 node-notification「wb/op」交给 main.js，
//   由 main.js 在本板串行队列里用 library 读写，再用 wb/op_result 交回。超时不重放。
// - 密钥只在内存里用来算 MAC，不进参数、日志、环境或回执；日志只写 stderr，且不含密钥、路径细节或请求内容。
// - 同用户的本机原生程序能读这些文件，这里不声称防得住它们。

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { execFile, spawn } = require('node:child_process');

// 和 ghost.json 一致（package.test.cjs 会查）：安装脚本靠它知道 Cindy 里的插件要不要更新
const VERSION = '0.22.0';

const PRIVATE_DIR = path.join(os.homedir(), '.cindy-whiteboard');
const WIN = process.platform === 'win32';
const SOCKET_PATH = path.join(PRIVATE_DIR, WIN ? 'board.pipe' : 'board.sock');
const PIPE_RE = /^\\\\\.\\pipe\\cindy-whiteboard-[0-9a-f]{32}$/;
const GRANTS_PATH = path.join(PRIVATE_DIR, 'grants.json');
const CLIENTS = new Set(['codex', 'agy']);
const OPS = new Set(['status', 'read', 'write', 'tool']);
// 0.16.0：tool = 在 Antigravity、Codex 里用整套白板（页面与 agent 工具），只给授权为 full 的项目；图片分片要走大行
const FULL_CLIENTS = new Set(['agy', 'codex']);
const MAX_LINE_BYTES = 64 * 1024;
const MAX_TOOL_LINE_BYTES = 34 * 1024 * 1024;
const MAX_STDOUT_LINE_BYTES = 900 * 1024;
const MAX_KEY_FILE_BYTES = 128;
const MAX_GRANTS_BYTES = 256 * 1024;
const TS_WINDOW_MS = 30_000;
const NONCE_TTL_MS = 2 * TS_WINDOW_MS + 5_000;
const MAX_NONCES = 100_000;
const MAX_IN_FLIGHT = 32; // 每个在 Cindy 外开着的白板页固定占一条长等待
const OP_DEADLINE_MS = 15_000;
const OP_WAIT_MS = 20_000;
const TOOL_WAIT_MS = 90_000;
// 宿主限制：发给 main.js 的单行 1MB、main.js 发来的单次参数 256KB；超过就分段
const PART_CHARS = 200 * 1024;
const MAX_OUTCOME_CHARS = 48 * 1024 * 1024;
// 一条连接只走三段，每段一个从进入那一刻起算的固定时限，期间收到什么都不延长（不用空闲超时：零碎数据会刷新它，慢读又会被误断）：
// 收请求 CONN_RECV_MS → 等宿主 OP_WAIT_MS（handleRequest 自己到时回明确结果）→ 发回复 CONN_SEND_MS；全部发完后再留 CONN_LINGER_MS 就关
const CONN_RECV_MS = 10_000;
const CONN_SEND_MS = 10_000;
const CONN_BIG_MS = 30_000; // 超过 64KB 的请求或回复（图片）
const CONN_LINGER_MS = 1_000;
const LISTEN_RETRY_MS = 5_000;
const NONCE_RE = /^[0-9a-f]{32}$/;
const MAC_RE = /^[0-9a-f]{64}$/;
const KEY_RE = /^([0-9a-f]{64})\n?$/;
const CODE_RE = /^[A-Z_]{2,64}$/;
const UID = typeof process.getuid === 'function' ? process.getuid() : null;

const log = message => { try { process.stderr.write(`[task-whiteboard worker] ${message}\n`); } catch { /* 忽略 */ } };

// ---------- JSON-RPC stdio（与 main.js）----------
function sendJson(obj) {
  const line = JSON.stringify(obj) + '\n';
  if (Buffer.byteLength(line, 'utf8') > MAX_STDOUT_LINE_BYTES) {
    if (obj.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: obj.id, error: { code: -32001, message: 'response too large' } }) + '\n');
    }
    return false;
  }
  process.stdout.write(line);
  return true;
}

let hostReady = false;
const pending = new Map(); // opId -> { resolve, timer }

function failAllPending(errorCode) {
  for (const [opId, entry] of pending) {
    clearTimeout(entry.timer);
    pending.delete(opId);
    entry.resolve({ ok: false, errorCode });
  }
}

function forwardToHost(payload) {
  if (!hostReady) return Promise.resolve({ ok: false, errorCode: 'HOST_NOT_READY' });
  if (pending.size >= MAX_IN_FLIGHT) return Promise.resolve({ ok: false, errorCode: 'BUSY' });
  const opId = 'op_' + crypto.randomBytes(12).toString('hex');
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pending.delete(opId);
      resolve({ ok: false, errorCode: 'HOST_TIMEOUT' });
    }, payload.op === 'tool' ? TOOL_WAIT_MS : OP_WAIT_MS);
    pending.set(opId, { resolve, timer, parts: [], chars: 0 });
    const params = { opId, ...payload, deadlineAt: Date.now() + OP_DEADLINE_MS };
    let sent = true;
    const text = payload.op === 'tool' ? JSON.stringify(params) : '';
    if (text.length > PART_CHARS) {
      const total = Math.ceil(text.length / PART_CHARS);
      for (let index = 0; sent && index < total; index += 1) {
        sent = sendJson({ jsonrpc: '2.0', method: 'wb/op_part',
          params: { opId, index, total, data: text.slice(index * PART_CHARS, (index + 1) * PART_CHARS) } });
      }
    } else {
      sent = sendJson({ jsonrpc: '2.0', method: 'wb/op', params });
    }
    if (!sent) {
      clearTimeout(timer);
      pending.delete(opId);
      resolve({ ok: false, errorCode: 'REQUEST_TOO_LARGE' });
    }
  });
}

function handleRpc(req) {
  if (req.method === 'wb/attach') {
    hostReady = true;
    return { ok: true, listening: Boolean(server && listening) };
  }
  if (req.method === 'wb/fs') return projectFs(req.params);
  if (req.method === 'wb/file') return hostFile(req.params);
  if (req.method === 'wb/dir') return realDir(req.params?.path);
  // 大结果分段回来：按序号拼好再当一次 op_result
  if (req.method === 'wb/op_result_part') {
    const { opId, index, total, data } = req.params ?? {};
    const entry = typeof opId === 'string' ? pending.get(opId) : null;
    if (!entry || !Number.isSafeInteger(index) || !Number.isSafeInteger(total) || typeof data !== 'string'
      || index !== entry.parts.length || index >= total || (entry.chars += data.length) > MAX_OUTCOME_CHARS) return { ok: false };
    entry.parts.push(data);
    if (index < total - 1) return { ok: true };
    clearTimeout(entry.timer);
    pending.delete(opId);
    let outcome;
    try { outcome = JSON.parse(entry.parts.join('')); } catch { outcome = null; }
    entry.resolve(plainObject(outcome) ? outcome : { ok: false, errorCode: 'HOST_FAILED' });
    return { ok: true };
  }
  if (req.method === 'wb/op_result') {
    const params = req.params;
    const entry = params && typeof params.opId === 'string' ? pending.get(params.opId) : null;
    if (!entry) return { ok: false };
    clearTimeout(entry.timer);
    pending.delete(params.opId);
    entry.resolve(params.outcome && typeof params.outcome === 'object' ? params.outcome : { ok: false, errorCode: 'HOST_FAILED' });
    return { ok: true };
  }
  return null;
}

readline.createInterface({ input: process.stdin }).on('line', line => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  if (!req || typeof req !== 'object') return;
  let result;
  try {
    result = handleRpc(req);
  } catch {
    if (req.id !== undefined) sendJson({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'worker error' } });
    return;
  }
  if (req.id === undefined) return;
  if (result === null) { sendJson({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } }); return; }
  Promise.resolve(result).then(value => sendJson({ jsonrpc: '2.0', id: req.id, result: value }),
    () => sendJson({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: 'worker error' } }));
});

// ---------- 私有目录与文件 ----------
function privateDirOk() {
  let st;
  try { st = fs.lstatSync(PRIVATE_DIR); } catch { return false; }
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if (UID !== null && st.uid !== UID) return false;
  return WIN || (st.mode & 0o077) === 0;
}

// 读 0600、本用户、非符号链接的普通文件；打开后再核一次是同一个文件
function readPrivateFile(file, maxBytes) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) throw new Error('not a regular file');
  if (UID !== null && st.uid !== UID) throw new Error('wrong owner');
  if (!WIN && (st.mode & 0o077) !== 0) throw new Error('too open');
  if (st.size > maxBytes) throw new Error('too large');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const fst = fs.fstatSync(fd);
    if (fst.ino !== st.ino || (!WIN && fst.dev !== st.dev) || fst.size > maxBytes) throw new Error('file changed');
    const buf = Buffer.alloc(fst.size);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, read);
      if (n <= 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function readKey(client) {
  try {
    const text = readPrivateFile(path.join(PRIVATE_DIR, `${client}.key`), MAX_KEY_FILE_BYTES).toString('utf8');
    const m = KEY_RE.exec(text);
    return m ? Buffer.from(m[1], 'hex') : null;
  } catch {
    return null;
  }
}

// Windows 不许出现在名字里的字符（冒号还会指到文件的附加流），结尾的点和空格会被系统悄悄去掉
const WIN_BAD = /[<>:"\\|?*\u0000-\u001f\u007f]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
// 规范绝对路径：以 / 开头，没有 .、..、空段和结尾斜线（根目录除外），不含控制字符；不做 realpath
// Windows 上是 C:/a/b（大写盘符、正斜杠），盘符根不收；//服务器/共享/… 只有 Cindy 自己的任务能用（share）
function projectOk(project, share = false) {
  if (typeof project !== 'string' || project.length < 1 || project.length > 4096) return false;
  if (WIN) {
    const head = /^(?:[A-Z]:(?=\/[^/])|\/(?=\/[^/]+\/[^/]))/.exec(project);
    return Boolean(head) && (share || head[0] !== '/') && project.normalize('NFC') === project
      && project.slice(head[0].length + 1).split('/').every(seg => seg !== '' && !WIN_BAD.test(seg));
  }
  if (!project.startsWith('/')) return false;
  // 只认 NFC：同一目录的另一种 Unicode 写法会落到另一块板上
  if (project.normalize('NFC') !== project) return false;
  if (/[\u0000-\u001f\u007f]/.test(project)) return false;
  if (project === '/') return true;
  if (project.endsWith('/')) return false;
  return !project.slice(1).split('/').some(seg => seg === '' || seg === '.' || seg === '..');
}

// Windows 不分大小写，但个别文件夹可以设成区分大小写。写法不同的，要查得到、又确实是同一个文件夹才算；查不了就不算
function sameProject(a, b) {
  if (a === b) return true;
  if (!WIN || a.toLowerCase() !== b.toLowerCase()) return false;
  try {
    const [x, y] = [a, b].map(dir => fs.statSync(dir, { bigint: true }));
    return x.ino === y.ino && x.dev === y.dev;
  } catch { return false; }
}
// 允许过的文件夹后来被换成链接（搬走后留个联接），同一个路径就通到别处了：不再算允许。Windows 连上级一起查
function linked(project) {
  const parts = project.split('/');
  for (let n = WIN ? 2 : parts.length; n <= parts.length; n += 1) {
    try { if (fs.lstatSync(parts.slice(0, n).join('/')).isSymbolicLink()) return true; } catch (error) { return !['ENOENT', 'ENOTDIR'].includes(error.code); } // 文件夹不在了不算链接；一时查不了的先不放行
  }
  return false;
}

// 每次现读：{ version:1, grants:[{project, client, access}] }，逐条精确匹配，不认前缀、不列项目
function lookupGrant(client, project) {
  let doc;
  try {
    doc = JSON.parse(readPrivateFile(GRANTS_PATH, MAX_GRANTS_BYTES).toString('utf8'));
  } catch (error) {
    return error && error.code === 'ENOENT' ? { access: null } : { error: 'GRANTS_UNAVAILABLE' };
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.version !== 1 || !Array.isArray(doc.grants)
    || Object.keys(doc).some(key => key !== 'version' && key !== 'grants')) return { error: 'GRANTS_UNAVAILABLE' };
  const found = new Set();
  let progress = false;
  for (const g of doc.grants) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) return { error: 'GRANTS_UNAVAILABLE' };
    const keys = Object.keys(g).sort().join(',');
    // progress: true 是可选的一项：这一端能在 status 里只读看到这个项目的进度区
    if ((keys !== 'access,client,project' && !(keys === 'access,client,progress,project' && g.progress === true)) || !CLIENTS.has(g.client) || !projectOk(g.project)
      || !(g.access === 'ro' || g.access === 'rw' || (g.access === 'full' && FULL_CLIENTS.has(g.client)))) return { error: 'GRANTS_UNAVAILABLE' };
    if (g.client === client && sameProject(g.project, project)) {
      found.add(g.access);
      if (g.progress === true) progress = true;
    }
  }
  if (found.size > 1) return { error: 'GRANTS_UNAVAILABLE' };
  return { access: found.size && !linked(project) ? [...found][0] : null, progress };
}

// ---------- 项目文件（只给 Cindy 外的整套白板用）----------
// Cindy 任务里由宿主读写项目文件；外面来的调用没有 Cindy 任务，由这里代做同样几件事：读、列目录、写和删白板自己的快照与导出文件。
// 只认当前授权为 full 的项目；只收项目内相对路径，逐段拒绝点开头、.. 和符号链接。读按段回（单行有上限），写先攒齐再原子替换。
const FS_READ_CHUNK = 512 * 1024;
const FS_MAX_READ = 16 * 1024 * 1024;
const FS_MAX_WRITE_CHARS = 16 * 1024 * 1024;
const FS_SEGMENT = /^[^.\/\\\u0000-\u001f\u007f][^\/\\\u0000-\u001f\u007f]{0,127}$/u;
const fsWrites = new Map(); // writeId -> { project, path, parts, chars, timer }
const fsFail = errorCode => ({ ok: false, errorCode });

function projectFs(params) {
  if (!plainObject(params) || !projectOk(params.project) || !FULL_CLIENTS.has(params.client)) return fsFail('PATH_INVALID');
  if (lookupGrant(params.client, params.project).access !== 'full') return fsFail('PERMISSION_DENIED');
  return fsOp(params);
}
// Cindy 自己的任务读、开项目文件（Cindy 的读文件接口不认中文名）：只有 main.js 能发来，项目就是那个任务的文件夹；不给写和删
function hostFile(params) {
  if (!plainObject(params) || !projectOk(params.project, true) || !['read', 'list', 'open'].includes(params.op)) return fsFail('PATH_INVALID');
  return fsOp(params);
}
function fsOp(params) {
  const rel = params.path ?? '';
  const segs = rel === '' ? [] : String(rel).split('/');
  if (typeof rel !== 'string' || !segs.every(seg => FS_SEGMENT.test(seg) && !(WIN && WIN_BAD.test(seg))) || (!segs.length && params.op !== 'list')) return fsFail('PATH_INVALID');
  try {
    if (params.op === 'read') return fsRead(params.project, segs, params.offset ?? 0);
    if (params.op === 'list') return fsList(params.project, segs);
    if (params.op === 'open') return fsOpen(params.project, segs);
    if (params.op === 'write') return fsWrite(params, segs);
    if (params.op === 'delete') return fsDelete(params.project, segs);
    return fsFail('INVALID_ARGS');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return fsFail('NOT_FOUND');
    return fsFail(error.wb ?? (error.code === 'EACCES' || error.code === 'EPERM' ? 'PERMISSION_DENIED' : 'WORKDIR_FS_FAILED'));
  }
}
// 伙伴点名要打开某个项目：核文件夹真的在，大小写按磁盘上的来（同一个文件夹写法不同会落到另一块板）。只回路径，不读内容
function realDir(dir) {
  if (!projectOk(dir)) return fsFail('PATH_INVALID');
  try {
    if (!fs.statSync(dir).isDirectory()) return fsFail('NOT_FOUND');
    let real = null;
    try { real = winSlash(fs.realpathSync.native(dir)).normalize('NFC'); } catch (error) { if (!WIN) throw error; } // 有的虚拟盘不支持
    if (real?.toLowerCase() === dir.toLowerCase()) return { ok: true, path: real };
    return { ok: true, path: WIN ? listedName(dir) ?? (real ? dir : unreadable()) : dir }; // 经过符号链接的保持原样：Cindy 认的是用户打开的那个路径
  } catch (error) {
    return fsFail(['ENOENT', 'ENOTDIR'].includes(error.code) ? 'NOT_FOUND' : 'WORKDIR_FS_FAILED'); // 没权限、一时读不了：不能说成没有
  }
}
const unreadable = () => { throw wbError('WORKDIR_FS_FAILED'); };
// Windows：不解开链接，逐级看文件夹里登记的名字，得到真实大小写。有一级看不了就返回 null
function listedName(dir) {
  const [drive, ...segs] = dir.split('/');
  let at = drive;
  try {
    for (const seg of segs) {
      const names = fs.readdirSync(at + '/');
      const name = names.includes(seg) ? seg : names.find(item => item.normalize('NFC').toLowerCase() === seg.toLowerCase());
      if (!name) return null;
      at += '/' + name;
    }
    return at.normalize('NFC');
  } catch { return null; }
}
const winSlash = dir => (WIN ? dir.replace(/\\/g, '/').replace(/^[a-z]:/, head => head.toUpperCase()) : dir);
const wbError = code => Object.assign(new Error(code), { wb: code });
// 从项目目录往下逐段核：中途任何一段是符号链接都拒；返回目标的绝对路径
function fsWalk(project, segs, makeDirs = false) {
  let at = project;
  if (!fs.statSync(at).isDirectory()) throw wbError('PATH_INVALID');
  segs.forEach((seg, i) => {
    at = path.join(at, seg);
    const last = i === segs.length - 1;
    let st;
    try { st = fs.lstatSync(at); } catch (error) {
      if (error.code !== 'ENOENT' || !makeDirs) throw error;
      if (last) return;
      fs.mkdirSync(at);
      st = fs.lstatSync(at);
    }
    if (st.isSymbolicLink()) throw wbError('PATH_INVALID');
    if (!last && !st.isDirectory()) throw wbError('NOT_FOUND');
  });
  return at;
}
function fsRead(project, segs, offset) {
  const file = fsWalk(project, segs);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw wbError('PATH_INVALID');
    if (st.size > FS_MAX_READ) return { ok: false, errorCode: 'TOO_LARGE', bytes: st.size };
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > st.size) throw wbError('INVALID_ARGS');
    const buf = Buffer.alloc(Math.min(FS_READ_CHUNK, st.size - offset));
    const n = buf.length ? fs.readSync(fd, buf, 0, buf.length, offset) : 0;
    return { ok: true, bytes: st.size, mtime: st.mtimeMs, content: buf.subarray(0, n).toString('base64'), next: offset + n, eof: offset + n >= st.size || n === 0 };
  } finally {
    fs.closeSync(fd);
  }
}
// 用电脑的默认应用打开。只直接打开文档、图片、音视频和网页；脚本、程序这类一打开就会运行的，改为在访达里选中
const OPENABLE = /\.(?:md|markdown|txt|csv|tsv|json|ya?ml|log|pdf|html?|png|jpe?g|webp|gif|svg|heic|docx?|xlsx?|pptx?|rtf|pages|numbers|key|canvas|mp4|mov|mp3|m4a|wav)$/i;
// Windows：交给资源管理器，不经过命令行解释，名字里的 & 和 % 不会被当成命令。它打开成功也常返回 1，所以只看有没有启动起来
function winOpen(file, direct) {
  return new Promise(resolve => {
    const child = spawn(path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [direct ? `"${file}"` : `/select,"${file}"`],
      { windowsVerbatimArguments: true, stdio: 'ignore', detached: true });
    child.once('error', () => resolve(fsFail('OPEN_FAILED')));
    child.once('spawn', () => { child.unref(); resolve({ ok: true, how: direct ? 'opened' : 'revealed' }); });
  });
}
function fsOpen(project, segs) {
  if (process.platform !== 'darwin' && !WIN) return fsFail('NOT_SUPPORTED');
  const file = fsWalk(project, segs);
  if (WIN) return winOpen(path.win32.normalize(file), fs.statSync(file).isFile() && OPENABLE.test(file));
  const run = args => new Promise(resolve => execFile('/usr/bin/open', args, { timeout: 8000 }, error => resolve(!error)));
  const reveal = async () => (await run(['-R', file]) ? { ok: true, how: 'revealed' } : fsFail('OPEN_FAILED'));
  if (!fs.statSync(file).isFile() || !OPENABLE.test(file)) return reveal();
  return run([file]).then(done => (done ? { ok: true, how: 'opened' } : reveal())); // 没有默认应用也退到访达
}
function fsList(project, segs) {
  const dir = segs.length ? fsWalk(project, segs) : project;
  const entries = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = item.name.normalize('NFC');
    if (!FS_SEGMENT.test(name) || !(item.isFile() || item.isDirectory())) continue;
    const entry = { path: [...segs, name].join('/'), type: item.isFile() ? 'file' : 'directory' };
    if (item.isFile()) { try { entry.bytes = fs.lstatSync(path.join(dir, item.name)).size; } catch { continue; } }
    entries.push(entry);
    if (entries.length >= 2000) break;
  }
  return { ok: true, entries };
}
// 只写白板自己产出的两类文件：docs 下的两份快照，和导出目录 elements/eN.json
const fsWritable = segs => ['docs/board.md', 'docs/board.whiteboard.md'].includes(segs.join('/'))
  || (segs.length >= 2 && segs.at(-2) === 'elements' && /^e\d+\.json$/.test(segs.at(-1)));
function fsWrite(params, segs) {
  const { writeId, index, total, data, project } = params;
  if (!fsWritable(segs)) throw wbError('PERMISSION_DENIED');
  if (typeof writeId !== 'string' || !NONCE_RE.test(writeId) || typeof data !== 'string' || !Number.isSafeInteger(index)
    || !Number.isSafeInteger(total) || index < 0 || index >= total) throw wbError('INVALID_ARGS');
  let entry = fsWrites.get(writeId);
  if (index === 0 && !entry) {
    if (fsWrites.size >= 32) throw wbError('BUSY');
    entry = { project, path: segs.join('/'), parts: [], chars: 0, timer: setTimeout(() => fsWrites.delete(writeId), 60_000) };
    entry.timer.unref?.();
    fsWrites.set(writeId, entry);
  }
  const drop = () => { clearTimeout(entry?.timer); fsWrites.delete(writeId); };
  if (!entry || entry.project !== project || entry.path !== segs.join('/') || index !== entry.parts.length
    || (entry.chars += data.length) > FS_MAX_WRITE_CHARS) { drop(); throw wbError('INVALID_ARGS'); }
  entry.parts.push(data);
  if (index < total - 1) return { ok: true };
  drop();
  const file = fsWalk(project, segs, true);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${writeId.slice(0, 8)}.tmp`);
  try {
    fs.writeFileSync(tmp, entry.parts.join(''), { flag: 'wx' });
    replaceFile(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* 没写成就没有 */ }
    throw error;
  }
  return { ok: true, path: segs.join('/') };
}
// Windows 上别的程序（编辑器、杀毒）正开着那个文件时改名会失败，多半一眨眼就好：等一下再试几次
function replaceFile(from, to) {
  for (let n = 0; ; n += 1) {
    try { fs.renameSync(from, to); return; } catch (error) {
      if (!WIN || n >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
}
function fsDelete(project, segs) {
  if (!fsWritable(segs) || segs[0] === 'docs' && segs.length === 2) throw wbError('PERMISSION_DENIED');
  const file = fsWalk(project, segs);
  if (!fs.lstatSync(file).isFile()) throw wbError('PATH_INVALID');
  fs.unlinkSync(file);
  return { ok: true };
}

// ---------- 验签与防重放 ----------
const nonces = new Map(); // `${client}:${nonce}` -> 过期时间
setInterval(() => {
  const now = Date.now();
  for (const [key, until] of nonces) if (until <= now) nonces.delete(key);
}, 10_000).unref();

const REQUEST_KEYS = 'args,client,mac,nonce,op,project,ts,v';
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

async function handleRequest(line) {
  if (!privateDirOk()) return { ok: false, errorCode: 'PRIVATE_DIR_INSECURE' };
  let req;
  try { req = JSON.parse(line); } catch { return { ok: false, errorCode: 'BAD_REQUEST' }; }
  if (!plainObject(req) || Object.keys(req).sort().join(',') !== REQUEST_KEYS) return { ok: false, errorCode: 'BAD_REQUEST' };
  const { v, client, project, nonce, ts, op, args, mac } = req;
  if (v !== 1) return { ok: false, errorCode: 'BAD_VERSION' };
  if (!CLIENTS.has(client) || typeof nonce !== 'string' || !NONCE_RE.test(nonce) || !Number.isSafeInteger(ts)
    || typeof mac !== 'string' || !MAC_RE.test(mac) || !plainObject(args) || typeof op !== 'string') {
    return { ok: false, errorCode: 'BAD_REQUEST' };
  }
  if (!projectOk(project)) return { ok: false, errorCode: 'INVALID_PROJECT' };
  const key = readKey(client);
  if (!key) return { ok: false, errorCode: 'AUTH_FAILED' };
  const expected = crypto.createHmac('sha256', key).update(JSON.stringify([1, client, project, nonce, ts, op, args])).digest();
  key.fill(0);
  const given = Buffer.from(mac, 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { ok: false, errorCode: 'AUTH_FAILED' };
  const now = Date.now();
  if (Math.abs(now - ts) > TS_WINDOW_MS) return { ok: false, errorCode: 'STALE_TIMESTAMP' };
  const nonceKey = `${client}:${nonce}`;
  if (nonces.has(nonceKey)) return { ok: false, errorCode: 'REPLAYED' };
  if (nonces.size >= MAX_NONCES) return { ok: false, errorCode: 'BUSY' };
  nonces.set(nonceKey, now + NONCE_TTL_MS);
  if (!OPS.has(op)) return { ok: false, errorCode: 'UNKNOWN_OP' };
  const grant = lookupGrant(client, project);
  if (grant.error) return { ok: false, errorCode: grant.error };
  if (!grant.access) return { ok: false, errorCode: 'NOT_AUTHORIZED', ...(op === 'tool' ? { version: VERSION } : {}) };
  if (op === 'tool' && grant.access !== 'full') return { ok: false, errorCode: 'NOT_AUTHORIZED', version: VERSION };
  if (op === 'write' && grant.access === 'ro') return { ok: false, errorCode: 'READ_ONLY' };
  if (op === 'tool') return shapeToolOutcome(await forwardToHost({ client, project, access: 'full', op, args }));
  const outcome = await forwardToHost({ client, project, access: grant.access === 'full' ? 'rw' : grant.access, op, args,
    ...(op === 'status' && grant.progress ? { progress: true } : {}) });
  return shapeOutcome(op, outcome, grant.progress === true);
}

// 只放行约定字段，防止误把内部信息带给外部
const short = (value, max) => (typeof value === 'string' ? [...value].slice(0, max).join('') : undefined);
// 进度区只读视图：只放行约定字段和长度；没有进度区时是 null
function shapeProgress(p) {
  if (!plainObject(p) || typeof p.record !== 'string') return null;
  const items = (Array.isArray(p.items) ? p.items : []).slice(0, 10).filter(plainObject).map(i => ({
    title: short(i.title, 20), kind: short(i.kind, 20), nextStep: short(i.nextStep, 40), owner: short(i.owner, 30),
    checkedAt: short(i.checkedAt, 30), blocked: i.blocked === true }));
  return { project: short(p.project, 20), health: short(p.health, 20), record: short(p.record, 1200), items,
    itemsTotal: Number.isSafeInteger(p.itemsTotal) ? p.itemsTotal : items.length };
}

// 整套白板：结果和 Cindy 里 agent、页面拿到的一样，不再逐字段筛（授权就是整块板）
function shapeToolOutcome(outcome) {
  if (!plainObject(outcome)) return { ok: false, errorCode: 'HOST_FAILED' };
  if (outcome.ok === true && plainObject(outcome.result)) return { ok: true, result: outcome.result };
  return { ok: false, errorCode: typeof outcome.errorCode === 'string' && CODE_RE.test(outcome.errorCode) ? outcome.errorCode : 'HOST_FAILED' };
}

function shapeOutcome(op, outcome, progressAllowed = false) {
  if (!plainObject(outcome)) return { ok: false, errorCode: 'HOST_FAILED' };
  if (outcome.ok !== true) {
    const out = { ok: false, errorCode: typeof outcome.errorCode === 'string' && CODE_RE.test(outcome.errorCode) ? outcome.errorCode : 'HOST_FAILED' };
    if (Number.isSafeInteger(outcome.seq)) out.seq = outcome.seq;
    if (Number.isSafeInteger(outcome.version)) out.version = outcome.version;
    // 0.12.1：参数错误只带「哪个参数、要什么格式」两段短文字
    if (typeof outcome.field === 'string' && outcome.field.length <= 40) out.field = outcome.field;
    if (typeof outcome.expected === 'string' && outcome.expected.length <= 200) out.expected = outcome.expected;
    return out;
  }
  const pick = keys => Object.fromEntries(keys.filter(k => outcome[k] !== undefined).map(k => [k, outcome[k]]));
  if (op === 'status') {
    const out = { ok: true, ...pick(['access', 'boardKey', 'seq']) };
    const spot = outcome.freeSpot;
    if (spot && Number.isSafeInteger(spot.x) && Number.isSafeInteger(spot.y)) out.freeSpot = { x: spot.x, y: spot.y };
    if (progressAllowed) out.progress = shapeProgress(outcome.progress);
    return out;
  }
  if (op === 'read') {
    const elements = Array.isArray(outcome.elements) ? outcome.elements.map(e => ({
      id: e.id, version: e.version, type: e.type, text: e.text, ...(e.truncated === true ? { truncated: true } : {}), x: e.x, y: e.y, own: e.own === true })) : [];
    return { ok: true, ...pick(['boardKey', 'seq']), elements, nextAfter: Number.isSafeInteger(outcome.nextAfter) ? outcome.nextAfter : null };
  }
  return { ok: true, ...pick(['boardKey', 'seq', 'id', 'version', 'snapshot', 'replayed']) };
}

// ---------- Unix socket ----------
let server = null;
let listening = false;
let retryTimer = null;

const BIG_HEAD = /^\{"v":1,"client":"(?:agy|codex)","op":"tool",/;

function onConnection(sock) {
  const chunks = [];
  let size = 0;
  let big = false;
  let done = false;
  let timer = null;
  // 进入下一段：换成这一段的固定时限，到时直接关
  const stage = ms => { clearTimeout(timer); timer = ms === null ? null : setTimeout(() => sock.destroy(), ms); };
  sock.on('close', () => { done = true; clearTimeout(timer); });
  sock.on('error', () => { done = true; });
  stage(CONN_RECV_MS);
  const reply = obj => {
    if (done) return;
    done = true;
    chunks.length = 0;
    const line = JSON.stringify(obj) + '\n';
    stage(line.length > MAX_LINE_BYTES ? CONN_BIG_MS : CONN_SEND_MS);
    // 回调在全部字节交出去之后才来：对方读得慢时先等它读，不截断
    sock.end(line, () => { if (!sock.destroyed) stage(CONN_LINGER_MS); });
    sock.resume(); // 之后再来的数据读掉不理
  };
  sock.on('data', chunk => {
    if (done) return;
    const at = chunk.indexOf(0x0a);
    chunks.push(at === -1 ? chunk : chunk.subarray(0, at));
    size += at === -1 ? chunk.length : at;
    // 超过 64KB 只放行整套白板的请求（看请求开头就能认）；其余照旧拒
    if (size > MAX_LINE_BYTES && !big) {
      if (!BIG_HEAD.test(Buffer.concat(chunks).subarray(0, 64).toString('latin1'))) { reply({ ok: false, errorCode: 'REQUEST_TOO_LARGE' }); return; }
      big = true;
      stage(CONN_BIG_MS);
    }
    if (size > MAX_TOOL_LINE_BYTES) { reply({ ok: false, errorCode: 'REQUEST_TOO_LARGE' }); return; }
    if (at === -1) return;
    const line = Buffer.concat(chunks).toString('utf8');
    chunks.length = 0;
    sock.pause();
    stage(null);
    handleRequest(line).then(reply, () => reply({ ok: false, errorCode: 'HOST_FAILED' }));
  });
}

// 目录还没建好、权限不对或 socket 被占时，每 5 秒自己再试；建好目录后不用重启 worker 就会开始监听
function scheduleListen() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; tryListen(); }, LISTEN_RETRY_MS);
}

// Windows：board.pipe 里还是不是自己的管道名。一时读不了（被别的程序占着）不算变
const pipeIsMine = () => { try { return readPrivateFile(SOCKET_PATH, 200).toString('utf8') === pipeName; } catch (error) { return !(error.code === 'ENOENT' || error.code === undefined); } };
let pipeName = null;

// 看门狗：正在监听时，目录被改得不安全、或 board.sock 被删/换成别的文件，就停掉当前监听，回到重试
let socketIno = null;
setInterval(() => {
  if (!listening || !server) return;
  let ok = privateDirOk();
  // Windows：名字被改坏、删掉，或另一个 worker 换成了它的：停掉自己这条，再按平常的办法试——那条连得上就等，连不上就重新写。两个同时启动也靠这里收成一个
  if (ok && WIN) ok = pipeIsMine();
  else if (ok) {
    try {
      const st = fs.lstatSync(SOCKET_PATH);
      // 路径被换成别的文件或别人的 socket：不关自己（关闭会顺手删掉那个路径），留给人处理
      if (!st.isSocket() || (socketIno !== null && st.ino !== socketIno)) return;
    } catch {
      ok = false; // board.sock 被删了：关掉旧监听重新建
    }
  }
  if (ok) return;
  const old = server;
  server = null;
  listening = false;
  socketIno = null;
  try { old.close(); } catch { /* 忽略 */ }
  if (WIN) tryListen(); else scheduleListen();
}, LISTEN_RETRY_MS);

// 旧 socket：本用户的 socket 且连不上才删；连得上说明另一个 worker 在用，不动它；不是 socket 的一律不删
// Windows：board.pipe 里记着上次的管道名。那条还连得上，说明另一个 worker 在用
function readPipeName() {
  try { const name = readPrivateFile(SOCKET_PATH, 200).toString('utf8'); return PIPE_RE.test(name) ? name : null; } catch { return null; }
}
function clearStalePipe(next) {
  const name = readPipeName();
  if (!name) {
    let free = false;
    try { free = fs.lstatSync(SOCKET_PATH).isFile(); } catch (error) { free = error.code === 'ENOENT'; }
    return next(free);
  }
  const probe = net.connect(name);
  probe.once('connect', () => { probe.destroy(); log('board.pipe is already in use by another process; retrying'); next(false); });
  probe.once('error', () => next(true));
}
function listenOnPipe() {
  const name = `\\\\.\\pipe\\cindy-whiteboard-${crypto.randomBytes(16).toString('hex')}`;
  const srv = net.createServer(onConnection);
  srv.once('error', () => { srv.close(); server = null; listening = false; scheduleListen(); });
  srv.listen(name, () => {
    const tmp = `${SOCKET_PATH}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, name);
      replaceFile(tmp, SOCKET_PATH);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* 没写成就没有 */ }
      srv.close();
      scheduleListen();
      return;
    }
    pipeName = name;
    server = srv;
    listening = true;
    srv.on('error', () => {});
  });
}
function clearStaleSocket(next) {
  let st;
  try { st = fs.lstatSync(SOCKET_PATH); } catch (error) { if (error.code === 'ENOENT') return next(true); return next(false); }
  if (!st.isSocket() || (UID !== null && st.uid !== UID)) { log('board.sock is not a socket owned by the current user; not starting'); return next(false); }
  const probe = net.connect(SOCKET_PATH);
  probe.once('connect', () => { probe.destroy(); log('board.sock is already in use by another process; retrying'); next(false); });
  probe.once('error', error => {
    if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') {
      try { fs.unlinkSync(SOCKET_PATH); } catch (e) { if (e.code !== 'ENOENT') return next(false); }
      return next(true);
    }
    next(false);
  });
}

function tryListen() {
  if (listening || server) return;
  if (!privateDirOk()) { scheduleListen(); return; }
  (WIN ? clearStalePipe : clearStaleSocket)(ok => {
    if (!ok || listening || server) { if (!listening) scheduleListen(); return; }
    if (WIN) { listenOnPipe(); return; }
    const srv = net.createServer(onConnection);
    const previous = process.umask(0o177);
    srv.once('error', () => { process.umask(previous); srv.close(); server = null; listening = false; scheduleListen(); });
    srv.listen(SOCKET_PATH, () => {
      process.umask(previous);
      try { fs.chmodSync(SOCKET_PATH, 0o600); } catch { /* 目录已是 0700 */ }
      try { socketIno = fs.lstatSync(SOCKET_PATH).ino; } catch { socketIno = null; }
      server = srv;
      listening = true;
      srv.on('error', () => {});
    });
  });
}

function shutdown() {
  failAllPending('HOST_DISCONNECTED');
  if (server) {
    try { server.close(); } catch { /* 忽略 */ }
    if (WIN) { try { if (readPipeName() === pipeName) fs.unlinkSync(SOCKET_PATH); } catch { /* 已经没了 */ } }
  }
  setTimeout(() => process.exit(0), 50).unref?.();
}

process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

tryListen();
