import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './security.mjs';

/**
 * 検品室「部品検査（墨壺）」の読み込みと正規化（Sumitsubo 段4、goodnasubi/sigil-sumitsubo-line ADR 0005 決定5）。
 *
 * 入力は、許可ワークスペース直下の `sumitsubo/<部品フォルダ>/` に置いた Sumitsubo の JSON 出力 3 つ:
 *   - result.json   … `sumitsubo.py` の標準出力（検査結果。必須）
 *   - manifest.json … `attest.py manifest` の出力（マニフェスト。任意）
 *   - verify.json   … `attest.py verify` の標準出力か `--report`（署名と照合の結果。任意）
 *
 * Atelier は署名を再検証しない（forge-attest を呼ばない）。表示するのは verify.json の結果で、
 * それが今の manifest.json・result.json に対するものかを、生のバイト列の SHA-256 で確かめる。
 * 確かめられないとき・合わないときは「未検証」と表示し、「検証済み」とは言わない。
 * 読み取り専用で、ファイルを書かず、外部コマンドも実行しない。
 */

export const SUMITSUBO_DIR = 'sumitsubo';
export const SUMITSUBO_FILES = ['result.json', 'manifest.json', 'verify.json'];
export const MAX_SUMITSUBO_PARTS = 50;
export const MAX_SUMITSUBO_JSON_BYTES = 4 * 1024 * 1024; // 4 MiB（Sumitsubo 側の読み込み上限と同じ）
export const MAX_SPEC_ROWS = 500;

const MANIFEST_SCHEMA = 'sumitsubo-manifest-v1';
const VERIFY_SCHEMA = 'sumitsubo-verify-v1';
const STATUSES = new Set(['pass', 'fail', 'unverified']);
const PART_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

/** 検査状態を pass / fail / unverified に寄せる。知らない値は未検証（合格と偽らない）。 */
export function normalizeStatus(value) {
  return STATUSES.has(value) ? value : 'unverified';
}

/** JSON として読んだ値同士の深い比較（数値は値で比べるので 3.0 と 3 は等しい）。 */
export function deepEqual(a, b) {
  if (a === b) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return deepEqual(ka, kb) && ka.every((k) => deepEqual(a[k], b[k]));
}

/**
 * 部品フォルダ内の JSON を 1 つ読む。シンボリックリンク・通常ファイル以外・上限超過は拒否する。
 * 無ければ `{ missing: true }`、読めなければ `{ error }`、読めれば `{ value, sha256, bytes }`。
 */
export function readPartJson(absPath, { maxBytes = MAX_SUMITSUBO_JSON_BYTES } = {}) {
  let fd;
  try {
    // O_NOFOLLOW: 最後の要素がシンボリックリンクなら開かない（lstat と open の間の差し替えも防ぐ）
    // O_NONBLOCK: 書き手のいない FIFO などで open が待機しないようにする（種別は直後の fstat で拒否する）
    fd = fs.openSync(absPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { missing: true };
    }
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
      return { error: 'シンボリックリンクは読みません' };
    }
    return { error: `開けません（${err && err.code ? err.code : 'unknown'}）` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { error: '通常ファイルではありません' };
    }
    if (st.size > maxBytes) {
      return { error: `大きすぎます（上限 ${maxBytes} バイト）` };
    }
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n === 0) {
        break;
      }
      off += n;
    }
    const bytes = buf.subarray(0, off);
    let value;
    try {
      value = JSON.parse(bytes.toString('utf8'));
    } catch (err) {
      return { error: `JSON として読めません: ${err.message}` };
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: 'JSON のオブジェクトではありません' };
    }
    return { value, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: off };
  } finally {
    fs.closeSync(fd);
  }
}

const SECTION_LABELS = {
  name: '部品名',
  version: '版',
  units: '単位',
  coordinate_system: '座標系',
  material: '材料',
  mass_max_g: '質量上限（g）',
  volume_max_cm3: '体積上限（cm3）',
  envelope_mm: '外形上限（mm）',
  dimensions: '寸法',
  holes: '穴',
  clearance: 'すきま・干渉',
  manufacturing: '製造条件',
  effects: '効果',
};

function formatScalar(value) {
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}

/** 宣言仕様（result.json の spec）を、節・項目・値の行に平らにする。値は宣言のまま文字列にする。 */
export function specRows(spec, { maxRows = MAX_SPEC_ROWS } = {}) {
  const rows = [];
  let truncated = false;
  const push = (section, item, value) => {
    if (rows.length >= maxRows) {
      truncated = true;
      return;
    }
    rows.push({ section, item, value });
  };
  const walk = (section, prefix, value, depth) => {
    if (value && typeof value === 'object' && !Array.isArray(value) && depth < 6) {
      const keys = Object.keys(value);
      if (keys.length === 0) {
        push(section, prefix, '{}');
      }
      for (const k of keys) {
        walk(section, prefix ? `${prefix}.${k}` : k, value[k], depth + 1);
      }
      return;
    }
    if (Array.isArray(value) && value.length > 0 && value.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
      value.forEach((v, i) => {
        const id = typeof v.id === 'string' ? v.id : `[${i}]`;
        const rest = { ...v };
        if (typeof v.id === 'string') {
          delete rest.id;
        }
        push(section, prefix ? `${prefix}.${id}` : id, JSON.stringify(rest));
      });
      return;
    }
    push(section, prefix, formatScalar(value));
  };
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    for (const [key, value] of Object.entries(spec)) {
      walk(SECTION_LABELS[key] || key, value && typeof value === 'object' ? '' : key, value, 0);
    }
  }
  return { rows, truncated };
}

/** 検査結果の要約（Sumitsubo attest.py の result_summary と同じ項目。無いキーは null）。 */
function resultSummary(result) {
  const orNull = (v) => (v === undefined ? null : v);
  const out = {};
  for (const k of ['stage1', 'stage2', 'stage3', 'overall', 'conformance']) {
    out[k] = orNull(result[k]);
  }
  out.checks = (Array.isArray(result.checks) ? result.checks : []).map((c) => ({
    id: orNull(c?.id),
    scope: orNull(c?.scope),
    status: orNull(c?.status),
  }));
  return out;
}

function baseName(p) {
  return typeof p === 'string' ? p.split(/[\\/]/).pop() : null;
}

function presentSignature(sig) {
  if (!sig || typeof sig !== 'object') {
    return null;
  }
  const at = sig.verified_at && typeof sig.verified_at === 'object' ? sig.verified_at : null;
  return {
    status: normalizeStatus(sig.status),
    result: typeof sig.result === 'string' ? sig.result : null,
    action: typeof sig.action === 'string' ? sig.action : null,
    keyId: typeof sig.key_id === 'string' ? sig.key_id : null,
    verifiedAt: at && typeof at.lower === 'string' && typeof at.upper === 'string' ? { lower: at.lower, upper: at.upper } : null,
    forgeAttestExit: Number.isInteger(sig.forge_attest_exit) ? sig.forge_attest_exit : null,
  };
}

/**
 * 出所証明の表示状態を決める。
 *   verified    … verify.json が今の manifest.json・result.json に対するもので、署名・照合ともに合格
 *   failed      … 同上の verify.json が不合格を報告している（改ざん・不一致・信頼されない鍵など）
 *   unverified  … 検証結果が無い・読めない・今のファイルと合わない・署名を検証できなかった
 *   not_signed  … マニフェストも検証結果も無い（出所証明を作っていない）
 */
export function judgeProvenance({ result, manifest, verify }) {
  const reasons = [];
  if (manifest.missing && verify.missing) {
    return { state: 'not_signed', reasons: ['マニフェストと検証結果がありません（出所証明は作られていません）'] };
  }
  if (manifest.error) {
    reasons.push(`manifest.json: ${manifest.error}`);
  } else if (manifest.missing) {
    reasons.push('manifest.json がありません');
  } else if (manifest.value.schema !== MANIFEST_SCHEMA) {
    reasons.push(`manifest.json の schema が ${MANIFEST_SCHEMA} ではありません`);
  }
  if (verify.error) {
    reasons.push(`verify.json: ${verify.error}`);
  } else if (verify.missing) {
    reasons.push('verify.json がありません（attest.py verify の結果を置くと表示します）');
  } else if (verify.value.schema !== VERIFY_SCHEMA) {
    reasons.push(`verify.json の schema が ${VERIFY_SCHEMA} ではありません`);
  }
  if (reasons.length > 0) {
    return { state: 'unverified', reasons };
  }

  const m = manifest.value;
  const v = verify.value;
  const r = result.value;
  // verify.json が「今のファイル」に対する結果かを確かめる。合わなければ、その結果は今のファイルについて何も言わない。
  if (!HEX64_RE.test(String(v.manifest_sha256)) || v.manifest_sha256 !== manifest.sha256) {
    reasons.push('検証結果のマニフェストのハッシュが今の manifest.json と一致しません');
  }
  const inputs = v.inputs && typeof v.inputs === 'object' ? v.inputs : {};
  if (!HEX64_RE.test(String(inputs.result_file_sha256)) || inputs.result_file_sha256 !== result.sha256) {
    reasons.push('検証結果の検査結果ファイルのハッシュが今の result.json と一致しません');
  }
  if (!deepEqual(v.part, m.part)) {
    reasons.push('検証結果とマニフェストの部品名・版が一致しません');
  }
  if (!deepEqual(m.spec?.content, r.spec)) {
    reasons.push('マニフェストの仕様と result.json の仕様が一致しません');
  }
  const mr = m.result && typeof m.result === 'object' ? { ...m.result } : {};
  delete mr.sha256;
  if (!deepEqual(mr, resultSummary(r))) {
    reasons.push('マニフェストの検査結果の要約と result.json が一致しません');
  }
  if (reasons.length > 0) {
    return { state: 'unverified', reasons };
  }

  const verdict = normalizeStatus(v.verified);
  const sig = presentSignature(v.signature);
  const checks = Array.isArray(v.checks) ? v.checks : [];
  if (verdict === 'fail' || checks.some((c) => c?.status === 'fail')) {
    return { state: 'failed', reasons: ['attest.py verify が不合格を報告しています'] };
  }
  const allPass = checks.length > 0 && checks.every((c) => c?.status === 'pass');
  if (verdict === 'pass' && sig?.status === 'pass' && sig.result === 'Verified' && sig.action === 'pass' && allPass) {
    return { state: 'verified', reasons: [] };
  }
  if (verdict === 'pass') {
    return { state: 'unverified', reasons: ['検証結果の内訳が合格の条件を満たしていません'] };
  }
  return { state: 'unverified', reasons: ['署名を検証できませんでした（attest.py verify の結果が未検証）'] };
}

/** 部品フォルダ 1 つ分の表示モデルを作る（ファイルの読み込み結果から。読み込み自体はしない）。 */
export function buildPartView(dir, { result, manifest, verify }) {
  const view = { dir, errors: [] };
  if (result.missing || result.error) {
    view.errors.push(result.missing ? 'result.json がありません' : `result.json: ${result.error}`);
    view.provenance = { state: 'unverified', reasons: ['検査結果が読めないため表示できません'] };
    return view;
  }
  const r = result.value;
  view.name = typeof r.name === 'string' ? r.name : null;
  view.version = typeof r.version === 'string' ? r.version : null;
  view.overall = normalizeStatus(r.overall);
  view.conformance = normalizeStatus(r.conformance);
  view.conformanceReason = typeof r.conformance_reason === 'string' ? r.conformance_reason : null;
  view.stages = {
    stage1: normalizeStatus(r.stage1),
    stage2: normalizeStatus(r.stage2),
    stage3: normalizeStatus(r.stage3),
  };
  const spec = specRows(r.spec);
  view.specRows = spec.rows;
  view.specTruncated = spec.truncated;
  if (!r.spec || typeof r.spec !== 'object') {
    view.errors.push('result.json に宣言仕様（spec）がありません');
  }
  view.checks = (Array.isArray(r.checks) ? r.checks : []).map((c) => ({
    id: typeof c?.id === 'string' ? c.id : '(id なし)',
    scope: typeof c?.scope === 'string' ? c.scope : null,
    status: normalizeStatus(c?.status),
    reason: typeof c?.reason === 'string' ? c.reason : null,
    measured: c?.measured === undefined ? null : c.measured,
    declared: c?.declared === undefined ? null : c.declared,
  }));
  view.files = (Array.isArray(r.files) ? r.files : []).map((f) => ({
    format: typeof f?.format === 'string' ? f.format : null,
    name: baseName(f?.path),
    bytes: Number.isInteger(f?.bytes) ? f.bytes : null,
  }));

  if (manifest.value && !manifest.error) {
    const m = manifest.value;
    const backend = m.backend && typeof m.backend === 'object' ? m.backend : {};
    view.manifest = {
      sha256: manifest.sha256,
      artifacts: (Array.isArray(m.artifacts) ? m.artifacts : []).map((a) => ({
        format: typeof a?.format === 'string' ? a.format : null,
        name: typeof a?.name === 'string' ? a.name : null,
        bytes: Number.isInteger(a?.bytes) ? a.bytes : null,
        sha256: typeof a?.sha256 === 'string' ? a.sha256 : null,
      })),
      backend: {
        name: typeof backend.name === 'string' ? backend.name : null,
        python: typeof backend.python === 'string' ? backend.python : null,
        packages: backend.packages && typeof backend.packages === 'object' ? backend.packages : {},
        pinMismatch: Array.isArray(backend.pin_mismatch) ? backend.pin_mismatch : [],
      },
      tool: m.tool && typeof m.tool === 'object' ? { repo: m.tool.repo ?? null, commit: m.tool.commit ?? null } : null,
      identityNote: typeof m.identity_note === 'string' ? m.identity_note : null,
    };
  } else {
    view.manifest = null;
  }

  view.provenance = judgeProvenance({ result, manifest, verify });
  if (verify.value && !verify.error) {
    const v = verify.value;
    view.provenance.signature = presentSignature(v.signature);
    view.provenance.checks = (Array.isArray(v.checks) ? v.checks : []).map((c) => ({
      id: typeof c?.id === 'string' ? c.id : '(id なし)',
      status: normalizeStatus(c?.status),
      reason: typeof c?.reason === 'string' ? c.reason : null,
    }));
    view.provenance.verdict = normalizeStatus(v.verified);
  }
  return view;
}

/**
 * ワークスペースの `sumitsubo/` 配下を読み、部品ごとの表示モデルを返す。
 * `sumitsubo/` が無ければ空。`sumitsubo/` 自体と部品フォルダのシンボリックリンクは辿らない。
 */
export function loadSumitsuboParts(workspaceRootReal, { maxParts = MAX_SUMITSUBO_PARTS, maxBytes = MAX_SUMITSUBO_JSON_BYTES } = {}) {
  const dirAbs = path.join(workspaceRootReal, SUMITSUBO_DIR);
  let st;
  try {
    st = fs.lstatSync(dirAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { found: false, truncated: false, parts: [], skipped: [] };
    }
    throw new HttpError(403, `${SUMITSUBO_DIR}/ を読めません`, 'SUMITSUBO_DIR_UNREADABLE');
  }
  if (st.isSymbolicLink()) {
    throw new HttpError(403, `${SUMITSUBO_DIR}/ がシンボリックリンクのため読みません`, 'SYMLINK_FORBIDDEN');
  }
  if (!st.isDirectory()) {
    throw new HttpError(403, `${SUMITSUBO_DIR} がディレクトリではありません`, 'NOT_A_DIRECTORY');
  }

  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const parts = [];
  const skipped = [];
  let truncated = false;
  for (const ent of entries) {
    if (ent.isSymbolicLink()) {
      skipped.push({ name: ent.name, reason: 'シンボリックリンクは辿りません' });
      continue;
    }
    if (!ent.isDirectory()) {
      continue;
    }
    if (!PART_DIR_RE.test(ent.name)) {
      skipped.push({ name: ent.name, reason: 'フォルダ名は英数字・._- の 64 文字までです（先頭は英数字）' });
      continue;
    }
    if (parts.length >= maxParts) {
      truncated = true;
      break;
    }
    const partAbs = path.join(dirAbs, ent.name);
    const files = {};
    for (const f of SUMITSUBO_FILES) {
      files[f.replace('.json', '')] = readPartJson(path.join(partAbs, f), { maxBytes });
    }
    parts.push(buildPartView(`${SUMITSUBO_DIR}/${ent.name}`, files));
  }
  return { found: true, truncated, parts, skipped };
}
