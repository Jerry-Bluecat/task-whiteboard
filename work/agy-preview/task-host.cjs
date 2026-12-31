'use strict';
// 模拟 Cindy 右侧页签：真实 board.html + 真实后台（每个任务一块自己的板）+ 内存假 Cindy，按 ghost.json 校验参数。
// 用法：node work/agy-preview/task-host.cjs → 打印地址；/?task=a 表示任务 a 的页签；WB_PROJECT 指定项目路径（配图时要个像样的名字）
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createBoardBackend, splitToolResult, RESULT_TEXT_FOR_TEST: textOf } = require('../../plugin/main.js');
const { createFakeHost } = require('./fake-host.cjs');
const { startNode } = require('./fake-node.cjs');
const ROOT = path.resolve(__dirname, '../..');
const MAP = '<script type="importmap">{"imports":{"@modelcontextprotocol/ext-apps":"/mock-ext-apps.mjs","@cindy/ext-apps/composer-attachment":"/mock-composer.mjs"}}</script>';
const HOST = `<!doctype html><meta charset=utf-8><style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style><iframe id=f src="/board"></iframe><script>
const CH='mock-cindy-mcp-app', q=new URLSearchParams(location.search), f=document.getElementById('f'); window.task=q.get('task')||'a'; window.inits=0; window.ctx=[]; window.sent=[];
const call=(tool,args,caller='app')=>fetch('/call',{method:'POST',body:JSON.stringify({task:window.task,tool,args,caller})}).then(r=>r.json());
window.agent=(tool,args)=>call(tool,args,'model').then(r=>r.structuredContent);
const context=()=>({theme:q.get('theme')||'light',...(q.get('card')?{}:{cindy:{source:{sessionId:window.task}}})});
window.moveTo=t=>{window.task=t; f.contentWindow.postMessage({channel:CH,type:'host-context-changed',context:context()},'*')};
addEventListener('message',async e=>{const m=e.data; if(e.source!==f.contentWindow||m?.channel!==CH||m.type!=='request')return; const ok=result=>f.contentWindow.postMessage({channel:CH,type:'response',id:m.id,result},'*');
 if(m.method==='ui/initialize'){window.inits++; return ok({hostContext:context(),hostCapabilities:{message:{},updateModelContext:{}}})}
 if(m.method==='tools/call')return ok(await call(m.params.name,m.params.arguments));
 if(m.method==='ui/update-model-context')window.ctx.push(m.params);
 if(m.method==='ui/message')window.sent.push(m.params);
 ok({});
});</script>`;
(async () => {
  const { validateToolArgs, schemaRejection, callerAllowed } = await import('./schema-check.mjs');
  const host = createFakeHost();
  const BOT = '/Users/x/Library/Application Support/Cindy/owners/o1/bots/kabi/workspace'; // 任务名以 bot 开头的是伙伴的对话
  const node = startNode();
  process.on('exit', () => { node.stop(); host.close(); });
  host.node = { request: async ({ method, params }) => (method === 'wb/dir' && params.path === host.workdir ? { ok: true, path: host.workdir } : method === 'wb/file' ? node.request({ method, params: { ...params, project: fs.realpathSync.native(params.project) } }) : { ok: false, errorCode: 'NOT_FOUND' }) };
  // 0.19.0 分享：假名单和收件箱（/inbox 读）
  const inbox = [];
  host.tasks = { capabilities: () => ({ messageContext: true, autoTitle: true, messageAttachments: { kinds: ctl.oldCindy ? ['image'] : ['image', 'file'] } }) };
  host.targets = {
    list: async ({ targetKind }) => { if (ctl.shareList) throw Object.assign(new Error('x'), { code: ctl.shareList }); return { targets: targetKind === 'task' ? [{ kind: 'task', id: 'new', label: '自己' }, { kind: 'task', id: 'weekly', label: '写本周周报', detail: '/Users/x/dev/周报' }, ...Array.from({ length: 80 }, (_, i) => ({ kind: 'task', id: 't' + i, label: `旧对话 ${i + 1}`, detail: '/Users/x/dev/旧项目' }))]
      : targetKind === 'bot' ? [{ kind: 'bot', id: 'kabi', label: '卡比', detail: '统筹各个项目' }] : [{ kind: 'project', id: '/Users/x/dev/周报', label: '周报', detail: '/Users/x/dev/周报' }] }; },
    resolve: async () => { throw Object.assign(new Error('x'), { code: 'TARGET_UNAVAILABLE' }); },
    send: async input => { if (ctl.shareSend) throw Object.assign(new Error('x'), { code: ctl.shareSend }); inbox.push(input); return { taskId: 'weekly', accepted: true, delivery: 'queue' }; },
  };
  const backend = createBoardBackend(host, { taskBoards: true });
  const old = createBoardBackend(host); // 升级前写的
  // 测试用的故障开关：fail 让页面的某个工具失败，delay 让它变慢，brokenDb 让某块板的库报错
  const ctl = { fail: {}, delay: {}, brokenDb: null };
  const library = host.library;
  host.library = request => (ctl.brokenDb && (request.dbPath || request.path || '').includes(ctl.brokenDb) ? Promise.resolve({ ok: false, errorCode: 'DB_ERROR' }) : library(request));
  const server = http.createServer(async (req, res) => {
    const send = (body, type = 'application/json') => { res.writeHead(200, { 'content-type': type }); res.end(body); };
    if (req.url === '/inbox') return send(JSON.stringify(inbox));
    if (req.url === '/opened') return send(JSON.stringify(node.opened()));
    if (req.url === '/workdir') return send(JSON.stringify({ workdir: host.workdir }));
    if (req.url === '/board') return send(fs.readFileSync(path.join(ROOT, 'plugin/ui/board.html'), 'utf8').replace('<head>', () => '<head>' + MAP), 'text/html');
    if (req.url === '/mock-ext-apps.mjs') return send(fs.readFileSync(path.join(__dirname, 'mock-ext-apps.mjs')), 'text/javascript');
    if (req.url === '/mock-composer.mjs') return send('export const addTextToComposer=async()=>({});export const addToComposer=async()=>({});', 'text/javascript');
    if (!['/call', '/ctl', '/say', '/plant', '/load'].includes(req.url)) return send(HOST, 'text/html');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url === '/ctl') { Object.assign(ctl, JSON.parse(Buffer.concat(chunks))); return send('{}'); }
    if (req.url === '/say') { const { task, text, extra } = JSON.parse(Buffer.concat(chunks)); host.say(task, text, extra); return send('{"ok":true}'); }
    if (req.url === '/plant') { const { id, data } = JSON.parse(Buffer.concat(chunks)); host.plant(id, data); return send('{"ok":true}'); }
    if (req.url === '/load') { host.load(JSON.parse(Buffer.concat(chunks))); return send('{"ok":true}'); }
    const { task, tool, args = {}, caller } = JSON.parse(Buffer.concat(chunks));
    const errors = validateToolArgs(tool, args);
    if (errors?.length || !callerAllowed(tool, caller === 'model' ? 'model' : 'app')) return send(JSON.stringify(schemaRejection?.(tool, errors) ?? { isError: true, structuredContent: { ok: false, errorCode: 'SCHEMA', errors } }));
    if (caller === 'app' && ctl.delay[tool]) await new Promise(resolve => setTimeout(resolve, ctl.delay[tool]));
    if (caller === 'app' && ctl.fail[tool]) return send(JSON.stringify({ isError: true, structuredContent: { ok: false, errorCode: 'BOARD_FAILED' }, content: [] }));
    const callId = randomUUID();
    host.activeCalls.add(callId);
    let result;
    try {
      result = await (caller === 'old' ? old : backend).handle({ tool, callId, args: { ...args, session_context: { session_id: task, workdir: task.startsWith('bot') ? BOT : process.env.WB_PROJECT || host.workdir, workdir_is_local: true, workdir_is_read_only: false } } });
    } catch (error) { result = { ok: false, errorCode: error.code || 'BOARD_FAILED' }; } finally { host.activeCalls.delete(callId); }
    const { result: structuredContent } = splitToolResult(result);
    return send(JSON.stringify({ structuredContent, content: [{ type: 'text', text: textOf(tool, structuredContent) }] }));
  });
  server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/` })));
  process.stdin.on('end', () => process.exit(0)).resume();
})();
