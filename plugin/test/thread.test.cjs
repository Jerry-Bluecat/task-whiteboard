'use strict';

// 0.22.0 思路线、旧版、压缩后提醒（docs/41-thread-line.md）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MODULES_FOR_TEST: M } = require('../main.js');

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
