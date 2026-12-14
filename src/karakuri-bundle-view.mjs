import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './security.mjs';
import { specDigest } from './karakuri-spec-digest.mjs';

/**
 * 検品室「連携束（Karakuri）」の読み込みと表示モデルの作成（Karakuri 段 4-4。
 * sigil-karakuri-stage ADR 0004 決定 1・3・5、sigil ADR 0100）。
 *
 * 入力は、許可ワークスペース直下の `karakuri/<束>/` に置いた連携束 `karakuri-bundle` v1
 * （`bundle.json`・`check-result.json`・`spec.json`。任意で `bundle.json.attest.json`）。
 * 出所証明の検証結果は、束のフォルダの外（`karakuri/<束>.attest-result.json`）に置く。束のフォルダに余剰ファイルは置けない。
 *
 * 読み取り専用。ファイルを書かず、外部コマンドも実行しない。
 * **Atelier は署名を検証しない（forge-attest を呼ばない）。** 表示するのは、別に実行された forge-attest `verify` の結果と、
 * それが今の束に対するものかの照合だけ。照合できない・欠落・未知の結果は `PolicyError` として遮断する（決定 5）。
 * 仕様が正しいこと・検査が十分なことは、どの表示も保証しない。
 */

export const KARAKURI_DIR = 'karakuri';
export const POLICY_FILE = 'attest-policy.json';
export const ATTEST_RESULT_SUFFIX = '.attest-result.json';
export const MAX_KARAKURI_BUNDLES = 50;
export const MAX_SPEC_ROWS = 500;
export const MAX_COUNTEREXAMPLES = 200;
export const MAX_RESULT_BYTES = 64 * 1024;
// 束の入力サイズ上限（バイト。spec-format.md §6.3）
export const SIZE_LIMITS = Object.freeze({ 'bundle.json': 65536, 'check-result.json': 1048576, 'spec.json': 16777216 });

const BUNDLE_FILES = ['bundle.json', 'check-result.json', 'spec.json'];
const OPTIONAL_FILE = 'bundle.json.attest.json';
const ROLES = { 'check-result.json': 'check_result', 'spec.json': 'spec' };
const BUNDLE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WARN_MS = 90 * DAY_MS;
const ATTEST_RESULT_SCHEMA = 'karakuri-attest-result-v1';
const KIND = 'karakuri-bundle';

/** forge-attest の結果 7 分類（sigil ADR 0076 決定 3.1）。 */
export const RESULT_CODES = Object.freeze([
  'Verified',
  'Unsigned',
  'UnverifiedDependency',
  'ExpiredKey',
  'InvalidSignature',
  'RevokedKey',
  'PolicyError',
]);
const DOWNGRADABLE = new Set(['Unsigned', 'ExpiredKey', 'UnverifiedDependency']);
const ALWAYS_BLOCKED = new Set(['InvalidSignature', 'RevokedKey', 'PolicyError']);

/** 検査結果の 12 欄（spec-format.md §4.1）。これ以外の欄は黙って捨てず「未知」として出す。 */
const RESULT_FIELDS = new Set([
  'format', 'version', 'verdict', 'verdict_ja', 'reason', 'has_unverified_scope', 'unverified_scope',
  'spec_digest', 'spec_name', 'counterexamples', 'layers', 'coverage',
]);
/** チェッカが出す反例の種別（sigil/karakuri/checker.sigil、コミット cb6a57d）。これ以外の種別は「未知」と表示する。 */
export const KNOWN_COUNTEREXAMPLE_KINDS = new Set([
  'asset_hash', 'broken_reference', 'conformance', 'deformer_cycle', 'draw_order', 'expression_id', 'expression_param_driven',
  'expression_param_order', 'expression_param_unknown', 'expression_value_range', 'input_mapping_physics_driven', 'input_mapping_range',
  'mesh_uv', 'motion_duration', 'motion_id', 'motion_key_count', 'motion_key_step_order', 'motion_key_step_range',
  'motion_key_value_range', 'motion_track_driven', 'motion_track_duplicate', 'motion_track_unknown_param', 'order_invariant',
  'param_range', 'part_opacity', 'physics_acceleration_limit', 'physics_displacement_limit', 'physics_displacement_range',
  'physics_stability', 'physics_target_duplicate', 'physics_target_is_input', 'physics_velocity_limit', 'step_dt', 'stretch_ratio',
]);
const VERDICTS = new Set(['verified', 'counterexample', 'unverified']);
const LAYER_NAMES = ['static', 'exhaustive', 'runtime'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sameKeys = (o, keys) => {
  const a = Object.keys(o).sort();
  const b = [...keys].sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
};

class Reject extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}
const reject = (reason, detail) => {
  throw new Reject(reason, detail);
};

/** ファイルを 1 つ、生のバイト列で読む。シンボリックリンク・通常ファイル以外・上限超過は拒否する。 */
function readRaw(absPath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { missing: true };
    }
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
      return { error: 'symlink' };
    }
    return { error: `open:${err && err.code ? err.code : 'unknown'}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { error: 'notfile' };
    }
    if (st.size > maxBytes) {
      return { error: 'toolarge', size: st.size };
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
    return { buf: buf.subarray(0, off) };
  } finally {
    fs.closeSync(fd);
  }
}

function parseJson(buf, what) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    return reject('MissingField', `${what} が JSON として読めない`);
  }
}

function pathIsUnsafe(p) {
  return p.startsWith('/') || p.includes('\\') || /^[A-Za-z]:/.test(p) || p.split('/').some((seg) => seg === '..') || p.includes('/');
}

/**
 * 束の検証（spec-format.md §6.4 の結び付け 1〜5）。Karakuri の `browser/karakuri-bundle.mjs`（コミット cb6a57d）と同じ規則。
 * 戻り値: `{ ok: true, manifest, spec, result, bundleSha256, attestFile }` または `{ ok: false, reason, detail }`（理由の語は §6.4 の表）。
 */
export function verifyBundleDir(dirAbs) {
  try {
    return { ok: true, ...check(dirAbs) };
  } catch (e) {
    if (e instanceof Reject) {
      return { ok: false, reason: e.reason, detail: e.detail };
    }
    throw e;
  }
}

function check(dir) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return reject('MissingField', '束のフォルダを読めない');
  }
  const names = ents.map((e) => e.name);
  for (const e of ents) {
    if (e.name === OPTIONAL_FILE) {
      continue;
    }
    if (!BUNDLE_FILES.includes(e.name)) {
      reject('ExtraFile', `余剰のファイル: ${e.name}`);
    }
    if (!e.isFile()) {
      reject('PathEscape', `通常のファイルでない: ${e.name}`);
    }
  }
  for (const n of BUNDLE_FILES) {
    if (!names.includes(n)) {
      reject('MissingField', `束のファイルが無い: ${n}`);
    }
  }
  // 結び付け 5: 読む前にサイズ上限（§6.3）。読むときは O_NOFOLLOW で、確認と読み込みの間の差し替えも拒む
  const raw = {};
  for (const n of BUNDLE_FILES) {
    const r = readRaw(path.join(dir, n), SIZE_LIMITS[n]);
    if (r.error === 'toolarge') {
      reject('SizeLimitExceeded', `${n} が上限 ${SIZE_LIMITS[n]} バイトを超える（${r.size}）`);
    }
    if (r.error === 'symlink' || r.error === 'notfile') {
      reject('PathEscape', `通常のファイルでない: ${n}`);
    }
    if (r.error || r.missing) {
      reject('MissingField', `束のファイルを読めない: ${n}`);
    }
    raw[n] = r.buf;
  }

  const manifest = parseJson(raw['bundle.json'], 'bundle.json');
  if (!isObj(manifest)) {
    reject('MissingField', 'bundle.json がオブジェクトでない');
  }
  if (manifest.format !== 'karakuri-bundle' || manifest.version !== 1) {
    reject('UnknownFormat', `未知の形式・版: ${JSON.stringify(manifest.format)} v${JSON.stringify(manifest.version)}`);
  }
  if (!sameKeys(manifest, ['files', 'format', 'generator', 'source', 'spec_digest', 'spec_name', 'version'])) {
    reject('MissingField', 'マニフェストの欄の集合が §6.2 と一致しない');
  }
  if (typeof manifest.spec_digest !== 'string' || typeof manifest.spec_name !== 'string') {
    reject('MissingField', 'spec_digest・spec_name が文字列でない');
  }
  const g = manifest.generator;
  if (!isObj(g) || !sameKeys(g, ['checker', 'exporter', 'reference_impl', 'spec_version'])) {
    reject('MissingField', 'generator の欄が §6.2 と一致しない');
  }
  for (const t of ['exporter', 'checker']) {
    if (!isObj(g[t]) || !sameKeys(g[t], ['id', 'sha256']) || typeof g[t].id !== 'string' || g[t].id === '' || !HEX64.test(g[t].sha256 ?? '')) {
      reject('MissingField', `generator.${t} は id（空でない文字列）と sha256（64 桁 16 進）だけ`);
    }
  }
  if (typeof g.reference_impl !== 'string' || g.reference_impl === '' || !Number.isInteger(g.spec_version)) {
    reject('MissingField', 'generator.reference_impl・spec_version の型が不正');
  }
  if (g.spec_version !== 3) {
    reject('UnknownFormat', `generator.spec_version が現行の仕様の版 3 でない: ${g.spec_version}`);
  }
  const src = manifest.source;
  if (!isObj(src) || !sameKeys(src, ['commit', 'repo']) || typeof src.commit !== 'string' || typeof src.repo !== 'string') {
    reject('MissingField', 'source は repo・commit の 2 欄だけ');
  }
  const srcEmpty = src.repo === '' && src.commit === '';
  if (!srcEmpty && !(src.repo !== '' && HEX40.test(src.commit))) {
    reject('MissingField', 'source は両方空、または repo が空でなく commit が 40 桁 16 進');
  }

  if (!Array.isArray(manifest.files)) {
    reject('MissingField', 'files が配列でない');
  }
  for (const f of manifest.files) {
    if (isObj(f) && typeof f.path === 'string' && pathIsUnsafe(f.path)) {
      reject('PathEscape', `files の path が束の外・絶対パスを指す: ${f.path}`);
    }
  }
  const want = ['check-result.json', 'spec.json'];
  if (manifest.files.length !== 2) {
    reject('MissingField', 'files はちょうど 2 要素');
  }
  manifest.files.forEach((f, i) => {
    if (!isObj(f) || !sameKeys(f, ['bytes', 'path', 'role', 'sha256'])) {
      reject('MissingField', `files[${i}] の欄が §6.2 と一致しない`);
    }
    if (f.path !== want[i] || f.role !== ROLES[want[i]]) {
      reject('MissingField', `files[${i}] は path ${want[i]}・role ${ROLES[want[i]]} のはず（重複・欠落・入れ替え）`);
    }
    if (!HEX64.test(f.sha256) || !Number.isInteger(f.bytes) || f.bytes < 0) {
      reject('MissingField', `files[${i}] の sha256・bytes の型が不正`);
    }
  });

  // 結び付け 1: 実測の SHA-256・バイト数
  for (const f of manifest.files) {
    const buf = raw[f.path];
    if (buf.length !== f.bytes || sha256(buf) !== f.sha256) {
      reject('BundleDigestMismatch', `${f.path} の実測がマニフェストと一致しない`);
    }
  }

  const result = parseJson(raw['check-result.json'], 'check-result.json');
  if (!isObj(result) || result.format !== 'karakuri-check-result' || result.version !== 1) {
    reject('UnknownFormat', 'check-result.json が karakuri-check-result v1 でない');
  }
  if (result.verdict !== 'verified' && result.verdict !== 'counterexample') {
    reject('UnknownFormat', `検査結果の verdict が束にできる値（verified・counterexample）でない: ${JSON.stringify(result.verdict)}`);
  }
  const spec = parseJson(raw['spec.json'], 'spec.json');
  if (!isObj(spec) || spec.format !== 'karakuri-spec' || spec.version !== 3) {
    reject('UnknownFormat', 'spec.json が karakuri-spec v3 でない');
  }
  // 結び付け 2: digest の再計算
  let recomputed;
  try {
    recomputed = specDigest(spec);
  } catch (e) {
    return reject('SpecDigestMismatch', `仕様のダイジェストを再計算できない: ${e.reason ?? e.message}`);
  }
  if (spec.digest !== recomputed) {
    reject('SpecDigestMismatch', 'spec.json の digest が再計算値と一致しない');
  }
  // 結び付け 3
  if (result.spec_digest !== spec.digest || manifest.spec_digest !== spec.digest) {
    reject('SpecDigestMismatch', 'check-result.json・spec.json・bundle.json の spec_digest が一致しない');
  }
  const specName = isObj(spec.spec) ? spec.spec.name : undefined;
  if (typeof specName !== 'string' || manifest.spec_name !== specName || result.spec_name !== specName) {
    reject('SpecDigestMismatch', 'bundle.json・spec.json・check-result.json の仕様名（spec_name）が一致しない');
  }
  return { manifest, spec, result, bundleSha256: sha256(raw['bundle.json']) };
}

// ---------------------------------------------------------------------------
// 出所証明の扱い（ADR 0004 決定 5 の表。Karakuri の browser/karakuri-attest-policy.mjs と同じ規則）
// ---------------------------------------------------------------------------

/** warn が有効なのは、mode が 'warn'・理由が空白だけでない・期限が now より先で now から 90 日以内のときだけ。それ以外は enforce。 */
export function effectiveMode(policy, now) {
  if (!policy || policy.mode !== 'warn') {
    return 'enforce';
  }
  const ok =
    typeof policy.reason === 'string' && policy.reason.trim() !== '' && Number.isFinite(policy.expires_at) && Number.isFinite(now) &&
    policy.expires_at > now && policy.expires_at - now <= MAX_WARN_MS;
  return ok ? 'warn' : 'enforce';
}

const CODE_TEXT = {
  Verified: '署名・鍵・依存の検証に合格しました',
  Unsigned: '出所証明（bundle.json.attest.json）がありません',
  UnverifiedDependency: '依存の出所・ハッシュを確かめられませんでした',
  ExpiredKey: '署名鍵の有効期間が切れています',
  InvalidSignature: '署名が合いません（改ざんの疑い）',
  RevokedKey: '署名鍵が失効しています',
  PolicyError: '検証の基盤・結果に不備があります',
};

/**
 * 表示するかどうかと印を決める。bundle は束の検証結果（`ok`）、code は forge-attest の結果コード（7 分類。それ以外・欠落は PolicyError）。
 * 戻り値: `{ show, mark: 'verified' | 'unknown_origin' | null, code, mode, reason }`
 */
export function decideDisplay({ bundle, code, policy, now }) {
  const mode = effectiveMode(policy, now);
  if (!bundle || bundle.ok !== true) {
    return { show: false, mark: null, code: null, mode, reason: bundle && bundle.reason ? bundle.reason : 'BundleInvalid' };
  }
  const c = RESULT_CODES.includes(code) ? code : 'PolicyError';
  if (c === 'Verified') {
    return { show: true, mark: 'verified', code: c, mode, reason: c };
  }
  if (ALWAYS_BLOCKED.has(c)) {
    return { show: false, mark: null, code: c, mode, reason: c };
  }
  if (DOWNGRADABLE.has(c) && mode === 'warn') {
    return { show: true, mark: 'unknown_origin', code: c, mode, reason: c };
  }
  return { show: false, mark: null, code: c, mode, reason: c };
}

/** ADR 0100 決定 4 の `dependencies`（束の中身から作る期待値）。 */
function expectedDependencies(manifest) {
  const src = manifest.source;
  const g = manifest.generator;
  return [
    { name: 'karakuri-exporter', source: src.repo, pin: src.commit, sha256: g.exporter.sha256 },
    { name: 'karakuri-checker', source: src.repo, pin: src.commit, sha256: g.checker.sha256 },
    { name: 'karakuri-spec', source: 'karakuri-bundle/spec.json', pin: `spec-v${g.spec_version}`, sha256: manifest.spec_digest },
  ];
}

const depKey = (d) => (isObj(d) && typeof d.name === 'string' ? d.name : '');
function depsMatch(actual, manifest) {
  if (!Array.isArray(actual)) {
    return false;
  }
  const exp = expectedDependencies(manifest);
  if (actual.length !== exp.length) {
    return false;
  }
  const sorted = [...actual].sort((a, b) => (depKey(a) < depKey(b) ? -1 : depKey(a) > depKey(b) ? 1 : 0));
  const want = [...exp].sort((a, b) => (a.name < b.name ? -1 : 1));
  return want.every((w, i) => isObj(sorted[i]) && sameKeys(sorted[i], ['name', 'source', 'pin', 'sha256']) &&
    ['name', 'source', 'pin', 'sha256'].every((k) => sorted[i][k] === w[k]));
}

/** ADR 0100 決定 2: `Verified` のあとの、ペイロードと束の一致の確認。合わない項目の説明を返す（無ければ null）。 */
export function payloadMismatch(payload, manifest) {
  if (!isObj(payload)) {
    return 'ペイロードが検証結果にありません';
  }
  if (payload.artifact_kind !== KIND) {
    return `artifact_kind が ${KIND} ではありません`;
  }
  if (payload.artifact_name !== manifest.spec_name) {
    return 'artifact_name が束の spec_name と一致しません';
  }
  if (payload.artifact_version !== manifest.spec_digest) {
    return 'artifact_version が束の spec_digest と一致しません';
  }
  if (payload.source_repo !== manifest.source.repo || payload.source_commit !== manifest.source.commit) {
    return 'source_repo・source_commit が束の source と一致しません（source が空の束は署名されません）';
  }
  if (manifest.source.repo === '') {
    return '束の source が空です（署名されない束）';
  }
  if (!depsMatch(payload.dependencies, manifest)) {
    return 'dependencies が ADR 0100 決定 4 の一覧と一致しません';
  }
  return null;
}

/**
 * 出所証明の結果コードを、束と検証結果ファイルから決める。Atelier は署名を検証しないので、ここは結果ファイルの照合だけ。
 * 戻り値: `{ code, notes[] }`。照合できないものはすべて PolicyError（失敗は閉じる）。
 */
export function resolveAttestCode({ verified, attestFile, resultFile }) {
  const notes = [];
  const hasAttest = Boolean(attestFile && attestFile.sha256);
  if (resultFile.missing) {
    if (!hasAttest) {
      return { code: 'Unsigned', notes };
    }
    notes.push('証明ファイルはありますが、forge-attest verify の結果（attest-result）がありません');
    return { code: 'PolicyError', notes };
  }
  if (resultFile.error) {
    notes.push(`検証結果ファイルを読めません（${resultFile.error}）`);
    return { code: 'PolicyError', notes };
  }
  const r = resultFile.value;
  if (!isObj(r) || r.schema !== ATTEST_RESULT_SCHEMA) {
    notes.push(`検証結果ファイルの schema が ${ATTEST_RESULT_SCHEMA} ではありません`);
    return { code: 'PolicyError', notes };
  }
  if (!RESULT_CODES.includes(r.result)) {
    notes.push('検証結果ファイルの result が既知の 7 分類にありません');
    return { code: 'PolicyError', notes };
  }
  if (r.bundle_sha256 !== verified.bundleSha256) {
    notes.push('検証結果が今の bundle.json に対するものではありません（bundle_sha256 が一致しません）');
    return { code: 'PolicyError', notes };
  }
  if (r.result === 'Unsigned') {
    if (hasAttest) {
      notes.push('検証結果は Unsigned ですが、証明ファイルがあります');
      return { code: 'PolicyError', notes };
    }
    return { code: 'Unsigned', notes };
  }
  if (!hasAttest) {
    notes.push(`検証結果は ${r.result} ですが、束に証明ファイルがありません`);
    return { code: 'PolicyError', notes };
  }
  if (r.attest_sha256 !== attestFile.sha256) {
    notes.push('検証結果が今の bundle.json.attest.json に対するものではありません（attest_sha256 が一致しません）');
    return { code: 'PolicyError', notes };
  }
  if (!ALWAYS_BLOCKED.has(r.result)) {
    const bad = payloadMismatch(r.payload, verified.manifest);
    if (bad) {
      notes.push(`ペイロードと束の一致の確認に失敗しました: ${bad}`);
      return { code: 'PolicyError', notes };
    }
  }
  return { code: r.result, notes };
}

// ---------------------------------------------------------------------------
// 表示モデル
// ---------------------------------------------------------------------------

const short = (h) => (typeof h === 'string' && h.length > 16 ? `${h.slice(0, 16)}…` : h ?? '');
const text = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
const clip = (s, n = 400) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 仕様一覧（決定 3: 素材・パラメータ・入力写像・デフォーマ・パーツ・物理・表情・モーション・不変条件・適合宣言の要約と digest・版）。 */
export function specSummary(spec, { maxRows = MAX_SPEC_ROWS } = {}) {
  const s = isObj(spec.spec) ? spec.spec : {};
  const rows = [];
  let truncated = false;
  const push = (section, item, value) => {
    if (rows.length >= maxRows) {
      truncated = true;
      return;
    }
    rows.push({ section, item: text(item ?? ''), value: clip(text(value ?? '')) });
  };
  const list = (key) => (Array.isArray(s[key]) ? s[key].filter(isObj) : []);
  for (const a of list('assets')) {
    push('素材', a.id, `sha256 ${short(a.sha256)}`);
  }
  for (const p of list('parameters')) {
    push('パラメータ', p.id, `${p.type ?? ''} ${p.min}〜${p.max}（既定 ${p.default}）${p.unit ? ` ${p.unit}` : ''}`);
  }
  for (const m of list('input_mappings')) {
    push('入力写像', m.id, `${m.input_name} → ${m.target_param_id}（入力 ${m.input_min}〜${m.input_max}、キー ${Array.isArray(m.keys) ? m.keys.length : 0}）`);
  }
  for (const m of list('meshes')) {
    push('メッシュ', m.id, `頂点 ${Array.isArray(m.vertices) ? m.vertices.length : 0}、三角形 ${Array.isArray(m.triangles) ? m.triangles.length : 0}`);
  }
  for (const d of list('deformers')) {
    push('デフォーマ', d.id, `${d.kind ?? ''}（親 ${d.parent_id || 'なし'}、パラメータ ${d.param_id}）`);
  }
  for (const p of list('parts')) {
    push('パーツ', p.id, `素材 ${p.asset_id}、メッシュ ${p.mesh_id}、デフォーマ ${p.deformer_id || 'なし'}、描画順 ${p.draw_order}、不透明度 ${p.opacity}`);
  }
  for (const p of list('physics')) {
    push('物理', p.id, `${p.model ?? ''}/${p.integrator ?? ''}（${p.input_param_id} → ${p.target_param_id}、質量 ${p.mass}、剛性 ${p.stiffness}、減衰 ${p.damping}）`);
  }
  for (const e of list('expressions')) {
    push('表情', e.id, `値 ${Array.isArray(e.values) ? e.values.length : 0} 件`);
  }
  for (const m of list('motions')) {
    push('モーション', m.id, `${m.loop ? 'ループ' : '一回'}、${m.duration_steps} ステップ、トラック ${Array.isArray(m.tracks) ? m.tracks.length : 0}`);
  }
  const inv = isObj(s.invariants) ? s.invariants : {};
  push('不変条件', 'max_stretch_ratio', inv.max_stretch_ratio);
  for (const o of Array.isArray(inv.order_invariants) ? inv.order_invariants.filter(isObj) : []) {
    push('不変条件', '重なり順', `${o.front_part_id} は ${o.back_part_id} の手前`);
  }
  const v = isObj(s.validation) ? s.validation : {};
  push('検査の設定', 'validation', `grid_steps ${v.grid_steps}、random_samples ${v.random_samples}、random_seed ${v.random_seed}、physics_steps ${v.physics_steps}`);
  const c = isObj(s.conformance) ? s.conformance : {};
  const ref = isObj(c.reference_impl) ? c.reference_impl : {};
  push('適合宣言', '参照実装', `${ref.name ?? ''} ${ref.version ?? ''}（digest ${short(ref.digest)}）`);
  for (const [k, t] of Object.entries(isObj(c.tolerances) ? c.tolerances : {})) {
    push('適合宣言', `許容誤差 ${k}`, isObj(t) ? `abs ${t.abs}、rel ${t.rel}` : text(t));
  }
  return {
    name: typeof s.name === 'string' ? s.name : null,
    digest: typeof spec.digest === 'string' ? spec.digest : null,
    version: Number.isInteger(spec.version) ? spec.version : null,
    stepDt: s.step_dt ?? null,
    rows,
    truncated,
  };
}

function layerView(layers, name) {
  const l = isObj(layers) && isObj(layers[name]) ? layers[name] : null;
  if (!l) {
    return { name, verdict: 'unknown', reason: null, checks: [] };
  }
  return {
    name,
    verdict: VERDICTS.has(l.verdict) ? l.verdict : 'unknown',
    reason: typeof l.reason === 'string' ? l.reason : null,
    checks: (Array.isArray(l.checks) ? l.checks : []).filter(isObj).map((c) => ({
      id: typeof c.id === 'string' ? c.id : '(id なし)',
      verdict: VERDICTS.has(c.verdict) ? c.verdict : 'unknown',
      reason: typeof c.reason === 'string' ? c.reason : null,
    })),
  };
}

/** 検査結果（決定 3: 3 値・層ごとの検査・再現できる反例・未検証範囲・coverage）。`verified` でも未検証の範囲を必ず出す。 */
export function checkSummary(result) {
  const verdict = VERDICTS.has(result.verdict) ? result.verdict : 'unverified';
  const scope = Array.isArray(result.unverified_scope) ? result.unverified_scope.filter((x) => typeof x === 'string') : [];
  const ces = Array.isArray(result.counterexamples) ? result.counterexamples.filter(isObj) : [];
  const counterexamples = ces.slice(0, MAX_COUNTEREXAMPLES).map((ce) => {
    const kind = typeof ce.kind === 'string' ? ce.kind : '';
    const known = KNOWN_COUNTEREXAMPLE_KINDS.has(kind);
    const repro = Object.entries(ce)
      .filter(([k]) => !['kind', 'layer', 'target_id', 'detail'].includes(k))
      .map(([k, v]) => ({ name: k, value: clip(text(v)) }));
    return {
      kind: kind || '(種別なし)',
      known,
      layer: typeof ce.layer === 'string' ? ce.layer : null,
      targetId: typeof ce.target_id === 'string' ? ce.target_id : null,
      detail: typeof ce.detail === 'string' ? ce.detail : null,
      repro,
    };
  });
  const cov = isObj(result.coverage) ? result.coverage : null;
  return {
    verdict,
    verdictJa: typeof result.verdict_ja === 'string' ? result.verdict_ja : null,
    reason: typeof result.reason === 'string' ? result.reason : null,
    // verified でも、未検証の範囲は常に出す（全域の保証として見せない）。欄が false・空でも固定の注意を出す。
    hasUnverifiedScope: true,
    declaredUnverifiedScope: result.has_unverified_scope === true,
    unverifiedScope: scope,
    layers: LAYER_NAMES.map((n) => layerView(result.layers, n)),
    counterexamples,
    counterexamplesTruncated: ces.length > MAX_COUNTEREXAMPLES,
    coverage: cov ? Object.entries(cov).map(([k, v]) => ({ name: k, value: clip(text(v)) })) : null,
    unknownFields: Object.keys(result)
      .filter((k) => !RESULT_FIELDS.has(k))
      .map((k) => ({ name: k, value: clip(text(result[k])) })),
  };
}

function readSmallJson(absPath) {
  const r = readRaw(absPath, MAX_RESULT_BYTES);
  if (r.missing) {
    return { missing: true };
  }
  if (r.error) {
    return { error: r.error === 'toolarge' ? `大きすぎます（上限 ${MAX_RESULT_BYTES} バイト）` : r.error === 'symlink' ? 'シンボリックリンクは読みません' : '通常ファイルではありません' };
  }
  try {
    const value = JSON.parse(r.buf.toString('utf8'));
    return { value, sha256: sha256(r.buf) };
  } catch {
    return { error: 'JSON として読めません' };
  }
}

function readPolicy(dirAbs) {
  const r = readSmallJson(path.join(dirAbs, POLICY_FILE));
  if (r.missing) {
    return { policy: null, note: null };
  }
  if (r.error || !isObj(r.value)) {
    return { policy: null, note: `${POLICY_FILE} を読めないため enforce（既定）で扱います` };
  }
  const expires = typeof r.value.expires_at === 'string' ? Date.parse(r.value.expires_at) : Number.NaN;
  return {
    policy: { mode: r.value.mode, reason: r.value.reason, expires_at: expires },
    note: null,
    raw: { mode: r.value.mode === 'warn' ? 'warn' : 'enforce', reason: typeof r.value.reason === 'string' ? r.value.reason : null, expiresAt: typeof r.value.expires_at === 'string' ? r.value.expires_at : null },
  };
}

/** 束 1 つ分の表示モデル。表示しない（遮断）ときは、束の中身（仕様・検査結果）を一切含めず、理由だけを返す。 */
export function buildBundleView(name, dirAbs, attestResultAbs, { policy, now }) {
  const view = { dir: `${KARAKURI_DIR}/${name}`, name };
  const verified = verifyBundleDir(dirAbs);
  if (!verified.ok) {
    view.bundle = { ok: false, reason: verified.reason, detail: verified.detail };
    view.shown = false;
    view.provenance = { state: 'blocked', code: null, text: '束の検証に失敗したため表示しません（証明の有無によりません）', notes: [] };
    return view;
  }
  view.bundle = { ok: true };
  const att = readRaw(path.join(dirAbs, OPTIONAL_FILE), MAX_RESULT_BYTES);
  const attestFile = att.buf ? { sha256: sha256(att.buf) } : null;
  const attestProblem = att.error ? `証明ファイルを読めません（${att.error}）` : null;
  const resultFile = readSmallJson(attestResultAbs);
  const resolved = attestProblem ? { code: 'PolicyError', notes: [attestProblem] } : resolveAttestCode({ verified, attestFile, resultFile });
  const decision = decideDisplay({ bundle: { ok: true }, code: resolved.code, policy, now });
  view.shown = decision.show;
  const state = decision.mark === 'verified' ? 'verified' : decision.mark === 'unknown_origin' ? 'unknown_origin' : 'blocked';
  view.provenance = {
    state,
    code: decision.code,
    mode: decision.mode,
    text: decision.show
      ? decision.mark === 'verified'
        ? '出所確認済み（forge-attest verify の結果。Atelier は署名を再検証していません）'
        : '出所不明（期限つき warn の開発中の束）'
      : `遮断: ${CODE_TEXT[decision.code] ?? decision.code}`,
    notes: resolved.notes,
    attestFile: Boolean(attestFile),
  };
  if (!decision.show) {
    return view;
  }
  view.manifest = {
    specName: verified.manifest.spec_name,
    specDigest: verified.manifest.spec_digest,
    source: { repo: verified.manifest.source.repo, commit: verified.manifest.source.commit },
    generator: {
      exporter: { id: verified.manifest.generator.exporter.id, sha256: verified.manifest.generator.exporter.sha256 },
      checker: { id: verified.manifest.generator.checker.id, sha256: verified.manifest.generator.checker.sha256 },
      referenceImpl: verified.manifest.generator.reference_impl,
      specVersion: verified.manifest.generator.spec_version,
    },
    bundleSha256: verified.bundleSha256,
  };
  view.spec = specSummary(verified.spec);
  view.check = checkSummary(verified.result);
  return view;
}

/**
 * ワークスペースの `karakuri/` 配下を読み、束ごとの表示モデルを返す。
 * `karakuri/` が無ければ空。`karakuri/` 自体と束のフォルダのシンボリックリンクは辿らない。
 */
export function loadKarakuriBundles(workspaceRootReal, { now = Date.now(), maxBundles = MAX_KARAKURI_BUNDLES } = {}) {
  const dirAbs = path.join(workspaceRootReal, KARAKURI_DIR);
  let st;
  try {
    st = fs.lstatSync(dirAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { found: false, truncated: false, bundles: [], skipped: [], policy: { mode: 'enforce', note: null } };
    }
    throw new HttpError(403, `${KARAKURI_DIR}/ を読めません`, 'KARAKURI_DIR_UNREADABLE');
  }
  if (st.isSymbolicLink()) {
    throw new HttpError(403, `${KARAKURI_DIR}/ がシンボリックリンクのため読みません`, 'SYMLINK_FORBIDDEN');
  }
  if (!st.isDirectory()) {
    throw new HttpError(403, `${KARAKURI_DIR} がディレクトリではありません`, 'NOT_A_DIRECTORY');
  }
  const pol = readPolicy(dirAbs);
  const mode = effectiveMode(pol.policy, now);
  const policyView = {
    mode,
    note: pol.note,
    declared: pol.raw ?? null,
    lapsed: Boolean(pol.raw && pol.raw.mode === 'warn' && mode === 'enforce'),
  };

  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const bundles = [];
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
    if (!BUNDLE_NAME_RE.test(ent.name)) {
      skipped.push({ name: ent.name, reason: 'フォルダ名は英数字・._- の 64 文字までです（先頭は英数字）' });
      continue;
    }
    if (bundles.length >= maxBundles) {
      truncated = true;
      break;
    }
    bundles.push(
      buildBundleView(ent.name, path.join(dirAbs, ent.name), path.join(dirAbs, `${ent.name}${ATTEST_RESULT_SUFFIX}`), { policy: pol.policy, now }),
    );
  }
  return { found: true, truncated, bundles, skipped, policy: policyView };
}
