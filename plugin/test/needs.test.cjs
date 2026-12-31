'use strict';

// 0.22.0 要求清单（docs/42-needs.md）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');
const { createBoardBackend, toolReply, MODULES_FOR_TEST: M } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

function setup(t, { board = 'project' } = {}) {
  const host = createFakeHost();
  t.after(() => host.close());
  const cindy = { asked: new Set(), broken: false };
  const real = host.host.call;
  host.host.call = async (server, tool, args) => {
    assert.deepEqual([server, tool, args.roles], ['cindy_helper', 'get_chat_history', ['user']]);
    args.session_ids.forEach(id => cindy.asked.add(id));
    return cindy.broken ? { isError: true, content: [{ type: 'text', text: '{"ok":false}' }] } : real(server, tool, args);
  };
  const clock = { now: Date.parse('2026-12-30T08:00:00Z') };
  t.mock.method(Date, 'now', () => clock.now);
  const say = (text, session = 'task-a', extra = {}) => { clock.now += 60_000; host.say(session, text, { createdAt: new Date(clock.now).toISOString(), ...extra }); };
  const state = { backend: createBoardBackend(host, { taskBoards: true }) };
  let n = 0;
  const call = async (tool, args = {}, session = 'task-a') => {
    clock.now += 3_000;
    const callId = `nd-${++n}`;
    host.activeCalls?.add(callId);
    const reply = toolReply(tool, await state.backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false } } }));
    return { ...reply.structuredContent, text: reply.content[0].text };
  };
  const draw = (args, session) => call('board_draw', args, session);
  const open = session => call('board_open', { board }, session);
  const list = async () => (await call('board_read', { op: 'needs' })).items;
  const need = key => call('board_page_history', { action: 'need', key, expectedSession: 'task-a', board });
  return { host, cindy, clock, state, say, call, draw, open, list, need };
}
const table = { key: 'plan', kind: 'table', title: '先做这两件', cols: ['事', '谁'], rows: [['选场地', '小李'], ['写邀请', '小王']] };

test('没归类就写不进去：四个写入工具都拦；归完能写；画图和归类可以同一次', async t => {
  const { say, call, draw, open, list } = setup(t);
  say('活动放在周六下午');
  say('进度如何');
  const opened = await open();
  assert.deepEqual(opened.words.map(word => [word.id, word.text]), [['m1', '活动放在周六下午'], ['m2', '进度如何']]);
  assert.match(opened.text, /m1.*活动放在周六下午/s);
  for (const [tool, args] of [['board_draw', { modules: [table] }], ['board_draw', { mermaid: 'flowchart TD\nA --> B' }], ['board_progress', { action: 'update' }], ['board_file_card', { path: 'a.md' }],
    ['board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e900', data: { type: 'text', x: 0, y: 0, w: 100, h: 40, text: '偷偷写' } }] }]]) {
    const refused = await call(tool, args);
    assert.equal(refused.errorCode, 'WORDS_UNSORTED', tool);
    assert.equal(refused.words.length, 2);
  }
  assert.equal((await call('board_read', { op: 'list', peek: true })).docs.length, 0);
  const half = await draw({ modules: [table], needs: [{ key: 'day', text: '活动定在周六下午', from: ['m1'] }] });
  assert.deepEqual([half.errorCode, half.words.map(word => word.id)], ['WORDS_UNSORTED', ['m2']]);
  assert.deepEqual(await list(), []);
  const done = await draw({ modules: [table], needs: [{ key: 'day', text: '活动定在周六下午', from: ['m1'] }], notNeeds: ['m2'] });
  assert.equal(done.ok, true, done.text);
  assert.deepEqual(done.order, ['plan', '__needs']);
  assert.match(done.text, /还有 1 条没做完：第 1 条「活动定在周六下午」/);
  // 之后没有新话，不再拦
  assert.equal((await draw({ modules: [{ ...table, key: 'more' }] })).ok, true);
  say('可以');
  assert.equal((await draw({ modules: [{ ...table, key: 'again' }] })).errorCode, 'WORDS_UNSORTED');
  const sorted = await draw({ notNeeds: ['m3'] });
  assert.deepEqual([sorted.ok, sorted.sorted], [true, 1]);
});

test('改要求：旧说法留着；没说是哪句话改的不让改；做完、不要了要写依据；做完又改就重新算没做完', async t => {
  const { say, draw, open, list, need } = setup(t);
  say('限二十人');
  await open();
  await draw({ needs: [{ key: 'size', text: '限 20 人', from: ['m1'] }] });
  assert.equal((await draw({ needs: [{ key: 'size', text: '限 30 人' }] })).field, 'needs[0].from');
  assert.equal((await draw({ needs: [{ key: 'size', state: 'done' }] })).field, 'needs[0].why');
  assert.equal((await draw({ needs: [{ key: 'size', state: 'done', why: '报名表写了上限' }] })).ok, true);
  say('还是三十人吧');
  assert.equal((await draw({ needs: [{ key: 'size', text: '限 30 人', from: ['m2'] }] })).ok, true);
  const [item] = await list();
  assert.deepEqual([item.n, item.text, item.state, item.why, item.was.map(old => old.text)], [1, '限 30 人', 'open', undefined, ['限 20 人']]);
  const page = await need('size');
  assert.deepEqual([page.need.text, page.words.map(word => word.text)], ['限 30 人', ['限二十人', '还是三十人吧']]);
  assert.equal((await draw({ needs: [{ key: 'size', state: 'dropped' }] })).field, 'needs[0].why');
  assert.match((await draw({ remove: ['__needs'] })).expected, /不能删/);
  assert.equal((await draw({ needs: [{ key: 'x', text: '编的', from: ['m99'] }] })).field, 'needs');
  assert.equal((await draw({ needs: [{ key: 'x', text: '编的', from: ['m1'] }], notNeeds: ['m1'] })).field, 'notNeeds');
});

test('撤回了那条要求：原话重新变成没归类；页面上删掉清单，下次记的时候接着原来的', async t => {
  const { say, call, draw, open, list } = setup(t);
  say('海报用蓝色');
  await open();
  const saved = await draw({ needs: [{ key: 'blue', text: '海报用蓝色', from: ['m1'] }] });
  const strip = (await call('board_read', { op: 'list', peek: true })).docs.find(doc => doc.data.key === '__needs');
  assert.equal((await call('board_page_commit', { expectedSession: 'task-a', board: 'project', writes: [{ op: 'delete', collection: 'elements', doc_id: strip.doc_id, if_version: strip.version }] })).ok, true);
  assert.equal((await draw({ modules: [table] })).ok, true, '清单藏起来了，要求还在');
  say('字要大');
  assert.equal((await draw({ needs: [{ key: 'big', text: '海报字要大', from: ['m2'] }] })).ok, true);
  assert.deepEqual((await list()).map(item => item.key), ['blue', 'big']);
  assert.ok(saved.seq);
  // 撤回「字要大」那次
  say('配一张地图');
  const map = await draw({ needs: [{ key: 'map', text: '配一张地图', from: ['m3'] }] });
  const undone = await call('board_revert', { fromSeq: map.batch, toSeq: map.seq });
  assert.equal(undone.ok, true, undone.text);
  assert.deepEqual((await list()).map(item => item.key), ['blue', 'big']);
  assert.deepEqual((await draw({ modules: [{ ...table, key: 'c' }] })).words.map(word => word.id), ['m3']);
});

test('只查当前这个对话；回执和系统消息不用归；别的任务派来的话标明；自动化反复发的沿用上次', async t => {
  const { say, cindy, draw, open } = setup(t);
  say('别的对话里的私事', 'task-b');
  say('改完了，测试全过', 'task-a', { origin: { kind: 'session', senderSessionId: 'w', dispatchReceipt: { status: 'done' } } });
  say('[UI_ACTION_TRIGGER] The previous turn errored partway through.');
  say('请按派单把首页改成两栏', 'task-a', { origin: { kind: 'session', senderSessionId: 'lead' } });
  const hourly = '每小时看一次报名人数，到二十人就告诉我，别的不用管，也不用回复';
  const timer = { origin: { kind: 'scheduler', scheduleId: 's1' } };
  say(hourly, 'task-a', timer);
  const opened = await open();
  assert.deepEqual(opened.words.map(word => [word.id, word.who]), [['m3', 'task'], ['m4', undefined]]);
  assert.deepEqual([...cindy.asked], ['task-a']);
  assert.equal((await draw({ needs: [{ key: 'home', text: '首页两栏', from: ['m3'] }], notNeeds: ['m4'] })).ok, true);
  say(hourly, 'task-a', timer);
  assert.equal((await draw({ modules: [table] })).ok, true);
  // 用户自己再说一遍同样的话，不替他当没说
  say(hourly);
  assert.deepEqual((await draw({ modules: [{ ...table, key: 'b' }] })).words.map(word => word.text), [hourly]);
});

test('先后不乱：同一刻的几句、超过一页的、隔几页才补上的，都按说的顺序编号', async t => {
  const { host, call, open, draw } = setup(t);
  const at = { createdAt: new Date().toISOString() };
  for (let i = 1; i <= 130; i += 1) host.say('task-a', `第${i}句`, at);
  const first = await open();
  assert.deepEqual([first.words[0].text, first.words.length, first.wordsPending], ['第91句', 20, 40]);
  const later = { createdAt: new Date(Date.parse(at.createdAt) + 1000).toISOString() };
  for (let i = 131; i <= 230; i += 1) host.say('task-a', `第${i}句`, later);
  const all = (await call('board_read', { op: 'list' })).wordsPending;
  assert.equal(all, 140);
  const refused = await draw({ modules: [table] });
  assert.equal(refused.wordsMore, 120);
  // 照给的一批一批归，不能卡死
  const step = await draw({ needs: [{ key: 'a', text: '第一条', from: ['m1'] }], notNeeds: refused.words.slice(1).map(word => word.id) });
  assert.deepEqual([step.ok, step.wordsPending, step.words[0].id], [true, 120, 'm21']);
  assert.match(step.text, /还有 120 句没归类[\s\S]*m21/);
  assert.equal((await draw({ notNeeds: Array.from({ length: 119 }, (_, i) => `m${i + 21}`) })).ok, true);
  assert.deepEqual((await draw({ modules: [table] })).words.map(word => [word.id, word.text]), [['m140', '第230句']]);
});

test('查不到对话：不拦写入，但回话里明说；恢复后把落下的补上', async t => {
  const { say, cindy, draw, open } = setup(t);
  await open();
  cindy.broken = true;
  say('记得订车');
  const saved = await draw({ modules: [table] });
  assert.deepEqual([saved.ok, saved.wordsUnread], [true, true]);
  assert.match(saved.text, /没能查到/);
  cindy.broken = false;
  assert.deepEqual((await draw({ modules: [{ ...table, key: 'b' }] })).words.map(word => word.text), ['记得订车']);
});

test('原话不进白板、board.md、分享；清单会进 board.md，带旧说法', async t => {
  const { host, say, call, draw, open } = setup(t);
  say('口令是芝麻开门，别写出去，活动要有签到');
  await open();
  await draw({ needs: [{ key: 'sign', text: '活动要有签到', from: ['m1'] }] });
  say('签到用二维码');
  await draw({ needs: [{ key: 'sign', text: '用二维码签到', from: ['m2'] }] });
  const file = join(host.workdir, 'docs/board.md');
  const md = host.workdirFiles?.get('docs/board.md') ?? (existsSync(file) ? readFileSync(file, 'utf8') : '');
  assert.match(String(md), /### \[要求\]/);
  assert.match(String(md), /1\. \[没做完\] 用二维码签到[\s\S]*原来：活动要有签到/);
  const share = await call('board_page_share', { action: 'text', expectedSession: 'task-a', board: 'project' });
  const docs = JSON.stringify((await call('board_read', { op: 'list', peek: true })).docs);
  for (const text of [String(md), share.text, JSON.stringify(share), docs]) assert.doesNotMatch(text, /芝麻开门/);
});

test('手册里的例子能原样写上板', async t => {
  const { say, draw, open, list } = setup(t);
  for (let i = 1; i <= 8; i += 1) say(`第${i}句`);
  await open();
  await draw({ needs: [{ key: 'sites', text: 'Try it at two schools', from: ['m1'] }], notNeeds: ['m2', 'm4', 'm7'] });
  const page = readFileSync(join(__dirname, '../manual/board/references/modules.md'), 'utf8').split('## Requirements')[1];
  const saved = await draw(JSON.parse(page.match(/board_draw (\{[\s\S]*?\})\n```/)[1]));
  assert.deepEqual([saved.ok, saved.wordsPending], [true, undefined], saved.text);
  assert.deepEqual((await list()).map(item => [item.key, item.state]), [['sites', 'done'], ['cups', 'open'], ['nodeck', 'rule'], ['team', 'dropped']]);
});

test('要求在思路线上面、都在最下面；只有清单也画得出来', async t => {
  const { say, call, draw, open } = setup(t);
  say('要便宜');
  await open();
  assert.equal((await draw({ needs: [{ key: 'cheap', text: '要便宜', from: ['m1'] }] })).ok, true);
  const all = await draw({ modules: [table], thread: [{ key: 'q', name: '主打什么' }, { key: 'low', name: '低价', after: 'q', covers: ['plan'] }] });
  assert.deepEqual(all.order, ['plan', '__needs', '__thread']);
  const byKey = Object.fromEntries((await call('board_read', { op: 'list', peek: true })).docs.filter(doc => doc.data.key).map(doc => [doc.data.key, doc.data]));
  assert.ok(byKey.plan.y + byKey.plan.h <= byKey.__needs.y && byKey.__needs.y + byKey.__needs.h <= byKey.__thread.y);
});

test('板上平时只画归总：条数再多也不变高，字不压字；没归总时一行', () => {
  const long = n => '归'.repeat(n);
  for (const inner of [728, 1762, 2720, 3686]) {
    const heights = [3, 200].map(count => {
      const items = Array.from({ length: count }, (_, i) => ({ key: `k${i}`, text: long(60), state: ['open', 'rule', 'done'][i % 3], at: 1 }));
      const graph = M.needsGraph(items, { text: long(130), better: long(70), ask: long(50), at: 1 }, inner);
      assert.deepEqual(graph.blocks.map(block => block.kind), ['text', 'better', 'ask']);
      for (const [k, a] of graph.blocks.entries()) {
        assert.ok(a.x + a.w <= inner && a.y + a.h <= graph.h);
        if (k) assert.ok(graph.blocks[k - 1].y + graph.blocks[k - 1].h <= a.y);
      }
      assert.deepEqual([graph.total, graph.open + graph.rules + graph.done, graph.late], [count, count, 0]);
      assert.deepEqual(M.needsGraph(items, undefined, inner).blocks.map(block => block.kind), ['none']);
      // 都收尾了：收成一行，还要问的留着
      const closed = items.map(item => ({ ...item, state: 'done', why: '看过' }));
      assert.deepEqual(M.needsGraph(closed, { text: long(130), better: long(70), ask: long(50), at: 1 }, inner).blocks.map(block => block.kind), ['none', 'ask']);
      return graph.h;
    });
    assert.equal(heights[0], heights[1]);
  }
});

test('归总：没归总、归总后又变了都提醒；规矩不算没做完；写错说得清；压缩后还给 agent；撤回跟着回去', async t => {
  const { say, call, draw, open, state } = setup(t);
  say('问学生、摆两摊、每天一百二十杯，不做 PPT');
  await open();
  const needs = [{ key: 'ask', text: '先问四十个学生', from: ['m1'] }, { key: 'where', text: '摆两摊', from: ['m1'] }, { key: 'cups', text: '每天 120 杯', from: ['m1'] }, { key: 'noppt', text: '不做 PPT', state: 'rule', from: ['m1'] }];
  const first = await draw({ needs });
  assert.match(first.warnings.join('\n'), /还没有归总/);
  assert.deepEqual(first.needsLeft.map(item => item.key), ['ask', 'where', 'cups']);
  const summary = { text: '先问学生，再摆两摊，每天 120 杯', better: '先摆一摊试一周', ask: '海报写到几点？', groups: [{ name: '摆摊', how: '两摊，每天 120 杯', view: '问完再定', needs: ['where', 'cups'] }] };
  assert.equal((await draw({ summary })).ok, true);
  const read = await call('board_read', { op: 'needs' });
  assert.deepEqual([read.summary.text, read.summary.groups[0].needs, read.summaryLate], [summary.text, ['where', 'cups'], undefined]);
  // 写错
  for (const [bad, field] of [[{ text: '长'.repeat(131) }, 'summary.text'], [{ better: '只有这个' }, 'summary.text'], [{ ...summary, at: 1 }, 'summary.at'], [{ ...summary, groups: [{ name: 'a', how: 'b', needs: ['nope'] }] }, 'summary.groups'],
    [{ ...summary, groups: [{ name: 'a', how: 'b', needs: ['ask'] }, { name: 'c', how: 'd', needs: ['ask'] }] }, 'summary.groups[1].needs[0]']]) {
    assert.equal((await draw({ summary: bad })).field, field);
  }
  // 又改了一条、没跟着改归总：提醒；归总还在
  say('改成一百五十杯');
  const late = await draw({ needs: [{ key: 'cups', text: '每天 150 杯', from: ['m2'] }] });
  assert.match(late.warnings.join('\n'), /归总以后又变了 1 条/);
  assert.deepEqual([(await call('board_read', { op: 'needs' })).summaryLate, (await call('board_read', { op: 'needs' })).summary.text], [1, summary.text]);
  const fixed = await draw({ summary: { ...summary, text: '先问学生，再摆两摊，每天 150 杯' } });
  assert.equal((await call('board_read', { op: 'needs' })).summaryLate, undefined);
  assert.equal(fixed.warnings?.some(line => line.includes('归总')) ?? false, false);
  // 只标做完不催着重写
  assert.equal((await draw({ needs: [{ key: 'ask', state: 'done', why: '收到 41 份' }] })).warnings?.some(line => line.includes('归总')) ?? false, false);
  // 压缩后
  await state.backend.noteCompaction('task-a');
  const back = await open();
  assert.deepEqual([back.recall.summary.text, back.recall.keep], ['先问学生，再摆两摊，每天 150 杯', ['不做 PPT']]);
  // 撤回
  const wrong = await draw({ summary: { text: '写错了' } });
  assert.equal((await call('board_revert', { fromSeq: wrong.batch, toSeq: wrong.seq })).ok, true);
  assert.equal((await call('board_read', { op: 'needs' })).summary.text, '先问学生，再摆两摊，每天 150 杯');
});

test('长任务：三十条要求、改十条、压缩三次、中途重启，agent 什么都不记得，一条不漏', async t => {
  const { host, state, say, call, draw, open, list } = setup(t);
  const truth = new Map();
  const spoken = new Map(); // 原话 -> 这句话是什么。替 agent 的「理解」，它自己不留任何记忆
  const tell = (text, meaning) => { say(text); spoken.set(text, meaning); };
  const sortAll = words => {
    const needs = [];
    const notNeeds = [];
    for (const word of words) { const got = spoken.get(word.text); if (got) needs.push({ ...got, from: [word.id] }); else notNeeds.push(word.id); }
    return { ...(needs.length ? { needs } : {}), ...(notNeeds.length ? { notNeeds } : {}) };
  };
  await open();
  let round = 0;
  const work = async () => { // 每次都先直接写，被拦了再按回话里给的东西归
    const module = { ...table, key: `w${round % 6}`, rows: [['第几轮', String(round += 1)]] };
    for (let i = 0; i < 6; i += 1) {
      const got = await draw({ modules: [{ ...module, same: true }] });
      if (got.ok) return;
      if (got.errorCode === 'CONTEXT_COMPACTED') continue;
      assert.equal(got.errorCode, 'WORDS_UNSORTED', got.text);
      assert.equal((await draw(sortAll(got.words))).ok, true);
    }
    assert.fail('一直写不进去');
  };
  for (let i = 0; i < 30; i += 1) {
    tell(`第${i}件事要做成甲${i}`, { key: `n${i}`, text: `做成甲${i}` });
    truth.set(`n${i}`, `做成甲${i}`);
    if (i % 3 === 0) say(`进度如何${i}`);
    if (i % 3 === 2) { const old = i - 2; tell(`第${old}件事改成乙${old}`, { key: `n${old}`, text: `改成乙${old}` }); truth.set(`n${old}`, `改成乙${old}`); }
    if (i % 7 === 6) await work();
    if (i % 10 === 9) assert.equal(await state.backend.noteCompaction('task-a'), true);
    if (i === 15) state.backend = createBoardBackend(host, { taskBoards: true });
  }
  await work();
  const items = await list();
  assert.deepEqual(new Map(items.map(item => [item.key, item.text])), truth);
  assert.equal(items.filter(item => item.was?.length === 1).length, 10);
  assert.equal((await call('board_read', { op: 'needs' })).words, undefined);
});

// ---- 2026-12-30 独立审查提的五类问题，每条一个回归

test('原话只给说这话的对话看：同项目的别的对话、伙伴、外部软件都拿不到', async t => {
  const { state, host, say, call, draw, open, need } = setup(t);
  say('口令是芝麻开门，项目要能导出');
  await open();
  await draw({ needs: [{ key: 'out', text: '项目要能导出', from: ['m1'] }] });
  assert.equal((await need('out')).words.length, 1);
  for (const session of ['task-b', 'bot-1']) {
    const seen = await call('board_page_history', { action: 'need', key: 'out', expectedSession: session, board: 'project' }, session);
    assert.deepEqual([seen.ok, seen.need.text, seen.words, seen.wordsElsewhere], [true, '项目要能导出', [], true]);
    for (const got of [seen, await call('board_read', { op: 'needs' }, session), await call('board_open', { board: 'project' }, session)]) assert.doesNotMatch(JSON.stringify(got), /芝麻开门/);
  }
  const outside = await state.backend.externalOp({ client: 'codex', project: host.workdir, access: 'full', op: 'tool', opId: 'x1', args: { tool: 'board_page_history', board: 'project', page: true, args: { action: 'need', key: 'out' } } });
  assert.equal(outside.ok, true, JSON.stringify(outside));
  assert.match(JSON.stringify(outside), /项目要能导出/);
  assert.doesNotMatch(JSON.stringify(outside), /芝麻开门/);
});

test('撤回以后怎么归都写得进去：改成不算要求，或换个名字', async t => {
  for (const again of [{ notNeeds: ['m2'] }, { needs: [{ key: 'venue-map', text: '配地图', from: ['m2'] }] }]) {
    const { say, call, draw, open } = setup(t);
    say('用蓝色'); say('配地图');
    await open();
    await draw({ needs: [{ key: 'blue', text: '用蓝色', from: ['m1'] }], notNeeds: ['m2'] });
    const map = await draw({ needs: [{ key: 'map', text: '配地图', from: ['m2'] }] });
    assert.equal((await call('board_revert', { fromSeq: map.batch, toSeq: map.seq })).ok, true);
    assert.deepEqual((await draw({ modules: [table] })).words.map(word => word.id), ['m2']);
    assert.equal((await draw(again)).ok, true);
    assert.equal((await draw({ modules: [table] })).ok, true);
  }
});

test('撤回第一次建的清单和思路线：不会自己冒回来；撤回「改要求」：那句话重新要归', async t => {
  const { say, call, draw, open, list } = setup(t);
  const undo = saved => call('board_revert', { fromSeq: saved.batch, toSeq: saved.seq });
  say('用蓝色');
  await open();
  assert.equal((await undo(await draw({ needs: [{ key: 'blue', text: '用蓝色', from: ['m1'] }] }))).ok, true);
  assert.deepEqual(await list(), []);
  assert.deepEqual((await draw({ modules: [table] })).words.map(word => word.id), ['m1']);
  assert.equal((await draw({ needs: [{ key: 'size', text: '限 20 人', from: ['m1'] }] })).ok, true);
  assert.deepEqual((await list()).map(item => item.key), ['size']);
  say('改成三十人');
  assert.equal((await undo(await draw({ needs: [{ key: 'size', text: '限 30 人', from: ['m2'] }] }))).ok, true);
  assert.equal((await list())[0].text, '限 20 人');
  assert.deepEqual((await draw({ modules: [table] })).words.map(word => word.id), ['m2']);
  await draw({ needs: [{ key: 'size', text: '限 30 人', from: ['m2'] }], modules: [table] });
  assert.equal((await undo(await draw({ thread: [{ key: 'q', name: '主打什么' }, { key: 'a', name: '便宜', after: 'q' }] }))).ok, true);
  const next = await draw({ thread: [{ key: 'q2', name: '先在哪试' }] });
  assert.equal(next.ok, true, next.text);
  const trail = (await call('board_read', { op: 'list', peek: true })).docs.find(doc => doc.data.key === '__thread');
  assert.deepEqual(trail.data.content.ideas.map(idea => idea.key), ['q2']);
});

test('删掉清单又记了一条再撤回：回到删之前的', async t => {
  const { say, call, draw, open, list } = setup(t);
  say('用蓝色'); say('字要大');
  await open();
  await draw({ needs: [{ key: 'blue', text: '用蓝色', from: ['m1'] }], notNeeds: ['m2'] });
  const strip = (await call('board_read', { op: 'list', peek: true })).docs.find(doc => doc.data.key === '__needs');
  await call('board_page_commit', { expectedSession: 'task-a', board: 'project', writes: [{ op: 'delete', collection: 'elements', doc_id: strip.doc_id, if_version: strip.version }] });
  const big = await draw({ needs: [{ key: 'big', text: '字要大', from: ['m2'] }] });
  assert.equal((await call('board_revert', { fromSeq: big.batch, toSeq: big.seq })).ok, true);
  assert.deepEqual((await list()).map(item => item.key), ['blue']);
});

test('真实 Cindy 的几种消息样子：都读得到；认不出的原样留着', async t => {
  const { say, open } = setup(t);
  say('', 'task-a', { content: '一句纯文字' });
  say('', 'task-a', { content: [{ type: 'text', text: '分段的' }, { type: 'image', source: {} }] });
  say('', 'task-a', { content: JSON.stringify({ orcaSource: 'lead', content: '导航栏固定在顶部' }), origin: { kind: 'orca', leadSessionId: 'x' } });
  say('', 'task-a', { content: { text: '看这张图', images: [{}], files: [] } });
  say('', 'task-a', { content: { shape: '没见过的' } });
  say('接着做', 'task-a', { agentMeta: { autoResume: true } });
  say('', 'task-a');
  assert.deepEqual((await open()).words.map(word => [word.who, word.text]), [[undefined, '一句纯文字'], [undefined, '分段的\n（附图 1 张）'], ['task', '导航栏固定在顶部'],
    [undefined, '看这张图 （附图 1 张）'], [undefined, '{"shape":"没见过的"}']]);
});

test('一页只装得下一条大消息、隔很久才补、最早那句被撤回：都不留空，也不把更早的翻出来', async t => {
  const { host, say, call, open } = setup(t);
  for (let i = 1; i <= 60; i += 1) say(`早先第${i}句`);
  await open();
  const chat = host.chats.get('task-a');
  chat.find(item => item.content.text === '早先第21句').rewindAt = 1;
  for (let i = 1; i <= 90; i += 1) say(`${i}号大消息${'字'.repeat(18_000)}`);
  const got = await call('board_read', { op: 'list', peek: true });
  assert.equal(got.wordsPending, 130);
  const all = await call('board_read', { op: 'needs' });
  assert.equal(all.wordsPending, 130);
});

test('读得慢时两次调用撞在一起：编号不重复，一句不少', async t => {
  const { host, clock, say, call, open } = setup(t);
  await open();
  say('第一句'); say('要加密');
  const real = host.host.call;
  let release;
  const held = new Promise(done => { release = done; });
  let began;
  const reading = new Promise(done => { began = done; });
  host.host.call = async (...args) => { const got = await real(...args); began(); await held; return got; };
  const first = call('board_read', { op: 'list', peek: true });
  await reading; // 第一次读到一半，2 秒的缓存已经过期，第二次进来
  clock.now += 3_000;
  const second = call('board_read', { op: 'needs' });
  for (let i = 0; i < 200; i += 1) await new Promise(done => setImmediate(done));
  release();
  const [a, b] = await Promise.all([first, second]);
  say('第三句');
  const last = await call('board_read', { op: 'needs' });
  for (const got of [a, b]) assert.equal(got.wordsPending, 2);
  assert.deepEqual(last.words.map(word => [word.id, word.text]), [['m1', '第一句'], ['m2', '要加密'], ['m3', '第三句']]);
});

test('四十块的板照样能归、能改；清单和思路线不占名额', async t => {
  const { say, draw, open } = setup(t);
  await open();
  for (let i = 0; i < 40; i += 20) assert.equal((await draw({ modules: Array.from({ length: 20 }, (_, k) => ({ ...table, key: `k${i + k}` })) })).ok, true);
  for (let i = 1; i <= 3; i += 1) {
    say(`第${i}条`);
    assert.equal((await draw({ needs: [{ key: `n${i}`, text: `第 ${i} 条`, from: [`m${i}`] }] })).ok, true);
  }
  assert.equal((await draw({ modules: [{ ...table, key: 'k0', same: true, rows: [['选场地', '小赵']] }] })).ok, true);
  assert.equal((await draw({ modules: [{ ...table, key: 'k40' }] })).errorCode, 'LIMIT_EXCEEDED');
});

test('用户锁住清单或整张图：说清楚，别的照样能写，解锁后补得上，不会丢', async t => {
  for (const key of ['__needs', '__sheet']) {
    const { say, call, draw, open } = setup(t);
    say('用蓝色');
    await open();
    await draw({ modules: [table], needs: [{ key: 'blue', text: '用蓝色', from: ['m1'] }] });
    const lock = async locked => {
      const doc = (await call('board_read', { op: 'list', peek: true })).docs.find(item => item.data.key === key);
      assert.equal((await call('board_page_commit', { expectedSession: 'task-a', board: 'project', writes: [{ op: 'update', collection: 'elements', doc_id: doc.doc_id, if_version: doc.version, data: { locked } }] })).ok, true);
    };
    await lock(true);
    for (let i = 2; i <= 9; i += 1) say(`第${i}件`);
    const ids = Array.from({ length: 8 }, (_, i) => `m${i + 2}`);
    const needs = ids.map(id => ({ key: id, text: `${id} 那件事`, from: [id] }));
    const free = n => ({ writes: [{ op: 'set', collection: 'elements', doc_id: `e${n}`, data: { type: 'text', x: 9000, y: 0, text: '照常写' } }] });
    assert.equal((await call('board_write', free(900))).errorCode, 'WORDS_UNSORTED');
    const refused = await draw({ needs, summary: { text: '归总'.repeat(60), better: '更好', ask: '要问' } }); // 归总变高，整张要跟着变大
    assert.deepEqual([refused.errorCode, refused.wordsStuck], ['ELEMENT_LOCKED', 8], key);
    const through = await call('board_write', free(900));
    assert.deepEqual([through.ok, through.wordsStuck], [true, 8], through.text);
    assert.match(through.text, /8 句话还没归进清单/);
    say('又有新话');
    assert.equal((await call('board_write', free(901))).errorCode, 'WORDS_UNSORTED', '有新话要再试一次');
    await lock(false);
    assert.equal((await draw({ needs, notNeeds: ['m10'], summary: { text: '归总'.repeat(60), better: '更好', ask: '要问' } })).ok, true);
    const after = await call('board_write', free(901));
    assert.deepEqual([after.ok, after.wordsStuck], [true, undefined], after.text);
  }
});

test('满二百条：早结掉的收起来，编号不变；全没做完才拦，拦了也有路走', async t => {
  const { say, draw, open, list } = setup(t);
  await open();
  const batch = (from, count, extra = {}) => draw({ needs: Array.from({ length: count }, (_, i) => ({ key: `k${from + i}`, text: `第 ${from + i} 件`, ...extra })) });
  for (let i = 1; i <= 200; i += 40) assert.equal((await batch(i, 40)).ok, true);
  const full = await batch(201, 1);
  assert.match(full.expected, /没做完的和规矩最多 200 条/);
  assert.equal((await draw({ needs: [{ key: 'k2', state: 'done', why: '看过了' }, { key: 'k5', state: 'dropped', why: '并到第 6 条' }] })).ok, true);
  say('再加一件');
  const more = await draw({ needs: [{ key: 'k201', text: '第 201 件', from: ['m1'] }] });
  assert.equal(more.ok, true, more.text);
  assert.match(more.text, /收了起来/);
  const items = await list();
  assert.deepEqual([items.length, items.some(item => item.key === 'k2'), items.find(item => item.key === 'k6').n, items.at(-1).n], [200, false, 6, 201]);
  assert.equal((await draw({ modules: [table] })).ok, true, '收起来的不会让原话重新变成没归类');
});

test('二百条长要求反复改：装得下，每条至少留一次旧说法', async t => {
  const { draw, open, list } = setup(t);
  await open();
  for (let round = 0; round < 6; round += 1) {
    for (let i = 0; i < 200; i += 40) {
      const got = await draw({ needs: Array.from({ length: 40 }, (_, k) => ({ key: `k${i + k}`, text: `${round}${'长'.repeat(58)}`, why: '因'.repeat(40) })) });
      assert.equal(got.ok, true, `${round}/${i} ${got.text}`);
    }
  }
  assert.ok((await list()).every(item => item.was.length >= 1 && item.was.at(-1).text.startsWith('4')));
});

test('归不了的时候说得清：试排不算归好；查不到对话时单独传 notNeeds 说明原因', async t => {
  const { cindy, say, draw, open } = setup(t);
  say('可以');
  await open();
  assert.deepEqual((({ ok, sorted, dryRun }) => [ok, sorted, dryRun])(await draw({ notNeeds: ['m1'], dryRun: true })), [true, 0, true]);
  assert.equal((await draw({ modules: [table] })).errorCode, 'WORDS_UNSORTED');
  cindy.broken = true;
  assert.equal((await draw({ notNeeds: ['m1'] })).field, 'notNeeds');
});
