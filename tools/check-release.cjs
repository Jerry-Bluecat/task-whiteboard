#!/usr/bin/env node
'use strict';
// Run from a clean checkout. No account, network, client installation or existing boards required.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createFakeHost} = require('../work/agy-preview/fake-host.cjs');
const {createBoardBackend, splitToolResult} = require('../plugin/main.js');
const base = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.resolve(base,name),'utf8');
const manifest = JSON.parse(read('plugin/ghost.json'));
const samples = ['product-launch','system-architecture','growth-analytics','decision-making','research','agent-collaboration'];
const publicDocs = ['README.md','CHANGELOG.md','CONTRIBUTING.md','PRIVACY.md','SECURITY.md','bridge/daily/README.md','plugin/README.md','plugin/listing/en.md'];
for (const dir of ['docs','.github','examples','bridge/daily/package','plugin/manual/board']) {
  for (const file of fs.readdirSync(path.join(base,dir), {recursive:true})) {
    if (/\.(?:md|ya?ml|json)$/.test(file)) publicDocs.push(path.join(dir,file));
  }
}
function checkDocs(){
  for(const file of publicDocs){
    const source = read(file);
    assert.ok(source.trim(), 'Empty document: '+file);
    assert.doesNotMatch(source,/\p{Script=Han}/u,file+' must be in English');
    assert.doesNotMatch(source,/\/Users\/(?!example\/|user\/)[^/\s]+\/|cindy:\/\/session\/[a-f0-9]{8}-|\b(?:ghp_|github_pat_)[A-Za-z0-9_]{16,}/,file);
    if(!file.endsWith('.md'))continue;
    const prose=source.replace(/```[^]*?```/g,'').replace(/`[^`\n]*`/g,'');
    for(const match of prose.matchAll(/!?\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)){
      const dest=match[1].split('#')[0];
      if(!dest||/^(?:https?:|mailto:)/.test(dest))continue;
      const target=path.resolve(base,path.dirname(file),decodeURIComponent(dest));
      assert.ok((target===base||target.startsWith(base+path.sep))&&fs.existsSync(target),file+' missing or invalid link: '+dest);
    }
  }
  for(const name of [...Object.values(manifest.readme),...Object.values(manifest.locales),manifest.node.entry,manifest.entry,manifest.icon]){
    assert.ok(fs.statSync(path.join(base,'plugin',name)).size>0,'Missing plugin asset: '+name);
  }
  for(const name of ['demo','comments','files']){
    const data=fs.readFileSync(path.join(base,'assets',name+'.gif'));
    assert.equal(data.subarray(0,3).toString(),'GIF');
    assert.ok(data.length>10000 && data.readUInt16LE(6)>data.readUInt16LE(8),name);
  }
}
// Validate the relationships behind the six fictional example boards.
function checkExamples() {
  const load = slug => Object.fromEntries(JSON.parse(read('examples/'+slug+'.json')).modules.map(m => [m.key,m]));
  const launch = load('product-launch');
  assert.equal(launch.sync.series[0].values.length,launch.sync.labels.length);
  assert.equal(Number(launch.top.stats[1].value),launch.sync.series[0].values.at(-1));
  const arch = load('system-architecture');
  const duration = arch.latency.items.reduce((ms,step)=>ms+step.value,0);
  const times = arch.top.stats.map(s=>parseInt(s.value.replaceAll(',',''),10));
  assert.equal(duration,times[0]);
  assert.equal(duration-times[1],parseInt(arch.changes.rows[0][2],10));
  const growth = load('growth-analytics');
  const [signups,spaces,invites,retained] = growth.funnel.items.map(r=>r.value);
  assert.ok(signups>=spaces&&spaces>=invites&&invites>=retained);
  assert.equal(retained*100/invites,growth.retention.items[0].value);
  assert.equal(invites*100/spaces,parseInt(growth.top.stats[1].value,10));
  assert.equal(spaces*parseInt(growth.top.stats[2].value,10)/100,growth.size.rows[1][2]);
  const decision = load('decision-making');
  const costs = Array.from(decision.total.source.matchAll(/(\d+) \+ (\d+) × (\d+)/g),m=>Number(m[1])+m[2]*m[3]);
  assert.deepEqual(costs,decision.total.items.map(i=>i.value));
  const study = load('research');
  const respondents = study.blockers.items.reduce((n,item)=>n+item.value,0);
  assert.equal(respondents,study.why.rows.reduce((n,row)=>n+row[1],0));
  assert.deepEqual(study.opening.items.map(d=>[d.name,d.y]),study.blockers.items.map(d=>[d.name,d.value]));
  const handoff=load('agent-collaboration');
  const done=handoff.items.rows.filter(r=>r[2]==='Done').length;
  assert.equal(handoff.top.stats[0].value,done+' of '+handoff.items.rows.length);
}
async function run(){
  checkExamples();
  const {validateToolArgs} = await import('../work/agy-preview/schema-check.mjs');
  for(const slug of samples){
    const input=JSON.parse(read('examples/'+slug+'.json'));
    const violations=validateToolArgs('board_draw',input);
    assert.ok(!violations?.length,slug+': '+JSON.stringify(violations));
    const h=createFakeHost();
    try{
      const b=createBoardBackend(h,{taskBoards:true});
      const callId='example-'+slug;
      h.activeCalls.add(callId);
      const call=async(tool,args)=>splitToolResult(await b.handle({tool,callId,args:{...args,session_context:{session_id:callId,workdir:h.workdir,workdir_is_local:true,workdir_is_read_only:false}}})).result;
      const r=await call('board_draw',input);
      assert.ok(r.ok&&r.sheet.w>r.sheet.h,slug+' expected a landscape board: '+JSON.stringify(r).slice(0,400));
      const out=await call('board_read',{op:'list',collection:'elements',peek:true});
      const ids=new Set(out.docs.map(d=>d.doc_id));
      for(const part of input.modules)assert.ok(ids.has(r.ids[part.key]),slug+': '+part.key);
      assert.equal(ids.size,input.modules.length+1);
      console.log(slug, r.sheet.w+'x'+r.sheet.h, input.modules.length+' blocks');
      if(process.argv.includes('--examples-only'))continue;
      const image=fs.readFileSync(path.join(base,'assets',slug+'.png'));
      assert.equal(image.subarray(1,4).toString(),'PNG');
      assert.ok(image.readUInt32BE(16)>image.readUInt32BE(20)&&image.readUInt32BE(16)>=1200,slug);
    }finally{h.close()}
  }
  if(!process.argv.includes('--examples-only')) checkDocs();
}
run().catch(error=>{console.error(error);process.exitCode=1});
