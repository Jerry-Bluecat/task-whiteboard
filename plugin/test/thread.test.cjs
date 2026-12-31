'use strict';

// 0.22.0 思路线、旧版、压缩后提醒（docs/41-thread-line.md）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createBoardBackend, toolReply, MODULES_FOR_TEST: M } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

function setup(t, options) {
  const host = createFakeHost();
  t.after(() => host.close());
  const state = { backend: createBoardBackend(host, options) };
  let n = 0;
  const call = async (tool, args = {}, session = 'task-a') => {
    const callId = `th-${++n}`;
    host.activeCalls?.add(callId);
    const reply = toolReply(tool, await state.backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false } } }));
    return { ...reply.structuredContent, text: reply.content[0].text };
  };
  const draw = args => call('board_draw', args);
  const history = (action, key, seq) => call('board_page_history', { action, key, ...(seq ? { seq } : {}), expectedSession: 'task-a' });
  const modules = async () => new Map((await call('board_read', { op: 'list', peek: true })).docs.filter(doc => doc.data.type === 'module').map(doc => [doc.data.key, doc]));
  const ideas = async () => Object.fromEntries((await modules()).get('__thread').data.content.ideas.map(idea => [idea.key, idea]));
  return { host, state, call, draw, history, modules, ideas };
}
const table = (key, title, rows) => ({ key, kind: 'table', title, cols: ['看点', '怎么讲'], rows });
const cheap = table('pitch', '便宜是第一眼的理由', [['价格', '九块九，比旁边便宜三块'], ['场景', '下课十分钟买到']]);
const night = table('pitch', '晚上八点没人卖这个', [['人群', '高三和考研的'], ['地方', '晚自习课间，走路两分钟']]);
const root = { key: 'q', name: '主打什么' };


const at = 1798600000000;
// 线走得对：两头接在卡片边上，中间不碰任何卡片（连同上面的「来自」、下面的旧版），不出图
function soundLinks(content, sheet, items, links, paths, name) {
  assert.equal(paths.length, links.length, `${name}：少了线`);
  for (const path of paths) {
    const [a, b] = [path.from, path.to].map(key => items.find(item => item.key === key));
    const [start, end] = [path.points[0], path.points.at(-1)];
    assert.ok([a.x, a.x + a.w].includes(start[0]) && start[1] >= a.y - 1 && start[1] <= a.y + a.h + a.down + 1, `${name}：起点不在 ${a.key} 边上`);
    assert.ok([b.x, b.x + b.w].includes(end[0]) && end[1] >= b.y - b.up - 1 && end[1] <= b.y + b.h, `${name}：终点不在 ${b.key} 边上`);
    for (let i = 1; i < path.points.length; i++) {
      const [[x1, y1], [x2, y2]] = [path.points[i - 1], path.points[i]];
      assert.ok(x1 === x2 || y1 === y2, `${name}：有斜线`);
      assert.ok(Math.min(x1, x2) >= 0 && Math.max(x1, x2) <= sheet.w && Math.min(y1, y2) >= 0 && Math.max(y1, y2) <= sheet.h, `${name}：线出图了 ${JSON.stringify(path.points)}`);
      for (const item of items) {
        const hit = Math.max(x1, x2) > item.x + 1 && Math.min(x1, x2) < item.x + item.w - 1 && Math.max(y1, y2) > item.y - item.up + 1 && Math.min(y1, y2) < item.y + item.h + item.down - 1;
        assert.ok(!hit, `${name}：${path.from}→${path.to} 穿过 ${item.key}`);
      }
    }
  }
}

test('连线随便拆都不穿过卡片、不出图；同一个出处合成一根', () => {
  let seed = 11;
  const rand = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 600; round++) {
    const count = 2 + rand(3);
    const content = { zones: Array.from({ length: count }, (_, i) => ({ key: `z${i}`, title: round % 5 ? `分区 ${i}` : '' })) };
    if (!(round % 5)) content.zones.forEach(zone => delete zone.title);
    content.inner = M.sheetZonesW(content) + (rand(4) ? 0 : 500);
    const items = content.zones.flatMap((zone, i) => Array.from({ length: 1 + rand(6) }, (_, k) => ({ key: `m${i}-${k}`, kind: 'table', zone: zone.key, wide: false, locked: false, x: 0, y: 0, w: 800, h: 120 + rand(400), up: 0, down: rand(3) ? 0 : 100 + rand(200) })));
    if (rand(2)) items.push({ key: 'top', kind: 'hero', w: content.inner, h: 200, x: 0, y: 0, up: 0, down: 0 });
    if (rand(2)) items.push({ key: 'way', kind: 'flow', wide: true, w: content.inner, h: 300, x: 0, y: 0, up: 0, down: 0 });
    const cells = items.filter(item => item.zone);
    const links = [];
    for (let n = 1 + rand(8); n > 0; n--) {
      const [a, b] = [cells[rand(cells.length)], cells[rand(cells.length)]];
      if (a === b || links.some(link => link.to === b.key)) continue;
      b.up = 54;
      links.push({ from: a.key, to: b.key, ...(a.down && rand(2) ? { y: 40 } : {}) });
    }
    const sheet = M.layoutSheet(content, 0, 0, items);
    soundLinks(content, sheet, items, links, M.sheetLinks(content, 0, 0, sheet.grid, items, links), `第 ${round} 组`);
    for (const zone of content.zones) {
      const stack = items.filter(item => item.zone === zone.key).sort((a, b) => a.y - b.y);
      stack.forEach((item, i) => assert.ok(!i || item.y - item.up >= stack[i - 1].y + stack[i - 1].h + stack[i - 1].down + 20, `第 ${round} 组：旧版那条被压住`));
    }
  }
  const content = { zones: [{ key: 'a', title: '旧' }, { key: 'b', title: '新' }], inner: 1834 };
  const items = [['one', 'a'], ['two', 'b'], ['three', 'b']].map(([key, zone]) => ({ key, zone, kind: 'table', w: 800, h: 300, x: 0, y: 0, up: zone === 'b' ? 54 : 0, down: 0 }));
  const { grid } = M.layoutSheet(content, 0, 0, items);
  const paths = M.sheetLinks(content, 0, 0, grid, items, [{ from: 'one', to: 'two' }, { from: 'one', to: 'three' }]);
  assert.deepEqual(paths[0].points[1], paths[1].points[1], '同一个出处走同一条道');
  assert.deepEqual(M.sheetLinks(content, 0, 0, grid, items, [{ from: 'gone', to: 'two' }]), [], '少一头就不画');
});

const board3 = { zones: [{ key: 'old', title: '老故事' }, { key: 'new', title: '新主线' }] };
const story = { ...table('story', '互相花钱，订对方来休息', [['故事', '两人约不上饭，各自订了对方'], ['结尾', '今晚不用做东']]), zone: 'old' };
const tried = table('story', '最会催人干活的，收到一张不许工作', [['Kim：“Get up and work”', '主流媒体都报过'], ['Paris：“I invented getting paid to party”', '收钱来派对的人'], ['约朋友像谈生意', '网友原话']]);
const work = { ...table('work', '1 Kim：起来干活，不是你们', [['开头', '全家吓得站起来'], ['笑点', '她对扫地机说']]), zone: 'new' };
const back = { ...story, title: '互相花钱，订对方来休息' };

test('旧版贴在自己模块下；留下的那句连线到新模块，不要的打叉；高度让得开', async t => {
  const { draw, modules, call } = setup(t);
  assert.equal((await draw({ sheet: board3, modules: [story, { ...work, title: '占个位置' }] })).ok, true);
  assert.equal((await draw({ modules: [{ ...tried, zone: 'old' }], thread: [root, { key: 'hot', name: '加热点依据', after: 'q', covers: ['story'] }, { key: 'origin', name: '原版故事', after: 'q', state: 'dropped', why: '先加依据试试', covers: ['story'] }] })).ok, true);
  const before = (await modules()).get('story').data;
  const done = await draw({ modules: [back, { ...work, same: true, from: { key: 'story', text: 'Get up and work' } }], thread: [{ key: 'hot', state: 'dropped', why: '按之前的故事做就行' }] });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(done.splits, [{ to: 'work', from: 'story', text: 'Get up and work', idea: 'hot' }]);
  assert.ok(!done.order.includes('__thread'));
  const all = await modules();
  const { marks, links, graph, splits } = all.get('__thread').data.content;
  assert.deepEqual([graph, splits[0].name], [{ v: 2, total: 2, loose: 0 }, work.title]);
  const [tail] = marks.find(mark => mark.key === 'story').tail;
  assert.equal(tail.moreIds?.length, 1, '更早的是哪条要写明');
  assert.ok(!tail.moreIds.includes(tail.idea));
  assert.deepEqual([tail.name, tail.why, tail.more, tail.used.map(row => [row.text, row.to]), tail.cut], ['加热点依据', '按之前的故事做就行', 1, [['Kim：“Get up and work”', '1 Kim']], ['Paris：“I invented getting paid to party”', '约朋友像谈生意']]);
  assert.deepEqual(marks.find(mark => mark.key === 'work').from, { key: 'story', title: tried.title, text: 'Get up and work' });
  assert.deepEqual(links, [{ from: 'story', y: tail.used[0].y, to: 'work' }]);
  assert.ok(all.get('work').data.y > before.y, '给「来自」那条让出地方');
  assert.ok(all.get('__sheet').data.h >= all.get('__thread').data.y + all.get('__thread').data.h - all.get('__sheet').data.y);
  // 只补一次来处，不动内容；去掉也行
  assert.equal((await draw({ modules: [{ key: 'work', from: {} }] })).ok, true);
  let now = (await modules()).get('__thread').data.content;
  assert.deepEqual([now.splits, now.links, now.marks.find(mark => mark.key === 'story').tail[0].used], [undefined, undefined, undefined]);
  assert.equal((await draw({ modules: [{ key: 'work', from: { key: 'story' } }] })).ok, true, '不抄原句，从现在这块连');
  now = (await modules()).get('__thread').data.content;
  assert.deepEqual(now.links, [{ from: 'story', to: 'work' }]);
  assert.equal((await draw({ modules: [{ key: 'work', from: { key: 'story' } }] })).unchanged, true);
  assert.match((await call('board_read', { op: 'outline' })).sections.concat({ blocks: [] }).flatMap(item => item.blocks).concat((await call('board_read', { op: 'outline' })).loose).map(item => item.summary).join('\n'), /\[思路线\]/);
});

test('来处抄错、写错都不收；还没记放弃的先叫它记', async t => {
  const { draw, call } = setup(t);
  await draw({ sheet: board3, modules: [{ ...tried, zone: 'old' }] });
  const { seq } = await call('board_open');
  for (const [from, field] of [[{ key: 'story', text: '根本没这句' }, 'modules[0].from.text'], [{ key: 'nope' }, 'modules[0].from.key'], [{ key: 'work' }, 'modules[0].from.key'], [{ key: 'story', text: '呀' }, 'modules[0].from.text'],
    [{ key: 'story', text: '一二三四五六七八九十一二三四五六七八九十一' }, 'modules[0].from.text'], ['story', 'modules[0].from'], [{ key: '__needs' }, 'modules[0].from'], [{ key: 'story', line: 2 }, 'modules[0].from']]) {
    const refused = await draw({ modules: [{ ...work, from }] });
    assert.deepEqual([refused.ok, refused.field, typeof refused.expected], [false, field, 'string'], JSON.stringify(from));
  }
  const early = await draw({ modules: [{ ...story, same: true }, { ...work, from: { key: 'story', text: 'Get up and work' } }] });
  assert.deepEqual([early.ok, early.field], [false, 'modules[1].from']);
  assert.match(early.expected, /thread/);
  assert.equal((await draw({ modules: [{ key: 'top', kind: 'hero', title: '结论', from: { key: 'story' } }] })).field, 'modules[0].from');
  assert.equal((await draw({ modules: [{ key: 'x', kind: 'old', title: '灰卡' }] })).field, 'modules[0].kind');
  assert.equal((await call('board_open')).seq, seq, '拒绝了却写了');
});

test('从还在用的模块拆：直接连；那块改了、删了，线自己接到旧版上；拆出去的没了灰卡也收走', async t => {
  const { draw, modules, history } = setup(t);
  assert.equal((await draw({ sheet: board3, modules: [{ ...tried, zone: 'old' }, { ...work, from: { key: 'story', text: 'Get up and work' } }] })).ok, true, '没有想法记录也能连');
  let now = (await modules()).get('__thread').data.content;
  assert.deepEqual([now.ideas, now.links, now.graph.total], [[], [{ from: 'story', to: 'work' }], 0]);
  assert.equal((await draw({ remove: ['story'], thread: [root, { key: 'hot', name: '加热点依据', after: 'q', state: 'dropped', why: '太散', covers: ['story'] }] })).ok, true);
  let all = await modules();
  now = all.get('__thread').data.content;
  assert.deepEqual([all.get('story').data.kind, all.get('story').data.zone, all.get('story').data.content], ['old', 'old', { title: tried.title, was: 'table' }]);
  assert.deepEqual([now.links.length, now.links[0].y > 0, now.splits[0].idea], [1, true, 'hot']);
  assert.equal((await history('versions', 'story')).versions.at(-1).title, tried.title, '灰卡不算一版');
  assert.equal((await draw({ modules: [{ ...work, title: '1 Kim：起来干活，不是你们，是它们' }] })).ok, true);
  assert.equal((await modules()).get('story').data.kind, 'old', '还有拆出去的就留着');
  assert.equal((await draw({ remove: [{ key: 'work', same: true }] })).ok, true);
  all = await modules();
  assert.equal(all.has('story'), false);
  assert.deepEqual([all.get('__thread').data.content.graph.loose, all.get('__thread').data.content.links], [1, undefined]);
  assert.deepEqual((await history('idea', 'hot')).refs.map(ref => ref.content.title), [tried.title], '旧内容还在');
});

test('没写来处：想法接着哪条，就从那条的模块连；放弃的归到替它的模块；归不了的只计数', async t => {
  const { draw, modules } = setup(t);
  assert.equal((await draw({ sheet: board3, modules: [story, work], thread: [root, { key: 'a', name: '老故事', after: 'q', covers: ['story'] }, { key: 'b', name: '起来干活', after: 'a', covers: ['work'] }] })).ok, true);
  let now = (await modules()).get('__thread').data.content;
  assert.deepEqual([now.links, now.marks.find(mark => mark.key === 'work').from], [[{ from: 'story', to: 'work' }], { key: 'story', title: story.title }]);
  const adrift = await draw({ thread: [{ key: 'q2', name: '叫什么名字' }, { key: 'n1', name: '青禾', after: 'q2', state: 'dropped', why: '有人注册了' }] });
  assert.match(adrift.warnings.join(), /「青禾」没有地方贴.*covers/);
  now = (await modules()).get('__thread').data.content;
  assert.equal(now.graph.loose, 1);
  assert.equal((await draw({ thread: [{ key: 'n1', covers: ['story'] }] })).ok, true);
  now = (await modules()).get('__thread').data.content;
  assert.deepEqual([now.graph.loose, now.marks.find(mark => mark.key === 'story').tail[0].name], [0, '青禾']);
  assert.equal((await draw({ remove: ['work'], modules: [{ ...table('sit', '第一步，坐下', [['开头', '全场惊呼']]), zone: 'new' }], thread: [{ key: 'b', state: 'dropped', why: '太凶' }, { key: 'c', name: '第一步坐下', after: 'b', covers: ['sit'] }] })).ok, true);
  now = (await modules()).get('__thread').data.content;
  assert.deepEqual([now.marks.map(mark => [mark.key, mark.tail?.[0].name]).sort(), now.links], [[['sit', '起来干活'], ['story', '青禾']], undefined], '删掉的贴到替它的那块');
});

test('0.22 的老板：想法一条不丢，写一次就换成新画法', async t => {
  const { draw, modules, host, call } = setup(t);
  await draw({ modules: [cheap], thread: [root, { key: 'a', name: '学生价', after: 'q', covers: ['pitch'] }, { key: 'b', name: '送杯子', after: 'q', state: 'dropped', why: '一个亏两块' }] });
  const doc = (await modules()).get('__thread');
  const legacy = { ...doc.data, h: 700, content: { title: '思路线', ideas: doc.data.content.ideas, wide: doc.data.content.wide, fit: { px: 48 }, graph: { w: 1762, h: 520, now: 1400, nodes: [], lines: [] } } };
  host.plant(doc.doc_id, legacy);
  assert.equal((await modules()).get('__thread').data.h, 700);
  assert.equal((await call('board_open')).ok, true);
  assert.equal((await draw({ modules: [{ ...cheap, title: '便宜就是第一眼的理由' }] })).ok, true);
  const now = (await modules()).get('__thread').data;
  assert.deepEqual([now.content.graph.v, now.h, now.content.ideas.map(item => item.key)], [2, 56, ['q', 'a', 'b']]);
});

test('换掉大半旧内容、删模块要说明；改几个字、改数字、加一条不拦', async t => {
  const { call, draw, modules } = setup(t);
  assert.equal((await draw({ modules: [cheap] })).ok, true);
  const seq = (await call('board_open')).seq;
  for (const [args, field] of [[{ modules: [night] }, 'modules[0].same'], [{ remove: ['pitch'] }, 'remove'], [{ modules: [night], thread: [root] }, 'modules[0].same'], [{ modules: [night], dryRun: true }, 'modules[0].same']]) {
    const refused = await draw(args);
    assert.deepEqual([refused.errorCode, refused.field, refused.keys], ['IDEA_CHANGE_UNDECLARED', field, ['pitch']]);
    assert.match(refused.text, /没有写入.*thread.*same: true/s);
  }
  assert.equal((await call('board_open')).seq, seq, '拒绝了却写了');
  const small = table('pitch', '便宜是第一眼看到的理由', [['价格', '八块九，比旁边便宜四块'], ['场景', '下课十分钟买到'], ['口味', '三种']]);
  assert.equal((await draw({ modules: [small] })).ok, true);
  const vague = await draw({ modules: [{ ...night, same: true }] });
  assert.equal(vague.ok, true);
  assert.match(vague.warnings.join(), /「pitch」写了 same: true，可旧内容几乎全换了/);
  assert.match(vague.text, /换想法时先用 thread 记下/);
  assert.equal((await draw({ remove: [{ key: 'pitch', same: true }] })).ok, true);
  assert.equal((await modules()).has('pitch'), false);
});

test('换想法：旧内容留在那条想法上，点开看得到；换回来、再换、收起问题都行', async t => {
  const { draw, history, modules, ideas, call } = setup(t);
  assert.equal((await draw({ modules: [cheap], thread: [root, { key: 'cheap', name: '学生价', after: 'q', covers: ['pitch'] }] })).ok, true);
  assert.deepEqual((await history('idea', 'cheap')).live, ['pitch']);
  // 只说新的，不说旧的：旧的那条也留住当时的样子
  const first = await draw({ modules: [night], thread: [{ key: 'night', name: '晚自习不犯困', after: 'q', covers: ['pitch'] }] });
  assert.deepEqual([first.ok, first.thread.on.map(item => item.key)], [true, ['cheap', 'night']]);
  let all = await ideas();
  assert.deepEqual([all.cheap.covers, all.cheap.refs.length, all.night.covers], [undefined, 1, ['pitch']]);
  assert.equal((await draw({ thread: [{ key: 'cheap', state: 'dropped' }] })).field, 'thread[0].why');
  assert.equal((await draw({ thread: [{ key: 'cheap', state: 'dropped', why: '隔壁降到八块' }] })).ok, true);
  const old = await history('idea', 'cheap');
  assert.deepEqual([old.idea.why, old.path, old.live, old.refs.map(ref => ref.content.title)], ['隔壁降到八块', ['主打什么'], [], ['便宜是第一眼的理由']]);
  // 放弃时直接带着模块
  assert.equal((await draw({ remove: ['pitch'], thread: [{ key: 'night', state: 'dropped', why: '学校不让晚上卖', covers: ['pitch'] }] })).ok, true);
  assert.deepEqual((await history('idea', 'night')).refs.map(ref => ref.content.title), ['晚上八点没人卖这个']);
  // 捡回来
  assert.equal((await draw({ modules: [cheap], thread: [{ key: 'cheap', state: 'on', covers: ['pitch'] }] })).ok, true);
  all = await ideas();
  assert.deepEqual([all.cheap.state, all.cheap.why, all.cheap.endAt], ['on', undefined, undefined]);
  assert.equal((await draw({ thread: [{ key: 'q', state: 'dropped', why: '不问了' }] })).field, 'thread[0].state');
  assert.equal((await draw({ thread: [{ key: 'q', state: 'done' }] })).ok, true);
  const paper = (await modules()).get('__thread').data.content;
  // 定下来以后，放弃的和原因还贴在选定的那块下面
  assert.deepEqual(paper.marks.map(mark => [mark.key, mark.tail.map(part => [part.idea, part.why])]), [['pitch', [['night', '学校不让晚上卖']]]]);
  assert.match((await call('board_read', { op: 'outline' })).sections.concat({ blocks: [] }).flatMap(item => item.blocks).concat((await call('board_read', { op: 'outline' })).loose).map(item => item.summary).join('\n'), /\[思路线\]/);
});

test('思路线永远在最下面；写错了说得清；改不了别人的地方', async t => {
  const { draw, modules, call } = setup(t);
  const flow = { key: 'way', kind: 'flow', wide: true, title: '三步走完', mermaid: 'flowchart LR\nA[选址] --> B[试卖]\nB --> C[铺开]' };
  assert.equal((await draw({ modules: [cheap], thread: [root, { key: 'a', name: '学生价', after: 'q' }] })).ok, true);
  assert.equal((await draw({ modules: [flow] })).ok, true);
  const all = await modules();
  assert.ok(all.get('__thread').data.y > all.get('way').data.y + all.get('way').data.h);
  for (const [thread, field] of [[[{ key: 'x' }], 'thread[0].name'], [[{ key: 'x', name: '新的', after: 'nope' }], 'thread[0].after'], [[{ key: 'a', after: 'x' }], 'thread[0].after'], [[{ key: 'x', name: '一二三四五六七八九十一二三四五六七' }], 'thread[0].name'],
    [[{ key: 'x', name: '新的', after: 'q', covers: ['nope'] }], 'thread[0].covers'], [[{ key: 'x', name: '新的', after: 'q', state: 'done' }], 'thread[0].state'], [[{ key: 'x', name: '新的', tone: 'red' }], 'thread[0].tone'],
    [Array.from({ length: 9 }, (_, i) => ({ key: `n${i}`, name: `想法${i}`, after: 'q' })), 'thread'], [Array.from({ length: 4 }, (_, i) => ({ key: `r${i}`, name: `问题${i}` })), 'thread']]) {
    const refused = await draw({ thread });
    assert.deepEqual([refused.ok, refused.field, typeof refused.expected], [false, field, 'string'], JSON.stringify(thread));
  }
  assert.match((await draw({ remove: ['__thread'] })).expected, /done/);
  assert.equal((await draw({ modules: [{ key: 'x', kind: 'thread', title: '自己画' }] })).field, 'modules[0].kind');
  const mine = all.get('__thread');
  assert.equal((await call('board_write', { writes: [{ op: 'delete', collection: 'elements', doc_id: mine.doc_id, if_version: mine.version }] })).ok, false);
  // 用户删掉的，下次记想法时接着原来的
  assert.equal((await call('board_page_commit', { expectedSession: 'task-a', writes: [{ op: 'delete', collection: 'elements', doc_id: mine.doc_id, if_version: mine.version }] })).ok, true);
  assert.equal((await draw({ thread: [{ key: 'b', name: '不犯困', after: 'q' }] })).ok, true);
  assert.deepEqual((await modules()).get('__thread').data.content.ideas.map(idea => idea.key), ['q', 'a', 'b']);
});

test('翻旧版：只挪位置不算一版；老板没有思路线照常翻', async t => {
  const { draw, history } = setup(t);
  await draw({ sheet: { zones: [{ key: 'one', title: '一' }, { key: 'two', title: '二' }] }, modules: [{ ...cheap, zone: 'one' }] });
  await draw({ modules: [{ key: 'pitch', zone: 'two' }] });
  await draw({ modules: [{ ...night, same: true }] });
  const { versions } = await history('versions', 'pitch');
  assert.deepEqual(versions.map(item => [item.title, item.actor]), [['便宜是第一眼的理由', 'agent'], ['晚上八点没人卖这个', 'agent']]);
  assert.equal((await history('version', 'pitch', versions[0].seq)).data.content.rows[0][1], '九块九，比旁边便宜三块');
  assert.equal((await history('version', 'other', versions[0].seq)).errorCode, 'NOT_FOUND');
  assert.equal((await history('idea', 'nope')).errorCode, 'NOT_FOUND');
});

test('压缩过上下文：写之前先还提要，再写就放行；读的时候附上；重启也记得；没用过白板的不管', async t => {
  const { host, state, call, draw } = setup(t, { taskBoards: true });
  assert.equal(await state.backend.noteCompaction('task-a'), false, '没用过白板');
  assert.equal((await draw({ modules: [cheap], thread: [root, { key: 'a', name: '学生价', after: 'q', covers: ['pitch'] }, { key: 'b', name: '送杯子', after: 'q', state: 'dropped', why: '一个亏两块' }] })).ok, true);
  assert.equal(await state.backend.noteCompaction('task-a'), true);
  state.backend = createBoardBackend(host, { taskBoards: true });
  assert.equal((await call('board_open', { expectedSession: 'task-a', board: 'chat' })).recall, undefined, '页面不拿走提要');
  assert.equal((await call('board_open', {}, 'task-b')).recall, undefined, '别的任务不受影响');
  const refused = await draw({ modules: [{ ...cheap, title: '便宜就是第一眼的理由' }] });
  assert.equal(refused.errorCode, 'CONTEXT_COMPACTED');
  for (const part of ['没有写', '现在走：学生价', '送杯子（一个亏两块）', 'ghost_manual', 'same: true']) assert.ok(refused.text.includes(part), part);
  assert.equal((await draw({ modules: [{ ...cheap, title: '便宜就是第一眼的理由' }] })).ok, true);
  await state.backend.noteCompaction('task-a');
  const read = await call('board_read', { op: 'outline' });
  assert.deepEqual([read.ok, read.recall.thread.dropped[0].why], [true, '一个亏两块']);
  assert.match(read.text, /^这个任务压缩过上下文/);
  assert.equal((await call('board_read', { op: 'outline' })).recall, undefined);
  assert.equal((await draw({ modules: [cheap] })).ok, true);
});

test('手册里思路线的例子能原样写上板；md 快照里有思路线', async t => {
  const { draw, host } = setup(t);
  const page = readFileSync(join(__dirname, '../manual/board/references/modules.md'), 'utf8');
  const args = JSON.parse(page.match(/board_draw (\{ "thread": [\s\S]*?\] \})\n```/)[1]);
  const pitch = { key: 'pitch', kind: 'table', title: 'Cheapest cup on the street', cols: ['What', 'How'], rows: [['Price', 'Three less than next door']] };
  assert.equal((await draw({ modules: [pitch] })).ok, true);
  assert.equal((await draw(args)).ok, true);
  assert.match(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), /(放弃：|Dropped: )Lowest price in town.*A rival cut theirs to 8/);
  const split = JSON.parse(page.match(/board_draw (\{ "thread": \[ \{ "key": "night"[\s\S]*?\] \})\n```/)[1]);
  const done = await draw(split);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(done.splits, [{ to: 'guard', from: 'pitch', text: 'Evening break', idea: 'night' }]);
  assert.match(readFileSync(join(host.workdir, 'docs/board.md'), 'utf8'), /The guard keeps one cup warm.*Nobody sells this after eight/);
});

test('一次换掉二十块，旧内容一块不少', async t => {
  const { draw, history } = setup(t);
  const many = Array.from({ length: 20 }, (_, i) => table(`m${i}`, `第 ${i} 块讲的是价格`, [['价格', '九块九，比旁边便宜三块']]));
  assert.equal((await draw({ modules: many })).ok, true);
  assert.equal((await draw({ remove: many.map(item => item.key), thread: [root, { key: 'all', name: '全讲价格', after: 'q', state: 'dropped', why: '没人在意价格', covers: many.map(item => item.key) }] })).ok, true);
  assert.equal((await history('idea', 'all')).refs.length, 20);
});
