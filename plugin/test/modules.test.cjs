'use strict';

// 0.14.0 模块（docs/38-modules-interface.md）：agent 只给内容，尺寸、位置、颜色由插件定
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createBoardBackend, RESULT_TEXT_FOR_TEST: resultText, MODULES_FOR_TEST: M } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const hero = { key: 'top', kind: 'hero', title: '三处问题修好，只差装机', stats: [{ value: '864', label: '元素', mark: 'focus' }] };
const decide = { key: 'ask', kind: 'decide', title: '装不装', options: [{ name: '装', recommend: true }, { name: '再等等', text: '下周再说' }] };
const line = (key, title = '四次另起一套', n = 3) => ({ key, kind: 'timeline', title, items: Array.from({ length: n }, (_, i) => ({ at: `12-0${i + 1}`, text: `第 ${i + 1} 次` })) });
const table = { key: 'cmp', kind: 'table', title: '两种都能用，先选甲', cols: ['方案', '几天', '风险'], rows: [['甲', 2, '低'], ['乙', 5, null]], focus: '甲' };
const flow = { key: 'path', kind: 'flow', title: '不过就回到修改', mermaid: 'flowchart TD\nA[改] --> B{审}\nB -->|过| C[装]\nB -->|不过| A' };

function setup(t) {
  const host = createFakeHost();
  t.after(() => host.close());
  const backend = createBoardBackend(host);
  let n = 0;
  const call = async (tool, args = {}, session = 'sess-a') => {
    const callId = `mod-${++n}`;
    host.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false } } });
  };
  // 这里只测排版：换内容、删模块都算「同一个想法」，要不要说明另在 thread.test.cjs 测
  const same = item => item?.kind ? { same: true, ...item } : item;
  const draw = (modules, { zones, remove, ...more } = {}) => call('board_draw', { ...(zones ? { sheet: { zones: Object.keys(zones).map(key => ({ key, title: `分区 ${key}` })) } } : {}),
    ...(remove ? { remove: remove.map(key => typeof key === 'string' ? { key, same: true } : key) } : {}),
    ...(modules ? { modules: (zones ? modules.map(item => ({ ...item, ...Object.fromEntries(Object.entries(zones).filter(([, keys]) => keys.includes(item.key)).map(([zone]) => ['zone', zone])) })) : modules).map(same) } : {}), ...more });
  const user = writes => call('board_page_commit', { writes, expectedSession: 'sess-a' });
  const docs = async () => (await call('board_read', { op: 'list', peek: true })).docs.filter(doc => doc.collection === undefined || doc.collection === 'elements');
  const modules = async () => new Map((await docs()).filter(doc => doc.data.type === 'module').map(doc => [doc.data.key, doc]));
  return { host, backend, call, draw, user, docs, modules };
}
// 分好区的画法：split({ 分区: [模块 key] })，给 draw 当第二个参数；draw 会把 zone 填进模块
const split = (zones, more = {}) => ({ zones, ...more });
// 每次画完都要成立：都在纸里、都在自己的分区里、互不重叠、区内顺序就是给的顺序，再排一遍一点不动
async function sound(docs, keys) {
  const all = (await docs()).filter(doc => doc.data.type === 'module');
  const paper = all.find(doc => doc.data.kind === 'sheet').data;
  const list = all.filter(doc => doc.data.kind !== 'sheet' && doc.data.zone !== null).map(doc => doc.data);
  const [top, body] = paper.grid;
  const titled = paper.content.zones.some(zone => zone.title);
  for (const [n, a] of list.entries()) {
    assert.ok(a.x >= paper.x + M.SHEET.pad && a.x + a.w <= paper.x + paper.w - M.SHEET.pad && a.y >= paper.y + M.SHEET.pad && a.y + a.h <= paper.y + paper.h - M.SHEET.pad, `${a.key} 出了纸`);
    for (const b of list.slice(n + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.key} 和 ${b.key} 重叠`);
    if (!a.zone || a.content.wide) continue;
    const index = paper.content.zones.findIndex(zone => zone.key === a.zone);
    assert.ok(index >= 0, `${a.key} 的分区不在`);
    assert.equal(a.x, paper.x + M.SHEET.pad + index * (titled ? 872 + 90 : 840) + (titled ? 36 : 0), `${a.key} 对齐分区`);
    assert.ok(a.y >= paper.y + top + (titled ? 104 : 0) && a.y + a.h <= paper.y + top + body, `${a.key} 在分区框里`);
  }
  const place = zone => zone.map(key => list.find(item => item.key === key).y);
  for (const zone of paper.content.zones) {
    const ys = place((keys ?? []).filter(key => list.find(item => item.key === key)?.zone === zone.key));
    assert.deepEqual(ys, ys.slice().sort((a, b) => a - b), '区内顺序');
  }
  return { all: new Map(all.map(doc => [doc.data.key, doc])), paper, list };
}

test('第一次画：结论在最上、要你定紧跟，其余按给的顺序；一次写完带认领框', async t => {
  const { draw, docs, call } = setup(t);
  const saved = await draw([line('a'), decide, table, hero, flow]);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(saved.order, ['top', 'ask', 'a', 'cmp', 'path']);
  const { paper, all } = await sound(docs, saved.order);
  assert.ok(paper.w > paper.h, '横着的');
  assert.equal(all.get('top').data.w, all.get('top').data.content.wide);
  assert.equal(all.get('a').data.w, 800);
  assert.equal(saved.warnings, undefined);
  assert.match(resultText('board_draw', saved), /top、ask、a、cmp、path/);
  const claims = (await call('board_read', { op: 'list', collection: 'board', peek: true })).docs.filter(doc => doc.doc_id.startsWith('claim-'));
  assert.deepEqual(claims.map(doc => doc.data), [{}], '认领框写完就收');
});

test('改一块只动那一块，后面的自动补位；内容一样就不写', async t => {
  const { draw, modules, docs, call } = setup(t);
  await draw([hero, line('a'), table, line('b')], split({ one: ['a', 'cmp'], two: ['b'] }));
  const before = await modules();
  const same = await draw([line('a')]);
  assert.equal(same.unchanged, true);
  assert.equal(same.seq, (await call('board_open')).seq);
  const saved = await draw([line('a', '改成六次了', 6)]);
  assert.equal(saved.moved, 1, '同一区里下面那块让开，别的区不动');
  const { all: after } = await sound(docs, ['a', 'cmp', 'b']);
  assert.deepEqual(after.get('cmp').data.content, before.get('cmp').data.content);
  assert.equal(after.get('top').version, before.get('top').version, '结论没被碰过');
  assert.equal(after.get('a').doc_id, before.get('a').doc_id, '编号不变，评论还在');
});

test('插在谁后面、换顺序、删掉补位', async t => {
  const { draw, docs } = setup(t);
  await draw([hero, line('a'), line('b')]);
  assert.deepEqual((await draw([{ ...table, after: 'a' }])).order, ['top', 'a', 'cmp', 'b']);
  assert.deepEqual((await draw([{ ...line('b'), after: 'top' }])).order, ['top', 'b', 'a', 'cmp']);
  await sound(docs, ['top', 'b', 'a', 'cmp']);
  const removed = await draw(undefined, { remove: ['a'] });
  assert.deepEqual([removed.order, removed.removed], [['top', 'b', 'cmp'], ['a']]);
  await sound(docs, ['top', 'b', 'cmp']);
  assert.deepEqual((await draw([line('n1'), { ...line('n2'), after: 'n1' }], { remove: ['cmp'] })).order, ['top', 'b', 'n1', 'n2']);
});

test('用户拖动过的不改回：换顺序、换分区照新的，拖到图外的留在原地', async t => {
  const { draw, user, docs, modules } = setup(t);
  await draw([hero, line('a'), line('b'), line('c')], split({ one: ['a', 'b'], two: ['c'] }));
  let all = await modules();
  const move = (key, data) => ({ op: 'update', collection: 'elements', doc_id: all.get(key).doc_id, if_version: all.get(key).version, data });
  assert.equal((await user([move('c', { zone: 'one', y: all.get('a').data.y - 5 }), move('b', { x: 9000, y: 40, zone: null })])).ok, true);
  const saved = await draw([{ ...table, zone: 'two' }]);
  assert.deepEqual(saved.sheet.zones.map(zone => zone.modules), [['c', 'a'], ['cmp']]);
  assert.deepEqual(saved.order, ['top', 'c', 'a', 'cmp']);
  ({ all } = await sound(docs, saved.order));
  assert.deepEqual([all.get('b').data.x, all.get('b').data.y], [9000, 40]);
  assert.equal((await draw([line('b', '内容照样能改', 5)])).ok, true);
  assert.deepEqual([(await modules()).get('b').data.x, (await modules()).get('b').data.content.items.length], [9000, 5]);
  const out = await draw([{ ...line('d'), after: 'b' }]);
  assert.equal(out.field, 'modules[0].after');
  assert.match(out.expected, /拖到图外/);
  // agent 说明放哪个分区，就收回图里
  assert.equal((await draw([{ key: 'b', zone: 'two' }])).ok, true);
  assert.deepEqual((await sound(docs)).all.get('b').data.zone, 'two');
});

test('锁定的不动、不删，别的绕开它', async t => {
  const { call, draw, user, modules } = setup(t);
  await draw([hero, line('a'), line('b')], split({ one: ['a', 'b'] }));
  let all = await modules();
  const { doc_id, version, data } = all.get('a');
  await user([{ op: 'update', collection: 'elements', doc_id, if_version: version, data: { locked: true } }]);
  const saved = await draw([{ ...line('n', '加一块', 8), zone: 'one', after: 'top' }]);
  assert.equal(saved.ok, true);
  all = await modules();
  assert.equal(all.get('a').data.y, data.y);
  const boxes = [...all.values()].map(doc => doc.data).filter(item => item.zone).sort((p, q) => p.y - q.y);
  for (let i = 1; i < boxes.length; i++) assert.ok(boxes[i].y >= boxes[i - 1].y + boxes[i - 1].h, '不重叠');
  const before = all.get('a');
  const tries = [() => draw(undefined, { remove: ['a'] }), () => draw([line('a', '偷改')]), () => draw([{ ...line('a'), after: 'b' }]),
    ...[['update', { y: 5000 }], ['update', { locked: false }], ['delete']].map(([op, body]) => () => call('board_write', { writes: [
      { op, collection: 'elements', doc_id, if_version: before.version, ...(body ? { data: body } : {}) }] }))];
  for (const attempt of tries) {
    const result = await attempt();
    assert.deepEqual([result.errorCode, result.lockedIds], ['ELEMENT_LOCKED', [doc_id]], JSON.stringify(result));
    assert.match(result.expected, /用户锁定/);
  }
  assert.deepEqual((await modules()).get('a'), before, '锁定的原样没动');
  assert.equal((await draw([line('a')])).ok, true, '内容一样不算改');
});

test('板上已有别的内容：大图放在右边，不动原来的', async t => {
  const { call, draw, docs } = setup(t);
  await call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', kind: 'rect', x: 100, y: 50, w: 200, h: 80, text: '旧' } }] });
  const saved = await draw([hero, line('a')]);
  assert.equal(saved.warnings, undefined);
  const { paper } = await sound(docs);
  assert.deepEqual([paper.x, paper.y], [364, 50]);
  await call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e9', data: { type: 'shape', kind: 'rect', x: 400, y: 900, w: 200, h: 80, text: '挡路' } }] });
  assert.match((await draw([line('b', '再加一块', 12)])).warnings.join(), /压到了 e9/);
});

test('写错说清哪块哪个字段，整批不写', async t => {
  const { draw, call } = setup(t);
  const cases = [
    [[{ ...hero, key: 'e12' }], 'modules[0].key', /不能长得像元素编号/],
    [[hero, { ...line('a'), kind: 'list' }], 'modules[1].kind', /timeline（时间线）/],
    [[{ ...line('a'), items: [{ at: '1', text: '好' }, { at: '2', text: '字'.repeat(81) }] }], 'modules[0].items[1].text', /最多 80 字，现在 81 字/],
    [[{ ...line('a'), items: [{ at: '1', text: '一\n二' }] }], 'modules[0].items[0].text', /不能换行/],
    [[{ ...line('a'), color: 'red' }], 'modules[0].color', /没有这个字段/],
    [[{ ...line('a'), items: [{ at: '1', text: '好', mark: 'red' }] }], 'modules[0].items[0].mark', /focus、bad、ok/],
    [[{ key: 's', kind: 'steps', title: '走到第二步', items: [{ name: '一' }, { name: '二' }] }], 'modules[0].items', /3–6 项的数组，现在 2 项/],
    [[{ ...table, rows: [['甲', 2]] }], 'modules[0].rows[0]', /3 格，现在 2 格/],
    [[{ ...table, focus: '丙' }], 'modules[0].focus', /列名/],
    [[{ key: 'c', kind: 'chart', title: '甲最多', chart: 'bar', source: '底表', items: [{ name: '甲', value: '3' }, { name: '乙', value: 1 }] }], 'modules[0].items[0].value', /不带引号/],
    [[{ key: 'c', kind: 'chart', title: '甲最多', chart: 'bar', items: [{ name: '甲', value: 3 }, { name: '乙', value: 1 }] }], 'modules[0].source', /必填/],
    [[{ key: 'c', kind: 'chart', title: '越走越少', chart: 'funnel', source: '底表', items: [{ name: '甲', value: 3 }, { name: '乙', value: 4 }] }], 'modules[0].items[1].value', /不能比前一步多/],
    ...['share', 'funnel'].flatMap(chart => [{ name: '乙' }, { name: '乙', value: null }].map(item =>
      [[{ key: 'c', kind: 'chart', title: '甲最多', chart, source: '底表', items: [{ name: '甲', value: 3 }, item] }], 'modules[0].items[1].value', /每项都要有数，缺了就改用 bar/])),
    [[{ ...line('a'), key: '__proto__' }], 'modules[0].key', /不能是 __proto__/],
    [[{ key: 'i', kind: 'image', title: '实拍', src: 'data:image/png;base64,AA', alt: '图' }], 'modules[0].src', /board_import_image/],
    [[{ key: 'i', kind: 'image', title: '实拍', src: `asset:${'0'.repeat(64)}.png`, alt: '图' }], 'modules[0].src', /读不到/],
    [[{ ...flow, mermaid: 'flowchart TD\nsubgraph S\nA-->B\nend' }], 'modules[0].mermaid', /subgraph/],
    [[{ ...line('a'), after: 'zz' }], 'modules[0].after', /没有叫「zz」/],
    [[hero, { ...hero, key: 'top2' }], 'modules[0].kind', /只放一个「结论」/],
    [[hero, hero], 'modules[1].key', /重复/],
  ];
  for (const [modules, field, expected] of cases) {
    const result = await draw(modules);
    assert.deepEqual([result.ok, result.errorCode, result.field], [false, 'INVALID_DRAW', field], JSON.stringify(result));
    assert.match(result.expected, expected);
    assert.ok(resultText('board_draw', result).includes(result.expected));
  }
  assert.match((await draw([hero], { place: 'at' })).expected, /位置和颜色由插件定/);
  assert.match((await draw(undefined, { remove: ['x'] })).expected, /还没有模块/);
  assert.equal((await call('board_open')).elementCount, 0);
});

test('board_write 不能直接写模块内容和位置，也不能删，能锁定', async t => {
  const { call, draw, modules } = setup(t);
  await draw([hero, line('a')]);
  const { doc_id, version, data } = (await modules()).get('a');
  const write = (op, body, v = version) => call('board_write', { writes: [{ op, collection: 'elements', doc_id, if_version: v, ...(body ? { data: body } : {}) }] });
  for (const body of [{ content: { ...data.content, title: '偷改' } }, { h: 10 }]) {
    const result = await write('update', body);
    assert.equal(result.ok, false);
    assert.match(result.expected, /board_draw 的 modules/);
  }
  assert.equal((await write('set', data)).ok, false);
  // 换成别的元素也不行：会丢内容和 key
  assert.match((await write('set', { type: 'shape', kind: 'rect', x: 0, y: 0, w: 10, h: 10, text: '盖掉' })).expected, /board_draw/);
  assert.match((await write('update', { type: 'text', text: '盖掉' })).expected, /board_draw/);
  assert.match((await write('update', { x: 2000 })).expected, /用 zone、after 挪/);
  assert.equal((await write('update', { groups: ['g1'] })).ok, true);
  assert.match((await write('delete', null, version + 1)).expected, /board_draw 的 remove/);
  const paper = (await modules()).get('__sheet');
  assert.equal((await call('board_write', { writes: [{ op: 'delete', collection: 'elements', doc_id: paper.doc_id, if_version: paper.version }] })).errorCode, 'INVALID_WRITE');
});

test('用户删掉再撤回：原样放回；残缺的内容放不回', async t => {
  const { draw, user, modules } = setup(t);
  await draw([hero, table, flow]);
  const { doc_id, version, data } = (await modules()).get('path');
  await user([{ op: 'delete', collection: 'elements', doc_id, if_version: version }]);
  assert.equal((await user([{ op: 'set', collection: 'elements', doc_id, data: { ...data, content: { title: '只剩标题' } } }])).ok, false);
  assert.equal((await user([{ op: 'set', collection: 'elements', doc_id, data }])).ok, true);
  assert.deepEqual((await modules()).get('path').data, data);
  // 删掉后 agent 又画了同名的：旧的放不回，说清原因；先删新的再放回旧的可以（同一批也行）
  const old = (await modules()).get('path');
  await user([{ op: 'delete', collection: 'elements', doc_id, if_version: old.version }]);
  await draw([{ ...flow, title: '新画的一份' }]);
  const back = await user([{ op: 'set', collection: 'elements', doc_id, data }]);
  assert.deepEqual([back.errorCode, back.field], ['MODULE_KEY_TAKEN', 'writes[0].data.key']);
  const fresh = (await modules()).get('path');
  assert.equal((await user([{ op: 'delete', collection: 'elements', doc_id: fresh.doc_id, if_version: fresh.version }, { op: 'set', collection: 'elements', doc_id, data }])).ok, true);
});

test('提醒：没有结论、标题只是类别、标记太多；试排不写', async t => {
  const { call, draw } = setup(t);
  const many = { ...line('a', '时间线', 4) };
  many.items = many.items.map(item => ({ ...item, mark: 'bad' }));
  const result = await draw([many], { dryRun: true });
  assert.equal(result.dryRun, true);
  assert.match(result.warnings.join('\n'), /还没有「结论」[\s\S]*只是类别[\s\S]*三分之一/);
  assert.match(resultText('board_draw', result), /只是预览.*请改/);
  // 走到第二步、第一步却没标做完：页面会画成还没到，要提醒；都标了或只讲流程就不提醒
  const steps = marks => ({ key: 's', kind: 'steps', title: '做到第二步', items: marks.map((mark, i) => ({ name: `第${i + 1}步`, ...(mark ? { mark } : {}) })) });
  for (const [marks, warned] of [[[null, 'focus', null], true], [['ok', 'focus', null], false], [[null, null, null], false], [[null, null, 'bad'], false], [['ok', null, 'ok'], true]]) {
    assert.equal(/没标状态/.test(((await draw([hero, steps(marks)], { dryRun: true })).warnings ?? []).join()), warned, JSON.stringify(marks));
  }
  // 步骤的标记是状态，不算「标太多」
  assert.equal((await draw([hero, { key: 's', kind: 'steps', title: '做到第三步', items: ['bad', 'bad', 'focus', null].map((mark, i) => ({ name: `第${i + 1}步`, ...(mark ? { mark } : {}) })) }], { dryRun: true })).warnings, undefined);
  assert.equal((await call('board_open')).elementCount, 0);
});

test('读回：大纲带 key 和种类，md 快照写全内容', async t => {
  const { host, call, draw } = setup(t);
  await draw([hero, decide, line('a'), table, flow, { key: 'c', kind: 'chart', title: '甲最多', chart: 'bar', unit: '条', source: '底表 12-20',
    items: [{ name: '乙', value: 1200 }, { name: '甲', value: 30000, mark: 'focus' }, { name: '丙', value: null }] }]);
  const outline = await call('board_read', { op: 'outline' });
  assert.deepEqual(outline.loose.filter(block => block.kind !== 'sheet').map(block => block.key), ['top', 'ask', 'a', 'cmp', 'path', 'c']);
  assert.match(outline.loose.find(block => block.key === 'top').summary, /^\[结论\] 三处问题修好/);
  assert.match(outline.loose.find(block => block.kind === 'sheet').summary, /整张大图/);
  const md = host.workdirFiles ? host.workdirFiles.get('docs/board.md') : require('node:fs').readFileSync(require('node:path').join(host.workdir, 'docs/board.md'), 'utf8');
  for (const text of ['## 模块', '### [结论] 三处问题修好，只差装机', '- 装（推荐）', '- 12-02 第 2 次', '| 乙 | 5 | — |', 'B -->|过| C[装]', '| 甲（重点） | 30,000条 |', '| 丙 | — |', '来源：底表 12-20']) {
    assert.ok(String(md).includes(text), `快照里要有「${text}」\n${md}`);
  }
});

test('流程图：线不穿过方块，字不叠，回边箭头指回去，放不下说清楚', () => {
  const charts = [
    flow.mermaid,
    'flowchart TD\nA[发起] --> B{够不够}\nB -->|够| C[做]\nB -->|不够| D[补料]\nD --> B\nC --> E{过没过}\nE -->|过| F[交]\nE -->|没过| C\nA --> F',
    'graph LR\nA-->B-->C-->D-->E\nA-->E\nB-->E\nA-.->|备用|D',
    'flowchart TD\nA-->B\nA-->C\nA-->D\nB-->E\nC-->E\nD-->E\nE-->|再来|A',
    'flowchart TD\nA[打开链接，填姓名和场次] --> B{还有名额？}\nB -->|有| C[报名成功]\nB -->|满员| D[自动加入候补队列]\nD -->|有人取消| E[通知当前候补首位]\nE --> F{候补确认？}\nF -->|确认| C\nF -->|未确认| E',
  ];
  for (const mermaid of charts) {
    const result = M.moduleContent('flow', { title: '走法', mermaid });
    assert.equal(result.ok, true, JSON.stringify(result));
    const { w, h, nodes, edges } = result.content.graph;
    assert.ok(w <= 744);
    for (const node of nodes) assert.ok(node.x >= 0 && node.y >= 0 && node.x + node.w <= w + 1 && node.y + node.h <= h + 1);
    for (const edge of edges) {
      for (let i = 1; i < edge.points.length; i++) {
        const [[x1, y1], [x2, y2]] = [edge.points[i - 1], edge.points[i]];
        assert.ok(x1 === x2 || y1 === y2, '横平竖直');
        if (y1 === y2) assert.ok(Math.abs(x1 - x2) > 5, `线上不能有小折：${JSON.stringify(edge.points)}`);
        for (const node of nodes) {
          const inside = Math.max(x1, x2) > node.x + 1 && Math.min(x1, x2) < node.x + node.w - 1 && Math.max(y1, y2) > node.y + 1 && Math.min(y1, y2) < node.y + node.h - 1;
          const own = (i === 1 || i === edge.points.length - 1) && node.kind === 'diamond';
          assert.ok(!inside || own, `线穿过了 ${node.id}`);
        }
      }
    }
    const labels = edges.filter(edge => edge.label);
    for (const [i, a] of labels.entries()) for (const b of labels.slice(i + 1)) {
      assert.ok(Math.abs(a.ly - b.ly) >= 20 || Math.abs(a.lx - b.lx) >= 26, `「${a.label}」和「${b.label}」叠了`);
    }
  }
  const { nodes, edges } = M.moduleContent('flow', { title: '走法', mermaid: flow.mermaid }).content.graph;
  const a = nodes.find(node => node.id === 'A');
  const back = edges.find(edge => edge.label === '不过');
  assert.equal(back.points.at(-1)[1], a.y + a.h, '「不过」回到「改」的下沿');
  const wide = M.moduleContent('flow', { title: '太宽', mermaid: `flowchart TD\nA-->${['一', '二', '三', '四', '五', '六'].map((n, i) => `B${i}[${n.repeat(12)}]`).join(' & ')}` });
  assert.equal(wide.ok, false);
  assert.match(wide.expected, /拆成两块/);
});

test('表格列宽合计 744；内容再过一遍不变', () => {
  const long = '这一格写得很长很长，要折好几行才放得下，所以列宽要多分一点给它';
  const { content } = M.moduleContent('table', { title: '两种都能用', cols: ['方案', '说明', '几天'], rows: [['甲', long, 1200], ['乙', long + long, 5]] });
  assert.equal(content.widths.reduce((sum, w) => sum + w, 0), 744);
  assert.ok(content.widths[1] > content.widths[0]);
  assert.deepEqual(M.moduleContent('table', content).content, content);
});

test('外部只读能看到模块里的文字，看不到图片地址和代码位置，也改不了', async t => {
  const { host, backend, call, draw } = setup(t);
  await draw([{ ...hero, codeRef: 'src/secret.js:3' }, table, { key: 'i', kind: 'image', title: '实拍', src: 'https://example.com/private.png', alt: '一张图', width: 10, height: 10 }]);
  const ext = (op, args) => backend.externalOp({ opId: 'o1', op, client: 'codex', project: host.workdir, access: 'ro', args, deadlineAt: Date.now() + 20_000 });
  const read = await ext('read', {});
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.deepEqual(read.elements.map(item => [item.type, item.own]), Array(4).fill(['module', false]));
  const text = read.elements.map(item => item.text).join('\n');
  assert.match(text, /三处问题修好/);
  assert.match(text, /\| 乙 \| 5 \| — \|/);
  assert.match(text, /图片：一张图/);
  assert.doesNotMatch(text, /secret|private\.png|board_read_image/);
  assert.equal((await call('board_open')).ok, true);
});

const progress = { project: '白板测试', specVersion: 'v1', stage: '分批做', conclusion: '三处问题修好，只差装机', goal: '窄侧栏里一眼看懂', pending: '装不装',
  nextStep: '更新本机', owner: 'Claude', verifiedVersion: 'v1', verifiedScope: '离线', evidence: 'ev-1' };
test('进度区在大图左边：先画哪个都一样，两块不叠', async t => {
  for (const progressFirst of [true, false]) {
    const { call, draw, docs } = setup(t);
    const steps = [async () => { const { boardKey, seq } = await call('board_open'); return call('board_progress', { ...progress, boardKey, expectedSeq: seq }); }, () => draw([line('a'), line('b')])];
    for (const step of progressFirst ? steps : steps.reverse()) { const r = await step(); assert.equal(r.ok, true, JSON.stringify(r)); }
    const zone = (await docs()).find(doc => doc.data.type === 'container').data;
    const { paper } = await sound(docs);
    assert.deepEqual([zone.w, paper.x - zone.x - zone.w, paper.y], [800, 64, zone.y - 36]);
    for (const { data } of (await docs()).filter(doc => doc.data.type !== 'container' && doc.data.type !== 'module')) {
      assert.ok(data.x >= zone.x && data.x + (data.w ?? data.wrap) <= zone.x + 800, '进度区里的块不出框');
    }
  }
});

test('撤回删除：板上已有同名新块时整批拒绝，不会冒出两份；删掉新的就能撤回', async t => {
  const { call, draw, modules, docs } = setup(t);
  // 旁边一区更高，删掉 a 不改变整张图的大小，撤回只涉及 a 自己
  await draw([hero, line('a', '旧的一份'), line('b', '高的一块', 9)], split({ one: ['a'], two: ['b'] }));
  const deleted = await draw(undefined, { remove: ['a'] });
  await draw([{ ...line('a', '新的一份'), zone: 'one' }]);
  const range = { fromSeq: deleted.batch, toSeq: deleted.seq };
  const refused = await call('board_revert', range);
  assert.equal(refused.errorCode, 'MODULE_KEY_TAKEN');
  assert.match(refused.expected, /「a」/);
  assert.equal((await modules()).get('a').data.content.title, '新的一份');
  await draw(undefined, { remove: ['a'] });
  assert.equal((await call('board_revert', range)).ok, true);
  assert.deepEqual((await docs()).filter(doc => doc.data.key === 'a').map(doc => doc.data.content.title), ['旧的一份']);
});

test('页面一次操作整批成败：40 个模块加几十张贴纸也是一批，有人先改过就一条都不写', async t => {
  const { draw, user, docs } = setup(t);
  for (const part of [0, 20]) assert.equal((await draw(Array.from({ length: 20 }, (_, i) => line(`m${part + i}`, `第 ${part + i} 块`)))).ok, true);
  const all = (await docs()).filter(doc => doc.data.kind !== 'sheet').sort((a, b) => a.data.y - b.data.y);
  assert.equal((await user(all.slice(1).map((doc, i) => ({ op: 'set', collection: 'elements', doc_id: `e${100 + i}`,
    data: { type: 'sticker', glyph: '👍', x: 0, y: doc.data.y, w: 48, h: 48, on: doc.doc_id, onAt: [0, doc.data.y] } })))).ok, true);
  const live = await docs();
  const shift = all[0].data.h + 20;
  const writes = [{ op: 'delete', collection: 'elements', doc_id: all[0].doc_id, if_version: all[0].version },
    ...live.filter(doc => doc.doc_id !== all[0].doc_id && doc.data.kind !== 'sheet').map(doc => ({ op: 'update', collection: 'elements', doc_id: doc.doc_id, if_version: doc.version,
      data: { y: doc.data.y - shift, ...(doc.data.type === 'sticker' ? { onAt: [0, doc.data.y - shift] } : {}) } }))];
  assert.ok(writes.length > 50);
  const stale = structuredClone(writes);
  stale.at(-1).if_version += 1;
  assert.equal((await user(stale)).errorCode, 'VERSION_CONFLICT');
  assert.deepEqual(await docs(), live, '一条都没写');
  assert.equal((await user(writes)).ok, true);
  assert.equal((await docs()).length, live.length - 1);
});

test('外部读模块给全文；自由文字块超长才截断，并说明', async t => {
  const { host, backend, call, draw } = setup(t);
  await draw([{ key: 'long', kind: 'table', title: '全文都在', cols: ['甲', '乙', '丙', '丁', '戊', '己'], rows: Array.from({ length: 20 }, (_, i) => Array.from({ length: 6 }, (_, j) => `${i}-${j}` + '满'.repeat(74))) },
    { key: 'top', kind: 'hero', title: '日期也在', kicker: '复盘', date: '12-22' }]);
  await call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e60', data: { type: 'text', x: 3000, y: 0, text: '长'.repeat(2500) } }] });
  const seen = new Map();
  for (let after = 0; after !== null;) {
    const page = await backend.externalOp({ opId: 'o1', op: 'read', client: 'codex', project: host.workdir, access: 'ro', args: { after }, deadlineAt: Date.now() + 20_000 });
    assert.equal(page.ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 60 * 1024, '一页装得进连接上限');
    for (const item of page.elements) seen.set(item.id, item);
    after = page.nextAfter;
  }
  const long = [...seen.values()].find(item => item.text.includes('全文都在'));
  assert.ok(long.text.includes('19-5') && long.truncated === undefined);
  assert.ok([...seen.values()].some(item => item.text.includes('复盘 · 12-22')));
  assert.deepEqual([[...seen.get('e60').text].length, seen.get('e60').truncated], [2000, true]);
});

// ---- 0.15.0 横版大图（docs/39-sheet.md）
const text = (key, n = 3) => line(key, `「${key}」说清一件事`, n);

test('分区：按给的顺序从左到右，等高，有箭头；远近都按同一份排法', async t => {
  const { draw, docs, call } = setup(t);
  const saved = await call('board_draw', { sheet: { arrows: true, zones: [{ key: 'a', title: '发生了什么' }, { key: 'b', title: '为什么' }, { key: 'c', title: '往后怎么做', tone: 'focus' }] },
    modules: [hero, { ...text('a1', 8), zone: 'a' }, { ...text('b1'), zone: 'b' }, { ...text('b2'), zone: 'b' }, { ...table, zone: 'c' }] });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const { paper, all } = await sound(docs, saved.order);
  assert.deepEqual(paper.content, { zones: [{ key: 'a', title: '发生了什么' }, { key: 'b', title: '为什么' }, { key: 'c', title: '往后怎么做', tone: 'focus' }], arrows: true, inner: 2796 });
  assert.ok(paper.w / paper.h > 1.3, `${paper.w}×${paper.h}`);
  const again = structuredClone([...all.values()].filter(doc => doc.data.kind !== 'sheet').map(doc => ({ ...doc.data, wide: Boolean(doc.data.content.wide) && doc.data.kind !== 'hero' })));
  const before = structuredClone(again);
  assert.deepEqual(M.layoutSheet(paper.content, paper.x, paper.y, again.sort((p, q) => p.y - q.y)), { w: paper.w, h: paper.h, grid: paper.grid });
  assert.deepEqual(again.map(item => [item.key, item.x, item.y]).sort(), before.map(item => [item.key, item.x, item.y]).sort(), '页面照同一份再排，一点不动');
  assert.equal((await draw([hero])).unchanged, true);
});

test('没分区：自动切列，保持横的；多了就提醒分区；加一块还是横的', async t => {
  const { draw, docs } = setup(t);
  for (let n = 1; n <= 12; n++) {
    const saved = await draw([...(n === 1 ? [hero] : []), text(`m${n}`, 2 + n % 5)]);
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const { paper } = await sound(docs, saved.order);
    assert.ok(paper.w > paper.h, `${n} 块时 ${paper.w}×${paper.h}`);
    assert.equal(/还没分区/.test((saved.warnings ?? []).join()), n >= 4);
    assert.deepEqual(saved.order, ['top', ...Array.from({ length: n }, (_, i) => `m${i + 1}`)], '阅读顺序就是给的顺序');
  }
});

test('只挪不改：给 key 加 zone 或 after；后来再分区、改分区、少一个分区都说得清', async t => {
  const { draw, call, docs } = setup(t);
  await draw([hero, text('a'), text('b'), text('c')]);
  const zones = keys => ({ zones: keys.map(key => ({ key, title: `区 ${key}` })) });
  const lost = await call('board_draw', { sheet: zones(['p', 'q']) });
  assert.deepEqual([lost.errorCode, lost.field], ['INVALID_DRAW', 'sheet.zones']);
  assert.match(lost.expected, /「a、b、c」还没说放哪个分区/);
  const saved = await call('board_draw', { sheet: zones(['p', 'q']), modules: [{ key: 'a', zone: 'p' }, { key: 'b', zone: 'q' }, { key: 'c', zone: 'p' }] });
  assert.deepEqual(saved.sheet?.zones.map(zone => zone.modules), [['a', 'c'], ['b']], JSON.stringify(saved));
  const before = (await sound(docs)).all.get('a').data.content;
  assert.deepEqual((await draw([{ key: 'a', after: 'b' }])).sheet.zones.map(zone => zone.modules), [['c'], ['b', 'a']]);
  assert.deepEqual((await sound(docs)).all.get('a').data.content, before);
  for (const [modules, field] of [[[{ key: 'a' }], 'modules[0]'], [[{ key: 'zz', zone: 'p' }], 'modules[0].kind'], [[{ ...text('d'), zone: 'x' }], 'modules[0].zone'], [[text('d')], 'modules[0].zone'],
    [[{ ...hero, zone: 'p' }], 'modules[0].zone'], [[{ ...table, wide: true }], 'modules[0].wide'], [[{ ...text('d', 12), zone: 'p', wide: true }], 'modules[0].items'], [[{ key: 's', kind: 'sheet', title: '图' }], 'modules[0].kind']]) {
    const refused = await draw(modules);
    assert.deepEqual([refused.errorCode, refused.field], ['INVALID_DRAW', field], JSON.stringify(refused));
  }
  // 换掉分区：原来区里的要说去哪
  assert.equal((await call('board_draw', { sheet: zones(['q', 'r']) })).field, 'sheet.zones');
  const next = await call('board_draw', { sheet: zones(['q', 'r']), modules: [{ key: 'c', zone: 'r' }] });
  assert.deepEqual(next.sheet.zones.map(zone => zone.modules), [['b', 'a'], ['c']]);
  await sound(docs);
  assert.match((await draw(undefined, { remove: ['c'] })).warnings.join(), /「r」是空的/);
});

test('横着的一整条：流程主线笔直、要你定的标出来；换回竖排；放不下说清楚', async t => {
  const { host, draw, docs } = setup(t);
  const chain = { key: 'way', kind: 'flow', title: '一条线走完', wide: true, asks: { A: '写什么' },
    mermaid: 'flowchart TD\nA[画像卡] --> B[找人]\nB --> C{同事看}\nC -->|认可| D[发信]\nC -->|不对| A\nD --> E[现状卡]' };
  const saved = await draw([hero, text('a'), text('b'), chain]);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const { all, paper } = await sound(docs, saved.order);
  const { graph, wide } = all.get('way').data.content;
  assert.deepEqual([all.get('way').data.w, all.get('way').data.zone], [wide, undefined]);
  assert.equal(wide, paper.content.inner);
  const node = id => graph.nodes.find(item => item.id === id);
  const mids = ['A', 'B', 'C', 'D', 'E'].map(id => node(id).y + node(id).h / 2);
  assert.ok(Math.max(...mids) - Math.min(...mids) <= 1, '主线在一条水平线上');
  assert.equal(graph.edges.filter(edge => edge.points.length === 2).length, 4, '主线四段都没有拐弯');
  assert.deepEqual(['A', 'B', 'C', 'D', 'E'].map(id => node(id).x), ['A', 'B', 'C', 'D', 'E'].map(id => node(id).x).sort((p, q) => p - q));
  assert.equal(node('A').ask, '你定：写什么');
  for (const edge of graph.edges) for (const [x, y] of edge.points) assert.ok(x >= 0 && x <= graph.w + 1 && y >= -1 && y <= graph.h + 1);
  for (const n of graph.nodes) for (const { points } of graph.edges) for (let i = 1; i < points.length; i++) {
    const [[x1, y1], [x2, y2]] = [points[i - 1], points[i]];
    assert.ok(Math.max(x1, x2) <= n.x + 1 || Math.min(x1, x2) >= n.x + n.w - 1 || Math.max(y1, y2) <= n.y + 1 || Math.min(y1, y2) >= n.y + n.h - 1 || n.kind === 'diamond', `线穿过 ${n.id}`);
  }
  assert.match(String(require('node:fs').readFileSync(require('node:path').join(host.workdir, 'docs/board.md'), 'utf8')), /要你定（画像卡）：写什么/);
  // 只改内容不提 wide：还是横的；wide: false 换回竖排，进分区
  const { wide: _wide, ...plain } = chain;
  await draw([{ ...plain, title: '改了标题' }]);
  assert.ok((await sound(docs)).all.get('way').data.content.wide);
  await draw([{ ...plain, wide: false }]);
  const back = (await sound(docs)).all.get('way').data;
  assert.deepEqual([back.w, back.content.wide, typeof back.zone], [800, undefined, 'string']);
  const long = await draw([{ key: 'big', kind: 'flow', title: '太长', wide: true, mermaid: `flowchart TD\n${Array.from({ length: 13 }, (_, i) => `N${i}[第 ${i} 步要写很多很多字的节点名字放不下] --> N${i + 1}[第 ${i + 1} 步要写很多很多字的节点名字放不下]`).join('\n')}` }]);
  if (!long.ok) assert.match(long.expected, /横着排要 \d+ 宽/);
  assert.equal((await draw([{ ...chain, asks: { Z: '没这个' } }])).field, 'modules[0].asks.Z');
});

test('0.14 的一列：agent 下次画图自动变成横版大图，内容和编号不变', async t => {
  const { draw, call, user, docs, modules } = setup(t);
  await draw([hero, text('a'), text('b'), table]);
  // 还原成旧样子：没有纸、没有 zone，都宽 800 排成一列
  const old = await docs();
  let y = 0;
  assert.equal((await user(old.map(doc => {
    if (doc.data.kind === 'sheet') return { op: 'delete', collection: 'elements', doc_id: doc.doc_id, if_version: doc.version };
    const { zone: _zone, ...data } = doc.data;
    const { wide: _wide, fit: _fit, ...content } = data.content;
    const write = { op: 'set', collection: 'elements', doc_id: doc.doc_id, if_version: doc.version, data: { ...data, content, x: 300, y, w: 800 } };
    y += doc.data.h + 14;
    return write;
  }))).ok, true);
  const before = await modules();
  const saved = await draw([text('c')]);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.deepEqual(saved.order, ['top', 'a', 'b', 'cmp', 'c']);
  const { all, paper } = await sound(docs, saved.order);
  assert.deepEqual([paper.x, paper.y], [230, -70], '留在原来的地方');
  for (const [key, doc] of before) {
    assert.equal(all.get(key).doc_id, doc.doc_id);
    if (key !== 'top') assert.deepEqual(all.get(key).data.content, doc.data.content);
  }
  assert.equal((await call('board_revert', { fromSeq: saved.batch, toSeq: saved.seq })).ok, true);
  assert.equal((await docs()).filter(doc => doc.data.kind === 'sheet').length, 0, '一次撤回回到一列');
});

test('纸归插件管：agent 不能直接改大小和分区；用户锁了纸就先说明', async t => {
  const { draw, call, user, docs } = setup(t);
  await draw([hero, text('a'), text('b')]);
  const paper = (await docs()).find(doc => doc.data.kind === 'sheet');
  for (const data of [{ w: 100 }, { grid: [0, 0] }, { content: {} }]) {
    assert.equal((await call('board_write', { writes: [{ op: 'update', collection: 'elements', doc_id: paper.doc_id, if_version: paper.version, data }] })).errorCode, 'INVALID_WRITE');
  }
  const a = (await docs()).find(doc => doc.data.key === 'a');
  assert.equal((await call('board_write', { writes: [{ op: 'update', collection: 'elements', doc_id: a.doc_id, if_version: a.version, data: { zone: 'c2' } }] })).errorCode, 'INVALID_WRITE');
  assert.equal((await user([{ op: 'update', collection: 'elements', doc_id: paper.doc_id, if_version: paper.version, data: { locked: true } }])).ok, true);
  const refused = await draw([text('c', 9)]);
  assert.deepEqual([refused.errorCode, refused.lockedIds], ['ELEMENT_LOCKED', [paper.doc_id]]);
});

const patchOf = (modules, user) => async (key, data) => { const doc = (await modules()).get(key); return user([{ op: 'update', collection: 'elements', doc_id: doc.doc_id, if_version: doc.version, data }]); };

test('锁定的块和重排冲突：会错位或压住就整次不做，说清是哪块；不影响它的照做', async t => {
  const { draw, call, user, docs, modules } = setup(t);
  await draw([hero, text('a'), text('b'), text('b2')], split({ one: ['a'], two: ['b', 'b2'] }));
  await patchOf(modules, user)('a', { locked: true });
  const before = await docs();
  const swap = await call('board_draw', { sheet: { zones: [{ key: 'two', title: '乙' }, { key: 'one', title: '甲' }] } });
  assert.deepEqual([swap.errorCode, swap.field, swap.lockedIds], ['ELEMENT_LOCKED', 'sheet', [(await modules()).get('a').doc_id]]);
  assert.match(swap.expected, /「a」/);
  // 结论变高会把所有分区往下推，锁定的推不动
  const tall = await draw([{ ...hero, sub: '多一行副标题', note: '再多一行说明' }]);
  assert.equal(tall.errorCode, 'ELEMENT_LOCKED');
  // 只多一行副标题：锁定的那块还在分区框里，但已经顶进分区标题那一行，也不行
  assert.equal((await draw([{ ...hero, sub: '多一行副标题' }])).errorCode, 'ELEMENT_LOCKED');
  assert.deepEqual(await docs(), before, '一条都没写');
  assert.equal((await draw([text('b', 8)])).ok, true, '别的分区变高不碍事');
  await sound(docs);
  assert.equal((await draw([{ ...text('a2'), zone: 'one' }])).ok, true, '接在锁定的下面');
  await sound(docs);
});

test('图变大盖到用户拖到图外的块：让到旁边，不压着；锁定的不挪，只提醒', async t => {
  const { draw, user, docs, modules } = setup(t);
  await draw([hero, text('a'), text('b'), text('c')], split({ one: ['a'], two: ['b', 'c'] }));
  const patch = patchOf(modules, user);
  const paper = (await modules()).get('__sheet').data;
  await patch('b', { zone: null, x: 100, y: paper.h + 40 });
  await patch('c', { zone: null, x: 100, y: paper.h + 400, locked: true });
  const saved = await draw([text('a', 20)]);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const all = await modules();
  const now = all.get('__sheet').data;
  assert.ok(all.get('b').data.y >= now.y + now.h || all.get('b').data.x >= now.x + now.w, '让开了');
  assert.equal(all.get('b').data.zone, null, '没收回图里');
  assert.deepEqual([all.get('c').data.x, all.get('c').data.y], [100, paper.h + 400]);
  assert.match(saved.warnings.join(), new RegExp(`压到了 ${all.get('c').doc_id}`));
  await sound(docs);
});

test('纸被删掉再画：分区、标题、归属都找回来，一块不落在图外；没分区的也认得', async t => {
  const { draw, call, user, docs, modules } = setup(t);
  const drop = async () => { const paper = (await modules()).get('__sheet'); assert.equal((await user([{ op: 'delete', collection: 'elements', doc_id: paper.doc_id, if_version: paper.version }])).ok, true); return paper.data; };
  await call('board_draw', { sheet: { arrows: true, zones: [{ key: 'one', title: '甲' }, { key: 'two', title: '乙', tone: 'focus' }] },
    modules: [hero, { ...text('a'), zone: 'one' }, { ...text('b'), zone: 'one' }, { ...text('c'), zone: 'two' }, { ...text('d'), zone: 'two' }] });
  const paper = await drop();
  const asked = await draw([text('e')]);
  assert.equal(asked.field, 'modules[0].zone');
  assert.match(asked.expected, /one（甲）、two（乙）/, '说得出有哪些分区');
  const saved = await draw([{ ...text('e'), zone: 'one' }]);
  assert.deepEqual(saved.sheet.zones.map(zone => [zone.title, zone.modules]), [['甲', ['a', 'b', 'e']], ['乙', ['c', 'd']]], JSON.stringify(saved));
  const now = (await sound(docs, saved.order)).paper;
  assert.deepEqual([now.content, now.x, now.y], [paper.content, paper.x, paper.y]);
  const plain = setup(t);
  await plain.draw([hero, text('a'), text('b'), text('c')]);
  const old = (await plain.modules()).get('__sheet');
  await plain.user([{ op: 'delete', collection: 'elements', doc_id: old.doc_id, if_version: old.version }]);
  const again = await plain.draw([text('d')]);
  assert.deepEqual(again.order, ['top', 'a', 'b', 'c', 'd']);
  assert.equal((await sound(plain.docs, again.order)).list.length, 5);
});

test('页面改模块只放行拖动、锁定要用的字段；宽版流程图改内容时不按竖排误拒；重点分区最多一个', async t => {
  const { draw, call, user, modules } = setup(t);
  const wide = { key: 'f', kind: 'flow', title: '六个分支', wide: true, mermaid: `flowchart TD\nA[入口] --> ${Array.from({ length: 6 }, (_, i) => `B${i}[节点很长很长很长]`).join(' & ')}` };
  assert.equal((await draw([hero, text('a'), wide], split({ one: ['a'] }))).ok, true);
  const patch = patchOf(modules, user);
  for (const [key, data] of [['a', { w: 9999 }], ['a', { codeRef: 'src/a.js:1' }], ['a', { h: 5 }], ['a', { grid: [1, 2] }], ['a', { kind: 'table' }], ['a', { content: { title: '偷改' } }], ['__sheet', { zone: 'one' }], ['__sheet', { content: { zones: [], inner: 800 } }]]) {
    const refused = await patch(key, data);
    assert.deepEqual([refused.errorCode, refused.field], ['INVALID_WRITE', `writes[0].data.${Object.keys(data)[0]}`], JSON.stringify([key, data]));
  }
  for (const [key, data] of [['a', { x: 5000, y: 5000, zone: null }], ['a', { locked: true }], ['__sheet', { x: 3, y: 4, w: 2000, h: 2000, grid: [70, 500] }]]) assert.equal((await patch(key, data)).ok, true, JSON.stringify([key, data]));
  const { wide: _wide, ...same } = wide;
  const edited = await draw([{ ...same, title: '六个分支，改了标题' }]);
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.ok((await modules()).get('f').data.content.wide);
  assert.equal((await draw([{ ...wide, wide: false }])).field, 'modules[0].mermaid', '竖排放不下照样说清');
  assert.equal((await call('board_draw', { sheet: { zones: [{ key: 'p', title: '甲', tone: 'focus' }, { key: 'q', title: '乙', tone: 'focus' }] }, modules: [text('z')] })).field, 'sheet.zones');
});

// 固定不动的块（锁定的、拖到图外的）和自动排版最容易打架：随机操作，每一步都核对，不靠逐个反例
test('随机操作 60 串：不丢、不压、不错位；拒绝的一条都没写', async t => {
  const seeds = Number(process.env.FUZZ_SEEDS) || 60;
  const tally = { ok: 0, refused: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    let state = seed * 7919;
    const rnd = n => { state = (state * 1103515245 + 12345) & 0x7fffffff; return Math.floor(state / 0x80000000 * n); };
    const pick = list => list[rnd(list.length)];
    const { draw, call, user, docs, modules } = setup(t);
    const alive = new Set();
    const log = [];
    let zones = ['p', 'q', 'r'].slice(0, 1 + rnd(3));
    const sheetOf = keys => ({ zones: keys.map((key, i) => ({ key, title: `区 ${key}`, ...(i ? {} : { tone: 'focus' }) })), arrows: rnd(2) === 1 });
    const body = key => pick([() => text(key, 1 + rnd(12)), () => ({ ...table, key }), () => ({ ...text(key, 3 + rnd(5)), wide: true })])();
    const start = Array.from({ length: 2 + rnd(5) }, (_, i) => ({ ...text(`m${i}`, 1 + rnd(9)), zone: pick(zones) }));
    assert.equal((await call('board_draw', { sheet: sheetOf(zones), modules: [hero, ...start] })).ok, true);
    ['top', ...start.map(item => item.key)].forEach(key => alive.add(key));
    let next = start.length;
    for (let step = 0; step < 14; step++) {
      const all = await modules();
      const before = await docs();
      const paper = all.get('__sheet');
      const key = pick([...alive].filter(item => item !== 'top').concat('top'));
      const patch = patchOf(modules, user);
      let result;
      let change = () => {};
      const op = rnd(10);
      if (op === 0) { const name = `m${next++}`; change = () => alive.add(name); result = await draw([{ ...body(name), ...(rnd(4) ? { zone: pick(zones) } : {}) }]); log.push(`加 ${name}`); }
      else if (op === 1 && key !== 'top') { result = await draw([body(key)]); log.push(`改 ${key}`); }
      else if (op === 2) { result = await draw([{ ...hero, ...(rnd(2) ? { sub: '副标题' } : {}), ...(rnd(2) ? { note: '说明' } : {}) }]); log.push('改结论'); }
      else if (op === 3 && key !== 'top') { result = await draw([{ key, ...(rnd(2) ? { zone: pick(zones) } : { after: pick([...alive]) }) }]); log.push(`挪 ${key}`); }
      else if (op === 4 && alive.size > 3 && key !== 'top') { change = () => alive.delete(key); result = await draw(undefined, { remove: [key] }); log.push(`删 ${key}`); }
      else if (op === 5) {
        const to = zones.slice().reverse().concat(rnd(2) && zones.length < 4 ? [`z${step}`] : []);
        result = await call('board_draw', { sheet: sheetOf(to) }); log.push('换分区'); change = () => { zones = to; };
      } else if (op === 6) { await patch(key, { locked: !all.get(key).data.locked }); log.push(`锁/解 ${key}`); continue; }
      else if (op === 7 && paper && key !== 'top' && !all.get(key).data.content.wide && !all.get(key).data.locked) {
        // 用户拖到图外：图的下面或右边随便一处
        const below = rnd(2);
        await patch(key, { zone: null, x: below ? rnd(2000) : paper.data.x + paper.data.w + 20 + rnd(500), y: below ? paper.data.y + paper.data.h + 20 + rnd(500) : rnd(800) });
        log.push(`拖出 ${key}`); continue;
      } else if (op === 8 && paper && rnd(3) === 0) {
        await user([{ op: 'delete', collection: 'elements', doc_id: paper.doc_id, if_version: paper.version }]); log.push('删框'); continue;
      } else continue;
      const where = `seed ${seed}：${log.join(' → ')}`;
      if (!result.ok) {
        tally.refused += 1;
        assert.ok(['ELEMENT_LOCKED', 'INVALID_DRAW'].includes(result.errorCode) && result.field && result.expected, `${where} ${JSON.stringify(result)}`);
        assert.deepEqual(await docs(), before, `${where}：拒绝了却写了`);
        log.pop();
        continue;
      }
      tally.ok += 1;
      change();
      const now = await modules();
      assert.deepEqual([...now.keys()].filter(item => item !== '__sheet').sort(), [...alive].sort(), `${where}：丢了或多了`);
      const sheet = now.get('__sheet').data;
      const inside = [...now.values()].filter(doc => doc.data.kind !== 'sheet' && doc.data.zone !== null).map(doc => doc.data);
      const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      const titled = sheet.content.zones.some(zone => zone.title);
      inside.forEach((a, n) => {
        assert.ok(a.x >= sheet.x && a.y >= sheet.y && a.x + a.w <= sheet.x + sheet.w && a.y + a.h <= sheet.y + sheet.h, `${where}：${a.key} 出了纸`);
        for (const b of inside.slice(n + 1)) assert.ok(!hit(a, b), `${where}：${a.key} 压住 ${b.key}`);
        if (!a.zone || a.content.wide) return;
        assert.ok(a.y >= sheet.y + sheet.grid[0] + (titled ? 104 : 0), `${where}：${a.key} 顶进分区标题`);
        assert.ok(a.y + a.h <= sheet.y + sheet.grid[0] + sheet.grid[1], `${where}：${a.key} 伸出分区`);
      });
      for (const { data } of now.values()) if (data.zone === null && !data.locked) assert.ok(!hit(data, sheet), `${where}：图外的 ${data.key} 被盖住`);
      for (const doc of before) if (doc.data.locked && doc.data.type === 'module') assert.deepEqual([now.get(doc.data.key).data.x, now.get(doc.data.key).data.y], [doc.data.x, doc.data.y], `${where}：锁定的 ${doc.data.key} 被挪了`);
    }
  }
  assert.ok(tally.ok > seeds * 3 && tally.refused > seeds / 4, `操作够杂：${JSON.stringify(tally)}`);
});

test('排法在后台和页面逐字相同', () => {
  const block = file => require('node:fs').readFileSync(require('node:path').join(__dirname, file), 'utf8').match(/\/\* sheet-layout:start[\s\S]*?sheet-layout:end \*\//)?.[0];
  assert.ok(block('../main.js'));
  assert.equal(block('../ui/board.html'), block('../main.js'));
});
