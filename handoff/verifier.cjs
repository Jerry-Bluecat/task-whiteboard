'use strict';

/**
 * H01 / H05 Read-Only Project Fact, Current Record & Evidence Verifier.
 * - Node built-ins ONLY, zero third-party deps, strictly read-only.
 * - Accepts ONLY trusted operator-provided roots, scope, PRD, and evidence manifest.
 * - NEVER follows untrusted board text to pick filesystem paths, NEVER escapes roots via '..' or symlinks.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 'handoff-v1';
const ELEMENT_ID_RE = /^e[1-9]\d{0,14}$/;
const BOARD_KEY_RE = /^[a-f0-9]{16}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const REQUIRED_REF_STRINGS = ['goal', 'specVersion', 'stage', 'conclusion', 'nextStep', 'owner', 'verifiedVersion', 'verifiedScope'];
const REQUIRED_RECORD_FIELDS = ['goal', 'specVersion', 'stage', 'conclusion', 'nextStep', 'owner', 'pendingDecisions', 'verifiedVersion', 'verifiedScope'];
// Supports both real plugin marker (`<!-- task-whiteboard:auto-sync board=<key> seq=<seq> -->`)
// and simplified test marker (`<!-- task-whiteboard: key=<key> seq=<seq> -->`).
const MD_MARKER_RE = /^<!--\s*task-whiteboard:(?:auto-sync\s+board=|\s*key=)([a-zA-Z0-9_-]+)\s+seq=(\d+)(?:\s+[^>]*)?-->$/;
const CURRENT_RECORD_HEADING_RE = /(?:^|\n)\s*(?:\*\*|#{1,3}\s*)?当前记录(?:\*\*)?(?:[：:\s]|$)/;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const WIN_DIR = /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/;
// Matches plugin/main.js boardKeyFor(workdir) exactly.
function computeBoardKey(workdir) {
  if (typeof workdir !== 'string' || workdir.length === 0) {
    throw Object.assign(new Error('INVALID_WORKDIR'), { code: 'INVALID_WORKDIR' });
  }
  return keyOfRoot(cleanRoot(workdir));
}
const keyOfRoot = dir => sha256Hex(Buffer.from(dir, 'utf8')).slice(0, 16);
// Windows folders use the form Cindy stores (C:/folder), like the board itself
const cleanRoot = dir => (!WIN_DIR.test(dir) ? dir : dir.replace(/^\\\\\?\\(UNC\\)?/i, (_, unc) => (unc ? '\\\\' : ''))
  .replace(/\\/g, '/').replace(/^[a-z]:/, head => head.toUpperCase())).replace(/\/+$/, '') || '/';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Resolve a relative path strictly inside rootDir without allowing '..', absolute paths, or symlink escape.
function resolveSafeRelPath(rootDir, relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.length > 512) {
    return { ok: false, errorCode: 'PATH_OUT_OF_BOUNDS' };
  }
  if (path.isAbsolute(relPath) || relPath.includes('\0') || relPath.includes('\\')) {
    return { ok: false, errorCode: 'PATH_OUT_OF_BOUNDS' };
  }
  const parts = relPath.split('/');
  if (parts.some(p => p === '' || p === '.' || p === '..')) {
    return { ok: false, errorCode: 'PATH_OUT_OF_BOUNDS' };
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(rootDir);
  } catch {
    return { ok: false, errorCode: 'ROOT_NOT_FOUND' };
  }
  let cur = rootReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: false, errorCode: 'MISSING', absPath: cur };
      return { ok: false, errorCode: 'PATH_UNREADABLE' };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, errorCode: 'PATH_OUT_OF_BOUNDS' };
    }
  }
  let finalReal;
  try {
    finalReal = fs.realpathSync(cur);
  } catch {
    return { ok: false, errorCode: 'MISSING' };
  }
  if (finalReal !== rootReal && !finalReal.startsWith(rootReal + path.sep)) {
    return { ok: false, errorCode: 'PATH_OUT_OF_BOUNDS' };
  }
  const stat = fs.statSync(finalReal);
  if (!stat.isFile()) return { ok: false, errorCode: 'NOT_A_FILE' };
  return { ok: true, absPath: finalReal, bytes: stat.size };
}

function readSafeFile(rootDir, relPath) {
  const resolved = resolveSafeRelPath(rootDir, relPath);
  if (!resolved.ok) return resolved;
  // 文件在但读不了（如无读取权限）：记为不可读，不抛错；可读文件的行为不变
  let buf;
  try {
    buf = fs.readFileSync(resolved.absPath);
  } catch (err) {
    return { ok: false, errorCode: err && err.code === 'ENOENT' ? 'MISSING' : 'PATH_UNREADABLE' };
  }
  return {
    ok: true,
    absPath: resolved.absPath,
    bytes: buf.length,
    sha256: sha256Hex(buf),
    buffer: buf,
    text: buf.toString('utf8'),
  };
}

// Parse structured key-value lines from a board text/shape current record.
// Supported labels (Chinese or English aliases):
// 规格版本/版本, 阶段/里程碑, 目标, 结论, 下一步/下一动作, 负责人, 待定/待决定, 最近核验/核验版本, 依据/证据, 范围/验证范围
const FIELD_PATTERNS = [
  ['specVersion', /^(?:规格版本|版本|specVersion)\s*[：:]\s*(.+)$/i],
  ['stage', /^(?:阶段|当前阶段|里程碑|stage)\s*[：:]\s*(.+)$/i],
  ['goal', /^(?:目标|项目目标|goal)\s*[：:]\s*(.+)$/i],
  ['conclusion', /^(?:结论|当前结论|conclusion)\s*[：:]\s*(.+)$/i],
  ['nextStep', /^(?:下一步|下一动作|nextStep)\s*[：:]\s*(.+)$/i],
  ['owner', /^(?:负责人|owner)\s*[：:]\s*(.+)$/i],
  ['pendingDecisions', /^(?:待定|待决定|待决定事项|pendingDecisions)\s*[：:]\s*(.+)$/i],
  ['verifiedVersion', /^(?:最近核验|核验版本|依据版本|verifiedVersion)\s*[：:]\s*(.+)$/i],
  ['evidence', /^(?:依据|证据|evidence)\s*[：:]\s*(.+)$/i],
  ['verifiedScope', /^(?:验证范围|核验范围|scope)\s*[：:]\s*(.+)$/i],
];

// Extract an optional trailing or inline element reference `[e12]` or `(e12)` from a field value.
function parseFieldValue(raw) {
  const trimmed = raw.trim();
  const refMatch = /(?:\[|\()(e[1-9]\d{0,14})(?:\]|\))\s*$/.exec(trimmed);
  if (refMatch) {
    return {
      value: trimmed.slice(0, refMatch.index).trim(),
      refId: refMatch[1],
    };
  }
  return { value: trimmed, refId: null };
}

function parseCurrentRecordText(text) {
  const fields = {};
  const refs = {};
  const duplicates = [];
  if (typeof text !== 'string') return { fields, refs, duplicates };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[-*•]\s*/, '').replace(/\*\*/g, '').trim();
    if (!line) continue;
    for (const [key, re] of FIELD_PATTERNS) {
      const m = re.exec(line);
      if (m) {
        const parsed = parseFieldValue(m[1]);
        if (Object.prototype.hasOwnProperty.call(fields, key)) {
          duplicates.push(key);
        } else {
          fields[key] = parsed.value;
          if (parsed.refId) refs[key] = parsed.refId;
        }
        break;
      }
    }
  }
  return { fields, refs, duplicates };
}

function normalizeText(s) {
  return String(s ?? '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
}

function parseListField(raw) {
  const clean = normalizeText(raw);
  if (!clean || /^(?:无|none|n\/a|暂无|-)$/i.test(clean)) return [];
  return clean.split(/[、,，;；]+/).map(x => x.trim()).filter(Boolean);
}

// Compute live elements inside the authorized scope and report any missing mandatory scope IDs.
function selectScopeElements(allElements, scope = {}) {
  const byId = new Map();
  for (const doc of allElements) {
    if (doc && typeof doc.doc_id === 'string') byId.set(doc.doc_id, doc);
  }
  if (Array.isArray(scope.elementIds) && scope.elementIds.length > 0) {
    const out = [];
    const missingIds = [];
    const seen = new Set();
    for (const id of scope.elementIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (byId.has(id)) out.push(byId.get(id));
      else missingIds.push(id);
    }
    return { scoped: out, byId, missingIds };
  }
  return { scoped: allElements.slice(), byId, missingIds: [] };
}

function extractPrdVersion(prdText) {
  if (typeof prdText !== 'string') return null;
  const m = /(?:规格版本|版本|Spec Version)\s*[：:]\s*(r\d+(?:\.\d+)*)/i.exec(prdText);
  return m ? m[1] : null;
}

/**
 * Main read-only verifier for H01 (Project Fact) & H05 (Evidence & Impact).
 */
function verifyHandoff(manifest) {
  const errors = [];
  const warnings = [];
  const affectedMap = new Map(); // req -> { req, reasons: Set, evidenceIds: Set, lastValidEvidence: [] }

  const addAffected = (req, reason, evidenceId, lastValid) => {
    if (!req) return;
    let entry = affectedMap.get(req);
    if (!entry) {
      entry = { req, reasons: new Set(), evidenceIds: new Set(), lastValidEvidence: [] };
      affectedMap.set(req, entry);
    }
    entry.reasons.add(reason);
    if (evidenceId) entry.evidenceIds.add(evidenceId);
    if (lastValid) entry.lastValidEvidence.push({ evidenceId, ...lastValid });
  };

  if (!isPlainObject(manifest)) {
    return {
      schemaVersion: SCHEMA_VERSION,
      status: 'error',
      canProceed: false,
      mode: 'read_only',
      errors: [{ code: 'INVALID_MANIFEST', message: 'manifest must be a plain object', refs: [] }],
      warnings: [],
    };
  }

  const projectRoot = manifest.projectRoot;
  const boardRoot = manifest.boardRoot ?? manifest.projectRoot;
  const explicitCrossRoot = Boolean(manifest.boardRoot && path.resolve(manifest.boardRoot) !== path.resolve(manifest.projectRoot));

  if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || !fs.existsSync(projectRoot)) {
    errors.push({ code: 'INVALID_PROJECT_ROOT', message: 'projectRoot must be an existing absolute directory', refs: [] });
  }
  if (typeof boardRoot !== 'string' || !path.isAbsolute(boardRoot) || !fs.existsSync(boardRoot)) {
    errors.push({ code: 'INVALID_BOARD_ROOT', message: 'boardRoot must be an existing absolute directory', refs: [] });
  }
  // Cross-root binding must be explicitly acknowledged via manifest.allowCrossRoot === true when boardRoot !== projectRoot
  if (explicitCrossRoot && manifest.allowCrossRoot !== true) {
    errors.push({
      code: 'CROSS_PROJECT_NOT_CONFIRMED',
      message: 'boardRoot differs from projectRoot without explicit allowCrossRoot: true binding',
      refs: [],
    });
  }

  let computedBoardKey = null;
  if (typeof boardRoot === 'string' && boardRoot.length > 0) {
    computedBoardKey = computeBoardKey(boardRoot);
    // Windows ignores case, and a board keeps the spelling it was first used with: the name on disk and a lowercase drive are accepted too
    if (WIN_DIR.test(boardRoot)) {
      const names = [cleanRoot(boardRoot)];
      try {
        const onDisk = cleanRoot(fs.realpathSync.native(boardRoot));
        if (onDisk.toLowerCase() === names[0].toLowerCase()) names.push(onDisk);
      } catch { /* reported above as a missing folder */ }
      const keys = names.flatMap(name => [name, name.replace(/^[A-Z]:/, head => head.toLowerCase())]).map(keyOfRoot);
      if (keys.includes(manifest.expectedBoardKey)) computedBoardKey = manifest.expectedBoardKey;
    }
  }
  if (manifest.expectedBoardKey === undefined || manifest.expectedBoardKey === null || manifest.expectedBoardKey === '') {
    errors.push({
      code: 'BOARD_KEY_MISSING',
      message: 'expectedBoardKey is required (fail-closed)',
      refs: [],
    });
  } else if (typeof manifest.expectedBoardKey !== 'string' || !BOARD_KEY_RE.test(manifest.expectedBoardKey)
    || manifest.expectedBoardKey !== computedBoardKey) {
    errors.push({
      code: 'BOARD_KEY_MISMATCH',
      message: 'expectedBoardKey does not match boardRoot',
      refs: [],
    });
  }

  // Load board data from trusted boardSource (inline object or trusted JSON path inside boardRoot/projectRoot)
  let boardData = null;
  if (isPlainObject(manifest.boardSource)) {
    boardData = manifest.boardSource;
  } else if (typeof manifest.boardSource === 'string') {
    const loaded = readSafeFile(boardRoot, manifest.boardSource);
    if (!loaded.ok) {
      errors.push({ code: 'BOARD_SOURCE_UNAVAILABLE', message: `boardSource ${loaded.errorCode}`, refs: [] });
    } else {
      try {
        boardData = JSON.parse(loaded.text);
      } catch {
        errors.push({ code: 'BOARD_SOURCE_INVALID', message: 'boardSource JSON parse failed', refs: [] });
      }
    }
  } else {
    errors.push({ code: 'BOARD_SOURCE_MISSING', message: 'boardSource is required', refs: [] });
  }

  const allElements = Array.isArray(boardData?.elements) ? boardData.elements : [];
  const boardSeq = Number.isSafeInteger(boardData?.seq) && boardData.seq >= 0 ? boardData.seq : null;
  if (boardData && boardSeq === null) {
    errors.push({ code: 'BOARD_SEQ_MISSING', message: 'boardSource.seq is required (non-negative integer)', refs: [] });
  }
  const sourceBoardKey = typeof boardData?.boardKey === 'string' ? boardData.boardKey : null;
  if (boardData && (!sourceBoardKey || !BOARD_KEY_RE.test(sourceBoardKey))) {
    errors.push({ code: 'BOARD_SOURCE_KEY_MISSING', message: 'boardSource.boardKey is required (fail-closed)', refs: [] });
  } else if (sourceBoardKey && computedBoardKey && sourceBoardKey !== computedBoardKey) {
    errors.push({
      code: 'BOARD_KEY_MISMATCH',
      message: `boardSource key ${sourceBoardKey} does not match boardRoot key ${computedBoardKey}`,
      refs: [],
    });
  }

  // Detect duplicate doc_id in boardSource.elements
  const seenDocIds = new Set();
  for (const doc of allElements) {
    if (doc && typeof doc.doc_id === 'string') {
      if (seenDocIds.has(doc.doc_id)) {
        errors.push({ code: 'DUPLICATE_ELEMENT_ID', message: `duplicate element id ${doc.doc_id} in boardSource`, refs: [doc.doc_id] });
      }
      seenDocIds.add(doc.doc_id);
    }
  }

  // Require explicit authorized scope (fail-closed)
  let validScope = false;
  if (!isPlainObject(manifest.scope) || !Array.isArray(manifest.scope.elementIds) || manifest.scope.elementIds.length === 0) {
    errors.push({ code: 'SCOPE_MISSING', message: 'scope.elementIds non-empty list is required (fail-closed)', refs: [] });
  } else if (!manifest.scope.elementIds.every(id => typeof id === 'string' && ELEMENT_ID_RE.test(id))) {
    errors.push({ code: 'INVALID_SCOPE', message: 'scope.elementIds must contain valid element IDs', refs: [] });
  } else {
    validScope = true;
  }

  const { scoped, missingIds } = validScope ? selectScopeElements(allElements, manifest.scope) : { scoped: [], missingIds: [] };
  if (validScope && missingIds.length > 0) {
    errors.push({
      code: 'SCOPE_ELEMENT_MISSING',
      message: `scope.elementIds references missing elements: ${missingIds.join(', ')}`,
      refs: missingIds,
    });
  }

  // 1) Verify authorized PRD (REQUIRED, with expectedVersion + expectedSha256, relative path inside projectRoot)
  let prdCheck = null;
  if (!isPlainObject(manifest.authorizedPrd) || typeof manifest.authorizedPrd.path !== 'string' || !manifest.authorizedPrd.path) {
    errors.push({ code: 'PRD_REQUIRED', message: 'authorizedPrd with path, expectedVersion and expectedSha256 is required (fail-closed)', refs: [] });
  } else {
    const prd = manifest.authorizedPrd;
    if (typeof prd.expectedVersion !== 'string' || !prd.expectedVersion.trim()) {
      errors.push({ code: 'PRD_VERSION_REQUIRED', message: 'authorizedPrd.expectedVersion is required', refs: [prd.path] });
    }
    if (typeof prd.expectedSha256 !== 'string' || !SHA256_HEX_RE.test(prd.expectedSha256)) {
      errors.push({ code: 'PRD_HASH_REQUIRED', message: 'authorizedPrd.expectedSha256 (64-hex) is required', refs: [prd.path] });
    }
    const loaded = readSafeFile(projectRoot, prd.path);
    if (!loaded.ok) {
      errors.push({ code: loaded.errorCode === 'PATH_OUT_OF_BOUNDS' ? 'PATH_OUT_OF_BOUNDS' : 'PRD_MISSING', message: `PRD ${loaded.errorCode}`, refs: [prd.path] });
      prdCheck = { path: prd.path, status: loaded.errorCode.toLowerCase(), actualVersion: null, expectedVersion: prd.expectedVersion ?? null };
    } else {
      const actualVersion = extractPrdVersion(loaded.text);
      // 清单缺少或写错哈希 / 版本时无法核实这份 PRD：status 不能是 valid（原错误 PRD_HASH_REQUIRED / PRD_VERSION_REQUIRED 照报）
      const hashSpecified = typeof prd.expectedSha256 === 'string' && SHA256_HEX_RE.test(prd.expectedSha256);
      const versionSpecified = typeof prd.expectedVersion === 'string' && prd.expectedVersion.trim().length > 0;
      const hashMismatch = hashSpecified && loaded.sha256 !== prd.expectedSha256;
      const versionMismatch = versionSpecified && actualVersion !== prd.expectedVersion;
      if (hashMismatch) {
        errors.push({ code: 'PRD_HASH_CHANGED', message: 'authorized PRD content hash changed', refs: [prd.path] });
      }
      if (versionMismatch) {
        errors.push({ code: 'PRD_VERSION_MISMATCH', message: `PRD version ${actualVersion} != expected ${prd.expectedVersion}`, refs: [prd.path] });
      }
      prdCheck = {
        path: prd.path,
        status: hashMismatch ? 'changed' : !hashSpecified ? 'hash_unverified'
          : versionMismatch ? 'version_mismatch' : !versionSpecified ? 'version_unverified' : 'valid',
        sha256: loaded.sha256,
        actualVersion,
        expectedVersion: prd.expectedVersion ?? null,
      };
    }
  }

  // 2) Locate Current Record (reusing board text/shape; detect missing or duplicate/ambiguous candidates!)
  const candidates = scoped.filter(doc =>
    doc && (doc.data?.type === 'text' || doc.data?.type === 'shape')
    && typeof doc.data?.text === 'string'
    && CURRENT_RECORD_HEADING_RE.test(doc.data.text),
  );

  let currentDoc = null;
  const pinnedId = manifest.scope?.currentRecordId;
  if (pinnedId) {
    if (!ELEMENT_ID_RE.test(pinnedId)) {
      errors.push({ code: 'INVALID_CURRENT_RECORD_ID', message: 'invalid scope.currentRecordId', refs: [pinnedId] });
    } else {
      const found = scoped.find(d => d.doc_id === pinnedId);
      if (!found || (found.data?.type !== 'text' && found.data?.type !== 'shape')) {
        errors.push({ code: 'CURRENT_RECORD_MISSING', message: `pinned currentRecordId ${pinnedId} not found in scope`, refs: [pinnedId] });
      } else {
        currentDoc = found;
      }
    }
    // Even if pinnedId is provided, detect duplicate/same-name current records mixed in scope!
    const otherCandidates = candidates.filter(c => c.doc_id !== pinnedId);
    if (otherCandidates.length > 0) {
      errors.push({
        code: 'DUPLICATE_CURRENT_RECORD',
        message: `multiple current-record blocks found in scope (${[pinnedId, ...otherCandidates.map(c => c.doc_id)].join(', ')})`,
        refs: [pinnedId, ...otherCandidates.map(c => c.doc_id)],
      });
    }
  } else if (candidates.length === 0) {
    errors.push({ code: 'CURRENT_RECORD_MISSING', message: 'no current-record block found in authorized scope', refs: [] });
  } else if (candidates.length > 1) {
    errors.push({
      code: 'DUPLICATE_CURRENT_RECORD',
      message: `ambiguous: ${candidates.length} current-record blocks found; read-only inspection required`,
      refs: candidates.map(c => c.doc_id),
    });
  } else {
    currentDoc = candidates[0];
  }

  const parsedRecord = currentDoc ? parseCurrentRecordText(currentDoc.data.text) : { fields: {}, refs: {}, duplicates: [] };
  if (currentDoc && parsedRecord.duplicates.length > 0) {
    const uniqDups = Array.from(new Set(parsedRecord.duplicates));
    errors.push({
      code: 'DUPLICATE_RECORD_FIELD',
      message: `duplicate fields in current record ${currentDoc.doc_id}: ${uniqDups.join(', ')}`,
      refs: [currentDoc.doc_id],
    });
  }
  const citedElements = {};

  // Resolve cited element IDs inside authorized scope (never outside scope!)
  const scopeById = new Map(scoped.map(d => [d.doc_id, d]));
  function resolveFactValue(fieldName) {
    const rawVal = parsedRecord.fields[fieldName] ?? null;
    const refId = parsedRecord.refs[fieldName] ?? null;
    if (refId) {
      const target = scopeById.get(refId);
      if (!target || (target.data?.type !== 'text' && target.data?.type !== 'shape')) {
        errors.push({
          code: 'BROKEN_FACT_REFERENCE',
          message: `field ${fieldName} cites missing/out-of-scope element ${refId}`,
          refs: [refId],
        });
        return { value: rawVal, refId, elementText: null };
      }
      const elText = normalizeText(target.data.text);
      citedElements[refId] = { doc_id: refId, version: target.version, text: elText };
      // If the inline value was empty, use the cited block's text; if both exist, verify the cited block actually reflects the value!
      if (rawVal && !elText.includes(normalizeText(rawVal))) {
        errors.push({
          code: 'CITED_ELEMENT_MISMATCH',
          message: `field ${fieldName} value disagrees with cited element ${refId}`,
          refs: [currentDoc.doc_id, refId],
        });
      }
      return { value: rawVal || elText, refId, elementText: elText };
    }
    return { value: rawVal, refId: null, elementText: null };
  }

  const resolvedFacts = {
    specVersion: resolveFactValue('specVersion'),
    stage: resolveFactValue('stage'),
    goal: resolveFactValue('goal'),
    conclusion: resolveFactValue('conclusion'),
    nextStep: resolveFactValue('nextStep'),
    owner: resolveFactValue('owner'),
    pendingDecisions: resolveFactValue('pendingDecisions'),
    verifiedVersion: resolveFactValue('verifiedVersion'),
    evidence: resolveFactValue('evidence'),
    verifiedScope: resolveFactValue('verifiedScope'),
  };

  // 3) Require complete trusted reference baseline & compare current record fields against it (fail-closed)
  const ref = isPlainObject(manifest.reference) ? manifest.reference : null;
  const fieldChecks = {};
  if (!ref) {
    errors.push({ code: 'REFERENCE_MISSING', message: 'reference fact baseline is required (fail-closed)', refs: [] });
  } else {
    for (const key of REQUIRED_REF_STRINGS) {
      if (typeof ref[key] !== 'string' || !normalizeText(ref[key])) {
        errors.push({ code: 'REFERENCE_FIELD_MISSING', message: `reference.${key} is required`, refs: [] });
      }
    }
    if (ref.pendingDecisions === undefined || ref.pendingDecisions === null) {
      errors.push({ code: 'REFERENCE_FIELD_MISSING', message: 'reference.pendingDecisions is required', refs: [] });
    }
    // B04：当前结论覆盖的需求与来源证据必须由可信清单明确给出（不从板文推断）
    for (const key of ['reqs', 'evidenceIds']) {
      if (!Array.isArray(ref[key]) || ref[key].length === 0
        || !ref[key].every(v => typeof v === 'string' && normalizeText(v))) {
        errors.push({ code: 'REFERENCE_FIELD_MISSING', message: `reference.${key} non-empty string list is required`, refs: [] });
      }
    }
  }
  // B04：授权 PRD 的完整规格版本（实际读出的与清单写的 expectedVersion）必须等于 reference.specVersion。
  // 板上当前记录、每条关联证据的 specVersion 再各自对 reference，于是四处必须是同一个版本；
  // 只升级授权 PRD 而当前记录 / reference / 证据仍沿用旧版本时不放行。
  if (ref && typeof ref.specVersion === 'string' && normalizeText(ref.specVersion) && prdCheck) {
    const refSpec = normalizeText(ref.specVersion);
    const prdVersions = [
      ['actualVersion', prdCheck.actualVersion],
      ['expectedVersion', manifest.authorizedPrd?.expectedVersion],
    ].filter(([, v]) => typeof v === 'string' && normalizeText(v));
    const off = prdVersions.filter(([, v]) => normalizeText(v) !== refSpec);
    prdCheck.referenceSpecVersion = refSpec;
    prdCheck.matchesReference = prdVersions.length > 0 && off.length === 0;
    if (prdVersions.length > 0 && off.length > 0) {
      errors.push({
        code: 'PRD_SPEC_VERSION_MISMATCH',
        message: `authorized PRD ${off.map(([k, v]) => `${k}=${normalizeText(v)}`).join(', ')} != reference.specVersion ${refSpec}; current record, reference and evidence must use the authorized PRD version`,
        refs: [manifest.authorizedPrd.path],
      });
      addAffected('H01', 'PRD_SPEC_VERSION_MISMATCH', null, null);
    }
  }
  if (currentDoc) {
    for (const key of REQUIRED_RECORD_FIELDS) {
      if (resolvedFacts[key].value === null || !normalizeText(resolvedFacts[key].value)) {
        errors.push({
          code: 'CURRENT_RECORD_FIELD_MISSING',
          message: `current record ${currentDoc.doc_id} missing required field ${key}`,
          refs: [currentDoc.doc_id],
        });
      }
    }
  }
  if (currentDoc && ref) {
    const checkExact = (field, code, reqTag) => {
      if (ref[field] === undefined) return;
      const actual = normalizeText(resolvedFacts[field].value);
      const expected = normalizeText(ref[field]);
      const ok = actual.length > 0 && actual === expected;
      fieldChecks[field] = { ok, actual: actual || null, expected };
      if (!ok) {
        errors.push({
          code,
          message: `${field} mismatch: board="${actual || '(missing)'}", expected="${expected}"`,
          refs: [currentDoc.doc_id, ...(resolvedFacts[field].refId ? [resolvedFacts[field].refId] : [])],
        });
        if (reqTag) addAffected(reqTag, code, null, null);
      }
    };
    checkExact('specVersion', 'SPEC_VERSION_MISMATCH', 'H01');
    checkExact('stage', 'STAGE_MISMATCH', 'H01');
    checkExact('goal', 'GOAL_MISMATCH', 'H01');
    checkExact('conclusion', 'CONCLUSION_MISMATCH', 'H01');
    checkExact('nextStep', 'NEXT_STEP_MISMATCH', 'H01');
    checkExact('owner', 'OWNER_MISMATCH', 'H01');
    if (ref.verifiedVersion !== undefined) checkExact('verifiedVersion', 'VERIFIED_VERSION_MISMATCH', 'H05');
    if (ref.verifiedScope !== undefined) checkExact('verifiedScope', 'VERIFIED_SCOPE_MISMATCH', 'H05');

    if (ref.pendingDecisions !== undefined) {
      const actualList = parseListField(resolvedFacts.pendingDecisions.value);
      const expectedList = Array.isArray(ref.pendingDecisions)
        ? ref.pendingDecisions.map(normalizeText).filter(Boolean)
        : parseListField(ref.pendingDecisions);
      const present = resolvedFacts.pendingDecisions.value !== null && resolvedFacts.pendingDecisions.value !== '';
      const ok = present
        && actualList.length === expectedList.length
        && actualList.every((v, idx) => v === expectedList[idx]);
      fieldChecks.pendingDecisions = { ok, actual: actualList, expected: expectedList };
      if (!ok) {
        errors.push({
          code: 'PENDING_DECISIONS_MISMATCH',
          message: `pendingDecisions mismatch: board=${JSON.stringify(actualList)}, expected=${JSON.stringify(expectedList)}`,
          refs: [currentDoc.doc_id],
        });
        addAffected('H01', 'PENDING_DECISIONS_MISMATCH', null, null);
      }
    }
  }

  // 4) Verify authorized evidence files by path & required SHA-256 fingerprint; targeted requirement impact only!
  const authorizedEvidence = Array.isArray(manifest.authorizedEvidence) ? manifest.authorizedEvidence : [];
  if (authorizedEvidence.length === 0) {
    errors.push({ code: 'EVIDENCE_REQUIRED', message: 'authorizedEvidence non-empty list with expectedSha256 is required (fail-closed)', refs: [] });
  }
  const authorizedPaths = new Map();
  if (manifest.authorizedPrd?.path) authorizedPaths.set(manifest.authorizedPrd.path, { kind: 'prd' });
  const evidenceResults = [];

  for (const item of authorizedEvidence) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || typeof item.path !== 'string') {
      errors.push({ code: 'INVALID_EVIDENCE_ENTRY', message: 'evidence entry requires id and path', refs: [] });
      continue;
    }
    const reqs = Array.isArray(item.reqs) ? item.reqs.filter(r => typeof r === 'string') : [];
    const hasValidExpectedHash = typeof item.expectedSha256 === 'string' && SHA256_HEX_RE.test(item.expectedSha256);
    if (!hasValidExpectedHash) {
      errors.push({
        code: 'EVIDENCE_HASH_REQUIRED',
        message: `evidence ${item.id} (${item.path}) missing valid 64-hex expectedSha256`,
        refs: [item.id, item.path],
      });
      for (const req of reqs) addAffected(req, 'EVIDENCE_HASH_REQUIRED', item.id, item.lastValid ?? null);
    }
    const loaded = readSafeFile(projectRoot, item.path);
    if (!loaded.ok) {
      const code = loaded.errorCode === 'PATH_OUT_OF_BOUNDS' ? 'PATH_OUT_OF_BOUNDS' : 'EVIDENCE_MISSING';
      errors.push({ code, message: `evidence ${item.id} (${item.path}): ${loaded.errorCode}`, refs: [item.id, item.path] });
      for (const req of reqs) addAffected(req, code, item.id, item.lastValid ?? null);
      evidenceResults.push({
        id: item.id,
        path: item.path,
        status: loaded.errorCode === 'PATH_OUT_OF_BOUNDS' ? 'unauthorized' : 'missing',
        sha256: null,
        expectedSha256: item.expectedSha256 ?? null,
        reqs,
        scope: item.scope ?? null,
        verifiedVersion: item.verifiedVersion ?? null,
        lastValid: item.lastValid ?? null,
      });
      continue;
    }
    authorizedPaths.set(item.path, { kind: 'evidence', item, loaded });
    const changed = hasValidExpectedHash && loaded.sha256 !== item.expectedSha256;
    if (changed) {
      warnings.push({
        code: 'EVIDENCE_CHANGED',
        message: `evidence ${item.id} (${item.path}) content changed; linked requirements need re-verification`,
        refs: [item.id, item.path, ...reqs],
      });
      for (const req of reqs) addAffected(req, 'EVIDENCE_CHANGED', item.id, item.lastValid ?? null);
    }
    evidenceResults.push({
      id: item.id,
      path: item.path,
      status: !hasValidExpectedHash ? 'missing_hash' : changed ? 'changed' : 'valid',
      sha256: loaded.sha256,
      expectedSha256: item.expectedSha256 ?? null,
      reqs,
      scope: item.scope ?? null,
      verifiedVersion: item.verifiedVersion ?? null,
      lastValid: item.lastValid ?? null,
    });
  }

  // 4b) B04：当前结论 ↔ 来源证据逐项绑定。只认 reference.evidenceIds 明确列出的授权证据，
  //     每条须写明并匹配需求、完整规格版本、验证版本与验证范围；缺任何一项都不放行。
  const linkErrorsBefore = errors.length;
  const linkedIds = ref && Array.isArray(ref.evidenceIds) ? ref.evidenceIds.filter(v => typeof v === 'string') : [];
  const refReqs = ref && Array.isArray(ref.reqs) ? ref.reqs.filter(v => typeof v === 'string').map(normalizeText) : [];
  const itemsById = new Map();
  const duplicateEvidenceIds = new Set();
  for (const item of authorizedEvidence) {
    if (isPlainObject(item) && typeof item.id === 'string') {
      if (itemsById.has(item.id)) {
        errors.push({ code: 'DUPLICATE_EVIDENCE_ID', message: `authorizedEvidence id ${item.id} appears more than once`, refs: [item.id] });
        duplicateEvidenceIds.add(item.id);
      }
      itemsById.set(item.id, item);
    }
  }
  const linkedResults = [];
  const coveredReqs = new Set();
  // B04：五问依据只认授权 PRD 的完整规格版本。PRD 须可核实（读到、哈希与实际版本都对上清单），
  // 板上当前记录的规格版本也须等于它；否则没有可用的完整规格，任何证据都不列入（即使当前记录、
  // reference、证据三者一致地停在旧版本）。只影响依据数组，报错与证据诊断照旧。
  const authorizedSpec = prdCheck && prdCheck.status === 'valid'
    && typeof prdCheck.actualVersion === 'string' && normalizeText(prdCheck.actualVersion)
    && typeof prdCheck.expectedVersion === 'string'
    && normalizeText(prdCheck.expectedVersion) === normalizeText(prdCheck.actualVersion)
    ? normalizeText(prdCheck.actualVersion) : null;
  const boardSpecOk = authorizedSpec !== null && typeof resolvedFacts.specVersion.value === 'string'
    && normalizeText(resolvedFacts.specVersion.value) === authorizedSpec;
  if (ref) {
    for (const id of new Set(linkedIds)) {
      const item = itemsById.get(id);
      if (!item) {
        errors.push({ code: 'EVIDENCE_LINK_UNKNOWN', message: `reference.evidenceIds cites ${id}, which is not in authorizedEvidence`, refs: [id] });
        continue;
      }
      const itemReqs = Array.isArray(item.reqs) ? item.reqs.filter(r => typeof r === 'string').map(normalizeText).filter(Boolean) : [];
      const missingFields = [];
      if (!itemReqs.length) missingFields.push('reqs');
      for (const key of ['specVersion', 'verifiedVersion', 'scope']) {
        if (typeof item[key] !== 'string' || !normalizeText(item[key])) missingFields.push(key);
      }
      if (missingFields.length) {
        errors.push({
          code: 'EVIDENCE_LINK_FIELD_MISSING',
          message: `linked evidence ${id} must state ${missingFields.join(', ')}`,
          refs: [id],
        });
      }
      const mismatches = [];
      if (itemReqs.length && refReqs.length && !itemReqs.some(r => refReqs.includes(r))) mismatches.push('reqs');
      if (typeof item.specVersion === 'string' && typeof ref.specVersion === 'string'
        && normalizeText(item.specVersion) !== normalizeText(ref.specVersion)) mismatches.push('specVersion');
      if (typeof item.verifiedVersion === 'string' && typeof ref.verifiedVersion === 'string'
        && normalizeText(item.verifiedVersion) !== normalizeText(ref.verifiedVersion)) mismatches.push('verifiedVersion');
      if (typeof item.scope === 'string' && typeof ref.verifiedScope === 'string'
        && normalizeText(item.scope) !== normalizeText(ref.verifiedScope)) mismatches.push('scope');
      if (mismatches.length) {
        errors.push({
          code: 'EVIDENCE_LINK_MISMATCH',
          message: `linked evidence ${id} does not match current conclusion on ${mismatches.join(', ')}`,
          refs: [id],
        });
      }
      for (const r of itemReqs) coveredReqs.add(r);
      // 只有字段齐全、与当前结论逐项匹配、编号唯一的证据才能进入五问「已验证依据」；错配或缺项的只报错，不列入
      const result = evidenceResults.find(e => e.id === id);
      const specAuthorized = boardSpecOk && typeof item.specVersion === 'string' && normalizeText(item.specVersion) === authorizedSpec;
      if (result && specAuthorized && !missingFields.length && !mismatches.length && !duplicateEvidenceIds.has(id)) linkedResults.push(result);
    }
    const uncovered = refReqs.filter(r => !coveredReqs.has(r));
    if (refReqs.length && uncovered.length) {
      errors.push({
        code: 'REQ_NOT_COVERED',
        message: `requirements ${uncovered.join(', ')} have no linked evidence`,
        refs: uncovered,
      });
    }
  }
  // 板上「依据」行可不写（来源以可信清单为准）；写了就必须恰好指向这些证据（按 id 或授权相对路径）
  if (currentDoc && resolvedFacts.evidence.value !== null && normalizeText(resolvedFacts.evidence.value)) {
    const tokens = parseListField(resolvedFacts.evidence.value);
    const named = new Set();
    const unknown = [];
    for (const token of tokens) {
      const hit = authorizedEvidence.find(it => isPlainObject(it) && (it.id === token || it.path === token));
      if (hit) named.add(hit.id);
      else unknown.push(token);
    }
    const expected = new Set(linkedIds);
    const sameSet = named.size === expected.size && [...named].every(id => expected.has(id));
    if (unknown.length || !sameSet) {
      errors.push({
        code: 'SOURCE_MISMATCH',
        message: `current record 依据 (${tokens.join('、') || '空'}) does not match trusted evidence links (${linkedIds.join('、') || '无'})`,
        refs: [currentDoc.doc_id, ...unknown],
      });
    }
  }
  const linksOk = errors.length === linkErrorsBefore && linkedIds.length > 0;

  // Additional explicitly authorized file-card paths (for H05 file card inspection)
  const extraAuthFiles = Array.isArray(manifest.authorizedFiles) ? manifest.authorizedFiles : [];
  for (const entry of extraAuthFiles) {
    const rel = typeof entry === 'string' ? entry : entry?.path;
    const expectedSha256 = typeof entry === 'object' ? entry?.expectedSha256 : undefined;
    if (typeof rel === 'string') {
      authorizedPaths.set(rel, { kind: 'file', expectedSha256 });
    }
  }

  // 5) Inspect file cards inside authorized scope ONLY (never auto-read unauthorized board paths!)
  const fileCards = [];
  for (const doc of scoped) {
    if (doc?.data?.type !== 'file') continue;
    const cardPath = doc.data.path;
    const authEntry = typeof cardPath === 'string' ? authorizedPaths.get(cardPath) : null;
    if (!authEntry) {
      fileCards.push({ doc_id: doc.doc_id, path: cardPath ?? null, status: 'unauthorized_path' });
      errors.push({
        code: 'FILE_CARD_UNAUTHORIZED_PATH',
        message: `file card ${doc.doc_id} references path outside authorized list; fail-closed`,
        refs: [doc.doc_id],
      });
      continue;
    }
    const loaded = authEntry.loaded ?? readSafeFile(projectRoot, cardPath);
    if (!loaded.ok) {
      const status = loaded.errorCode === 'PATH_OUT_OF_BOUNDS' ? 'unauthorized_path' : 'missing';
      fileCards.push({ doc_id: doc.doc_id, path: cardPath, status });
      errors.push({
        code: status === 'missing' ? 'FILE_CARD_MISSING' : 'PATH_OUT_OF_BOUNDS',
        message: `file card ${doc.doc_id} (${cardPath}): ${status}`,
        refs: [doc.doc_id, cardPath],
      });
      continue;
    }
    const expectedHash = authEntry.item?.expectedSha256 ?? authEntry.expectedSha256;
    const cardKind = doc.data.kind;
    const previewStr = typeof doc.data.preview === 'string' ? doc.data.preview : '';
    const isBinaryLike = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(loaded.text);
    const previewChanged = (typeof expectedHash === 'string' && loaded.sha256 !== expectedHash)
      || (!isBinaryLike && previewStr.length > 0 && !loaded.text.startsWith(previewStr.slice(0, Math.min(200, previewStr.length))));
    if (previewChanged) {
      fileCards.push({ doc_id: doc.doc_id, path: cardPath, status: 'changed', sha256: loaded.sha256 });
      warnings.push({
        code: 'FILE_CARD_CHANGED',
        message: `file card ${doc.doc_id} (${cardPath}) differs from current disk content`,
        refs: [doc.doc_id, cardPath],
      });
    } else if ((cardKind === 'markdown' || cardKind === 'code') && !isBinaryLike && previewStr.length > 0) {
      fileCards.push({ doc_id: doc.doc_id, path: cardPath, status: 'previewable', sha256: loaded.sha256 });
    } else if (cardKind === 'image' && typeof doc.data.thumb === 'string' && doc.data.thumb.startsWith('asset:')) {
      fileCards.push({ doc_id: doc.doc_id, path: cardPath, status: 'previewable', sha256: loaded.sha256, imageThumb: true });
    } else {
      fileCards.push({ doc_id: doc.doc_id, path: cardPath, status: 'copy_only', sha256: loaded.sha256 });
    }
  }

  // 6) Inspect images in scope: catch missing assets & legacy /_blob/ references (cannot prove pass!)
  // B05：引用合法不等于资源可用。只有可信清单 imageAssets 给出「ok」回执（按元素编号或 src）才算可用；
  //      没有回执记 unverified，同样不能当证据放行。
  const imageAssets = isPlainObject(manifest.imageAssets) ? manifest.imageAssets : {};
  const receiptOf = key => {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(imageAssets, key)) return null;
    const v = imageAssets[key];
    const s = typeof v === 'string' ? v : (isPlainObject(v) && typeof v.status === 'string' ? v.status : null);
    return s === 'ok' || s === 'missing' || s === 'legacy_blob' ? s : 'invalid';
  };
  const images = [];
  const imageOk = new Set();
  for (const doc of scoped) {
    const isImg = doc?.data?.type === 'image';
    const isImgFile = doc?.data?.type === 'file' && doc.data.kind === 'image';
    if (!isImg && !isImgFile) continue;
    const src = isImg ? doc.data.src : doc.data.thumb;
    const receipts = [receiptOf(doc.doc_id), receiptOf(src)].filter(Boolean);
    let status;
    if (typeof src !== 'string' || !src) {
      status = 'missing';
    } else if (src.startsWith('/_blob/')) {
      status = 'legacy_blob';
    } else if (receipts.includes('missing')) {
      status = 'missing';
    } else if (receipts.includes('legacy_blob')) {
      status = 'legacy_blob';
    } else if (receipts.length && receipts.every(r => r === 'ok')) {
      status = 'ok';
    } else {
      status = 'unverified';
    }
    images.push({ doc_id: doc.doc_id, status });
    if (status === 'ok') {
      imageOk.add(doc.doc_id);
    } else if (status === 'unverified') {
      errors.push({
        code: 'IMAGE_RECEIPT_MISSING',
        message: `image ${doc.doc_id} has no trusted availability receipt in imageAssets; unverified, cannot be used as verification proof`,
        refs: [doc.doc_id],
      });
      addAffected('H05', 'IMAGE_RECEIPT_MISSING', doc.doc_id, null);
    } else {
      errors.push({
        code: 'MISSING_IMAGE_ASSET',
        message: `image ${doc.doc_id} is ${status} and cannot be used as verification proof`,
        refs: [doc.doc_id],
      });
      addAffected('H05', 'MISSING_IMAGE_ASSET', doc.doc_id, null);
    }
  }
  // 图片文件卡只有在有可用回执时才算可预览
  for (const card of fileCards) {
    if (card.status === 'previewable' && card.imageThumb === true && !imageOk.has(card.doc_id)) card.status = 'copy_only';
    delete card.imageThumb;
  }

  // 7) Optional Auto-Markdown freshness check (same seq does NOT guarantee factual truth!)
  let markdownCheck = { checked: false };
  if (isPlainObject(manifest.autoMarkdown) && typeof manifest.autoMarkdown.path === 'string') {
    const mdLoaded = readSafeFile(boardRoot, manifest.autoMarkdown.path);
    if (!mdLoaded.ok) {
      errors.push({
        code: mdLoaded.errorCode === 'PATH_OUT_OF_BOUNDS' ? 'PATH_OUT_OF_BOUNDS' : 'MD_MISSING',
        message: `autoMarkdown ${mdLoaded.errorCode}`,
        refs: [manifest.autoMarkdown.path],
      });
      markdownCheck = { checked: true, path: manifest.autoMarkdown.path, status: mdLoaded.errorCode.toLowerCase(), stale: true, sameSeqDoesNotGuaranteeTruth: true };
    } else {
      const firstLine = mdLoaded.text.split(/\r?\n/, 1)[0] ?? '';
      const m = MD_MARKER_RE.exec(firstLine);
      if (!m) {
        errors.push({ code: 'MD_MARKER_INVALID', message: 'autoMarkdown missing valid task-whiteboard header marker', refs: [manifest.autoMarkdown.path] });
        markdownCheck = { checked: true, path: manifest.autoMarkdown.path, status: 'invalid_marker', stale: true, sameSeqDoesNotGuaranteeTruth: true };
      } else {
        const mdKey = m[1];
        const mdSeq = Number(m[2]);
        const keyMismatch = Boolean(computedBoardKey && mdKey !== computedBoardKey);
        const seqStale = boardSeq !== null && mdSeq !== boardSeq;
        const hashExpected = typeof manifest.autoMarkdown.expectedSha256 === 'string'
          && SHA256_HEX_RE.test(manifest.autoMarkdown.expectedSha256)
          ? manifest.autoMarkdown.expectedSha256 : null;
        const hashMismatch = Boolean(hashExpected && mdLoaded.sha256 !== hashExpected);
        let contentMatched = true;
        if (!keyMismatch && !seqStale && currentDoc) {
          const normMd = normalizeText(mdLoaded.text);
          const mustContain = [
            `[${currentDoc.doc_id}]`,
            normalizeText(resolvedFacts.specVersion.value),
            normalizeText(resolvedFacts.stage.value),
            normalizeText(resolvedFacts.conclusion.value),
          ].filter(Boolean);
          contentMatched = mustContain.every(token => normMd.includes(token));
        }
        if (keyMismatch) {
          errors.push({ code: 'MD_BOARD_KEY_MISMATCH', message: `autoMarkdown key ${mdKey} != board key ${computedBoardKey}`, refs: [manifest.autoMarkdown.path] });
        }
        if (seqStale) {
          errors.push({ code: 'MD_STALE_SEQ', message: `autoMarkdown seq=${mdSeq} != live board seq=${boardSeq}`, refs: [manifest.autoMarkdown.path] });
        }
        if (hashMismatch) {
          errors.push({ code: 'MD_HASH_MISMATCH', message: 'autoMarkdown sha256 mismatch', refs: [manifest.autoMarkdown.path] });
        }
        if (!contentMatched) {
          errors.push({ code: 'MD_CONTENT_MISMATCH', message: 'autoMarkdown body disagrees with live current record even at matching seq', refs: [manifest.autoMarkdown.path, currentDoc.doc_id] });
        }
        markdownCheck = {
          checked: true,
          path: manifest.autoMarkdown.path,
          boardKey: mdKey,
          seq: mdSeq,
          boardSeq,
          sha256: mdLoaded.sha256,
          stale: keyMismatch || seqStale || hashMismatch || !contentMatched,
          contentMatched,
          sameSeqDoesNotGuaranteeTruth: true,
        };
      }
    }
  }

  // 8) Build Five Questions output
  const pendingList = parseListField(resolvedFacts.pendingDecisions.value);
  // 已验证依据只列与当前结论明确绑定、指纹有效的证据（B04）
  const verifiedEvList = linkedResults.filter(e => e.status === 'valid').map(e => ({
    id: e.id, path: e.path, reqs: e.reqs, scope: e.scope, verifiedVersion: e.verifiedVersion,
  }));
  const allLinkedValid = linkedResults.length === new Set(linkedIds).size && linkedResults.every(e => e.status === 'valid');
  const fiveQuestions = {
    goal: {
      answer: resolvedFacts.goal.value,
      source: { elementId: resolvedFacts.goal.refId ?? currentDoc?.doc_id ?? null },
      verified: Boolean(currentDoc && resolvedFacts.goal.value && fieldChecks.goal?.ok !== false),
    },
    stage: {
      answer: resolvedFacts.stage.value,
      specVersion: resolvedFacts.specVersion.value,
      source: { elementId: resolvedFacts.stage.refId ?? currentDoc?.doc_id ?? null },
      verified: Boolean(currentDoc && resolvedFacts.stage.value && fieldChecks.stage?.ok !== false && fieldChecks.specVersion?.ok !== false
        && prdCheck?.status === 'valid' && prdCheck?.matchesReference === true),
    },
    verified: {
      answer: resolvedFacts.conclusion.value,
      verifiedVersion: resolvedFacts.verifiedVersion.value,
      verifiedScope: resolvedFacts.verifiedScope.value,
      evidence: verifiedEvList,
      source: { elementId: resolvedFacts.conclusion.refId ?? currentDoc?.doc_id ?? null },
      verified: Boolean(
        currentDoc && resolvedFacts.conclusion.value
        && fieldChecks.conclusion?.ok !== false
        && fieldChecks.verifiedVersion?.ok === true
        && fieldChecks.verifiedScope?.ok === true
        && linksOk && allLinkedValid
        && prdCheck?.status === 'valid' && prdCheck?.matchesReference === true
        && !errors.some(e => ['MISSING_IMAGE_ASSET', 'IMAGE_RECEIPT_MISSING', 'EVIDENCE_MISSING', 'PRD_VERSION_MISMATCH',
          'PRD_HASH_CHANGED', 'PRD_SPEC_VERSION_MISMATCH', 'SOURCE_MISMATCH', 'EVIDENCE_LINK_UNKNOWN', 'EVIDENCE_LINK_FIELD_MISSING',
          'EVIDENCE_LINK_MISMATCH', 'DUPLICATE_EVIDENCE_ID', 'REQ_NOT_COVERED'].includes(e.code))
        && affectedMap.size === 0,
      ),
    },
    pendingDecisions: {
      answer: resolvedFacts.pendingDecisions.value === null ? null : (pendingList.length ? pendingList.join('；') : '无'),
      items: pendingList,
      source: { elementId: resolvedFacts.pendingDecisions.refId ?? currentDoc?.doc_id ?? null },
      verified: Boolean(currentDoc && resolvedFacts.pendingDecisions.value !== null && fieldChecks.pendingDecisions?.ok !== false),
    },
    nextStep: {
      answer: resolvedFacts.nextStep.value,
      owner: resolvedFacts.owner.value,
      source: { elementId: resolvedFacts.nextStep.refId ?? currentDoc?.doc_id ?? null },
      verified: Boolean(currentDoc && resolvedFacts.nextStep.value && fieldChecks.nextStep?.ok !== false && fieldChecks.owner?.ok !== false),
    },
  };

  const affectedRequirements = Array.from(affectedMap.values()).map(entry => ({
    req: entry.req,
    reasons: Array.from(entry.reasons),
    evidenceIds: Array.from(entry.evidenceIds),
    lastValidEvidence: entry.lastValidEvidence,
  }));

  const hasStructuralErrors = errors.some(e => ![
    'DUPLICATE_CURRENT_RECORD', 'CURRENT_RECORD_MISSING',
  ].includes(e.code));
  const isAmbiguous = !hasStructuralErrors && errors.some(e => e.code === 'DUPLICATE_CURRENT_RECORD' || e.code === 'CURRENT_RECORD_MISSING');
  let status = 'ok';
  if (isAmbiguous) status = 'ambiguous';
  else if (errors.length > 0) status = 'error';
  else if (affectedRequirements.length > 0 || warnings.length > 0) status = 'needs_review';

  const canProceed = errors.length === 0 && affectedRequirements.length === 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    status,
    canProceed,
    mode: 'read_only',
    project: {
      projectRoot: projectRoot ?? null,
      boardRoot: boardRoot ?? null,
      explicitCrossRoot,
      boardKey: computedBoardKey,
      boardSeq,
    },
    prd: prdCheck,
    fiveQuestions,
    currentRecord: {
      elementId: currentDoc?.doc_id ?? null,
      candidates: candidates.map(c => ({ doc_id: c.doc_id, version: c.version, preview: normalizeText(c.data.text).slice(0, 80) })),
      fields: Object.fromEntries(Object.entries(resolvedFacts).map(([k, v]) => [k, v.value])),
      fieldRefs: parsedRecord.refs,
      citedElements,
      fieldChecks,
      sourceLinks: { reqs: refReqs, evidenceIds: linkedIds, ok: linksOk },
    },
    evidence: evidenceResults,
    fileCards,
    images,
    markdown: markdownCheck,
    affectedRequirements,
    errors,
    warnings,
  };
}

module.exports = {
  SCHEMA_VERSION,
  computeBoardKey,
  resolveSafeRelPath,
  parseCurrentRecordText,
  extractPrdVersion,
  verifyHandoff,
};
