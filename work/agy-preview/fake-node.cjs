'use strict';
// 测试用：起真的后台进程（家目录换成临时的，不碰正式连接），只把 /usr/bin/open 换成记录，不真的弹应用
const { spawn } = require('node:child_process');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
exports.startNode = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-node-'));
  const log = path.join(home, 'open.log'); const stub = path.join(home, 'stub.cjs');
  fs.writeFileSync(log, '');
  fs.writeFileSync(stub, `require('node:child_process').execFile=(cmd,args,opt,done)=>{require('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify([cmd,...args])+'\\n');setTimeout(()=>done(args.some(a=>a.includes('没有应用'))&&args.length===1?new Error('x'):null),5)};`);
  fs.appendFileSync(stub, `if(process.platform==='win32')require('node:child_process').spawn=(cmd,args)=>{require('node:fs').appendFileSync(${JSON.stringify(log)},JSON.stringify([cmd,...args])+'\\n');const e=new (require('node:events'))();e.unref=()=>{};setImmediate(()=>e.emit('spawn'));return e;};`);
  const child = spawn(process.execPath, ['-r', stub, path.join(__dirname, '../../plugin/node/worker.cjs')], { env: { HOME: home, PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map(); let id = 0;
  require('node:readline').createInterface({ input: child.stdout }).on('line', line => { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); waiting.delete(msg.id); });
  return {
    request: ({ method, params }) => new Promise((resolve, reject) => { waiting.set(++id, msg => (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result))); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }),
    opened: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    stop: () => { child.kill(); fs.rmSync(home, { recursive: true, force: true }); },
  };
};
