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

const width = (text, px, bold) => M.moduleTextWidth(text ?? '', px, bold);
// 排出来的图要成立：字不压字、不出界；弯线不穿过别人的字；时间从左到右
function soundGraph(graph, name) {
  const boxes = graph.nodes.map(node => {
    const text = node.kind === 'more' ? `更早放弃的 ${node.n} 条` : node.text;
    if (!text) return { node, l: node.x - 14, r: node.x + 14, t: node.y - 14, b: node.y + 14 };
    const w = Math.max(width(text, 40, true), width(node.sub, 32));
    if (['root', 'step', 'passed', 'title'].includes(node.kind)) return { node, l: node.x - 14, r: node.x - 14 + width(text, 40, true), t: node.y - 76, b: node.y - 26 };
    if (node.kind === 'ask') return { node, l: node.x - 20, r: node.x + 28 + w, t: node.y - 56, b: node.y + (node.sub ? 56 : 14) };
    return { node, l: node.x + 38, r: node.x + 38 + w, t: node.y - 26, b: node.y + (node.sub ? 66 : 24) };
  });
  for (const [i, a] of boxes.entries()) {
    assert.ok(a.l >= -1 && a.r <= graph.w + 1 && a.t >= 0 && a.b <= graph.h + 1, `${name}：${a.node.id} 出界 ${JSON.stringify(a)}`);
    for (const b of boxes.slice(i + 1)) {
      if (a.node.id === b.node.id && !(a.node.text && b.node.text)) continue;
      assert.ok(a.r <= b.l || b.r <= a.l || a.b <= b.t || b.b <= a.t, `${name}：${a.node.id} 压到 ${b.node.id} ${JSON.stringify([a, b])}`);
    }
  }
  for (const line of graph.lines) {
    const [[x1, y1], [x2, y2]] = [line.from, line.to];
    for (const box of boxes) {
      const hit = Math.max(x1, x2) > box.l + 1 && Math.min(x1, x2) < box.r - 1 && Math.max(y1, y2) > box.t + 1 && Math.min(y1, y2) < box.b - 1;
      const own = (box.node.x === x2 && box.node.y === y2) || (box.node.x === x1 && box.node.y === y1) || !box.node.text;
      assert.ok(!hit || own, `${name}：线 ${JSON.stringify(line)} 穿过 ${box.node.id}`);
    }
  }
}
const at = 1798600000000;
const idea = (key, after, state = 'on', why, name = `想法 ${key}`) => ({ key, name, ...(after ? { after } : {}), state, ...(why ? { why } : state === 'dropped' ? { why: '当时没写为什么' } : {}), at });

test('定下来的问题留在图上：新的在上，宽窄都不压字；太多了放弃的收成一条，一条不丢', () => {
  const longest = '一二三四五六七八九十一二三四五六';
  const pack = (count, drops) => Array.from({ length: count }, (_, i) => [
    { ...idea(`q${i}`, null, 'done', null, longest), at: at + i * 1000 },
    ...Array.from({ length: drops }, (_, j) => idea(`q${i}d${j}`, `q${i}`, 'dropped', longest + '七八九十', longest)),
    idea(`q${i}on`, `q${i}`, 'on', longest + '七八九十', longest)]).flat();
  const open = [idea('o', null, 'on', null, '还在想的'), idea('o1', 'o', 'dropped', '太贵'), idea('o2', 'o', 'on', '先试这条')];
  for (const inner of [1762, 2200, 2700, 3686]) {
    for (const [count, drops] of [[1, 0], [1, 1], [1, 6], [2, 3], [5, 1], [12, 2]]) {
      for (const more of [[], open]) {
        const ideas = [...pack(count, drops), idea('q0also', 'q0', 'on', '两个都留'), ...more];
        const graph = M.threadGraph(ideas, inner);
        soundGraph(graph, `${inner} 宽，${count} 个定了的，各放弃 ${drops} 条${more.length ? '，还有在想的' : ''}`);
        const shown = new Set(graph.nodes.flatMap(node => node.ids ?? [node.id]));
        for (const item of ideas) if (item.state === 'dropped') assert.ok(shown.has(item.key), `${inner}/${count}/${drops}：${item.key} 看不到了`);
        assert.ok(shown.has(`q${count - 1}`), '最近定的要在');
      }
    }
  }
  const [first, second] = M.threadGraph(pack(2, 1), 3686).nodes.filter(node => node.kind === 'title');
  assert.deepEqual([first.id, first.y < second.y], ['q1', true]);
});

test('思路线：两个问题、三条在走的，放得下时都写出来', () => {
  const ideas = [idea('q', null, 'on', null, '新茶主打什么'), idea('a', 'q', 'dropped', '隔壁降到八块，拼不过', '四种学生价套餐'), idea('t1', 'q', 'on', null, '先问四十个学生'), idea('t2', 't1', 'on', null, '先定人群再定卖点'),
    idea('b', 't2', 'dropped', '老牌子已经讲过同样的', '五种健康说法'), idea('c', 't2', 'dropped', null, '三个办公室场景'), idea('d', 't2', 'on', '试过家庭装，已去掉', '晚自习 · 喝了不犯困'), idea('e', 'd', 'dropped', null, '另外二十个口号'),
    idea('s', 'd', 'dropped', null, '打卡纸 · 换过五种玩法'), idea('v', 't2', 'on', '一直保留', '开学礼盒 · 只在九月卖'), idea('r', 't2', 'on', '各有两种做法', '备选 · 图书馆、宿舍'),
    idea('m', null, 'on', null, '包装写哪句'), idea('m1', 'm', 'on', null, '喝一口就清醒'), idea('m2', 'm1', 'on', null, '今晚先学到这里'), idea('mx', 'm2', 'dropped', '“都怕失眠”不成立', '零咖啡因'), idea('m3', 'm2', 'ask', '推荐“不熬夜”', '包装文案 · 等你定')];
  const graph = M.threadGraph(ideas, 3686);
  soundGraph(graph, '样图');
  assert.deepEqual(new Set(graph.nodes.map(node => node.id)), new Set(ideas.map(item => item.key)));
  assert.ok(graph.h < 1100, `太高 ${graph.h}`);
  assert.equal(graph.nodes.find(node => node.id === 'm3' && node.text).kind, 'ask');
  if (process.env.THREAD_SAMPLE) require('node:fs').writeFileSync(process.env.THREAD_SAMPLE, JSON.stringify({ ideas, graph }, null, 1));
});

test('思路线：随便长都不重叠、不出界', () => {
  let seed = 7;
  const rand = n => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 400; round++) {
    const ideas = [];
    const count = 1 + rand(round % 10 ? 24 : 120);
    let ends = 0;
    for (let i = 0; i < count; i++) {
      const roots = ideas.filter(item => !item.after).length;
      const after = !i || (roots < 4 && !rand(14)) ? null : ideas[rand(ideas.length)].key;
      const state = after === null ? 'on' : ends < 7 && !rand(4) ? (rand(3) ? 'on' : 'ask') : 'dropped';
      if (state !== 'dropped') ends += 1;
      const text = n => '想法换了又换这一条讲的是客户真正在意的那件事情到底是什么'.slice(0, 1 + rand(n));
      ideas.push(idea(`k${i}`, after, state, rand(3) || state === 'dropped' ? text(20) : null, text(16)));
    }
    for (const inner of [1762, 2720, 3686]) soundGraph(M.threadGraph(ideas, inner), `第 ${round} 组 宽 ${inner}`);
  }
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
  const paper = await modules();
  // 定下来以后还在图上：问题、选定的、放弃的和原因
  assert.deepEqual([paper.get('__thread').data.content.graph.nodes.map(node => [node.id, node.kind, node.sub]), paper.get('__sheet').data.h >= paper.get('__thread').data.y + paper.get('__thread').data.h - paper.get('__sheet').data.y],
    [[['q', 'title', undefined], ['cheap', 'now', undefined], ['night', 'dropped', '学校不让晚上卖']], true]);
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
});

test('一次换掉二十块，旧内容一块不少', async t => {
  const { draw, history } = setup(t);
  const many = Array.from({ length: 20 }, (_, i) => table(`m${i}`, `第 ${i} 块讲的是价格`, [['价格', '九块九，比旁边便宜三块']]));
  assert.equal((await draw({ modules: many })).ok, true);
  assert.equal((await draw({ remove: many.map(item => item.key), thread: [root, { key: 'all', name: '全讲价格', after: 'q', state: 'dropped', why: '没人在意价格', covers: many.map(item => item.key) }] })).ok, true);
  assert.equal((await history('idea', 'all')).refs.length, 20);
});
