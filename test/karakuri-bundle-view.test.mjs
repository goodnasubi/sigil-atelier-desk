import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAppServer } from '../src/server.mjs';
import {
  KNOWN_COUNTEREXAMPLE_KINDS,
  RESULT_CODES,
  SIZE_LIMITS,
  checkSummary,
  decideDisplay,
  effectiveMode,
  loadKarakuriBundles,
  payloadMismatch,
  resolveAttestCode,
  specSummary,
  verifyBundleDir,
} from '../src/karakuri-bundle-view.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Karakuri（sigil-karakuri-stage、コミット cb6a57d）の書き出し器・チェッカ・束の書き出し CLI が実際に書いた束。
//   verified       … 検査結果が verified（ソースあり）
//   counterexample … 検査結果が counterexample（反例 1 件）
const FIXTURES = path.join(__dirname, 'fixtures', 'karakuri');
const NOW = Date.parse('2026-12-15T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function makeWorkspace(t, bundles = ['verified']) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-karakuri-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'workspace');
  fs.mkdirSync(path.join(ws, 'karakuri'), { recursive: true });
  for (const b of bundles) {
    fs.cpSync(path.join(FIXTURES, b), path.join(ws, 'karakuri', b), { recursive: true });
  }
  return { base, ws, dir: (b) => path.join(ws, 'karakuri', b) };
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v));

/** ADR 0100 決定 2・4 の表から、署名側が作るはずのペイロード（試験用に、実装とは別に組み立てる）。 */
function expectedPayload(bundleDir) {
  const m = readJson(path.join(bundleDir, 'bundle.json'));
  return {
    artifact_kind: 'karakuri-bundle',
    artifact_name: m.spec_name,
    artifact_version: m.spec_digest,
    artifact_sha256: sha(fs.readFileSync(path.join(bundleDir, 'bundle.json'))),
    built_at: '2026-12-15T00:00:00Z',
    source_repo: m.source.repo,
    source_commit: m.source.commit,
    dependencies: [
      { name: 'karakuri-exporter', source: m.source.repo, pin: m.source.commit, sha256: m.generator.exporter.sha256 },
      { name: 'karakuri-checker', source: m.source.repo, pin: m.source.commit, sha256: m.generator.checker.sha256 },
      { name: 'karakuri-spec', source: 'karakuri-bundle/spec.json', pin: 'spec-v3', sha256: m.spec_digest },
    ],
  };
}

/** 模擬の出所証明: 束に証明ファイルを置き、forge-attest verify の結果（模擬）を束の外に置く。署名の中身は Atelier は見ない。 */
function attest(ws, name, { result = 'Verified', mutatePayload, mutateResult } = {}) {
  const bundleDir = path.join(ws, 'karakuri', name);
  const attestBytes = Buffer.from('模擬の証明（中身は forge-attest の検証が見る。Atelier は見ない）');
  fs.writeFileSync(path.join(bundleDir, 'bundle.json.attest.json'), attestBytes);
  const payload = expectedPayload(bundleDir);
  if (mutatePayload) mutatePayload(payload);
  const body = {
    schema: 'karakuri-attest-result-v1',
    result,
    bundle_sha256: sha(fs.readFileSync(path.join(bundleDir, 'bundle.json'))),
    attest_sha256: sha(attestBytes),
    payload,
  };
  if (mutateResult) mutateResult(body);
  writeJson(path.join(ws, 'karakuri', `${name}.attest-result.json`), body);
}

const bundleOf = (loaded, name) => loaded.bundles.find((b) => b.name === name);

// --- 束の検証（結び付け 1〜5）---

test('Karakuri が実際に書いた束は検証を通り、仕様の digest の再計算が Karakuri と一致する（写しの食い違いの検出）', () => {
  for (const b of ['verified', 'counterexample']) {
    const r = verifyBundleDir(path.join(FIXTURES, b));
    assert.equal(r.ok, true, `${b}: ${r.reason} ${r.detail}`);
  }
});

test('束の検証: 拒否の理由の語（spec-format.md §6.4 の表）', (t) => {
  const reject = (mutate, reason) => {
    const { dir } = makeWorkspace(t, ['verified']);
    mutate(dir('verified'));
    const r = verifyBundleDir(dir('verified'));
    assert.equal(r.ok, false);
    assert.equal(r.reason, reason, r.detail);
  };
  const cr = (d) => path.join(d, 'check-result.json');
  // 結び付け 1: 検査結果を 1 バイト変える
  reject((d) => fs.appendFileSync(cr(d), ' '), 'BundleDigestMismatch');
  // 検査結果の入れ替え（別仕様・別結果のものに差し替え、マニフェストの SHA-256 は元のまま）
  reject((d) => fs.copyFileSync(path.join(FIXTURES, 'counterexample', 'check-result.json'), cr(d)), 'BundleDigestMismatch');
  // 結び付け 2: 仕様の digest だけを書き換え、マニフェストの SHA-256 も合わせ直しても、再計算値と合わない
  reject((d) => {
    const spec = readJson(path.join(d, 'spec.json'));
    spec.digest = '0'.repeat(64);
    const bytes = Buffer.from(JSON.stringify(spec));
    fs.writeFileSync(path.join(d, 'spec.json'), bytes);
    const m = readJson(path.join(d, 'bundle.json'));
    const f = m.files.find((x) => x.path === 'spec.json');
    f.sha256 = sha(bytes);
    f.bytes = bytes.length;
    writeJson(path.join(d, 'bundle.json'), m);
  }, 'SpecDigestMismatch');
  // 未知の版・形式
  reject((d) => {
    const m = readJson(path.join(d, 'bundle.json'));
    m.version = 2;
    writeJson(path.join(d, 'bundle.json'), m);
  }, 'UnknownFormat');
  // 余剰ファイル（束のフォルダに attest-result は置けない）
  reject((d) => fs.writeFileSync(path.join(d, 'extra.txt'), 'x'), 'ExtraFile');
  // パス脱出
  reject((d) => {
    const m = readJson(path.join(d, 'bundle.json'));
    m.files[0].path = '../outside.json';
    writeJson(path.join(d, 'bundle.json'), m);
  }, 'PathEscape');
  // シンボリックリンク（通常ファイルでない）
  reject((d) => {
    fs.rmSync(cr(d));
    fs.symlinkSync(path.join(FIXTURES, 'verified', 'check-result.json'), cr(d));
  }, 'PathEscape');
  // 必須欄の欠落
  reject((d) => {
    const m = readJson(path.join(d, 'bundle.json'));
    delete m.generator;
    writeJson(path.join(d, 'bundle.json'), m);
  }, 'MissingField');
  reject((d) => fs.rmSync(path.join(d, 'spec.json')), 'MissingField');
  // サイズ上限（読む前に）
  reject((d) => fs.writeFileSync(path.join(d, 'bundle.json'), Buffer.alloc(SIZE_LIMITS['bundle.json'] + 1, 0x20)), 'SizeLimitExceeded');
});

test('束の検証: 検査結果が unverified の束は読み手でも拒否する（束にできない）', (t) => {
  const { dir } = makeWorkspace(t, ['verified']);
  const d = dir('verified');
  const res = readJson(path.join(d, 'check-result.json'));
  res.verdict = 'unverified';
  const bytes = Buffer.from(JSON.stringify(res));
  fs.writeFileSync(path.join(d, 'check-result.json'), bytes);
  const m = readJson(path.join(d, 'bundle.json'));
  const f = m.files.find((x) => x.path === 'check-result.json');
  f.sha256 = sha(bytes);
  f.bytes = bytes.length;
  writeJson(path.join(d, 'bundle.json'), m);
  const r = verifyBundleDir(d);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'UnknownFormat');
});

// --- 出所証明の扱い（ADR 0004 決定 5 の表）---

test('決定 5 の表: enforce（既定）は Verified だけ表示し、warn（期限つき）は 3 種だけ「出所不明」で表示する', () => {
  const good = { ok: true };
  const WARN = { mode: 'warn', reason: '開発中の束', expires_at: NOW + 30 * DAY };
  const show = (d) => [d.show, d.mark];
  for (const code of RESULT_CODES) {
    const enforce = decideDisplay({ bundle: good, code, now: NOW });
    assert.deepEqual(show(enforce), code === 'Verified' ? [true, 'verified'] : [false, null], `enforce ${code}`);
    const warn = decideDisplay({ bundle: good, code, policy: WARN, now: NOW });
    const expected =
      code === 'Verified' ? [true, 'verified'] : ['Unsigned', 'ExpiredKey', 'UnverifiedDependency'].includes(code) ? [true, 'unknown_origin'] : [false, null];
    assert.deepEqual(show(warn), expected, `warn ${code}`);
  }
  // 束の検証に失敗: 証明の結果によらず遮断し、理由の語を返す
  const bad = decideDisplay({ bundle: { ok: false, reason: 'SpecDigestMismatch' }, code: 'Verified', policy: WARN, now: NOW });
  assert.deepEqual([bad.show, bad.reason], [false, 'SpecDigestMismatch']);
  // 未知・欠落の結果は PolicyError として遮断（warn でも）
  for (const code of [undefined, null, 'verified', 'Whatever', 7]) {
    const d = decideDisplay({ bundle: good, code, policy: WARN, now: NOW });
    assert.deepEqual([d.show, d.code], [false, 'PolicyError'], String(code));
  }
});

test('warn の不備・期限切れは enforce に戻る（理由なし・空白だけ・期限切れ・90 日超・時刻が確定しない）', () => {
  const WARN = { mode: 'warn', reason: 'x', expires_at: NOW + DAY };
  assert.equal(effectiveMode(WARN, NOW), 'warn');
  assert.equal(effectiveMode({ ...WARN, expires_at: NOW + 90 * DAY }, NOW), 'warn', '90 日ちょうどは有効');
  const lapsed = {
    '期限切れ': { ...WARN, expires_at: NOW - 1 },
    '期限ちょうど': { ...WARN, expires_at: NOW },
    '90 日超': { ...WARN, expires_at: NOW + 90 * DAY + 1 },
    '理由が空': { ...WARN, reason: '' },
    '理由が空白だけ': { ...WARN, reason: ' \t\n　' },
    '期限が数値でない': { ...WARN, expires_at: Number.NaN },
    'mode が warn でない': { ...WARN, mode: 'off' },
  };
  for (const [name, p] of Object.entries(lapsed)) {
    assert.equal(effectiveMode(p, NOW), 'enforce', name);
  }
  assert.equal(effectiveMode(WARN, Number.NaN), 'enforce');
  assert.equal(effectiveMode(null, NOW), 'enforce');
});

test('結果の照合: 証明も結果も無い束は Unsigned、証明があるのに結果が無い・古い・食い違うものは PolicyError', (t) => {
  const { ws, dir } = makeWorkspace(t, ['verified']);
  const resolve = () => {
    const verified = verifyBundleDir(dir('verified'));
    assert.equal(verified.ok, true);
    const att = fs.existsSync(path.join(dir('verified'), 'bundle.json.attest.json'))
      ? { sha256: sha(fs.readFileSync(path.join(dir('verified'), 'bundle.json.attest.json'))) }
      : null;
    const rp = path.join(ws, 'karakuri', 'verified.attest-result.json');
    const resultFile = fs.existsSync(rp) ? { value: readJson(rp) } : { missing: true };
    return resolveAttestCode({ verified, attestFile: att, resultFile });
  };
  assert.equal(resolve().code, 'Unsigned');
  attest(ws, 'verified');
  assert.equal(resolve().code, 'Verified');
  // 結果ファイルが無い（証明ファイルだけある）
  fs.rmSync(path.join(ws, 'karakuri', 'verified.attest-result.json'));
  assert.equal(resolve().code, 'PolicyError');
  const cases = {
    '別の bundle.json の結果（古い）': (b) => { b.bundle_sha256 = '1'.repeat(64); },
    '別の証明ファイルの結果': (b) => { b.attest_sha256 = '2'.repeat(64); },
    'schema が違う': (b) => { b.schema = 'other'; },
    '結果の語が 7 分類にない': (b) => { b.result = 'verified'; },
    'ペイロードが無い': (b) => { delete b.payload; },
  };
  for (const [name, mut] of Object.entries(cases)) {
    attest(ws, 'verified', { mutateResult: mut });
    const r = resolve();
    assert.equal(r.code, 'PolicyError', name);
    assert.ok(r.notes.length > 0, name);
  }
  // 証明ファイルが無いのに Verified を名乗る結果
  attest(ws, 'verified');
  fs.rmSync(path.join(dir('verified'), 'bundle.json.attest.json'));
  assert.equal(resolve().code, 'PolicyError');
});

test('ADR 0100 決定 2・4: Verified でも、ペイロードが束と合わなければ PolicyError（別の束・別の種別の証明を使い回せない）', (t) => {
  const { ws, dir } = makeWorkspace(t, ['verified']);
  attest(ws, 'verified');
  const manifest = readJson(path.join(dir('verified'), 'bundle.json'));
  assert.equal(payloadMismatch(expectedPayload(dir('verified')), manifest), null);
  const mutations = {
    '種別が manifest': (p) => { p.artifact_kind = 'manifest'; },
    '仕様名が違う': (p) => { p.artifact_name = 'other'; },
    '仕様の digest が違う': (p) => { p.artifact_version = '3'.repeat(64); },
    'ソースのリポジトリが違う': (p) => { p.source_repo = 'someone/else'; },
    'ソースのコミットが違う': (p) => { p.source_commit = '4'.repeat(40); },
    '依存の SHA-256 が違う': (p) => { p.dependencies[0].sha256 = '5'.repeat(64); },
    '依存が足りない': (p) => { p.dependencies.pop(); },
    '依存に余分な欄': (p) => { p.dependencies[0].extra = 1; },
    '依存に SHA-256 の無い項目を足す': (p) => { p.dependencies.push({ name: 'reference', source: 'x', pin: 'y', sha256: '0'.repeat(64) }); },
  };
  for (const [name, mut] of Object.entries(mutations)) {
    const p = expectedPayload(dir('verified'));
    mut(p);
    assert.ok(payloadMismatch(p, manifest), name);
    attest(ws, 'verified', { mutatePayload: mut });
    const loaded = loadKarakuriBundles(ws, { now: NOW });
    const v = bundleOf(loaded, 'verified');
    assert.equal(v.shown, false, name);
    assert.equal(v.provenance.code, 'PolicyError', name);
  }
});

// --- 表示モデル ---

test('出所の状態: 既定の enforce では、証明なしの束は遮断され、仕様・検査結果は一切返らない', (t) => {
  const { ws } = makeWorkspace(t, ['verified', 'counterexample']);
  const loaded = loadKarakuriBundles(ws, { now: NOW });
  assert.equal(loaded.found, true);
  assert.equal(loaded.policy.mode, 'enforce');
  for (const b of loaded.bundles) {
    assert.equal(b.shown, false);
    assert.equal(b.provenance.state, 'blocked');
    assert.equal(b.provenance.code, 'Unsigned');
    assert.match(b.provenance.text, /遮断/);
    assert.equal(b.spec, undefined);
    assert.equal(b.check, undefined);
    assert.equal(b.manifest, undefined);
  }
  const body = JSON.stringify(loaded);
  assert.equal(body.includes('stretch_ratio'), false, '遮断した束の検査結果は返さない');
  assert.equal(body.includes('"parts"'), false);
});

test('出所の状態: Verified は表示し、検査結果の判定は別に出る（verified でも未検証の範囲あり）', (t) => {
  const { ws } = makeWorkspace(t, ['verified', 'counterexample']);
  attest(ws, 'verified');
  attest(ws, 'counterexample');
  const loaded = loadKarakuriBundles(ws, { now: NOW });
  const v = bundleOf(loaded, 'verified');
  assert.equal(v.shown, true);
  assert.equal(v.provenance.state, 'verified');
  assert.match(v.provenance.text, /出所確認済み/);
  assert.equal(v.check.verdict, 'verified');
  assert.equal(v.check.hasUnverifiedScope, true);
  assert.ok(v.check.unverifiedScope.length > 0);
  assert.ok(v.spec.rows.length > 0);
  assert.equal(v.spec.digest, readJson(path.join(FIXTURES, 'verified', 'spec.json')).digest);
  const c = bundleOf(loaded, 'counterexample');
  assert.equal(c.shown, true);
  assert.equal(c.check.verdict, 'counterexample');
  assert.equal(c.check.counterexamples.length, 1);
  assert.equal(c.check.counterexamples[0].kind, 'stretch_ratio');
  assert.equal(c.check.counterexamples[0].known, true);
  assert.ok(c.check.counterexamples[0].repro.some((r) => r.name === 'observed'));
  assert.ok(c.check.coverage.some((r) => r.name === 'grid_points'));
});

test('出所の状態: 期限つき warn では、証明なしの束を「出所不明」で表示する。InvalidSignature は warn でも遮断', (t) => {
  const { ws } = makeWorkspace(t, ['verified', 'counterexample']);
  writeJson(path.join(ws, 'karakuri', 'attest-policy.json'), { mode: 'warn', reason: '開発中の束', expires_at: new Date(NOW + 30 * DAY).toISOString() });
  attest(ws, 'counterexample', { result: 'InvalidSignature' });
  const loaded = loadKarakuriBundles(ws, { now: NOW });
  assert.equal(loaded.policy.mode, 'warn');
  const v = bundleOf(loaded, 'verified');
  assert.equal(v.shown, true);
  assert.equal(v.provenance.state, 'unknown_origin');
  assert.match(v.provenance.text, /出所不明/);
  const c = bundleOf(loaded, 'counterexample');
  assert.equal(c.shown, false);
  assert.equal(c.provenance.code, 'InvalidSignature');
  // 期限が過ぎれば自動で enforce
  const later = loadKarakuriBundles(ws, { now: NOW + 31 * DAY });
  assert.equal(later.policy.mode, 'enforce');
  assert.equal(later.policy.lapsed, true);
  assert.equal(bundleOf(later, 'verified').shown, false);
});

test('束の検証に失敗した束は、証明が Verified でも表示せず、理由の語だけを返す', (t) => {
  const { ws, dir } = makeWorkspace(t, ['verified']);
  attest(ws, 'verified');
  fs.appendFileSync(path.join(dir('verified'), 'check-result.json'), ' ');
  const v = bundleOf(loadKarakuriBundles(ws, { now: NOW }), 'verified');
  assert.equal(v.shown, false);
  assert.equal(v.bundle.ok, false);
  assert.equal(v.bundle.reason, 'BundleDigestMismatch');
  assert.equal(v.spec, undefined);
  assert.equal(v.check, undefined);
});

test('読み込みの規則: karakuri/ が無ければ空、リンクと不正なフォルダ名は辿らない、上限で打ち切る', (t) => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-karakuri-empty-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.equal(loadKarakuriBundles(empty).found, false);

  const { ws } = makeWorkspace(t, ['verified']);
  fs.symlinkSync(path.join(FIXTURES, 'verified'), path.join(ws, 'karakuri', 'linked'));
  fs.cpSync(path.join(FIXTURES, 'verified'), path.join(ws, 'karakuri', 'bad name!'), { recursive: true });
  const loaded = loadKarakuriBundles(ws, { now: NOW });
  assert.deepEqual(loaded.bundles.map((b) => b.name), ['verified']);
  assert.deepEqual(loaded.skipped.map((s) => s.name).sort(), ['bad name!', 'linked']);
  const capped = loadKarakuriBundles(ws, { now: NOW, maxBundles: 0 });
  assert.equal(capped.truncated, true);

  const linkedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-karakuri-link-'));
  t.after(() => fs.rmSync(linkedRoot, { recursive: true, force: true }));
  fs.symlinkSync(path.join(FIXTURES, '..'), path.join(linkedRoot, 'karakuri'));
  assert.throws(() => loadKarakuriBundles(linkedRoot), (e) => e.statusCode === 403);
});

// --- 検査結果の表示モデル（契約 §4.1）---

test('検査結果: 未知の欄・未知の反例種別は捨てずに出す。欄が欠けても落ちない', () => {
  const res = readJson(path.join(FIXTURES, 'counterexample', 'check-result.json'));
  res.future_field = { a: 1 };
  res.counterexamples.push({ kind: 'brand_new_kind', layer: 'static', target_id: 'x', detail: 'd', extra_repro: 7 });
  const s = checkSummary(res);
  assert.deepEqual(s.unknownFields.map((f) => f.name), ['future_field']);
  const unknown = s.counterexamples.find((c) => c.kind === 'brand_new_kind');
  assert.equal(unknown.known, false);
  assert.deepEqual(unknown.repro, [{ name: 'extra_repro', value: '7' }]);
  assert.equal(KNOWN_COUNTEREXAMPLE_KINDS.has('stretch_ratio'), true);
  // 通常経路でない・欄の欠けた入力でも例外を出さず、未検証の範囲の注意は常に出す
  const minimal = checkSummary({ verdict: 'verified' });
  assert.equal(minimal.hasUnverifiedScope, true);
  assert.equal(minimal.coverage, null);
  assert.deepEqual(minimal.layers.map((l) => l.verdict), ['unknown', 'unknown', 'unknown']);
  assert.equal(checkSummary({ verdict: 'bogus' }).verdict, 'unverified');
  assert.equal(specSummary({}).rows.length > 0, true);
});

// --- HTTP ---

test('GET /api/karakuri-bundle と /karakuri.js（読み取り専用）', async (t) => {
  const { ws } = makeWorkspace(t, ['verified', 'counterexample']);
  attest(ws, 'verified');
  const server = createAppServer({ allowDirs: [ws] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}/api/karakuri-bundle?workspace=ws-0`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.found, true);
  assert.equal(data.dir, 'karakuri');
  assert.match(data.note, /署名を検証しません/);
  assert.deepEqual(data.bundles.map((b) => [b.name, b.shown]), [['counterexample', false], ['verified', true]]);
  assert.equal(JSON.stringify(data.bundles[0]).includes('stretch_ratio'), false, '遮断した束の中身は HTTP でも返さない');

  assert.equal((await fetch(`${baseUrl}/api/karakuri-bundle?workspace=ws-9`)).status, 404);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await fetch(`${baseUrl}/api/karakuri-bundle`, { method })).status, 405);
  }
  const js = await fetch(`${baseUrl}/karakuri.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  assert.equal((await js.text()).includes('.innerHTML'), false);
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(html.includes('id="tab-karakuri"'));
  assert.ok(html.includes('id="karakuri-layout"'));

  // 読み取り専用: 読み込みでワークスペースのファイルが増えも変わりもしない
  const before = fs.readdirSync(path.join(ws, 'karakuri')).sort();
  await fetch(`${baseUrl}/api/karakuri-bundle?workspace=ws-0`);
  assert.deepEqual(fs.readdirSync(path.join(ws, 'karakuri')).sort(), before);
});
