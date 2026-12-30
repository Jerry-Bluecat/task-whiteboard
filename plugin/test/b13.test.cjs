'use strict';

// 0.13.0 第一批（docs/35-optimization.md）：报错说清字段、插件自己开关认领框、页面读板不吃 agent 增量、
// 试排文案、续做概况不自相矛盾、外部超时与路径口径一致。除整段撤回那条（旧版也成立）外，在 0.12.1 上都会失败。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBoardBackend, RESULT_TEXT_FOR_TEST: resultText } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const root = path.join(__dirname, '../..');
const ghost = require('../ghost.json');
const html = fs.readFileSync(path.join(root, 'plugin/ui/board.html'), 'utf8');
const block = (text, x = 0, extra = {}) => ({ type: 'shape', kind: 'rounded', x, y: 0, w: 180, h: 70, color: 'blue', text, ...extra });
const set = (doc_id, data, if_version) => ({ op: 'set', collection: 'elements', doc_id, data, ...(if_version ? { if_version } : {}) });

function setup(t) {
  const host = createFakeHost();
  t.after(() => host.close());
  const backend = createBoardBackend(host);
  let n = 0;
  const context = (session_id = 'sess-a') => ({ session_id, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false });
  const call = async (tool, args = {}, session = 'sess-a') => {
    const callId = `b13-${++n}`;
    host.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: context(session) } });
  };
  const write = (writes, more = {}, session) => call('board_write', { writes, ...more }, session);
  const user = (writes, session = 'sess-a') => call('board_page_commit', { writes, expectedSession: session }, session);
  const claims = async () => (await call('board_read', { op: 'list', collection: 'board', peek: true })).docs.filter(d => d.doc_id.startsWith('claim-'));
  return { host, call, write, user, claims };
}

// 每个参数错都要有 field、expected，且文字摘要里说得出来
function explained(result, code, field, pattern, tool = 'board_write') {
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, code);
  assert.equal(result.field, field, JSON.stringify(result).slice(0, 300));
  assert.match(result.expected, pattern);
  assert.ok(resultText(tool, result).includes(result.expected), '文字摘要要带上原因');
}

test('写板报错：指到第几条的哪个字段，说清要什么，整批不写', async t => {
  const { call, write } = setup(t);
  explained(await call('board_write', { ops: [] }), 'INVALID_WRITE', 'writes', /数组/);
  explained(await write([set('e1', block('好')), set('e2', { ...block('坏'), x: '1' })]), 'INVALID_WRITE', 'writes[1].data.x', /数字/);
  explained(await write([set('e1', { type: 'rect', x: 0, y: 0 })]), 'INVALID_WRITE', 'writes[0].data.type', /shape.*kind/);
  explained(await write([set('e1', block('a', 0, { bg: 'red' }))]), 'INVALID_WRITE', 'writes[0].data.bg', /没有这个字段/);
  explained(await write([set('x1', block('a'))]), 'INVALID_ID', 'writes[0].doc_id', /e 加数字/);
  explained(await write([{ op: 'set', collection: 'board', doc_id: 'claim-kb7stage1', data: {} }]), 'INVALID_ID', 'writes[0].doc_id', /8 位.*more/);
  explained(await write([{ op: 'put', collection: 'elements', doc_id: 'e1' }]), 'INVALID_WRITE', 'writes[0].op', /set/);
  explained(await write([{ op: 'set', collection: 'comments', doc_id: 'c1', data: {} }]), 'INVALID_WRITE', 'writes[0].collection', /board_comment_reply/);
  explained(await write([set('e1', { type: 'link', x: 0, y: 0, href: 'javascript:alert(1)' })]), 'INVALID_WRITE', 'writes[0].data.href', /http/);
  explained(await write([set('e1', { type: 'image', x: 0, y: 0, w: 10, h: 10, src: 'https://a.b/c.png' })]), 'INVALID_WRITE', 'writes[0].data.alt', /必填/);
  explained(await write([set('e1', { type: 'illustration', x: 0, y: 0, w: 10, h: 10, alt: '图', svg: '<svg><script/></svg>' })]),
    'INVALID_WRITE', 'writes[0].data.svg', /内容不合规：.+/);
  assert.equal((await call('board_open')).elementCount, 0, '全部没写进去');
});

test('读板报错：缺 op、参数名写错、多传 boardKey 都说得清', async t => {
  const { call } = setup(t);
  explained(await call('board_read', {}), 'INVALID_READ', 'op', /handoff.*list/, 'board_read');
  explained(await call('board_read', { op: 'get', collection: 'elements', id: 'e45' }), 'INVALID_READ', 'doc_id', /不是 id/, 'board_read');
  explained(await call('board_read', { op: 'handoff', boardKey: 'x' }), 'INVALID_READ', 'boardKey', /没有这个参数/, 'board_read');
  explained(await call('board_read', { op: 'outline', limit: 3 }), 'INVALID_READ', 'limit', /没有这个参数/, 'board_read');
  explained(await call('board_read', { op: 'changes', sinceSeq: -1 }), 'INVALID_READ', 'sinceSeq', /整数/, 'board_read');
  explained(await call('board_read', { op: 'get', collection: 'elements', doc_id: 'c1' }), 'INVALID_ID', 'doc_id', /e 加数字/, 'board_read');
  explained(await call('board_import_image', { path: '../对照.png' }), 'PATH_INVALID', 'path', /相对路径/, 'board_import_image');
  explained(await call('board_read_image', { doc_ids: ['x'] }), 'INVALID_READ', 'doc_ids', /数组/, 'board_read_image');
  explained(await call('board_comment_reply', { thread_id: 'x', text: '好' }), 'INVALID_COMMENT', 'thread_id', /c 加数字/, 'board_comment_reply');
  explained(await call('board_comment_reply', { thread_id: 'c1', text: '长'.repeat(501) }), 'INVALID_COMMENT', 'text', /现在 501 字/, 'board_comment_reply');
  explained(await call('board_comment_action', { action: 'done', thread_id: 'c1' }), 'INVALID_COMMENT', 'action', /claim/, 'board_comment_action');
  explained(await call('board_revert', { fromSeq: 1, toSeq: 9 }), 'INVALID_REVERT', 'toSeq', /当前改动编号 0/, 'board_revert');
});

const facts = { project: '任务看台', goal: '看清谁在干活', specVersion: 'r1.0', stage: '看样', conclusion: '整页已交回', nextStep: '看整页',
  owner: 'AGY', pending: '无', verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证' };

test('进度报错：一次列全不合格的字段，字数说清上限和现在多少', async t => {
  const { call } = setup(t);
  const { boardKey } = await call('board_open');
  const go = extra => call('board_progress', { boardKey, expectedSeq: 0, dryRun: true, ...facts, ...extra });
  assert.equal((await go({})).ok, true);
  const many = await go({ project: '一二三四五六七八九十一', specVersion: '草案 0.2', conclusion: undefined });
  explained(many, 'INVALID_PROGRESS', 'project', /最多 10 字，现在 11 字/, 'board_progress');
  assert.deepEqual(many.problems.map(p => p.field), ['project', 'conclusion', 'specVersion']);
  assert.match(resultText('board_progress', many), /specVersion.*r4\.0/);
  explained(await go({ evidence: 'docs/a.md', verifiedScope: '四页看过' }), 'INVALID_PROGRESS', 'verifiedVersion', /三项/, 'board_progress');
  explained(await go({ conclusion: '验收通过' }), 'INVALID_PROGRESS', 'conclusion', /待验证/, 'board_progress');
  explained(await go({ stage: '开发' }), 'INVALID_PROGRESS', 'stage', /分批做/, 'board_progress');
  explained(await go({ status: 'x' }), 'INVALID_PROGRESS', 'status', /没有这个参数/, 'board_progress');
  explained(await call('board_progress', { boardKey, expectedSeq: 0, project: '任务看台', event: { requestId: 'r1', itemId: 'a', recordId: 'e1', recordVersion: 1, kind: 'done' } }),
    'INVALID_PROGRESS', 'event.kind', /delivered/, 'board_progress');
});

test('进度字数上限和工具说明一致', () => {
  const props = ghost.tools.find(tool => tool.name === 'board_progress').parameters.properties;
  const src = fs.readFileSync(path.join(root, 'plugin/main.js'), 'utf8');
  const table = new Function(`return ${/const PROGRESS_LINE_MAX = (\{[\s\S]*?\});/.exec(src)[1]}`)();
  for (const [field, max] of Object.entries(table)) if (field !== 'stage') assert.equal(props[field].maxLength, max, field);
});

test('认领框：一次写完不画框；more 开框、续写扩框、最后一次同批收框，且只用一个认领文档', async t => {
  const { call, write, claims } = setup(t);
  const single = await write([set('e1', block('一次写完'))]);
  assert.equal(single.ok, true);
  assert.equal(single.claim, undefined);
  assert.equal((await claims()).length, 0);

  const first = await write([set('e2', block('甲', 300))], { more: true });
  assert.equal(first.claim, 'open');
  assert.deepEqual(first.versions, { 'elements/e2': 1 }, '回执里不混进认领文档');
  assert.deepEqual((await claims()).map(d => d.data), [{ ids: ['e2'] }]);
  assert.equal((await write([set('e3', block('乙', 600))], { more: true })).claim, 'open');
  assert.deepEqual((await claims())[0].data, { ids: ['e2', 'e3'] });
  const last = await write([{ op: 'update', collection: 'elements', doc_id: 'e3', data: { text: '改' }, if_version: 1 }]);
  assert.equal(last.claim, 'closed');
  assert.deepEqual((await claims()).map(d => d.data), [{}]);

  const area = { x: 0, y: 500, w: 900, h: 300 };
  assert.equal((await write([set('e4', block('丙', 900))], { more: true, area })).ok, true);
  assert.equal((await write([set('e5', block('丁', 1200))], { more: true })).ok, true);
  assert.deepEqual((await claims())[0].data, area, '没再传 area 时保持原区域');
  assert.equal((await write([set('e6', block('戊', 1500))])).claim, 'closed');
  assert.equal((await claims()).length, 1, '重复使用同一个认领文档');
  explained(await write([set('e7', block('x'))], { area }), 'INVALID_WRITE', 'area', /more/);
  explained(await write([set('e7', block('x'))], { more: 'yes' }), 'INVALID_WRITE', 'more', /true/);
  assert.equal((await call('board_open')).elementCount, 6);
});

test('认领框：冲突或写错时整批拒、框不变；别的会话不收我的框；旧的手写认领照旧', async t => {
  const { write, claims } = setup(t);
  assert.equal((await write([set('e1', block('甲'))], { more: true })).ok, true);
  const before = await claims();
  assert.equal((await write([set('e1', block('旧版本'), 9)])).errorCode, 'VERSION_CONFLICT');
  explained(await write([set('e2', block('x')), set('e3', { type: 'rect' })], { more: true }), 'INVALID_WRITE', 'writes[1].data.type', /shape/);
  assert.deepEqual(await claims(), before);
  const other = await write([set('e4', block('别人'))], {}, 'sess-b');
  assert.equal(other.ok, true);
  assert.equal(other.claim, undefined);
  assert.deepEqual(await claims(), before);
  const manual = await write([{ op: 'set', collection: 'board', doc_id: 'claim-abc12345', data: { ids: ['e1'] } }]);
  assert.equal(manual.ok, true);
  assert.deepEqual(manual.versions, { 'board/claim-abc12345': 1 });
  const batch = Array.from({ length: 50 }, (_, i) => set(`e${100 + i}`, block('块', i * 200)));
  assert.equal((await write(batch, { more: true })).ok, true, '50 条加认领也放得下');
  const over = await write([...batch, set('e999', block('x'))], { more: true });
  assert.equal(over.errorCode, 'LIMIT_EXCEEDED');
  assert.equal(over.limit, 50);
});

test('分几次写的内容能整段撤回', async t => {
  const { call, write } = setup(t);
  const a = await write([set('e1', block('甲'))], { more: true });
  const b = await write([set('e2', block('乙', 300))]);
  const undo = await call('board_revert', { fromSeq: a.batch, toSeq: b.seq });
  assert.equal(undo.ok, true, JSON.stringify(undo));
  assert.equal((await call('board_open')).elementCount, 0);
});

test('连续画图不再攒空的认领文档', async t => {
  const { call, claims } = setup(t);
  for (let i = 0; i < 3; i++) assert.equal((await call('board_draw', { blocks: [{ key: 'a', text: `第${i}次` }] })).ok, true);
  assert.equal((await claims()).length, 1);
  assert.deepEqual((await claims())[0].data, {});
});

test('页面读全板（peek）不吃掉同任务 agent 的增量；agent 自己 list 照旧推进', async t => {
  const { call, write, user } = setup(t);
  await write([set('e1', block('原文'))]);
  await call('board_read', { op: 'changes' });
  await user([{ op: 'update', collection: 'elements', doc_id: 'e1', data: { text: '用户改的' }, if_version: 1 }]);
  await call('board_read', { op: 'list', limit: 1000, peek: true });
  const seen = await call('board_read', { op: 'changes' });
  assert.deepEqual(seen.changes.map(c => c.doc_id), ['e1']);
  await user([{ op: 'update', collection: 'elements', doc_id: 'e1', data: { text: '再改' }, if_version: 2 }]);
  await call('board_read', { op: 'list' });
  assert.equal((await call('board_read', { op: 'changes' })).changes.length, 0);
  const pageLists = html.match(/\{ op: "list"[^}]*\}/g);
  assert.ok(pageLists.length >= 2 && pageLists.every(text => text.includes('peek: true')), '页面每处读全板都带 peek');
});

test('试排说明没有写板；画图失败的文字带行号和原因', async t => {
  const { call } = setup(t);
  const plan = await call('board_draw', { blocks: [{ key: 'a', text: '甲' }], dryRun: true });
  assert.match(resultText('board_draw', plan), /没有写板/);
  const bad = await call('board_draw', { mermaid: 'flowchart TD\nA[[x' });
  assert.match(resultText('board_draw', bad), /第 2 行：/);
  const drawn = await call('board_draw', { blocks: [{ key: 'a', text: '甲' }, { key: 'b', text: '乙' }], arrows: [{ from: 'a', to: 'b' }] });
  assert.match(resultText('board_draw', drawn), /2 块、1 条箭头，当前改动编号 \d+/);
});

test('评论原块被删时只提示一次', () => {
  assert.equal(html.match(/missingBanner\.textContent =/g).length, 1);
});

test('手册指引：agent 开局能看到的读写工具都先说读手册', () => {
  for (const name of ['board_read', 'board_write', 'board_draw', 'board_comment_reply', 'board_read_image']) {
    assert.match(ghost.tools.find(tool => tool.name === name).description, /(?:先读|read(?:\s+both)?)\s+ghost_manual board/i, name);
  }
});

test('外部连接：客户端等得比 worker 久；收齐请求后不按空闲断开；授权写入与 worker 同一路径口径', () => {
  const ms = (file, name) => Number(new RegExp(`const ${name} = ([\\d_]+)`).exec(fs.readFileSync(path.join(root, file), 'utf8'))[1].replaceAll('_', ''));
  assert.ok(ms('bridge/daily/mcp.cjs', 'SOCKET_TIMEOUT_MS') > ms('plugin/node/worker.cjs', 'OP_WAIT_MS'));
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'plugin/node/worker.cjs'), 'utf8'), /sock\.setTimeout/, '连接只用固定时限，不用空闲超时');
  const { normalizeProject } = require('../../bridge/daily/access.cjs');
  const tmp = process.platform === 'win32' ? 'C:/tmp/' : '/tmp/';
  assert.equal(normalizeProject(tmp + '工具开发'), tmp + '工具开发');
  assert.equal(normalizeProject(tmp + 'café'), tmp + 'café');
  for (const bad of [tmp + 'cafe\u0301', tmp + 'a\u0001b', tmp + 'a'.repeat(4096)]) {
    assert.throws(() => normalizeProject(bad), error => error.code === 'INVALID_PROJECT');
  }
});

// ===== 审查阻塞（work/b13/verdict.md）：真实后台 + 页面真实的 applyWatchChanges + 页面撤回接口 =====
function pageFunctions(names) {
  const script = [...html.matchAll(/<script(?:\s+type="([^"]+)")?>([\s\S]*?)<\/script>/g)].find(([, type]) => !type || type === 'module')[2];
  return names.map(name => {
    const found = new RegExp(`\\n  function ${name}\\([\\s\\S]*?\\n  \\}\\n`).exec(script);
    assert.ok(found, `页面里找不到 ${name}`);
    return found[0];
  }).join('\n');
}

function fakePage() {
  const banners = [];
  const state = { elementsMap: new Map(), boardDocsMap: new Map(), commentsMap: new Map(), claimActivity: new Map(), claimWriters: new Map(),
    deletedBlockLabelCache: new Map(), offscreenAgentIds: new Set(), selectedIds: [], currentSeq: 0, activeAgentSession: null,
    commentUi: { open: false }, document: { hidden: false }, searchOpen: false, searchQuery: '', lastAgentLatencyMs: 0,
    getElementBounds: doc => (Number.isFinite(doc?.data?.x) ? { x: doc.data.x, y: doc.data.y, w: doc.data.w ?? 10, h: doc.data.h ?? 10 } : null),
    showAgentBanner: (_text, info) => banners.push(info), buildBannerSummaryText: () => '有改动',
    extractCleanFirstLine: () => '', classifyElementForClaim: () => 'draw' };
  // 页面里与本用例无关的界面函数一律当空操作
  const scope = new Proxy(state, {
    has: (_, key) => typeof key === 'string' && !(key in globalThis),
    get: (target, key) => (key === Symbol.unscopables ? undefined : key in target ? target[key] : () => undefined),
  });
  const code = pageFunctions(['createAgentSession', 'recordSessionElementChange', 'buildBatchInfoFromSession', 'getClaimWorldRect', 'boxesIntersect',
    'recordClaimActivity', 'hasAnyActiveClaim', 'hasActiveClaimFor', 'claimRowOpens', 'applyWatchChanges']);
  const apply = new Function('scope', `with (scope) { ${code}\n return applyWatchChanges; }`)(scope);
  return { apply: rows => apply(rows, Date.now()), last: () => banners.at(-1), state };
}

async function onPage(t, steps) {
  const env = setup(t);
  const page = fakePage();
  const pull = async () => {
    const got = await env.call('board_watch', { sinceSeq: page.state.currentSeq, waitMs: 0, expectedSession: 'sess-a' });
    if (got.changes.length) page.apply(got.changes);
  };
  await steps({ ...env, page, pull });
  const undo = () => env.call('board_page_revert', { fromSeq: page.last().fromSeq, toSeq: page.last().toSeq, expectedSession: 'sess-a' });
  const left = async () => (await env.call('board_read', { op: 'list', collection: 'elements', peek: true })).docs.map(d => d.doc_id);
  return { ...env, page, undo, left };
}

for (const each of [true, false]) {
  test(`页面撤回：more 开头的新元素也算进这一次（${each ? '逐次收到' : '一次收到'}改动）`, async t => {
    const { undo, left } = await onPage(t, async ({ write, pull }) => {
      assert.equal((await write([set('e1', block('甲'))], { more: true })).ok, true);
      if (each) await pull();
      assert.equal((await write([set('e2', block('乙', 300))], { more: true })).ok, true);
      if (each) await pull();
      assert.equal((await write([set('e3', block('丙', 600))])).ok, true);
      await pull();
    });
    assert.equal((await undo()).ok, true);
    assert.deepEqual(await left(), []);
  });

  test(`页面撤回：不会撤到别的会话（${each ? '逐次收到' : '一次收到'}改动）`, async t => {
    const { undo, left, call } = await onPage(t, async ({ write, pull }) => {
      await write([set('e1', block('甲'))], { more: true, area: { x: 0, y: 0, w: 900, h: 300 } });
      if (each) await pull();
      await write([set('e2', block('别人', 300))], {}, 'sess-b');
      if (each) await pull();
      await write([set('e3', block('丙', 600))]);
      await pull();
    });
    assert.equal((await undo()).ok, true);
    assert.deepEqual(await left(), ['e1', 'e2'], '只撤最后连续的一段');
    // 旧页面传来跨会话的区间，后台也不撤
    const seq = (await call('board_open')).seq;
    assert.ok(seq > 0);
  });
}

test('页面撤回：区间里有两个 agent 时后台直接拒绝，什么都不删', async t => {
  const { call, write } = setup(t);
  const a = await write([set('e1', block('甲'))]);
  const b = await write([set('e2', block('乙', 300))], {}, 'sess-b');
  const refused = await call('board_page_revert', { fromSeq: a.batch, toSeq: b.seq, expectedSession: 'sess-a' });
  assert.equal(refused.errorCode, 'REVERT_OTHER_AGENT');
  assert.equal((await call('board_open')).elementCount, 2);
  assert.match(html, /code === "REVERT_OTHER_AGENT"[\s\S]{0,160}别的 agent/);
});

test('两个会话同时开着框：各算各的，后收框的能完整撤回自己最后一段', async t => {
  const { undo, left } = await onPage(t, async ({ write, pull }) => {
    await write([set('e1', block('A1'))], { more: true });
    await pull();
    await write([set('e2', block('B1', 300))], { more: true }, 'sess-b');
    await pull();
    await write([set('e3', block('B2', 600))], {}, 'sess-b');
    await pull();
  });
  assert.equal((await undo()).ok, true);
  assert.deepEqual(await left(), ['e1']);
});

test('中途不写了：空 writes 收框；没开框时说清原因；超过条数也说清', async t => {
  const { write, claims } = setup(t);
  await write([set('e1', block('甲'))], { more: true });
  const closed = await write([]);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(closed.claim, 'closed');
  assert.deepEqual((await claims()).map(d => d.data), [{}]);
  explained(await write([]), 'LIMIT_EXCEEDED', 'writes', /more/);
  explained(await write([], { more: true }), 'LIMIT_EXCEEDED', 'writes', /more/);
  explained(await write(Array.from({ length: 51 }, (_, i) => set(`e${i + 10}`, block('x')))), 'LIMIT_EXCEEDED', 'writes', /现在 51 条/);
});
