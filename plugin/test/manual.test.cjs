'use strict';
// N39 手册覆盖检查（docs/07-M1-spec.md 2.5）：页面「能画什么」清单 element-spec 和随包手册双向核对。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PLUGIN = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(PLUGIN, rel), 'utf8');

function loadSpec() {
  const html = read('ui/board.html');
  const m = html.match(/<script type="application\/json" id="element-spec">([\s\S]*?)<\/script>/);
  assert.ok(m, 'board.html 里没有 element-spec 清单');
  return JSON.parse(m[1]);
}

function sections(md) {
  const out = new Map();
  for (const part of md.split(/\n(?=## )/)) {
    const head = part.match(/^## (.+)/);
    if (head) out.set(head[1].trim(), part);
  }
  return out;
}

// 表格第一列里的反引号字段名（一格可写多个，如 `x` `y`）
function tableFields(section) {
  const names = new Set();
  for (const line of section.split('\n')) {
    const cells = line.split('|');
    if (cells.length < 3 || !line.trim().startsWith('|')) continue;
    for (const m of cells[1].matchAll(/`([^`]+)`/g)) names.add(m[1]);
  }
  return names;
}

const spec = loadSpec();
const manualMd = read('manual/board/references/elements.md');
const secs = sections(manualMd);
const typeSecs = new Map([...secs].filter(([h]) => /^`[a-z]+`$/.test(h)).map(([h, s]) => [h.slice(1, -1), s]));

test('每种类型都有手册小节，手册里的类型页面都能画', () => {
  const specTypes = Object.keys(spec.types).sort();
  const manualTypes = [...typeSecs.keys()].sort();
  assert.deepEqual(manualTypes.filter(t => !specTypes.includes(t)), [], '手册写了页面不认的类型');
  assert.deepEqual(specTypes.filter(t => !manualTypes.includes(t)), [], '页面能画的类型手册里缺了');
});

test('每种类型的字段：清单和手册一一对应', () => {
  for (const [type, def] of Object.entries(spec.types)) {
    const sec = typeSecs.get(type);
    if (!sec) continue;
    const got = tableFields(sec);
    const missing = def.fields.filter(f => !got.has(f));
    const extra = [...got].filter(f => !def.fields.includes(f));
    assert.deepEqual(missing, [], `${type}：手册缺字段`);
    assert.deepEqual(extra, [], `${type}：手册多写了页面不认的字段`);
  }
});

// 表格每一行：第一列的字段名 → 第二列里的取值（只取小写单词，跳过 [起点, 终点] 这类说明）
function rowEnums(section) {
  const out = new Map();
  for (const line of section.split('\n')) {
    const cells = line.split('|');
    if (cells.length < 4 || !line.trim().startsWith('|')) continue;
    const values = [...cells[2].matchAll(/`([^`]+)`/g)].map(m => m[1]).filter(v => /^[A-Za-z][\w-]*$/.test(v)); // 标识符样的都算取值，带连字符、大写的假值也要被抓到
    for (const m of cells[1].matchAll(/`([^`]+)`/g)) out.set(m[1], values);
  }
  return out;
}

test('枚举取值：清单和手册双向一致', () => {
  for (const [type, def] of Object.entries(spec.types)) {
    const sec = typeSecs.get(type);
    if (!sec) continue;
    const rows = rowEnums(sec);
    for (const [field, values] of Object.entries(def.enums || {})) {
      const got = [...new Set(rows.get(field) || [])].sort();
      assert.deepEqual(got, [...values].sort(), `${type}.${field}：手册取值和清单不一致`);
    }
  }
});

test('每个颜色字段都标了用哪组颜色', () => {
  for (const [key, role] of Object.entries(spec.colorRoles || {})) {
    const [type, field] = key.split('.');
    assert.ok(spec.types[type]?.fields.includes(field), `colorRoles 里的 ${key} 不是清单字段`);
    assert.ok(spec.colors[role], `colorRoles 里的 ${key} 指向不存在的颜色组 ${role}`);
  }
  for (const [type, def] of Object.entries(spec.types)) {
    for (const f of def.fields.filter(f => ['color', 'stroke', 'fills', 'heat'].includes(f))) {
      if (type === 'stroke' && f !== 'color') continue;
      assert.ok(spec.colorRoles?.[`${type}.${f}`], `${type}.${f} 是颜色字段，colorRoles 没标`);
    }
  }
});

test('通用字段和颜色组写进了手册，且双向一致', () => {
  const common = secs.get('Common fields');
  assert.ok(common, '手册缺「通用」小节');
  assert.deepEqual(spec.common.filter(f => !tableFields(common).has(f)), [], '通用字段缺');
  const colors = secs.get('Color');
  assert.ok(colors, '手册缺「颜色」小节');
  for (const [role, label] of [['fill', 'Fill color'], ['line', 'Line color']]) {
    const line = colors.split('\n').find(l => l.startsWith('- ' + label));
    assert.ok(line, `「颜色」小节缺「${label}」一行`);
    const names = [...line.matchAll(/`([^`]+)`/g)].map(m => m[1])
      .filter(v => /^[A-Za-z][\w-]*$/.test(v) && !['color', 'stroke'].includes(v)); // 只排除字段名，假颜色名也要被抓到
    assert.deepEqual([...new Set(names)].sort(), [...spec.colors[role]].sort(), `${label}：手册和清单不一致`);
  }
});

test('只显示的旧写法不写进手册', () => {
  const all = fs.readdirSync(path.join(PLUGIN, 'manual/board'), { recursive: true })
    .filter(f => f.endsWith('.md'))
    .map(f => read(path.join('manual/board', f)))
    .join('\n');
  for (const values of Object.values(spec.legacy || {})) {
    for (const v of values) assert.ok(!all.includes('`' + v + '`'), `手册不该出现旧写法 ${v}`);
  }
});

test('ghost.json 登记了手册，入口和引用的文件都在，单文件不超 64KB', () => {
  const ghost = JSON.parse(read('ghost.json'));
  const items = ghost.manual?.items || [];
  assert.ok(items.length >= 1, 'ghost.json 没有 manual.items');
  for (const item of items) {
    const entry = path.join(item.dir, 'MANUAL.md');
    assert.ok(fs.existsSync(path.join(PLUGIN, entry)), `缺 ${entry}`);
    for (const m of read(entry).matchAll(/path: "([^"]+)"/g)) {
      const rel = m[1].replace(new RegExp('^' + item.name + '/'), item.dir + '/');
      assert.ok(fs.existsSync(path.join(PLUGIN, rel)), `MANUAL.md 引用的 ${m[1]} 不存在`);
    }
    for (const f of fs.readdirSync(path.join(PLUGIN, item.dir), { recursive: true })) {
      const full = path.join(PLUGIN, item.dir, f);
      if (fs.statSync(full).isDirectory()) continue;
      assert.ok(f.endsWith('.md'), `手册目录里只能放 .md：${f}`);
      assert.ok(fs.statSync(full).size <= 64 * 1024, `${f} 超过 64KB`);
    }
  }
});

test('M1 测试板只用清单里的类型和字段', () => {
  const fixture = JSON.parse(read('test/fixtures/m1-board.json'));
  for (const doc of fixture.docs) {
    const { type, ...rest } = doc.data;
    const def = spec.types[type];
    assert.ok(def, `${doc.doc_id}：类型 ${type} 不在清单里`);
    for (const f of Object.keys(rest)) {
      assert.ok(def.fields.includes(f) || spec.common.includes(f), `${doc.doc_id}：${type} 没有字段 ${f}`);
    }
  }
});

// ---- M2（docs/10-M2-spec.md 第 4 节）：给 agent 的工具、上下文字段、问题种类、评论字段、上限原因，手册和后台双向一致 ----
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const mainSrc = read('main.js');
const ghostJson = JSON.parse(read('ghost.json'));
const manualAll = fs.readdirSync(path.join(PLUGIN, 'manual/board'), { recursive: true })
  .filter(f => f.endsWith('.md'))
  .map(f => read(path.join('manual/board', f)))
  .join('\n');
// 0.14.0：协作手册按事情拆成四页，内容不减；核对时合起来看
const collabText = ['collab', 'reading', 'progress', 'files'].map(name => read(`manual/board/references/${name}.md`)).join('\n');
const collab = sections(collabText);
const setFromSource = name => {
  const m = mainSrc.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`));
  assert.ok(m, `main.js 里找不到 ${name}`);
  return new Set([...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]));
};
const sorted = s => [...s].sort();
const isPageOnly = tool => ghostJson.mcpApps.ui.tools[tool.name]?.visibility?.includes('model') === false;

test('给 agent 的每个工具手册都写到；手册里提到的工具都是给 agent 的', () => {
  const agentTools = ghostJson.tools.filter(t => !isPageOnly(t)).map(t => t.name);
  for (const name of agentTools) assert.ok(manualAll.includes('`' + name + '`'), `手册没写工具 ${name}`);
  const mentioned = new Set([...manualAll.matchAll(/`(board_[a-z_]+)`/g)].map(m => m[1]));
  assert.deepEqual([...mentioned].filter(n => !agentTools.includes(n)).sort(), [], '手册写了 agent 用不了的工具');
  const table = tableFields(collab.get('Tools at a glance') || '');
  assert.deepEqual(sorted(table), sorted(agentTools), '「工具一览」表和清单不一致');
});

test('视图上下文字段：后台接受的和手册表格一一对应', () => {
  const got = tableFields(collab.get('View context') || '');
  assert.deepEqual(sorted(got), sorted(setFromSource('VIEW_FIELDS')));
  const schema = ghostJson.tools.find(t => t.name === 'board_sync_view').parameters.properties.viewContext.properties;
  assert.deepEqual(sorted(Object.keys(schema)), sorted(setFromSource('VIEW_FIELDS')), 'ghost.json 和后台的上下文字段不一致');
});

test('页面量出的问题：四种 kind 手册和后台一致', () => {
  const got = tableFields(collab.get('Problems measured by the page') || '');
  assert.deepEqual(sorted(got), sorted(setFromSource('ISSUE_KINDS')));
});

test('上限原因：后台会返回的每个 limitReason 手册都写到', () => {
  const reasons = new Set([...mainSrc.matchAll(/limitFailure\('([A-Z_]+)'/g)].map(m => m[1]));
  assert.ok(reasons.size >= 3);
  for (const r of reasons) assert.ok(manualAll.includes(r), `手册没写 limitReason ${r}`);
});

test('评论字段：真后台存下来的每个字段手册都写到，手册不多写', async () => {
  const fake = createFakeHost();
  const backend = createBoardBackend({ library: fake.library, fs: fake.fs, send: fake.send });
  const ctx = { session_id: 's1', workdir: '/projects/manual-check' };
  let n = 0;
  const call = async (tool, args) => {
    const r = await backend.handle({ tool, callId: `c${++n}`, args: { ...args, session_context: ctx } });
    return r;
  };
  const page = (action, args) => call('board_page_comment', { expectedSession: 's1', action, ...args });
  try {
    assert.equal((await call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', kind: 'rect', x: 0, y: 0, w: 100, h: 60 } }] })).ok, true);
    assert.equal((await page('create', { on: 'e1', at: { x: 100, y: 0 }, text: '原话' })).thread_id, 'c1');
    await page('edit', { thread_id: 'c1', text: '改过', expect: '原话' });
    await page('sent', { thread_id: 'c1', expect: '改过' });
    await page('react', { thread_id: 'c1', emoji: '👍', on: true });
    const reply = await page('reply', { thread_id: 'c1', text: '用户回复' });
    await page('edit', { thread_id: 'c1', reply_id: reply.reply_id, text: '改过的回复', expect: '用户回复' });
    await page('sent', { thread_id: 'c1', reply_id: reply.reply_id, expect: '改过的回复' });
    await page('react', { thread_id: 'c1', reply_id: reply.reply_id, emoji: '👀', on: true });
    assert.equal((await call('board_comment_reply', { thread_id: 'c1', text: '已改' })).ok, true);
    const read = await call('board_read', { op: 'get', collection: 'comments', doc_id: 'c1' });
    const thread = read.docs[0].data;
    const threadFields = new Set(Object.keys(thread));
    const replyFields = new Set(thread.replies.flatMap(r => Object.keys(r)));
    const sec = collab.get('Comments') || '';
    const table = tableFields(sec);
    assert.deepEqual(sorted(table), sorted(threadFields), '评论串字段：手册表格和后台不一致');
    const repliesRow = sec.split('\n').find(l => l.startsWith('| `replies`')) || '';
    const inRow = new Set([...repliesRow.split('|')[2].matchAll(/`([a-zA-Z]+)`/g)].map(m => m[1]));
    for (const f of replyFields) assert.ok(inRow.has(f), `回复字段 ${f} 手册没写`);
    for (const f of inRow) {
      if (['user', 'agent'].includes(f)) continue;
      assert.ok(replyFields.has(f), `手册写了后台没有的回复字段 ${f}`);
    }
  } finally {
    fake.close();
  }
});

// ---- D30「完整示例」：主手册必须有一段从读板到收认领框的完整调用例子（2026-12-07 冷启动后补）
test('完整调用示例：主手册有一块完整的模块板，元素页有读板、分几次写（more）、新建、修改带版本', () => {
  const home = fs.readFileSync(path.join(__dirname, '..', 'manual', 'board', 'MANUAL.md'), 'utf8');
  for (const must of ['board_draw { "sheet"', '"kind": "hero"', '"kind": "decide"', '"kind": "table"']) assert.ok(home.includes(must), `主手册示例缺：${must}`);
  const main = fs.readFileSync(path.join(__dirname, '..', 'manual', 'board', 'references', 'elements.md'), 'utf8');
  const blocks = [...main.matchAll(/```json\n([\s\S]*?)```/g)].map(m => m[1]);
  assert.ok(blocks.length > 0, 'elements.md 没有 json 示例块');
  const ex = blocks.join('\n');
  for (const must of ['board_read', 'board_write', '"more": true', '"op": "set"', '"op": "update"', '"if_version"']) {
    assert.ok(ex.includes(must), `完整示例缺：${must}`);
  }
});

test('元素字段：后台收的字段清单和页面 element-spec 一一对应（Astra r1 #9）', () => {
  const { ELEMENT_FIELDS_FOR_TEST: fields, COMMON_ELEMENT_FIELDS_FOR_TEST: common } = require('../main.js');
  assert.deepEqual(sorted(Object.keys(fields)), sorted(Object.keys(spec.types)), '类型不一致');
  for (const [type, def] of Object.entries(spec.types)) {
    assert.deepEqual(sorted(fields[type]), sorted(def.fields), `${type} 的字段不一致`);
  }
  assert.deepEqual(sorted(common.filter(key => key !== 'type')), sorted(spec.common), '通用字段不一致');
});

// Astra r1 #11：手册的出错码从代码推出。页面专用和插件内部的码单列并写明理由，其余 agent 会碰到的都要写进手册
const PAGE_ONLY_CODES = new Set([
  'OPEN_FAILED', // 0.19.2 页面点「打开原文件」没打开
  'NOT_SUPPORTED', // AGY 页面取图：library: 地址用不了，页面自己改走 read_data
  'COMMENT_CHANGED', 'COMMENT_LIMIT', 'REACTION_LIMIT', // 只有页面建评论、改评论、点表情会触发；agent 只能回复或行动
  'INVALID_WATCH', 'INVALID_VIEW_CONTEXT', // 只有页面拉改动、上报视图会触发
  'DELIVERY_UNCERTAIN', // 只有页面点「分享」会触发（board_page_share）
  'ASK_EXPIRED', // 只有页面点「允许」会触发（board_page_project）
  'NO_GRANT', // 只有页面「接手」面板撤销允许会触发（board_page_resume revoke）
  'ALREADY_CLAIMED', // 同上：撤销时允许已被本任务的 agent 用掉，只回给页面
]);
const INTERNAL_CODES = new Set([
  'CALL_ID_REQUIRED', 'WORKDIR_FS_RESPONSE_INVALID', // 宿主没给 callId、回包格式不对，只会作为 mdSyncReason 出现，agent 无法处理
  'UNKNOWN_TOOL', // 宿主只会转发清单里的工具
]);
const allManual = () => {
  const dir = path.join(PLUGIN, 'manual');
  const out = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.md')) out.push(fs.readFileSync(p, 'utf8'));
  } })(dir);
  return out.join('\n');
};
function backendCodes() {
  const codes = new Set();
  // 出错函数的整段参数里出现的码都算（含三目表达式 a ? 'X' : 'Y'），避免只认第一个字面量
  for (const call of mainSrc.matchAll(/\b(?:failure|[A-Za-z0-9]+(?:Fail|Failure|Refusal))\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)) {
    // 只认作码的字面量；gapReason: 'X'、reason: 'X' 这类字段值是原因说明，不算码
    for (const m of call[1].matchAll(/(?<!\w\s*:\s*)'([A-Z][A-Z_]{3,})'/g)) codes.add(m[1]);
  }
  for (const re of [/return '([A-Z][A-Z_]{3,})'/g, /errorCode: '([A-Z_]+)'/g,
    /mdSyncReason: '([A-Z_]+)'/g, /new Error\('([A-Z_]{4,})'\)/g, /\bcode: '([A-Z][A-Z_]{3,})'/g, /\|\| '([A-Z][A-Z_]{3,})'/g])
    for (const m of mainSrc.matchAll(re)) codes.add(m[1]);
  return codes;
}

test('出错码：代码里 agent 会碰到的每个码手册都写到；页面专用和内部码必须是代码里真有的', () => {
  const codes = backendCodes();
  const manualText = allManual();
  for (const code of [...PAGE_ONLY_CODES, ...INTERNAL_CODES]) assert.ok(codes.has(code), `分类表里的 ${code} 代码里已经没有了`);
  const documented = code => new RegExp(`[\`"]${code}[\`"]`).test(manualText);
  const missing = [...codes].filter(code => !PAGE_ONLY_CODES.has(code) && !INTERNAL_CODES.has(code)
    && !documented(code));
  assert.deepEqual(missing, [], '这些码 agent 会碰到，手册没写（或者归进页面专用/内部并写明理由）');
});

test('出错码：手册「出错了怎么办」表里写的码代码里都真有', () => {
  const codes = backendCodes();
  const manualText = allManual();
  const tableCodes = new Set([...manualText.matchAll(/^\| (`[A-Z][A-Z_]{3,}`(?:、`[A-Z][A-Z_]{3,}`)*)/gm)]
    .flatMap(m => [...m[1].matchAll(/`([A-Z_]+)`/g)].map(x => x[1])));
  assert.ok(tableCodes.size >= 10);
  assert.deepEqual([...tableCodes].filter(code => !codes.has(code)), [], '手册写了代码里没有的码');
});

test('出错码：手册对看图读错块、只读目录的说法和真后台一致', async () => {
  const fake = createFakeHost();
  const backend = createBoardBackend({ library: fake.library, fs: fake.fs, send: fake.send });
  const ctx = { session_id: 's1', workdir: fake.workdir, workdir_is_local: true, workdir_is_read_only: true };
  let n = 0;
  const call = (tool, args) => { const callId = `c${++n}`; fake.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: ctx } }); };
  try {
    assert.equal((await call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', kind: 'rect', x: 0, y: 0, w: 10, h: 10 } }] })).ok, true);
    const code = (await call('board_read_image', { doc_ids: ['e1'] })).errorCode;
    const row = collabText.split('\n').find(line => line.startsWith('| `' + code + '`'));
    assert.ok(row && row.includes('not an image'), `读普通方块返回 ${code}，手册这一行要说明「不是图片」`);
    fs.mkdirSync(path.join(fake.workdir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(fake.workdir, 'docs/a.md'), '# 标题\n正文\n');
    const card = await call('board_file_card', { path: 'docs/a.md', x: 0, y: 0 });
    assert.notEqual(card.errorCode, 'WORKDIR_UNAVAILABLE', '只读目录也能放文件卡');
    const unavailable = collabText.split('\n').find(line => line.startsWith('| `WORKDIR_UNAVAILABLE`'));
    assert.ok(unavailable && !unavailable.includes('read-only'), '手册不能说只读会 WORKDIR_UNAVAILABLE');
  } finally {
    await fake.close?.();
  }
});

test('第三方声明：页面注释里引用的每个外部源文件，THIRD-PARTY-NOTICES.md 都列出', () => {
  const page = read('ui/board.html');
  const notices = read('THIRD-PARTY-NOTICES.md');
  const cited = new Set();
  for (const m of page.matchAll(/packages\/[\w.-]+\/src\/(\{[^}]+\}|[\w.-]+)(?:\.ts)?/g)) {
    const names = m[1].startsWith('{') ? m[1].slice(1, -1).split(',') : [m[1]];
    for (const name of names) cited.add(name.replace(/\.ts$/, '').trim());
  }
  for (const m of page.matchAll(/([\w-]+\.ts)\b/g)) if (/(?:Apache|MIT|adapted|source)/i.test(page.slice(Math.max(0, m.index - 300), m.index + 300))) cited.add(m[1].replace(/\.ts$/, ''));
  assert.ok(cited.size >= 8, `只找到 ${cited.size} 个引用`);
  // 按完整文件名比对：声明里列出的文件名（反引号里的 xxx.ts，或花括号里逗号分开的名字）拆成集合
  const listed = new Set();
  for (const m of notices.matchAll(/`([^`]+)`/g)) {
    const text = m[1];
    const brace = text.match(/\{([^}]+)\}/);
    for (const part of brace ? brace[1].split(',') : [text.split('/').pop()]) listed.add(part.trim().replace(/\.ts$/, ''));
  }
  assert.deepEqual([...cited].filter(name => !listed.has(name)), [], '声明里漏了这些源文件');
  for (const project of ['perfect-freehand', 'open-artifacts']) assert.ok(notices.includes('## ' + project), `声明缺 ${project}`);
});

// M4（docs/14-M4-spec.md 第 7 节）：draw.md 里列的 Mermaid 写法和解析器一一对得上
test('draw.md 的 Mermaid 形状表、连线表都能被解析成写的样子', () => {
  const { parseMermaid } = require('../main.js').DRAW_FOR_TEST;
  const draw = fs.readFileSync(path.join(PLUGIN, 'manual/board/references/draw.md'), 'utf8');
  const shapeRows = [...draw.matchAll(/^\| (`A[^|]*) \| .*`([a-z]+)` \|$/gm)];
  assert.ok(shapeRows.length >= 8, `形状表只找到 ${shapeRows.length} 行`);
  const kinds = new Set();
  for (const [, cell, kind] of shapeRows) {
    for (const [, token] of cell.matchAll(/`([^`]+)`/g)) {
      const parsed = parseMermaid(`flowchart TD\n${token}`);
      assert.equal(parsed.ok, true, `${token} 解析不了`);
      assert.equal(parsed.nodes[0].kind, kind, `${token} 应画成 ${kind}`);
      kinds.add(kind);
    }
  }
  const linkRows = [...draw.matchAll(/^\| (`[-=<.][^|]*(?:\\\|[^|]*)*) \| (.+) \|$/gm)];
  assert.ok(linkRows.length >= 5, `连线表只找到 ${linkRows.length} 行`);
  // 「画成」那一格说的样子要和解析结果一致（Opus M4 审查 #4：只查能解析不够）
  const expect = { 'With an arrowhead': { head: 'end', dash: false }, 'Without an arrowhead': { head: 'none', dash: false }, 'Arrowheads at both ends': { head: 'both', dash: false },
    'Dashed': { dash: true }, 'With a label': { label: true } };
  for (const [, cell, said] of linkRows) {
    const want = expect[said.trim()];
    assert.ok(want, `连线表「${said}」没有对应的期望，测试要补`);
    for (const [, raw] of cell.matchAll(/`([^`]+)`/g)) {
      const token = raw.replaceAll('\\|', '|');
      const parsed = parseMermaid(`flowchart TD\nA ${token} B`);
      assert.equal(parsed.ok, true, `连线 ${token} 解析不了：${parsed.detail}`);
      assert.equal(parsed.edges.length, 1, token);
      const edge = parsed.edges[0];
      if ('head' in want) assert.equal(edge.head, want.head, `${token} 的箭头头`);
      if ('dash' in want) assert.equal(edge.dash, want.dash, `${token} 是不是虚线`);
      if (want.label) assert.ok(edge.label, `${token} 要带字`);
    }
  }
  // 反向：解析器认的每种形状符号都要在手册形状表里出现
  const { MERMAID_SHAPES } = require('../main.js').DRAW_FOR_TEST;
  for (const [open, close, kind] of MERMAID_SHAPES) {
    assert.ok(shapeRows.some(([, cell, k]) => k === kind && cell.includes(`A${open}text${close}`)), `解析器认 ${open}…${close}（${kind}），手册形状表没写`);
  }
  assert.ok(kinds.size >= 8);
});

// M5 N61：前后端静态解析器字节级同源，且 elements.md 中公开的标签/类名与示例全部被真解析器通过
test('N61 解析器：main.js 与 board.html 静态解析代码字节级完全一致，且手册公开清单与示例通过解析', () => {
  const extractBlock = (src, label) => {
    const m = src.match(/\/\/ === N61-PARSER-START ===\n([\s\S]*?)\n\/\/ === N61-PARSER-END ===/);
    assert.ok(m, `${label} 缺少 N61-PARSER 标记块`);
    return m[1];
  };
  const backendParser = extractBlock(mainSrc, 'main.js');
  const frontendParser = extractBlock(read('ui/board.html'), 'board.html');
  assert.equal(frontendParser, backendParser, '前后端 N61 静态解析器出现漂移');

  const n61 = require('../main.js').N61_FOR_TEST;
  const illusSec = typeSecs.get('illustration') || '';
  const wfSec = typeSecs.get('wireframe') || '';
  for (const tag of Object.keys(n61.N61_SVG_TAG_ATTRS)) {
    assert.ok(illusSec.includes(`<${tag}>`), `elements.md 插画小节漏写标签 <${tag}>`);
  }
  for (const tag of n61.N61_WF_TAGS) {
    assert.ok(wfSec.includes('`' + tag + '`'), `elements.md 线框小节漏写标签 ${tag}`);
  }
  for (const cls of n61.N61_WF_CLASSES) {
    assert.ok(wfSec.includes('`' + cls + '`'), `elements.md 线框小节漏写类名 ${cls}`);
  }
  // 校验手册中的 JSON 示例源码能被真解析器通过
  const svgEx = illusSec.match(/"svg":\s*"((?:[^"\\]|\\.)*)"/);
  assert.ok(svgEx, 'elements.md 插画小节缺 svg 示例');
  assert.equal(n61.parseSafeSvg(JSON.parse(`"${svgEx[1]}"`)).ok, true, 'elements.md 插画示例未能通过 parseSafeSvg');

  const htmlEx = wfSec.match(/"html":\s*"((?:[^"\\]|\\.)*)"/);
  assert.ok(htmlEx, 'elements.md 线框小节缺 html 示例');
  assert.equal(n61.parseSafeWireframeHtml(JSON.parse(`"${htmlEx[1]}"`)).ok, true, 'elements.md 线框示例未能通过 parseSafeWireframeHtml');
});

// r4.0 H03：评论行动对外投影字段与手册「评论行动」表双向一致
test('H03 评论行动字段：真后台返回字段与手册「评论行动」表一一对应', async () => {
  const fake = createFakeHost();
  const backend = createBoardBackend({ library: fake.library, fs: fake.fs, send: fake.send });
  const ctx = { session_id: 's-act', workdir: '/projects/manual-action-check', actor_label: 'AGY' };
  let n = 0;
  const call = (tool, args) => backend.handle({ tool, callId: `a${++n}`, args: { ...args, session_context: ctx } });
  try {
    assert.equal((await call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 100, h: 60 } }] })).ok, true);
    assert.equal((await call('board_page_comment', { expectedSession: 's-act', action: 'create', on: 'e1', at: { x: 100, y: 0 }, text: '改蓝' })).ok, true);
    assert.equal((await call('board_page_comment', { expectedSession: 's-act', action: 'sent', thread_id: 'c1', expect: '改蓝', sentAt: 1000 })).ok, true);
    const cl = await call('board_comment_action', { action: 'claim', thread_id: 'c1' });
    assert.equal(cl.ok, true);
    const ex = await call('board_comment_action', {
      action: 'execute', thread_id: 'c1', msg_rev: cl.action.msgRev, request_id: 'm-1',
      writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'blue' } }],
      note: '已改蓝', evidence: '核对颜色为 blue',
    });
    assert.equal(ex.ok, true);
    const actFields = new Set(Object.keys(ex.action));
    const table = tableFields(collab.get('Comment actions') || '');
    assert.deepEqual(sorted(table), sorted(actFields), '评论行动字段：手册表格与后台不一致');
  } finally {
    fake.close();
  }
});

// ---- 0.14.0 模块：手册里的例子真能写、每种模块和图表都写到、跨页指路都指得到
test('modules.md 的例子能原样写上板；九种模块、六种图表、每个字段都写到', async () => {
  const { MODULES_FOR_TEST: M } = require('../main.js');
  const page = read('manual/board/references/modules.md');
  for (const kind of Object.keys(M.MODULE_LABELS)) if (!['thread', 'needs', 'old'].includes(kind)) assert.ok(page.includes(`| \`${kind}\``), `没写模块 ${kind}`);
  for (const field of ['key', 'name', 'after', 'state', 'why', 'covers']) assert.ok(page.split('## Idea trail')[1].includes(`| \`${field}\``), `思路线没写 ${field}`);
  for (const field of ['key', 'text', 'state', 'why', 'from']) assert.ok(page.split('## Requirements')[1].includes(`| \`${field}\``), `要求没写 ${field}`);
  for (const chart of ['bar', 'pair', 'share', 'line', 'funnel', 'scatter']) assert.ok(page.includes(`| \`${chart}\``), `没写图表 ${chart}`);
  const fake = createFakeHost();
  const backend = createBoardBackend({ library: fake.library, fs: fake.fs, send: fake.send });
  try {
    let n = 0;
    for (const md of [page, read('manual/board/MANUAL.md')]) {
      const example = md.match(/board_draw (\{ "sheet": [\s\S]*?\] \})\n(?:\/\/|```)/)[1];
      const result = await backend.handle({ tool: 'board_draw', callId: `m${++n}`, args: { ...JSON.parse(example), session_context: { session_id: 's1', workdir: `/projects/modules-${n}` } } });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.warnings, undefined, '例子自己不能有该改的地方');
    }
  } finally {
    fake.close();
  }
});

test('手册指路：提到的页都在，「小节名」真在那一页', () => {
  const dir = path.join(PLUGIN, 'manual/board/references');
  const pages = new Map(fs.readdirSync(dir).map(name => [name, fs.readFileSync(path.join(dir, name), 'utf8')]));
  const all = [...pages, ['MANUAL.md', read('manual/board/MANUAL.md')], ['ghost.json', JSON.stringify(ghostJson)], ['main.js', mainSrc]];
  for (const [from, text] of all) {
    // blueprint.md 里的 whiteboard.md 是蓝图技能自己的页
    for (const [, page, , title] of text.replaceAll('its own `references/whiteboard.md`', '').matchAll(/(?:references\/|见 `)([a-z]+\.md)`?( 的)?(?:「([^」]+)」)?/g)) {
      assert.ok(pages.has(page), `${from} 指到了没有的页 ${page}`);
      if (title) assert.ok(new RegExp(`^#{1,3} .*${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'm').test(pages.get(page)), `${from}：${page} 里没有「${title}」`);
    }
  }
});
