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
  return { host, cindy, state, say, call, draw, open, list, need };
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
  say(hourly);
  const opened = await open();
  assert.deepEqual(opened.words.map(word => [word.id, word.who]), [['m3', 'task'], ['m4', undefined]]);
  assert.deepEqual([...cindy.asked], ['task-a']);
  assert.equal((await draw({ needs: [{ key: 'home', text: '首页两栏', from: ['m3'] }], notNeeds: ['m4'] })).ok, true);
  say(hourly);
  assert.equal((await draw({ modules: [table] })).ok, true);
});

test('先后不乱：同一刻的几句、超过一页的、隔几页才补上的，都按说的顺序编号', async t => {
  const { host, call, open, draw } = setup(t);
  const at = { createdAt: new Date().toISOString() };
  for (let i = 1; i <= 130; i += 1) host.say('task-a', `第${i}句`, at);
  const first = await open();
  assert.deepEqual([first.words[0].text, first.words.length, first.wordsPending], ['第91句', 20, 40]);
  for (let i = 131; i <= 230; i += 1) host.say('task-a', `第${i}句`, at);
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
  assert.deepEqual((await list()).map(item => [item.key, item.state]), [['sites', 'done'], ['cups', 'open'], ['team', 'dropped']]);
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

test('二百条、各种宽度：不重叠、不出界、编号不变', () => {
  for (const inner of [728, 1762, 2720, 3686]) {
    for (const count of [1, 3, 25, 200]) {
      const items = Array.from({ length: count }, (_, i) => ({ key: `k${i}`, text: '要'.repeat(1 + (i * 7) % 60), state: ['open', 'open', 'done'][i % 3], ...(i % 3 === 2 ? { why: '看过' } : {}), at: 1, ...(i % 4 ? {} : { was: [{ text: '旧的', at: 1 }] }) }));
      const graph = M.needsGraph(items, inner);
      const boxes = graph.cells;
      assert.ok(graph.h <= Math.max(480, inner * 0.3) + 100, `太高 ${inner}/${count}: ${graph.h}`);
      for (const [i, a] of boxes.entries()) {
        assert.equal(a.key, `k${a.n - 1}`);
        assert.ok(a.x >= 0 && a.x + a.w <= inner && a.y + a.h <= graph.h, `${inner}/${count}`);
        for (const b of boxes.slice(i + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      }
      assert.equal(boxes.length + graph.more, items.filter(item => item.state === 'open').length);
    }
  }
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
