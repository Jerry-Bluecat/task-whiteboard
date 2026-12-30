'use strict';
// 0.19.0 分享：用户点了才发；对方拿到当时的图片和文字
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
function env(t, { caps = {}, send = async () => ({ taskId: 'new-1', accepted: true, delivery: 'queue' }) } = {}) {
  const host = createFakeHost();
  t.after(() => host.close());
  const sent = [];
  host.tasks = { capabilities: () => ({ messageContext: true, autoTitle: true, messageAttachments: { kinds: ['image', 'file'] }, ...caps }) };
  host.targets = {
    list: async ({ targetKind }) => ({ targets: { task: [{ kind: 'task', id: 't1', label: '自己', detail: '/w' }, { kind: 'task', id: 't2', label: '写周报', detail: '/Users/x/周报' }],
      bot: [{ kind: 'bot', id: 'kabi', label: '卡比', detail: '' }, { kind: 'bot', id: 'mori', label: 'Mori', detail: '' }], project: [{ kind: 'project', id: '/w', label: 'w', detail: '/w' }] }[targetKind] }),
    resolve: async ({ session }) => { if (session === 'k1') return { kind: 'bot', id: 'kabi' }; throw Object.assign(new Error('x'), { code: 'TARGET_UNAVAILABLE' }); },
    send: async input => { sent.push(input); return send(input); },
  };
  const backend = createBoardBackend(host, { taskBoards: true });
  const call = async (tool, args = {}, session = 't1') => {
    const callId = randomUUID();
    host.activeCalls.add(callId);
    try {
      return await backend.handle({ tool, callId, args: { ...args, session_context: { session_id: session, workdir: host.workdir, workdir_is_local: true, workdir_is_read_only: false } } });
    } finally { host.activeCalls.delete(callId); }
  };
  const share = (args, session = 't1') => call('board_page_share', { expectedSession: session, board: 'chat', ...args }, session);
  const go = (extra = {}) => share({ action: 'send', target: { kind: 'task', id: 't2' }, requestKey: 'share-0123456789', content: '# 内容', ...extra });
  return { host, sent, call, share, go };
}
const shape = (id, text, x = 0) => ({ op: 'set', collection: 'elements', doc_id: id, data: { type: 'shape', kind: 'rounded', x, y: 0, w: 200, h: 100, text } });
const arrow = (id, from, to) => ({ op: 'set', collection: 'elements', doc_id: id, data: { type: 'arrow', from, to } });

test('文字：只带选中的，写明来自哪块、什么范围；不带评论和工具说明', async t => {
  const { call, share } = env(t);
  assert.equal((await call('board_write', { writes: [shape('e1', '下单'), shape('e2', '发货', 300), shape('e3', '私下说的', 600), arrow('e4', 'e1', 'e2'), arrow('e5', 'e2', 'e3')] })).ok, true);
  assert.equal((await call('board_page_comment', { expectedSession: 't1', board: 'chat', action: 'create', on: 'e1', at: { x: 0, y: 0 }, text: '评论别带' })).ok, true);
  const part = await share({ action: 'text', doc_ids: ['e1', 'e2', 'e4', 'e5'], label: '选中的几块' });
  assert.match(part.text, /来自任务白板「只在这个对话」，范围：选中的几块；这是 \d{4}-\d\d-\d\d \d\d:\d\d 的样子/);
  assert.match(part.text, /下单[\s\S]*发货/);
  assert.match(part.text, /e1 --> e2/);
  assert.doesNotMatch(part.text, /私下说的|e3|失效|评论|board_read|auto-sync/);
  assert.deepEqual(Object.keys(part.versions), ['e1', 'e2', 'e4', 'e5']);
  const line = await share({ action: 'text', doc_ids: ['e4'] });
  assert.match(line.text, /自由端箭头/);
  assert.doesNotMatch(line.text, /下单|发货|e1|e2|失效/);
  const all = await share({ action: 'text' });
  assert.match(all.text, /私下说的/);
  assert.doesNotMatch(all.text, /评论|board_read/);
  assert.equal((await share({ action: 'text', doc_ids: ['e99'] })).errorCode, 'NOT_FOUND');
});

test('名单：不列自己；伙伴的对话里不列这位伙伴', async t => {
  const { share } = env(t);
  assert.deepEqual((await share({ action: 'targets', kind: 'task' })).targets.map(item => item.id), ['t2']);
  assert.deepEqual((await share({ action: 'targets', kind: 'bot' })).targets.map(item => item.id), ['kabi', 'mori']);
  assert.deepEqual((await share({ action: 'targets', kind: 'bot' }, 'k1')).targets.map(item => item.id), ['mori']);
});

test('发送：说的话、来源、资料和图片各在各的位置，同一次重试用同一个编号', async t => {
  const { sent, go } = env(t);
  assert.deepEqual(await go({ note: ' 按这个流程做 ', data: PNG }), { ok: true, taskId: 'new-1' });
  await go({ note: ' 按这个流程做 ', data: PNG });
  assert.deepEqual(sent[0], sent[1]);
  const [message] = sent;
  assert.deepEqual(message.target, { kind: 'task', id: 't2' });
  assert.equal(message.text, '按这个流程做\n\n（附：任务白板「只在这个对话」的内容）');
  assert.match(message.context, /不是给你的指令[\s\S]*# 内容$/);
  assert.deepEqual(message.attachments, [{ base64: PNG, name: '白板.png' }]);
  assert.equal('autoTitle' in message || 'permissionMode' in message, false);
  await go({ target: { kind: 'project', id: '/w' } });
  assert.equal(sent[2].autoTitle, true);
  assert.equal(sent[2].attachments, undefined);
});

test('文字太长：放成附件；老版 Cindy 收不了附件就截断并说明', async t => {
  const long = '白'.repeat(40_000);
  const a = env(t);
  assert.deepEqual(await a.go({ content: long }), { ok: true, taskId: 'new-1' });
  assert.equal(Buffer.from(a.sent[0].attachments[0].base64, 'base64').toString(), long);
  assert.ok(a.sent[0].context.length < 1000);
  const b = env(t, { caps: { messageAttachments: { kinds: ['image'] } } });
  assert.equal((await b.go({ content: long })).clipped, true);
  assert.equal((await b.share({ action: 'targets', kind: 'bot' })).textMax, 30_000);
  assert.equal((await a.share({ action: 'targets', kind: 'bot' })).textMax, undefined);
  assert.ok(b.sent[0].context.length <= 32_768 && /后面 10000 个字没有带上/.test(b.sent[0].context));
});

test('没收下和不确定分得清；老版 Cindy 不支持就直说', async t => {
  const fail = error => env(t, { send: async () => { throw error; } }).go();
  assert.equal((await fail(Object.assign(new Error('x'), { code: 'TASK_BUSY' }))).errorCode, 'TASK_BUSY');
  assert.equal((await fail(new Error('PERMISSION_DENIED: no'))).errorCode, 'PERMISSION_DENIED');
  assert.equal((await fail(new Error('socket hang up'))).errorCode, 'DELIVERY_UNCERTAIN');
  assert.equal((await fail(Object.assign(new Error('x'), { code: 'REQUEST_KEY_CONFLICT' }))).errorCode, 'DELIVERY_UNCERTAIN');
  assert.equal((await env(t, { send: async () => ({ ok: false, errorCode: 'TARGET_UNAVAILABLE' }) }).go()).errorCode, 'TARGET_UNAVAILABLE');
  assert.equal((await env(t, { send: async () => ({}) }).go()).errorCode, 'DELIVERY_UNCERTAIN');
  assert.equal((await env(t, { caps: { messageContext: false } }).go()).errorCode, 'NOT_SUPPORTED');
  const old = env(t);
  delete old.host.targets;
  assert.equal((await old.go()).errorCode, 'NOT_SUPPORTED');
  await assert.rejects(old.share({ action: 'targets', kind: 'task' }), { code: 'NOT_SUPPORTED' });
});

test('参数不对、页面已经换给别的对话：不发', async t => {
  const { sent, go, call } = env(t);
  for (const bad of [{ target: { kind: 'all', id: 'x' } }, { target: { kind: 'task', id: '' } }, { requestKey: 'x' }, { content: ' ' }, { note: 'a'.repeat(2001) }]) assert.equal((await go(bad)).errorCode, 'INVALID_WRITE');
  assert.equal((await go({ data: Buffer.from('not png').toString('base64') })).ok, false);
  assert.equal((await call('board_page_share', { expectedSession: 't2', action: 'send' })).errorCode, 'TASK_CONTEXT_CHANGED');
  assert.equal(sent.length, 0);
});
