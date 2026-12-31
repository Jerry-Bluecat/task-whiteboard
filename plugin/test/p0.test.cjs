'use strict';

// 0.12.1 P0 补测（合成临时目录，不碰真实板）：
// 1. 外部操作按项目文件核实：file: 目标经宿主 workdir 读字节、按登记的确切 SHA-256 比对；
//    对上收口 applied（带证据、只证明现在对上），不符 review，缺失/不可核实 unknown，已 unknown 的再核对上也能收口；
//    路径越界、敏感文件/目录、符号链接拒；旧 targetRef 文件名兼容，旧别名不猜；跨代新负责人能核实、旧负责人不能；不回传文件内容。
// 2. 参数错误带 field/expected/manual 提示。
// 3. 手册发现：board_open / handoff 文字摘要带手册入口与分页，出错带「出错了怎么办」；结构化结果不加字段。
// 4. 外部端自主写：status 给 freeSpot，read 标 own，建→读回→按版本改→读回，同号重放、冲突拒绝。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createM114Env, sha256Hex } = require('./fixtures/m114-fixture.cjs');
const { RESULT_TEXT_FOR_TEST: resultText } = require('../main.js');

const MAIN_FILE = require.resolve('../main.js');
const MANUAL_PAGE = 'board/references/resume.md';

function fails(res, label, code) {
  assert.ok(res && typeof res === 'object', `${label}: response must be an object`);
  assert.equal(res.ok, false, `${label}: expected ok=false, got ${JSON.stringify(res)}`);
  if (code) assert.equal(res.errorCode, code, `${label}: expected ${code}, got ${JSON.stringify(res)}`);
}
function noLeak(obj, secrets, label) {
  const txt = JSON.stringify(obj);
  for (const s of secrets) assert.ok(!txt.includes(s), `${label}: must not leak "${s}"`);
}
function writeProjectFile(env, rel, content) {
  const abs = path.join(env.m.raw.workdir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

async function setup(t, itemId, sessionId, limits = {}) {
  const env = createM114Env(t, limits);
  const ctxUser = env.m.ctxFor(`${sessionId}-user`);
  const ctxA = env.m.ctxFor(sessionId);
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId, sessionId });
  const common = { boardKey: board.boardKey, bindingId, itemId, generation: 1, expectedRevision: 1 };
  const prepare = (operationId, payload, ctx = ctxA, c = common) =>
    iso.call('board_checkpoint', { action: 'prepare', ...c, operationId, kind: 'external', payload }, ctx);
  const reconcile = (operationId, expectedOperationVersion, ctx = ctxA, c = common) =>
    iso.call('board_checkpoint', { action: 'reconcile', ...c, operationId, expectedOperationVersion }, ctx);
  return { env, board, iso, ctxA, ctxUser, bindingId, common, prepare, reconcile };
}

// ===== 1. 外部操作按项目文件核实 =====

test('P0 external file: exact-bytes match closes as applied with evidence; conflict → review; missing → unknown then later match closes; no file content leaks', async t => {
  const s = await setup(t, 'p0file', 'sess-p0-file');
  const body = 'P0-SECRET-BODY-签到页\n第二行\n';
  writeProjectFile(s.env, 'docs/out.md', body);
  const digest = sha256Hex(body);

  // 匹配：sha256: 前缀可带；execute 仍拒（插件不执行外部操作）
  const prep = await s.prepare('op-p0-match', { targetRef: 'file:docs/out.md', payloadDigest: `sha256:${digest}` });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.deepEqual([prep.state, prep.safeNext, prep.targetRef], ['prepared', 'reconcile', 'file:docs/out.md']);
  fails(await s.iso.call('board_checkpoint', { action: 'execute', ...s.common, operationId: 'op-p0-match', expectedOperationVersion: 1,
    payload: { targetRef: 'file:docs/out.md', payloadDigest: digest } }, s.ctxA), 'external execute', 'EXTERNAL_EXECUTION_FORBIDDEN');
  const seqBefore = await s.env.seqOf(s.ctxUser);
  const rec = await s.reconcile('op-p0-match', 1);
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.state, 'applied');
  assert.equal(rec.verification, 'file_matches');
  assert.equal(rec.executedBy, 'not_attributable', 'match proves the file, not who wrote it');
  assert.equal(rec.safeNext, 'none', 'trusted match closes the operation');
  assert.equal(rec.check.status, 'intact');
  assert.equal(rec.check.reason, 'FILE_MATCHES');
  assert.deepEqual([rec.check.evidence.path, rec.check.evidence.sha256, rec.check.evidence.bytes],
    ['docs/out.md', digest, Buffer.byteLength(body)]);
  assert.equal(await s.env.seqOf(s.ctxUser), seqBefore, 'reconcile never writes the board');
  noLeak(rec, ['P0-SECRET-BODY', '签到页'], 'reconcile response');

  // 再查可复读：applied，不回到待办；再次 reconcile 不改状态
  const again = await s.reconcile('op-p0-match', rec.operationVersion);
  assert.equal(again.state, 'applied');
  assert.equal(again.operationVersion, rec.operationVersion, 'applied external is not transitioned again');
  const read = await s.iso.call('board_read', { op: 'operation', bindingId: s.bindingId, itemId: 'p0file', operationId: 'op-p0-match' }, s.ctxA);
  assert.equal(read.state, 'applied');
  assert.equal(read.safeNext, 'none');

  // 不符：现场字节与登记的不同 → review，不重做
  writeProjectFile(s.env, 'docs/conflict.md', 'actual');
  await s.prepare('op-p0-conf', { targetRef: 'file:docs/conflict.md', payloadDigest: sha256Hex('expected') });
  const conf = await s.reconcile('op-p0-conf', 1);
  assert.deepEqual([conf.ok, conf.state, conf.verification, conf.reason], [true, 'review', 'file_conflict', 'FILE_CONFLICT']);
  assert.equal(conf.safeNext, 'manual_review');
  assert.match(conf.nextAction, /人工核实/);

  // 缺失 → unknown；之后文件按登记字节出现 → 已 unknown 的也能收口 applied
  const late = 'late-arriving bytes';
  await s.prepare('op-p0-miss', { targetRef: 'file:docs/sub/late.txt', payloadDigest: sha256Hex(late) });
  const miss = await s.reconcile('op-p0-miss', 1);
  assert.deepEqual([miss.ok, miss.state, miss.verification, miss.reason], [true, 'unknown', 'file_missing', 'FILE_MISSING']);
  assert.equal(miss.safeNext, 'manual_check');
  // 仍缺失：状态和版本都不动，只给本次核实结果（不静默消失、不改写历史）
  const miss2 = await s.reconcile('op-p0-miss', miss.operationVersion);
  assert.deepEqual([miss2.state, miss2.operationVersion, miss2.verification], ['unknown', miss.operationVersion, 'file_missing']);
  writeProjectFile(s.env, 'docs/sub/late.txt', late);
  const closed = await s.reconcile('op-p0-miss', miss.operationVersion);
  assert.deepEqual([closed.state, closed.verification], ['applied', 'file_matches']);

  // 空文件也能核实
  writeProjectFile(s.env, 'empty.txt', '');
  await s.prepare('op-p0-empty', { targetRef: 'file:empty.txt', payloadDigest: sha256Hex('') });
  assert.equal((await s.reconcile('op-p0-empty', 1)).verification, 'file_matches');

  // 版本号不对：拒，不动
  await s.prepare('op-p0-ver', { targetRef: 'file:docs/conflict.md', payloadDigest: sha256Hex('actual') });
  fails(await s.reconcile('op-p0-ver', 9), 'stale operation version', 'OPERATION_VERSION_CONFLICT');

  // 操作表不存文件内容
  const dump = JSON.stringify((await s.env.m.dbExec(s.board.dbPath, 'SELECT * FROM resume_operation_v4')).rows);
  noLeak(dump, ['P0-SECRET-BODY', 'late-arriving'], 'operation table');
});

test('P0 external file: path escapes, sensitive files/dirs and malformed digests are refused at prepare with field hints; symlink target is not verifiable', async t => {
  const s = await setup(t, 'p0path', 'sess-p0-path');
  const digest = sha256Hex('x');
  for (const ref of ['file:../outside.md', 'file:/etc/hosts', 'file:.env', 'file:docs/.hidden.md', 'file:docs/../x.md', 'file:a\\b.md',
    'file:id_rsa', 'file:certs/server.pem', 'file:secrets/plan.md', 'file:keys/a.txt', 'file:node_modules/x/index.js',
    'file:data/app.sqlite', 'file:credentials.json', 'file:token.txt', 'file:', `file:${'a/'.repeat(130)}x.md`]) {
    const res = await s.prepare(`op-bad-${sha256Hex(ref).slice(0, 8)}`, { targetRef: ref, payloadDigest: digest });
    fails(res, `targetRef ${ref}`, 'INVALID_ARGS');
    assert.equal(res.field, 'targetRef', `${ref}: field hint`);
    assert.equal(res.manual, MANUAL_PAGE);
    assert.equal(typeof res.expected, 'string');
  }
  for (const bad of [digest.toUpperCase(), digest.slice(1), `sha1:${digest}`, 'sha256:', 42]) {
    const res = await s.prepare(`op-dig-${sha256Hex(String(bad)).slice(0, 8)}`, { targetRef: 'file:docs/a.md', payloadDigest: bad });
    fails(res, `digest ${bad}`, 'INVALID_ARGS');
    assert.equal(res.field, 'payloadDigest');
  }
  const extraKey = await s.prepare('op-extra', { targetRef: 'file:docs/a.md', payloadDigest: digest, content: 'x' });
  fails(extraKey, 'extra payload key', 'INVALID_ARGS');
  assert.equal(extraKey.field, 'payload');
  // checkpoint 通用参数错误也带 field
  const badGen = await s.iso.call('board_checkpoint', { action: 'reconcile', ...s.common, generation: 0, operationId: 'op-x', expectedOperationVersion: 1 }, s.ctxA);
  fails(badGen, 'bad generation', 'INVALID_ARGS');
  assert.equal(badGen.field, 'generation');

  // 符号链接：路径本身合法，宿主读文件时拒 → 不可核实，标 unknown，不读出内容
  const realBody = 'real-target-body';
  const real = writeProjectFile(s.env, 'docs/real.md', realBody);
  fs.symlinkSync(real, path.join(s.env.m.raw.workdir, 'docs/link.md'));
  await s.prepare('op-link', { targetRef: 'file:docs/link.md', payloadDigest: sha256Hex(realBody) });
  const link = await s.reconcile('op-link', 1);
  assert.deepEqual([link.state, link.verification, link.reason], ['unknown', 'not_verifiable', 'PATH_REFUSED']);
  noLeak(link, [realBody], 'symlink reconcile');
});

test('P0 external file: legacy filename targetRef is verified; legacy aliases stay unknown without guessing; unknown re-check keeps history', async t => {
  const s = await setup(t, 'p0legacy', 'sess-p0-legacy');
  const body = 'legacy-signup';
  writeProjectFile(s.env, 'signup.md', body);
  await s.prepare('op-leg-file', { targetRef: 'signup.md', payloadDigest: sha256Hex(body) });
  const leg = await s.reconcile('op-leg-file', 1);
  assert.deepEqual([leg.state, leg.verification], ['applied', 'file_matches']);
  assert.equal(leg.check.evidence.legacyRef, true);
  assert.equal(leg.targetRef, 'signup.md', 'old targetRef is kept as registered');

  // 旧别名（无扩展名、带冒号）：不猜是哪个文件，标 unknown，给人工核实步骤
  writeProjectFile(s.env, 'ext-svc-1', body);
  for (const [opId, ref] of [['op-leg-alias', 'ext-svc-1'], ['op-leg-colon', 'svc:signup.md']]) {
    await s.prepare(opId, { targetRef: ref, payloadDigest: sha256Hex(`${ref}-x`) });
    const r = await s.reconcile(opId, 1);
    assert.deepEqual([r.state, r.verification, r.reason], ['unknown', 'not_verifiable', 'NO_TRUSTED_QUERY'], ref);
    assert.match(r.nextAction, /人工核实/);
    const r2 = await s.reconcile(opId, r.operationVersion);
    assert.deepEqual([r2.state, r2.operationVersion], ['unknown', r.operationVersion], `${ref}: unknown stays unknown, version unchanged`);
    // 自报成功不认
    fails(await s.iso.call('board_checkpoint', { action: 'reconcile', ...s.common, operationId: opId, expectedOperationVersion: r.operationVersion,
      state: 'applied' }, s.ctxA), 'self-reported success', 'INVALID_ARGS');
  }
  // 同一外部动作换号重登记仍拒
  fails(await s.prepare('op-leg-file-2', { targetRef: 'signup.md', payloadDigest: sha256Hex(body) }), 're-ID', 'DUPLICATE_ACTION');
});

test('P0 external file: new file: targets carry an explicit type marker; unmarked legacy file:-prefixed aliases are never read or treated as files', async t => {
  const s = await setup(t, 'p0mark', 'sess-p0-mark');
  const body = 'marked-bytes';
  writeProjectFile(s.env, 'docs/marked.md', body);
  writeProjectFile(s.env, 'docs/alias.md', body);
  const targetRow = async opId => JSON.parse((await s.env.m.dbExec(s.board.dbPath,
    'SELECT target_ref FROM resume_operation_v4 WHERE operation_id = ?', [opId])).rows[0].target_ref);

  // 新登记的 file: 目标：内部记录带类型标记；对外仍只给 targetRef 原文
  const prep = await s.prepare('op-mark-new', { targetRef: 'file:docs/marked.md', payloadDigest: sha256Hex(body) });
  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.deepEqual(await targetRow('op-mark-new'), { targetRef: 'file:docs/marked.md', targetType: 'project_file' });
  assert.equal(prep.targetRef, 'file:docs/marked.md');
  assert.equal(JSON.stringify(prep).includes('project_file'), false, 'marker stays internal');
  // 旧短引用写法不带标记
  await s.prepare('op-mark-plain', { targetRef: 'svc-1', payloadDigest: sha256Hex('svc') });
  assert.deepEqual(await targetRow('op-mark-plain'), { targetRef: 'svc-1' });

  // 模拟 0.12.1 前登记的旧别名：短引用碰巧是 file:docs/alias.md，内部记录没有标记（旧规则允许冒号）。
  // 现场文件字节与登记完全一致也不能认定为文件：不读、不收口，标 unknown 并给人工核实步骤
  await s.prepare('op-mark-old', { targetRef: 'file:docs/alias.md', payloadDigest: sha256Hex(body) });
  await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?',
    [JSON.stringify({ targetRef: 'file:docs/alias.md' }), 'op-mark-old']);
  const readsBefore = s.env.m.raw.fsCalls.filter(c => c.op === 'read' && c.path === 'docs/alias.md').length;
  const old = await s.reconcile('op-mark-old', 1);
  assert.equal(old.ok, true, JSON.stringify(old));
  assert.deepEqual([old.state, old.verification, old.reason], ['unknown', 'not_verifiable', 'NO_TRUSTED_QUERY']);
  assert.notEqual(old.verification, 'file_matches');
  assert.equal(s.env.m.raw.fsCalls.filter(c => c.op === 'read' && c.path === 'docs/alias.md').length, readsBefore,
    'unmarked legacy alias must not be read');
  assert.match(old.nextAction, /人工核实/);
  // 再核一次仍是 unknown，版本不动，不改写历史
  const old2 = await s.reconcile('op-mark-old', old.operationVersion);
  assert.deepEqual([old2.state, old2.operationVersion], ['unknown', old.operationVersion]);
  assert.deepEqual(await targetRow('op-mark-old'), { targetRef: 'file:docs/alias.md' }, 'reconcile never rewrites the stored target');

  // 标记被改成别的类型：同样不认、不读
  await s.prepare('op-mark-bad', { targetRef: 'file:docs/marked.md', payloadDigest: sha256Hex('other-bytes') });
  await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?',
    [JSON.stringify({ targetRef: 'file:docs/marked.md', targetType: 'url' }), 'op-mark-bad']);
  const bad = await s.reconcile('op-mark-bad', 1);
  assert.deepEqual([bad.state, bad.verification, bad.reason], ['unknown', 'not_verifiable', 'NO_TRUSTED_QUERY']);

  // 带标记的新登记照常按字节核实收口
  const ok = await s.reconcile('op-mark-new', 1);
  assert.deepEqual([ok.state, ok.verification], ['applied', 'file_matches']);
});

// ===== 0.12.1 审查阻塞 B1：敏感文件与路径段（登记、核实、旧记录都不读） =====

const readsOf = (env, p) => env.m.raw.fsCalls.filter(c => c.op === 'read' && (p === undefined || c.path === p)).length;

test('P0 B1: credential/secret/token files and dirs (case and separator variants) are refused at prepare and never read; old records are not read; ordinary files still verify', async t => {
  const s = await setup(t, 'p0b1', 'sess-p0-b1');
  const sensitive = [
    // 上轮审查实测三例
    'config/client_secret.json', 'config/service-account.json', 'tokens/access.json',
    // 大小写、分隔、驼峰变体
    'Config/Client-Secret.JSON', 'config/clientSecret.json', 'CLIENT_SECRET.json', 'client.secret.json', 'clientsecret.json',
    'client_secret_1234.apps.googleusercontent.com.json', 'serviceAccountKey.json', 'gcp/Service_Account.json', 'firebase-adminsdk-ab12c.json',
    'TOKENS/a.json', 'auth/tokens/x.json', 'access-token.txt', 'AccessToken.json', 'github_token', 'refresh.token', 'api_keys.yaml', 'apiKey.txt',
    'private-key.txt', 'id_ed25519', 'Secrets/plan.md', 'client-secrets/x.json', 'service_accounts/a.json', 'passwords.txt', 'kubeconfig',
    'keystore.jks', 'prod.env', 'ssh/config', 'certs/my.pem', 'credentials.yml', 'creds/a.json',
  ];
  const readsBefore = readsOf(s.env);
  for (const [i, rel] of sensitive.entries()) {
    writeProjectFile(s.env, rel, 'synthetic-secret-bytes');
    const res = await s.prepare(`op-b1-${i}`, { targetRef: `file:${rel}`, payloadDigest: sha256Hex('synthetic-secret-bytes') });
    fails(res, `sensitive ${rel}`, 'INVALID_ARGS');
    assert.equal(res.field, 'targetRef', rel);
  }
  // 旧写法里像单个文件名的同样查（按约定它会被当根目录文件核实）
  for (const [i, ref] of ['client_secret.json', 'serviceAccount.json', 'access-token.txt', 'Client-Secret.JSON'].entries()) {
    fails(await s.prepare(`op-b1-legacy-${i}`, { targetRef: ref, payloadDigest: sha256Hex('synthetic-secret-bytes') }), `legacy ${ref}`, 'INVALID_ARGS');
  }
  assert.equal(readsOf(s.env), readsBefore, 'refused targets are never read');

  // 已有记录（旧规则下登记进来的）：带标记的新写法和旧单文件名都不读，标 not_verifiable / SENSITIVE_PATH，不收口
  const legacyRows = [
    ['op-b1-old-file', 'file:config/client_secret.json', { targetRef: 'file:config/client_secret.json', targetType: 'project_file' }],
    ['op-b1-old-tok', 'file:tokens/access.json', { targetRef: 'file:tokens/access.json', targetType: 'project_file' }],
    ['op-b1-old-legacy', 'client_secret.json', { targetRef: 'client_secret.json' }],
  ];
  for (const [i, [opId, , stored]] of legacyRows.entries()) {
    // 先用正常目标登记，再把内部记录改成旧版本可能留下的敏感目标（模拟升级前数据）
    const prep = await s.prepare(opId, { targetRef: `file:docs/placeholder-${i}.md`, payloadDigest: sha256Hex(`placeholder-${i}`) });
    assert.equal(prep.ok, true, JSON.stringify(prep));
    await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?', [JSON.stringify(stored), opId]);
  }
  writeProjectFile(s.env, 'client_secret.json', 'synthetic-secret-bytes');
  const readsOld = readsOf(s.env);
  for (const [opId, ref] of legacyRows) {
    const r = await s.reconcile(opId, 1);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.state, r.verification, r.reason], ['unknown', 'not_verifiable', 'SENSITIVE_PATH'], ref);
    assert.notEqual(r.state, 'applied');
    noLeak(r, ['synthetic-secret-bytes'], ref);
  }
  assert.equal(readsOf(s.env), readsOld, 'old sensitive records are never read');

  // 普通项目文件不误伤：照常登记、读取、核实收口
  const ordinary = ['src/auth/password-reset.tsx', 'design-tokens.json', 'src/token_utils.js', 'src/tokenizer.js', 'docs/secretary-notes.md',
    'keyboard.md', 'docs/api.md', 'src/services/account.ts', 'src/AuthForm.tsx', 'docs/monkey.png'];
  for (const [i, rel] of ordinary.entries()) {
    const bytes = `ordinary-${i}`;
    writeProjectFile(s.env, rel, bytes);
    const prep = await s.prepare(`op-b1-ok-${i}`, { targetRef: `file:${rel}`, payloadDigest: sha256Hex(bytes) });
    assert.equal(prep.ok, true, `${rel}: ${JSON.stringify(prep)}`);
    const before = readsOf(s.env, rel);
    const r = await s.reconcile(`op-b1-ok-${i}`, 1);
    assert.deepEqual([r.state, r.verification], ['applied', 'file_matches'], rel);
    assert.equal(readsOf(s.env, rel), before + 1, `${rel} is read exactly once`);
  }
  const legacyOk = await s.prepare('op-b1-ok-legacy', { targetRef: 'README.md', payloadDigest: sha256Hex('readme') });
  assert.equal(legacyOk.ok, true, JSON.stringify(legacyOk));
});

// ===== 0.12.1 复审 B1：大小写、分隔写法统一判定（不依赖驼峰拆词）；常规源码不误伤 =====

test('P0 B1 recheck: all-lower/all-upper/mixed-case/separator variants of sensitive names are refused for new and old registrations with zero reads; src/auth.ts-style source files still verify', async t => {
  const s = await setup(t, 'p0b1c', 'sess-p0-b1c');
  const bytes = 'synthetic-credential-bytes';
  const digest = sha256Hex(bytes);
  const sensitive = [
    // 复审实测绕过的写法
    'config/serviceaccountkey.json', 'config/SERVICEACCOUNTKEY.JSON', 'ToKens/access.json',
    // 同一说法的其他大小写与分隔写法
    'config/ServiceAccountKey.Json', 'config/service.account.key.json', 'config/SeRvIcE-aCcOuNt.json', 'config/serviceAccountKey.json',
    'tOkEnS/a.json', 'TOKEN/a.json', 'Secret/x.md', 'SECRETS/x.md', 'Creds/a.json', 'KEYS/a.txt', 'Ssh/config', 'private_keys/a.txt', 'PrivateKeys/a.txt',
    'clientsecret.json', 'CLIENTSECRET.JSON', 'Client_Secret.json', 'client--secret.json', 'cLiEnT.sEcReT.json',
    'ACCESSTOKEN.txt', 'accesstoken.json', 'Refresh_Token.json', 'authtoken', 'apikey.txt', 'APIKEY', 'Api-Key.yml', 'PRIVATEKEY.txt', 'privatekey.pem',
    'GITHUBTOKEN', 'githubtoken.txt', 'GitHub_Token.json', 'PASSWORD.txt', 'Passwords', 'db_password.txt', 'AUTH.json', 'auth.yaml', 'Token.txt', 'KEYS.yml',
    'ID_RSA', 'IdRsa.pub', 'id-ed25519', 'Credentials.JSON', 'mycredentials.ini', 'KubeConfig', 'Prod.ENV', 'My.PEM', 'store.Keystore',
    'Firebase-AdminSDK-x.json', 'mysecret.json', 'Secret_Config.yaml', 'nested/ok/SERVICE_ACCOUNT/a.json', 'nested/ToKeNs/b.json',
  ];
  const readsStart = readsOf(s.env);
  for (const [i, rel] of sensitive.entries()) {
    writeProjectFile(s.env, rel, bytes);
    const res = await s.prepare(`op-c-${i}`, { targetRef: `file:${rel}`, payloadDigest: digest });
    fails(res, `sensitive ${rel}`, 'INVALID_ARGS');
    assert.equal(res.field, 'targetRef', rel);
  }
  // 旧写法（单个文件名）同样挡
  for (const [i, ref] of ['serviceaccountkey.json', 'SERVICEACCOUNTKEY.JSON', 'GITHUBTOKEN.txt', 'AUTH.json', 'Api-Key.yml', 'clientsecret.json'].entries()) {
    fails(await s.prepare(`op-c-legacy-${i}`, { targetRef: ref, payloadDigest: digest }), `legacy ${ref}`, 'INVALID_ARGS');
  }
  assert.equal(readsOf(s.env), readsStart, 'no sensitive variant is read at registration');

  // 旧登记（模拟旧版本按旧规则收进来的记录）：核实时零读，SENSITIVE_PATH，不收口；故意给对的摘要，也不能借此读文件
  const oldRows = [
    { targetRef: 'file:config/serviceaccountkey.json', targetType: 'project_file' },
    { targetRef: 'file:config/SERVICEACCOUNTKEY.JSON', targetType: 'project_file' },
    { targetRef: 'file:ToKens/access.json', targetType: 'project_file' },
    { targetRef: 'GitHubToken.txt' },
    { targetRef: 'AUTH.json' },
  ];
  writeProjectFile(s.env, 'GitHubToken.txt', bytes);
  for (const [i, stored] of oldRows.entries()) {
    const opId = `op-c-old-${i}`;
    assert.equal((await s.prepare(opId, { targetRef: `file:docs/c-placeholder-${i}.md`, payloadDigest: sha256Hex(`c-${i}`) })).ok, true);
    await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?', [JSON.stringify(stored), opId]);
  }
  const readsOld = readsOf(s.env);
  for (const [i, stored] of oldRows.entries()) {
    const r = await s.reconcile(`op-c-old-${i}`, 1);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.state, r.verification, r.reason], ['unknown', 'not_verifiable', 'SENSITIVE_PATH'], stored.targetRef);
    noLeak(r, [bytes], stored.targetRef);
  }
  assert.equal(readsOf(s.env), readsOld, 'old sensitive records are never read');

  // 正例：常规源码与普通文件照常登记、各读一次、核实收口
  const ordinary = ['src/auth.ts', 'src/auth.js', 'src/Auth.tsx', 'lib/auth.py', 'src/AUTH.TS', 'src/useAuth.ts', 'src/AuthProvider.tsx',
    'src/authentication/login.ts', 'src/keys.ts', 'src/TokenUtils.ts', 'src/tokenizer/index.ts', 'src/ResetPassword.tsx', 'src/password-reset.tsx',
    'styles/design-tokens.json', 'docs/Secretary.md', 'src/KeyboardShortcuts.ts', 'src/apiClient.ts', 'docs/keyword-list.md', 'config/app.json',
    'src/services/account.ts'];
  for (const [i, rel] of ordinary.entries()) {
    const body = `ordinary-c-${i}`;
    writeProjectFile(s.env, rel, body);
    const prep = await s.prepare(`op-c-ok-${i}`, { targetRef: `file:${rel}`, payloadDigest: sha256Hex(body) });
    assert.equal(prep.ok, true, `${rel}: ${JSON.stringify(prep)}`);
    const before = readsOf(s.env, rel);
    const r = await s.reconcile(`op-c-ok-${i}`, 1);
    assert.deepEqual([r.state, r.verification], ['applied', 'file_matches'], rel);
    assert.equal(readsOf(s.env, rel), before + 1, `${rel} is read exactly once`);
  }
  const legacyAuth = await s.prepare('op-c-ok-legacy', { targetRef: 'auth.ts', payloadDigest: sha256Hex('legacy-auth') });
  assert.equal(legacyAuth.ok, true, JSON.stringify(legacyAuth));
});

// ===== 0.12.1 统一判定（B1-1 放宽回归、B1-2 源码误拦）：历次失败全集、近似凭据名对照、旧库零读 =====

test('P0 B1 unify: every historical bypass and loosening is refused (new, legacy, old DB rows, zero reads); token/key/auth-named plain source files verify; near-credential look-alikes stay refused', async t => {
  const s = await setup(t, 'p0b1u', 'sess-p0-b1u');
  const bytes = 'synthetic-unify-bytes';
  const digest = sha256Hex(bytes);
  // 历次审查的全部失败样本 + 上一版规则会放过的同类
  const sensitive = [
    // 首轮 verdict B1
    'config/client_secret.json', 'config/service-account.json', 'tokens/access.json',
    // recheck：大小写绕过
    'config/serviceaccountkey.json', 'config/SERVICEACCOUNTKEY.JSON', 'ToKens/access.json',
    // case-verdict B1-1：上一版放宽的
    'config/aws-creds.json', 'config/creds.prod.json', 'deploy/id_token.jwt',
    // 同类：creds 复合名、令牌结尾、JWT、多段与未知扩展名、强敏感词配源码扩展名
    'config/AWS_CREDS.JSON', 'config/Creds.Prod.Json', 'gcpcreds.yaml', 'creds-backup.tar', 'DEPLOY/ID-TOKEN.JWT', 'idtoken.json', 'session.jwt',
    'auth.jwt', 'id_token', 'access.token', 'github_token.bak', 'githubtoken.xyz', 'token.json', 'tokens.yaml', 'token', 'Token.TXT', 'token.ts.txt',
    'tokens.js.bak', 'token.d.ts', 'auth.json', 'AUTH.YML', 'keys.json', 'key.unknownext', 'password.txt', 'db_password.cfg', 'Passwd',
    'secrets.ts', 'credentials.py', 'creds.ts', 'apiKey.ts', 'clientSecret.js', 'token.env', 'prod.env.local', 'settings.env.example',
    'server.pem.bak', 'cert.key.old', 'my.secret', 'app.creds', 'id_rsa', 'ID_ED25519.PUB', 'id_custom',
    'config/serviceAccountKey.json', 'nested/Secrets/a.ts', 'nested/creds/a.ts', 'nested/KEYS/a.ts', 'nested/Credentials/a.md',
  ];
  const readsStart = readsOf(s.env);
  for (const [i, rel] of sensitive.entries()) {
    writeProjectFile(s.env, rel, bytes);
    const res = await s.prepare(`op-u-${i}`, { targetRef: `file:${rel}`, payloadDigest: digest });
    fails(res, `sensitive ${rel}`, 'INVALID_ARGS');
    assert.equal(res.field, 'targetRef', rel);
  }
  for (const [i, ref] of ['aws-creds.json', 'creds.prod.json', 'id_token.jwt', 'token.json', 'auth.json', 'secrets.ts', 'Token.TXT'].entries()) {
    fails(await s.prepare(`op-u-legacy-${i}`, { targetRef: ref, payloadDigest: digest }), `legacy ${ref}`, 'INVALID_ARGS');
  }
  assert.equal(readsOf(s.env), readsStart, 'no sensitive target is read at registration');

  // 旧数据库登记（模拟旧版本收进来的记录，含上一版会放过的三例）：核实零读、SENSITIVE_PATH、不收口
  const oldRows = ['file:config/aws-creds.json', 'file:config/creds.prod.json', 'file:deploy/id_token.jwt', 'file:config/serviceaccountkey.json',
    'file:ToKens/access.json', 'file:config/client_secret.json'].map(targetRef => ({ targetRef, targetType: 'project_file' }))
    .concat([{ targetRef: 'aws-creds.json' }, { targetRef: 'token.json' }]);
  writeProjectFile(s.env, 'aws-creds.json', bytes);
  for (const [i, stored] of oldRows.entries()) {
    const opId = `op-u-old-${i}`;
    assert.equal((await s.prepare(opId, { targetRef: `file:docs/u-placeholder-${i}.md`, payloadDigest: sha256Hex(`u-${i}`) })).ok, true);
    await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?', [JSON.stringify(stored), opId]);
  }
  const readsOld = readsOf(s.env);
  for (const [i, stored] of oldRows.entries()) {
    const r = await s.reconcile(`op-u-old-${i}`, 1);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual([r.state, r.verification, r.reason], ['unknown', 'not_verifiable', 'SENSITIVE_PATH'], stored.targetRef);
    noLeak(r, [bytes], stored.targetRef);
  }
  assert.equal(readsOf(s.env), readsOld, 'old sensitive DB rows are never read');

  // 正例：直接以 token / tokens / key / auth / password 命名的普通源码，及历次已通过的普通文件
  const ordinary = ['src/token.py', 'src/token.ts', 'src/tokens.js', 'src/Token.tsx', 'lib/TOKENS.RB', 'src/token.go', 'src/auth.ts', 'src/auth.js',
    'src/keys.ts', 'src/key.java', 'src/password.ts', 'src/ResetPassword.tsx', 'src/githubToken.ts', 'styles/design-tokens.json',
    'src/token_utils.js', 'src/password-reset.tsx', 'src/tokenizer.js', 'src/TokenUtils.ts', 'src/useAuth.ts', 'docs/Secretary.md',
    'src/KeyboardShortcuts.ts', 'docs/keyword-list.md', 'config/app.json', 'next-env.d.ts', 'vite.config.ts'];
  for (const [i, rel] of ordinary.entries()) {
    const body = `ordinary-u-${i}`;
    writeProjectFile(s.env, rel, body);
    const prep = await s.prepare(`op-u-ok-${i}`, { targetRef: `file:${rel}`, payloadDigest: sha256Hex(body) });
    assert.equal(prep.ok, true, `${rel}: ${JSON.stringify(prep)}`);
    const before = readsOf(s.env, rel);
    const r = await s.reconcile(`op-u-ok-${i}`, 1);
    assert.deepEqual([r.state, r.verification], ['applied', 'file_matches'], rel);
    assert.equal(readsOf(s.env, rel), before + 1, `${rel} is read exactly once`);
  }
  for (const [i, ref] of ['token.py', 'auth.ts', 'tokens.js'].entries()) {
    const ok = await s.prepare(`op-u-ok-legacy-${i}`, { targetRef: ref, payloadDigest: sha256Hex(`legacy-src-${i}`) });
    assert.equal(ok.ok, true, `${ref}: ${JSON.stringify(ok)}`);
  }
});

// ===== 0.12.1 B1 保守并集（matrix）：程序组合生成的拒/放回归矩阵 =====

const SEGMENT_OK = seg => /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/.test(seg) && !seg.endsWith('.');
const CASES = [s => s, s => s.toUpperCase(), s => s[0].toUpperCase() + s.slice(1),
  s => [...s].map((c, i) => (i % 2 ? c.toUpperCase() : c.toLowerCase())).join('')];
const REAL_CASES = CASES.slice(0, 3);

function buildRefuseMatrix() {
  const out = new Set();
  let n = 0;
  const add = name => { out.add(CASES[n % CASES.length](name)); n += 1; };
  // 1) 弱敏感名（口令、令牌、密钥、认证）以点为边界出现在任何位置：单独、首段、中间、末段、多段扩展、连续点、源码扩展后再接扩展
  const weak = ['password', 'passwords', 'passwd', 'token', 'tokens', 'key', 'keys', 'auth'];
  const dataExt = ['txt', 'json', 'bak', 'zzz'];
  const prefixes = ['db', 'prod', 'my-app'];
  for (const core of weak) {
    add(core);
    for (const ext of dataExt) add(`${core}.${ext}`);
    for (const p of prefixes) {
      add(`${p}.${core}`);
      for (const ext of dataExt) add(`${p}.${core}.${ext}`);
      add(`${p}.${core}.json.bak`);
      add(`${p}..${core}.txt`);
      add(`${p}.${core}.ts`);
    }
    add(`${core}.ts.bak`);
    add(`${core}.py.txt`);
    add(`a.b.${core}.c.json`);
  }
  // 2) 以 token / password(s) / passwd 收尾的复合名，各种分隔（含无分隔、连续分隔），有无扩展、前面再带点分前缀
  for (const core of ['token', 'password', 'passwords', 'passwd']) {
    for (const p of ['db', 'github', 'prod2']) {
      for (const sep of ['_', '-', '__', '-_', '']) {
        for (const ext of ['', '.txt', '.json', '.bak']) add(`${p}${sep}${core}${ext}`);
        add(`env.${p}${sep}${core}.yaml`);
      }
    }
  }
  // 3) 强敏感说法：任何扩展名（含源码扩展名）、任何位置、各种分隔
  const strong = [['client', 'secret'], ['service', 'account'], ['access', 'token'], ['refresh', 'token'], ['api', 'key'],
    ['private', 'key'], ['secret'], ['credentials'], ['creds'], ['kubeconfig']];
  for (const words of strong) {
    for (const sep of ['_', '-', '.', '', '__']) {
      const core = words.join(sep);
      for (const ext of ['ts', 'py', 'json', 'txt']) add(`${core}.${ext}`);
      add(core);
      add(`prod.${core}.json`);
      add(`aws_${core}.ts`);
      add(`x.${core}.y.bak`);
    }
  }
  // 4) id_token、私钥、敏感扩展名（含多段扩展名中间段）
  for (const name of ['id_token', 'id-token.jwt', 'prod.id_token.json', 'session.jwt', 'id_rsa', 'id_ed25519.pub', 'idrsa', 'server.pem',
    'server.pem.bak', 'prod.env', 'prod.env.local', 'settings.env.example', 'cert.key.old', 'store.keystore', 'data.sqlite', 'app.db',
    'x.token', 'x.secret', 'x.creds', 'id_custom']) add(name);
  return [...out].map(name => ({ rel: name }));
}

function buildRefuseDirs() {
  const dirs = ['tokens', 'token', 'secrets', 'secret', 'creds', 'credentials', 'keys', 'key', 'ssh', 'private_keys', 'private-keys',
    'passwords', 'password', 'passwd', 'client_secrets', 'service-accounts', 'gnupg', 'vendor', 'node_modules'];
  const out = [];
  dirs.forEach((dir, i) => {
    const d = CASES[i % CASES.length](dir);
    out.push({ rel: `${d}/a.ts` }, { rel: `src/${d}/readme.md` }, { rel: `a/b/${d}/c.json` });
  });
  return out;
}

function buildAllowMatrix() {
  const out = new Set();
  // 历次已通过的普通文件，各种目录前缀与常见大小写
  const normals = ['design-tokens.json', 'token_utils.js', 'password-reset.tsx', 'auth.ts', 'auth.js', 'keys.ts', 'token.py', 'token.ts',
    'tokens.js', 'TokenUtils.ts', 'tokenizer.js', 'AuthForm.tsx', 'useAuth.ts', 'ResetPassword.tsx', 'githubToken.ts', 'keyboard.md',
    'monkey.png', 'Secretary.md', 'secretary-notes.md', 'api.md', 'apiClient.ts', 'next-env.d.ts', 'vite.config.ts', 'README.md', 'app.json',
    'KeyboardShortcuts.ts', 'keyword-list.md'];
  for (const name of normals) {
    for (const dir of ['', 'src/', 'packages/web/src/', 'src/auth/']) out.add(`${dir}${name}`);
    out.add(name.toUpperCase());
  }
  // 普通源码例外：弱敏感名 + 源码扩展名，恰好两段
  const weak = ['password', 'passwords', 'passwd', 'token', 'tokens', 'key', 'keys', 'auth'];
  for (const [i, core] of weak.entries()) {
    for (const ext of ['ts', 'js', 'py', 'go', 'tsx', 'java']) out.add(`src/${REAL_CASES[i % REAL_CASES.length](core)}.${ext}`);
  }
  // 近似凭据名但不是凭据（词边界不对、只是包含字母）
  for (const name of ['keynote.md', 'turkey.json', 'donkey.txt', 'monkey.yaml', 'authorize.ts', 'authentication.md', 'passport.js',
    'passwordless.md', 'tokenomics.md', 'tokenize.py', 'broken.json', 'spoken.txt', 'author.json', 'keyword.txt', 'tokenizer.config.json',
    'designtokens.json', 'auth-flow.md', 'password-policy.md', 'key-concepts.md', 'token-usage.md']) {
    out.add(`docs/${name}`);
  }
  return [...out].map(rel => ({ rel }));
}

test('P0 B1 matrix: generated refuse/allow matrix (prefixes, middle/end positions, multi extensions, case, separators, dirs) + old DB rows zero reads + legacy single names', async t => {
  const s = await setup(t, 'p0mx', 'sess-p0-mx', { maxOperations: 2000 });
  const refuse = [...buildRefuseMatrix(), ...buildRefuseDirs(),
    // 本轮复审实测回归
    { rel: 'config/db.password.txt' }, { rel: 'config/prod.github_token.json' }, { rel: 'deploy/prod.db_password.txt' }];
  const allow = buildAllowMatrix();
  assert.ok(refuse.length >= 400, `refuse matrix size ${refuse.length}`);
  assert.ok(allow.length >= 150, `allow matrix size ${allow.length}`);
  for (const { rel } of [...refuse, ...allow]) {
    assert.ok(rel.split('/').every(SEGMENT_OK), `generated path must be a valid project path so the verdict comes from the sensitive rule: ${rel}`);
  }
  const digest = sha256Hex('matrix-bytes');
  const readsStart = readsOf(s.env);
  let n = 0;
  const wrong = [];
  for (const { rel } of refuse) {
    const res = await s.prepare(`op-mx-r-${n += 1}`, { targetRef: `file:${rel}`, payloadDigest: digest });
    if (!(res.ok === false && res.errorCode === 'INVALID_ARGS' && res.field === 'targetRef')) wrong.push(`should refuse: ${rel} -> ${JSON.stringify(res)}`);
  }
  for (const { rel } of allow) {
    const res = await s.prepare(`op-mx-a-${n += 1}`, { targetRef: `file:${rel}`, payloadDigest: sha256Hex(`allow-${rel}`) });
    if (res.ok !== true) wrong.push(`should allow: ${rel} -> ${JSON.stringify(res)}`);
  }
  assert.deepEqual(wrong, [], `${wrong.length} matrix mismatches`);
  assert.equal(readsOf(s.env), readsStart, 'registration never reads');

  // 旧写法（单个文件名）：可写成旧写法的拒/放样本
  const legacyFit = rel => !rel.includes('/') && rel.length <= 32 && /^[A-Za-z0-9_-][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z0-9]{1,10}$/.test(rel);
  const legacyRefuse = refuse.map(r => r.rel).filter(legacyFit).filter((_, i) => i % 3 === 0);
  const legacyAllow = allow.map(r => r.rel).filter(legacyFit);
  assert.ok(legacyRefuse.length >= 40 && legacyAllow.length >= 10);
  for (const ref of legacyRefuse) {
    const res = await s.prepare(`op-mx-lr-${n += 1}`, { targetRef: ref, payloadDigest: digest });
    if (res.ok !== false || res.errorCode !== 'INVALID_ARGS') wrong.push(`legacy should refuse: ${ref}`);
  }
  for (const ref of legacyAllow) {
    const res = await s.prepare(`op-mx-la-${n += 1}`, { targetRef: ref, payloadDigest: sha256Hex(`legacy-${ref}`) });
    if (res.ok !== true) wrong.push(`legacy should allow: ${ref} -> ${JSON.stringify(res)}`);
  }
  assert.deepEqual(wrong, []);

  // 旧数据库记录：抽取拒绝矩阵样本（带标记新写法 + 旧单文件名），写入合成文件后核实——零读、SENSITIVE_PATH
  const oldSamples = refuse.filter((_, i) => i % 9 === 0).map(r => ({ targetRef: `file:${r.rel}`, targetType: 'project_file', rel: r.rel }))
    .concat(legacyRefuse.filter((_, i) => i % 4 === 0).map(ref => ({ targetRef: ref, rel: ref })));
  assert.ok(oldSamples.length >= 50);
  const oldIds = [];
  for (const [i, sample] of oldSamples.entries()) {
    try { writeProjectFile(s.env, sample.rel, 'old-row-bytes'); } catch { /* 大小写不敏感的盘上与已有目录同名：不影响零读断言 */ }
    const opId = `op-mx-old-${i}`;
    const prep = await s.prepare(opId, { targetRef: `file:docs/mx-placeholder-${i}.md`, payloadDigest: sha256Hex(`mx-${i}`) });
    assert.equal(prep.ok, true, JSON.stringify(prep));
    const stored = sample.targetType ? { targetRef: sample.targetRef, targetType: sample.targetType } : { targetRef: sample.targetRef };
    await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?', [JSON.stringify(stored), opId]);
    oldIds.push([opId, sample.targetRef]);
  }
  const readsOld = readsOf(s.env);
  for (const [opId, ref] of oldIds) {
    const r = await s.reconcile(opId, 1);
    if (!(r.ok === true && r.state === 'unknown' && r.verification === 'not_verifiable' && r.reason === 'SENSITIVE_PATH')) {
      wrong.push(`old row should be SENSITIVE_PATH: ${ref} -> ${JSON.stringify(r)}`);
    }
  }
  assert.deepEqual(wrong, []);
  assert.equal(readsOf(s.env), readsOld, 'old sensitive DB rows are never read');

  // 放行样本真实可核实：抽样写合成文件、核实收口、各读一次
  const verifySample = allow.filter((_, i) => i % 7 === 0).map(r => r.rel);
  for (const [i, rel] of verifySample.entries()) {
    const body = `mx-ok-${i}`;
    writeProjectFile(s.env, `verify${i}/${rel}`, body);
    const opId = `op-mx-v-${i}`;
    assert.equal((await s.prepare(opId, { targetRef: `file:verify${i}/${rel}`, payloadDigest: sha256Hex(body) })).ok, true, rel);
    const before = readsOf(s.env, `verify${i}/${rel}`);
    const r = await s.reconcile(opId, 1);
    assert.deepEqual([r.state, r.verification], ['applied', 'file_matches'], rel);
    assert.equal(readsOf(s.env, `verify${i}/${rel}`), before + 1, rel);
  }
});

// ===== 0.12.1 审查阻塞 B2：同一文件 + 同一字节，新旧写法不得重复登记 =====

test('P0 B2: signup.md and file:signup.md with the same digest are one action both ways, across upgrade data, retries and old aliases; a different digest is still allowed', async t => {
  const s = await setup(t, 'p0b2', 'sess-p0-b2');
  const body = 'signup-bytes';
  const digest = sha256Hex(body);
  writeProjectFile(s.env, 'signup.md', body);
  const opRow = async opId => (await s.env.m.dbExec(s.board.dbPath,
    'SELECT action_key, payload_digest, target_ref, state, operation_version FROM resume_operation_v4 WHERE operation_id = ?', [opId])).rows[0];

  // 旧写法 → 核实收口 → 新写法换号同摘要：拒，不再读文件
  assert.equal((await s.prepare('op-b2-old', { targetRef: 'signup.md', payloadDigest: digest })).ok, true);
  const rec = await s.reconcile('op-b2-old', 1);
  assert.deepEqual([rec.state, rec.verification], ['applied', 'file_matches']);
  const reads = readsOf(s.env, 'signup.md');
  fails(await s.prepare('op-b2-new', { targetRef: 'file:signup.md', payloadDigest: digest }), 'file: after legacy', 'DUPLICATE_ACTION');
  fails(await s.prepare('op-b2-new2', { targetRef: 'file:signup.md', payloadDigest: `sha256:${digest}` }), 'prefixed digest', 'DUPLICATE_ACTION');
  fails(await s.prepare('op-b2-old2', { targetRef: 'signup.md', payloadDigest: digest }), 'legacy re-ID', 'DUPLICATE_ACTION');
  assert.equal(readsOf(s.env, 'signup.md'), reads, 'refused registrations do not read the file');
  // 原记录与回执不动；同号原样重发是重放，同号换写法是参数变了
  const kept = await opRow('op-b2-old');
  assert.deepEqual([kept.state, Number(kept.operation_version)], ['applied', rec.operationVersion]);
  assert.deepEqual(JSON.parse(kept.target_ref), { targetRef: 'signup.md' }, 'legacy target stays as registered (not rewritten)');
  const replay = await s.prepare('op-b2-old', { targetRef: 'signup.md', payloadDigest: digest });
  assert.deepEqual([replay.ok, replay.replayed, replay.state], [true, true, 'applied']);
  fails(await s.prepare('op-b2-old', { targetRef: 'file:signup.md', payloadDigest: digest }), 'same id other spelling', 'IDEMPOTENCY_CONFLICT');

  // 反方向：新写法先登记，旧写法再登记
  const f1 = await s.prepare('op-b2-f1', { targetRef: 'file:other.md', payloadDigest: sha256Hex('other') });
  assert.equal(f1.ok, true, JSON.stringify(f1));
  fails(await s.prepare('op-b2-f2', { targetRef: 'other.md', payloadDigest: sha256Hex('other') }), 'legacy after file:', 'DUPLICATE_ACTION');

  // 同一文件、另一份字节：合法的另一个动作
  const v2 = await s.prepare('op-b2-v2', { targetRef: 'file:signup.md', payloadDigest: sha256Hex('signup-bytes-v2') });
  assert.deepEqual([v2.ok, v2.state], [true, 'prepared']);
  // 子目录文件没有旧写法，照常按自身指纹防重
  assert.equal((await s.prepare('op-b2-sub', { targetRef: 'file:docs/signup.md', payloadDigest: digest })).ok, true);
  fails(await s.prepare('op-b2-sub2', { targetRef: 'file:docs/signup.md', payloadDigest: digest }), 'subdir re-ID', 'DUPLICATE_ACTION');

  // 升级前入库的旧记录：action_key 是旧写法原文算的（= 当时的 payload_digest）。新旧写法再登记都拒；旧记录照旧按文件核实
  writeProjectFile(s.env, 'up.md', 'up-bytes');
  assert.equal((await s.prepare('op-b2-up', { targetRef: 'up.md', payloadDigest: sha256Hex('up-bytes') })).ok, true);
  await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET action_key = payload_digest WHERE operation_id = ?', ['op-b2-up']);
  const up = await opRow('op-b2-up');
  assert.equal(up.action_key, up.payload_digest);
  fails(await s.prepare('op-b2-up-new', { targetRef: 'file:up.md', payloadDigest: sha256Hex('up-bytes') }), 'file: vs pre-upgrade legacy row', 'DUPLICATE_ACTION');
  fails(await s.prepare('op-b2-up-old', { targetRef: 'up.md', payloadDigest: sha256Hex('up-bytes') }), 'legacy vs pre-upgrade legacy row', 'DUPLICATE_ACTION');
  const upRec = await s.reconcile('op-b2-up', 1);
  assert.deepEqual([upRec.state, upRec.verification], ['applied', 'file_matches'], 'pre-upgrade legacy row keeps its verification semantics');

  // 没标记的旧 file:xxx 别名：再登记同一写法同摘要也拒（指纹一致），但旧记录仍不当文件、不读
  writeProjectFile(s.env, 'docs/alias2.md', 'alias-bytes');
  await s.prepare('op-b2-alias', { targetRef: 'file:docs/alias2.md', payloadDigest: sha256Hex('alias-bytes') });
  await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET target_ref = ? WHERE operation_id = ?',
    [JSON.stringify({ targetRef: 'file:docs/alias2.md' }), 'op-b2-alias']);
  fails(await s.prepare('op-b2-alias2', { targetRef: 'file:docs/alias2.md', payloadDigest: sha256Hex('alias-bytes') }), 'old alias re-ID', 'DUPLICATE_ACTION');
  const aliasReads = readsOf(s.env, 'docs/alias2.md');
  const aliasRec = await s.reconcile('op-b2-alias', 1);
  assert.deepEqual([aliasRec.state, aliasRec.reason], ['unknown', 'NO_TRUSTED_QUERY']);
  assert.equal(readsOf(s.env, 'docs/alias2.md'), aliasReads);

  // 非文件别名照旧：同引用同摘要换号拒，不同引用可登记
  assert.equal((await s.prepare('op-b2-svc', { targetRef: 'ext-svc-1', payloadDigest: digest })).ok, true);
  fails(await s.prepare('op-b2-svc2', { targetRef: 'ext-svc-1', payloadDigest: digest }), 'alias re-ID', 'DUPLICATE_ACTION');
});

test('P0 B2: cross-generation and concurrent read-then-insert races cannot register the same file action twice', async t => {
  const s = await setup(t, 'p0b2r', 'sess-p0-b2r-a');
  const body = 'race-bytes';
  writeProjectFile(s.env, 'gen.md', body);
  writeProjectFile(s.env, 'race.md', body);
  writeProjectFile(s.env, 'race2.md', body);
  const countKeys = async ids => Number((await s.env.m.dbExec(s.board.dbPath,
    `SELECT COUNT(*) AS n FROM resume_operation_v4 WHERE operation_id IN (${ids.map(() => '?').join(', ')})`, ids)).rows[0].n);

  // 竞争一：外层读完「没有重复」后、提交前，另一个后台用旧写法登记同一文件同一字节
  const iso2 = s.env.spawn();
  let nested = null;
  s.env.onNextDbBatch(async request => {
    if (!JSON.stringify(request.statements ?? []).includes('INSERT INTO resume_operation_v4')) return true;
    nested = await iso2.call('board_checkpoint', { action: 'prepare', ...s.common, operationId: 'op-race-b', kind: 'external',
      payload: { targetRef: 'race.md', payloadDigest: sha256Hex(body) } }, s.ctxA);
    return false;
  });
  const outer = await s.prepare('op-race-a', { targetRef: 'file:race.md', payloadDigest: sha256Hex(body) });
  assert.equal(nested?.ok, true, JSON.stringify(nested));
  fails(outer, 'concurrent file: vs legacy', 'DUPLICATE_ACTION');
  assert.equal(await countKeys(['op-race-a', 'op-race-b']), 1);

  // 竞争二：插进来的是升级前版本写的旧记录（指纹按旧写法原文算）——同样拒
  s.env.onNextDbBatch(async request => {
    if (!JSON.stringify(request.statements ?? []).includes('INSERT INTO resume_operation_v4')) return true;
    nested = await iso2.call('board_checkpoint', { action: 'prepare', ...s.common, operationId: 'op-race-d', kind: 'external',
      payload: { targetRef: 'race2.md', payloadDigest: sha256Hex(body) } }, s.ctxA);
    await s.env.m.dbExec(s.board.dbPath, 'UPDATE resume_operation_v4 SET action_key = payload_digest WHERE operation_id = ?', ['op-race-d']);
    return false;
  });
  const outer2 = await s.prepare('op-race-c', { targetRef: 'file:race2.md', payloadDigest: sha256Hex(body) });
  assert.equal(nested?.ok, true, JSON.stringify(nested));
  fails(outer2, 'concurrent file: vs pre-upgrade legacy row', 'DUPLICATE_ACTION');
  assert.equal(await countKeys(['op-race-c', 'op-race-d']), 1);
  s.env.clearDbBatchHook();

  // 跨代：前任用旧写法登记，接手者换新写法登记同一动作 → 拒
  assert.equal((await s.prepare('op-gen-old', { targetRef: 'gen.md', payloadDigest: sha256Hex(body) })).ok, true);
  const cl = await s.env.claimWork(s.iso, { board: s.board, bindingId: s.bindingId, itemId: 'p0b2r', sessionId: 'sess-p0-b2r-b' });
  assert.equal(cl.ok, true, JSON.stringify(cl));
  const ctxB = s.env.m.ctxFor('sess-p0-b2r-b');
  const c2 = { ...s.common, generation: 2, expectedRevision: cl.revision };
  fails(await s.prepare('op-gen-new', { targetRef: 'file:gen.md', payloadDigest: sha256Hex(body) }, ctxB, c2), 'cross-generation file:', 'DUPLICATE_ACTION');
  fails(await s.prepare('op-gen-new2', { targetRef: 'gen.md', payloadDigest: sha256Hex(body) }, ctxB, c2), 'cross-generation legacy', 'DUPLICATE_ACTION');
  // 接手者核实前任那条：照旧按文件核实收口
  const r = await s.reconcile('op-gen-old', 1, ctxB, c2);
  assert.deepEqual([r.state, r.verification], ['applied', 'file_matches']);
});

test('P0 external file: after claim the new owner verifies the previous generation op; former owner and other sessions are refused', async t => {
  const s = await setup(t, 'p0gen', 'sess-p0-gen-a');
  const body = 'handover-bytes';
  writeProjectFile(s.env, 'out/handover.json', body);
  await s.prepare('op-gen', { targetRef: 'file:out/handover.json', payloadDigest: sha256Hex(body) });
  const cl = await s.env.claimWork(s.iso, { board: s.board, bindingId: s.bindingId, itemId: 'p0gen', sessionId: 'sess-p0-gen-b' });
  assert.equal(cl.ok, true, JSON.stringify(cl));
  const ctxB = s.env.m.ctxFor('sess-p0-gen-b');
  const ctxC = s.env.m.ctxFor('sess-p0-gen-c');
  fails(await s.reconcile('op-gen', 1), 'former owner reconcile');
  fails(await s.reconcile('op-gen', 1, ctxC, { ...s.common, generation: 2, expectedRevision: cl.revision }), 'other session reconcile');
  const before = await s.iso.call('board_read', { op: 'operation', bindingId: s.bindingId, itemId: 'p0gen', operationId: 'op-gen' }, ctxB);
  assert.deepEqual([before.state, before.operationVersion], ['prepared', 1], 'refused reconciles changed nothing');
  const rec = await s.reconcile('op-gen', 1, ctxB, { ...s.common, generation: 2, expectedRevision: cl.revision });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.deepEqual([rec.state, rec.verification, rec.generation], ['applied', 'file_matches', 1]);
});

// ===== 2. 手册发现与文字摘要 =====

function spawnWireHost(env) {
  let receive = null;
  const sent = [];
  let wireSeq = 0;
  const cindy = {
    library: req => env.m.host.library(req),
    fs: req => env.m.host.fs(req),
    onHostMessage(fn) { receive = fn; },
    async send(msg) { sent.push(msg); },
  };
  const sandbox = { cindy, TextEncoder, TextDecoder, URL, console, setTimeout, clearTimeout, crypto: globalThis.crypto };
  vm.runInNewContext(fs.readFileSync(MAIN_FILE, 'utf8').replace('{ taskBoards: true }', '{}'), sandbox, { filename: MAIN_FILE });
  assert.equal(typeof receive, 'function');
  return async (tool, args = {}, ctx) => {
    const callId = `p0-wire-${++wireSeq}`;
    env.m.raw.activeCalls.add(callId);
    await receive({ type: 'tool-call', callId, tool, args: { ...args, session_context: ctx } });
    const frame = sent.at(-1);
    assert.equal(frame.callId, callId);
    return { body: frame.result.structuredContent, text: frame.result.content[0].text };
  };
}

test('P0 manual discovery: board_open and handoff text carry the manual entry and per-topic pages; errors point to the error section; structured results unchanged', async t => {
  const env = createM114Env(t);
  const ctx = env.m.ctxFor('sess-p0-manual');
  const call = spawnWireHost(env);
  const opened = await call('board_open', {}, ctx);
  assert.equal(opened.body.ok, true);
  for (const needle of ['ghost_manual({ ghost_id: "task-whiteboard", path: "board" })', 'board/references/draw.md',
    'board/references/elements.md', 'board/references/collab.md', 'board/references/resume.md', 'board/references/modules.md', '第一次写板前先读全两页手册']) {
    assert.ok(opened.text.includes(needle), `board_open text must include ${needle}: ${opened.text}`);
  }
  assert.ok(!('manual' in opened.body) && !JSON.stringify(opened.body).includes('ghost_manual'), 'structured result carries no manual fields');
  assert.ok(!/已读|读过/.test(opened.text), 'does not pretend the agent has read the manual');

  const handoff = await call('board_read', { op: 'handoff' }, ctx);
  assert.equal(handoff.body.ok, true, JSON.stringify(handoff.body));
  assert.ok(handoff.text.includes('board/references/resume.md') && handoff.text.includes('ghost_manual'), handoff.text);

  const bad = await call('board_write', { writes: 'nope' }, ctx);
  assert.equal(bad.body.ok, false);
  assert.ok(bad.text.includes('出错了怎么办') && bad.text.includes('ghost_manual'), bad.text);

  // 文字摘要：字段提示与外部核实结果
  const fieldText = resultText('board_checkpoint', { ok: false, errorCode: 'INVALID_ARGS', field: 'targetRef', expected: 'file:相对路径', manual: MANUAL_PAGE });
  assert.ok(fieldText.includes('参数 targetRef') && fieldText.includes(MANUAL_PAGE), fieldText);
  const matchText = resultText('board_checkpoint', { ok: true, operationId: 'op-1', state: 'applied', syncState: 'none', safeNext: 'none', verification: 'file_matches' });
  assert.ok(matchText.includes('看不出是谁写的'), matchText);
  const unknownText = resultText('board_checkpoint', { ok: true, operationId: 'op-2', state: 'unknown', syncState: 'none', safeNext: 'manual_check',
    verification: 'not_verifiable', nextAction: '人工核实：打开目标' });
  assert.ok(unknownText.includes('结果未知') && unknownText.includes('人工核实'), unknownText);
  const opText = resultText('board_read', { ok: true, operationId: 'op-3', state: 'prepared', operationVersion: 1, safeNext: 'reconcile', kind: 'external' });
  assert.ok(opText.includes('file:') && opText.includes('reconcile'), opText);
});

test('P0 manual pages and tool descriptions point to the manual for every covered entry', () => {
  const ghost = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ghost.json'), 'utf8'));
  assert.equal(ghost.version, '0.22.0');
  const tools = new Map((ghost.tools ?? []).map(tool => [tool.name, tool]));
  for (const name of ['board_open', 'board_progress', 'board_checkpoint', 'board_comment_reply', 'board_comment_action', 'board_export']) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} declared`);
    assert.ok(/手册|ghost_manual|references\//.test(tool.description), `${name} description points to the manual`);
  }
  assert.match(tools.get('board_checkpoint').description, /file:/);
  const resume = fs.readFileSync(path.join(__dirname, '..', 'manual', 'board', 'references', 'resume.md'), 'utf8');
  assert.ok(resume.includes('Checking external operations'), 'resume.md documents external verification');
  for (const needle of ['file_matches', 'FILE_MISSING', 'NO_TRUSTED_QUERY', 'check it by hand']) assert.ok(resume.includes(needle), `resume.md mentions ${needle}`);
  const bridge = fs.readFileSync(path.join(__dirname, '..', 'manual', 'board', 'references', 'bridge.md'), 'utf8');
  for (const needle of ['freeSpot', 'own', 'snapshot', 'How an outside client writes', 'localGrant', 'Confirmation in daily use', 'confirmation each time',
    'A model cannot confirm for the user', 'exception for the test process only']) assert.ok(bridge.includes(needle), `bridge.md mentions ${needle}`);
  for (const needle of ['internal mark', 'does not treat them as files or read them', 'matching any one of them is enough', 'every dot', 'db.password.txt', 'prod.github_token.json']) {
    assert.ok(resume.includes(needle), `resume.md mentions ${needle}`);
  }
});

// ===== 3. 外部端自主写（plugin 侧） =====

test('P0 external client autonomy: status freeSpot, own flag, create → read back → versioned update → read back, idempotent replay, conflicts refused, field hints', async t => {
  const env = createM114Env(t);
  const { backend } = env.spawn();
  const project = env.m.raw.workdir;
  const op = (client, access, name, args = {}) => backend.externalOp({ client, project, access, op: name, args, deadlineAt: Date.now() + 30_000 });

  const st0 = await op('codex', 'rw', 'status');
  assert.equal(st0.ok, true, JSON.stringify(st0));
  assert.deepEqual(st0.freeSpot, { x: 0, y: 0 }, 'empty board: origin');

  const created = await op('codex', 'rw', 'write', { requestId: 'p0-create-0001', expectedSeq: st0.seq, text: '外部端第一块', x: st0.freeSpot.x, y: st0.freeSpot.y });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.snapshot, 'deferred', 'snapshot is marked deferred (the field the client reads)');
  assert.equal('snapshotDeferred' in created, false);
  const replay = await op('codex', 'rw', 'write', { requestId: 'p0-create-0001', expectedSeq: st0.seq, text: '外部端第一块', x: st0.freeSpot.x, y: st0.freeSpot.y });
  assert.deepEqual([replay.replayed, replay.id, replay.seq], [true, created.id, created.seq], 'same requestId replays');
  fails(await op('codex', 'rw', 'write', { requestId: 'p0-create-0001', expectedSeq: st0.seq, text: '改了', x: 0, y: 0 }), 'same id other args', 'IDEMPOTENCY_CONFLICT');

  const readCodex = await op('codex', 'rw', 'read', { limit: 50 });
  const mine = readCodex.elements.find(e => e.id === created.id);
  assert.deepEqual([mine.text, mine.own, mine.version], ['外部端第一块', true, created.version]);
  const readAgy = await op('agy', 'ro', 'read', {});
  assert.equal(readAgy.elements.find(e => e.id === created.id).own, false, 'other client sees own=false');

  const st1 = await op('codex', 'rw', 'status');
  assert.equal(st1.seq, created.seq);
  assert.ok(st1.freeSpot.y > st0.freeSpot.y, `freeSpot moves below existing content: ${JSON.stringify(st1.freeSpot)}`);
  assert.equal(Object.keys(st1).includes('elements'), false, 'status carries no board content');

  // 冲突一律拒，不盲重试
  const stale = await op('codex', 'rw', 'write', { requestId: 'p0-update-0001', expectedSeq: st0.seq, id: created.id, expectedVersion: created.version, text: 'x' });
  fails(stale, 'stale seq', 'SEQ_CONFLICT');
  assert.equal(stale.seq, st1.seq);
  fails(await op('codex', 'rw', 'write', { requestId: 'p0-update-0002', expectedSeq: st1.seq, id: created.id, expectedVersion: created.version + 5, text: 'x' }),
    'stale version', 'VERSION_CONFLICT');
  fails(await op('agy', 'rw', 'write', { requestId: 'p0-update-0003', expectedSeq: st1.seq, id: created.id, expectedVersion: created.version, text: 'x' }),
    'other client edit', 'NOT_OWNER');
  fails(await op('agy', 'ro', 'write', { requestId: 'p0-update-0004', expectedSeq: st1.seq, text: 'x', x: 0, y: 0 }), 'read-only', 'READ_ONLY');

  const updated = await op('codex', 'rw', 'write', { requestId: 'p0-update-0005', expectedSeq: st1.seq, id: created.id, expectedVersion: created.version, text: '改后的文字' });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.snapshot, 'deferred');
  const back = (await op('codex', 'rw', 'read', {})).elements.find(e => e.id === created.id);
  assert.deepEqual([back.text, back.version, back.own], ['改后的文字', updated.version, true]);

  // 参数错误带字段提示
  const badX = await op('codex', 'rw', 'write', { requestId: 'p0-create-0009', expectedSeq: updated.seq, text: 'x', x: '1', y: 0 });
  fails(badX, 'bad x', 'INVALID_ARGS');
  assert.deepEqual([badX.field, typeof badX.expected], ['x', 'string']);
  const badLimit = await op('codex', 'rw', 'read', { limit: 99 });
  assert.deepEqual([badLimit.errorCode, badLimit.field], ['INVALID_ARGS', 'limit']);
  const badKey = await op('codex', 'rw', 'read', { project: '/elsewhere' });
  assert.deepEqual([badKey.errorCode, badKey.field], ['INVALID_ARGS', 'project']);
});
