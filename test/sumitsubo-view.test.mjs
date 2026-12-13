import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAppServer } from '../src/server.mjs';
import { deepEqual, loadSumitsuboParts, normalizeStatus, readPartJson, specRows } from '../src/sumitsubo-view.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Sumitsubo 段4 の実際の出力（attest.py manifest / verify）。試験用の鍵で署名したもので、秘密鍵は含まない。
//   pass          … 正常系（verified pass）
//   artifact-fail … STEP を 1 バイト変えた後の検証（verified fail）
//   unverified    … 信頼束が読めず署名を検証できなかった（verified unverified）
const FIXTURES = path.join(__dirname, 'fixtures', 'sumitsubo');

function makeWorkspace(t, parts = ['pass', 'artifact-fail', 'unverified']) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-sumitsubo-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const ws = path.join(base, 'workspace');
  fs.mkdirSync(path.join(ws, 'sumitsubo'), { recursive: true });
  for (const p of parts) {
    fs.cpSync(path.join(FIXTURES, p), path.join(ws, 'sumitsubo', p), { recursive: true });
  }
  return { base, ws };
}

function part(loaded, name) {
  return loaded.parts.find((p) => p.dir === `sumitsubo/${name}`);
}

test('正常系: 仕様一覧・検査結果・署名検証結果（検証済み）が読める', (t) => {
  const { ws } = makeWorkspace(t, ['pass']);
  const loaded = loadSumitsuboParts(ws);
  assert.equal(loaded.found, true);
  assert.equal(loaded.parts.length, 1);
  const p = loaded.parts[0];
  assert.deepEqual(p.errors, []);
  assert.equal(p.name, 'mounting_bracket');
  assert.equal(p.version, '0.1.0');
  assert.equal(p.overall, 'pass');
  assert.equal(p.conformance, 'pass');
  assert.deepEqual(p.stages, { stage1: 'pass', stage2: 'pass', stage3: 'pass' });
  // 仕様一覧: 宣言仕様を節・項目・宣言値に平らにしたもの
  const material = p.specRows.find((r) => r.section === '材料' && r.item === 'thickness_mm.nominal');
  assert.equal(material.value, '3');
  const dim = p.specRows.find((r) => r.section === '寸法' && r.item === 'flange_length');
  assert.ok(dim.value.includes('"nominal_mm":80'));
  assert.ok(p.specRows.some((r) => r.section === '効果' && r.item === 'network' && r.value === 'none'));
  // 検査結果: 16 項目すべて合格
  assert.equal(p.checks.length, 16);
  assert.ok(p.checks.every((c) => c.status === 'pass'));
  assert.ok(p.checks.find((c) => c.id === 'dxf_flat_pattern'));
  assert.deepEqual(p.files.map((f) => f.name).sort(), ['mounting_bracket.dxf', 'mounting_bracket.step', 'mounting_bracket.stl']);
  // 出所証明
  assert.equal(p.provenance.state, 'verified');
  assert.equal(p.provenance.verdict, 'pass');
  assert.equal(p.provenance.signature.result, 'Verified');
  assert.equal(p.provenance.signature.status, 'pass');
  assert.match(p.provenance.signature.keyId, /^[0-9a-f]{32}$/);
  assert.ok(p.provenance.checks.some((c) => c.id === 'artifact:step:mounting_bracket.step' && c.status === 'pass'));
  assert.equal(p.manifest.artifacts.length, 3);
  assert.equal(p.manifest.backend.packages.build123d, '0.14.0');
  assert.deepEqual(p.manifest.backend.pinMismatch, []);
  assert.match(p.manifest.identityNote, /再現性/);
});

test('検証不合格（生成物の1バイト改変）と、署名を検証できない場合を区別して表示する', (t) => {
  const { ws } = makeWorkspace(t);
  const loaded = loadSumitsuboParts(ws);
  assert.deepEqual(loaded.parts.map((p) => p.dir), ['sumitsubo/artifact-fail', 'sumitsubo/pass', 'sumitsubo/unverified']);
  const failed = part(loaded, 'artifact-fail');
  assert.equal(failed.provenance.state, 'failed');
  assert.equal(failed.provenance.checks.find((c) => c.id === 'artifact:step:mounting_bracket.step').status, 'fail');
  // 検査結果そのものは合格のまま（出所証明が落ちたことと、検査の合否は別の欄）
  assert.equal(failed.overall, 'pass');
  const unverified = part(loaded, 'unverified');
  assert.equal(unverified.provenance.state, 'unverified');
  assert.equal(unverified.provenance.signature.status, 'unverified');
  assert.equal(part(loaded, 'pass').provenance.state, 'verified');
});

test('検証の後に result.json・manifest.json を差し替えたら、検証済みとは表示しない', async (t) => {
  await t.test('result.json を書き換え（中身の値を変更）', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const f = path.join(ws, 'sumitsubo', 'pass', 'result.json');
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    r.checks[0].reason = '書き換え';
    fs.writeFileSync(f, JSON.stringify(r));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.equal(p.provenance.state, 'unverified');
    assert.ok(p.provenance.reasons.some((x) => x.includes('result.json')));
  });
  await t.test('result.json の空白だけを変えても、検証した入力と違うので未検証', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const f = path.join(ws, 'sumitsubo', 'pass', 'result.json');
    fs.writeFileSync(f, JSON.stringify(JSON.parse(fs.readFileSync(f, 'utf8')), null, 2));
    assert.equal(loadSumitsuboParts(ws).parts[0].provenance.state, 'unverified');
  });
  await t.test('検査結果の合否を書き換え', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const f = path.join(ws, 'sumitsubo', 'pass', 'result.json');
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    r.checks[1].status = 'fail';
    fs.writeFileSync(f, JSON.stringify(r));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.equal(p.provenance.state, 'unverified');
    assert.equal(p.checks[1].status, 'fail');
  });
  await t.test('manifest.json を書き換え', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const f = path.join(ws, 'sumitsubo', 'pass', 'manifest.json');
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    m.artifacts[0].sha256 = '0'.repeat(64);
    fs.writeFileSync(f, JSON.stringify(m));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.equal(p.provenance.state, 'unverified');
    assert.ok(p.provenance.reasons.some((x) => x.includes('manifest.json')));
  });
  await t.test('別の部品の verify.json を持ってくる', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass', 'artifact-fail']);
    // artifact-fail の verify.json は同じ manifest・result に対するものなので、差し替えると「不合格」が見える
    fs.copyFileSync(
      path.join(ws, 'sumitsubo', 'artifact-fail', 'verify.json'),
      path.join(ws, 'sumitsubo', 'pass', 'verify.json'),
    );
    assert.equal(part(loadSumitsuboParts(ws), 'pass').provenance.state, 'failed');
  });
});

test('verify.json の内訳が合格条件を満たさなければ、verified が pass でも検証済みにしない', async (t) => {
  for (const [label, mutate] of [
    ['署名の状態が未検証', (v) => { v.signature.status = 'unverified'; }],
    ['署名の結果が Verified でない', (v) => { v.signature.result = 'Expired'; }],
    ['動作が pass_warn', (v) => { v.signature.action = 'pass_warn'; }],
    ['照合の内訳に未検証', (v) => { v.checks[1].status = 'unverified'; }],
    ['照合の内訳が空', (v) => { v.checks = []; }],
  ]) {
    await t.test(label, (tt) => {
      const { ws } = makeWorkspace(tt, ['pass']);
      const f = path.join(ws, 'sumitsubo', 'pass', 'verify.json');
      const v = JSON.parse(fs.readFileSync(f, 'utf8'));
      mutate(v);
      fs.writeFileSync(f, JSON.stringify(v));
      assert.equal(loadSumitsuboParts(ws).parts[0].provenance.state, 'unverified');
    });
  }
  await t.test('照合の内訳に不合格があれば検証不合格', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const f = path.join(ws, 'sumitsubo', 'pass', 'verify.json');
    const v = JSON.parse(fs.readFileSync(f, 'utf8'));
    v.checks[2].status = 'fail';
    fs.writeFileSync(f, JSON.stringify(v));
    assert.equal(loadSumitsuboParts(ws).parts[0].provenance.state, 'failed');
  });
});

test('マニフェスト・検証結果が無い場合', async (t) => {
  await t.test('両方無い: 出所証明なし（検査結果は表示する）', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    fs.rmSync(path.join(ws, 'sumitsubo', 'pass', 'manifest.json'));
    fs.rmSync(path.join(ws, 'sumitsubo', 'pass', 'verify.json'));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.equal(p.provenance.state, 'not_signed');
    assert.equal(p.manifest, null);
    assert.equal(p.checks.length, 16);
  });
  await t.test('verify.json だけ無い: 未検証', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    fs.rmSync(path.join(ws, 'sumitsubo', 'pass', 'verify.json'));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.equal(p.provenance.state, 'unverified');
    assert.ok(p.manifest);
  });
  await t.test('壊れた verify.json: 未検証', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    fs.writeFileSync(path.join(ws, 'sumitsubo', 'pass', 'verify.json'), '{"schema":');
    assert.equal(loadSumitsuboParts(ws).parts[0].provenance.state, 'unverified');
  });
  await t.test('result.json が無い: 部品の誤りとして示す', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    fs.rmSync(path.join(ws, 'sumitsubo', 'pass', 'result.json'));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.ok(p.errors[0].includes('result.json'));
    assert.equal(p.provenance.state, 'unverified');
    assert.equal(p.checks, undefined);
  });
});

test('安全境界: シンボリックリンク・大きすぎるファイル・不正なフォルダ名を読まない', async (t) => {
  await t.test('result.json がシンボリックリンク', (tt) => {
    const { base, ws } = makeWorkspace(tt, ['pass']);
    const outside = path.join(base, 'outside.json');
    fs.copyFileSync(path.join(ws, 'sumitsubo', 'pass', 'result.json'), outside);
    fs.rmSync(path.join(ws, 'sumitsubo', 'pass', 'result.json'));
    fs.symlinkSync(outside, path.join(ws, 'sumitsubo', 'pass', 'result.json'));
    const p = loadSumitsuboParts(ws).parts[0];
    assert.ok(p.errors[0].includes('シンボリックリンク'));
  });
  await t.test('部品フォルダがシンボリックリンク', (tt) => {
    const { base, ws } = makeWorkspace(tt, []);
    fs.cpSync(path.join(FIXTURES, 'pass'), path.join(base, 'outside-part'), { recursive: true });
    fs.symlinkSync(path.join(base, 'outside-part'), path.join(ws, 'sumitsubo', 'linked'));
    const loaded = loadSumitsuboParts(ws);
    assert.equal(loaded.parts.length, 0);
    assert.equal(loaded.skipped[0].name, 'linked');
  });
  await t.test('sumitsubo/ がシンボリックリンクなら 403', (tt) => {
    const { base, ws } = makeWorkspace(tt, []);
    fs.rmSync(path.join(ws, 'sumitsubo'), { recursive: true });
    fs.mkdirSync(path.join(base, 'elsewhere'));
    fs.symlinkSync(path.join(base, 'elsewhere'), path.join(ws, 'sumitsubo'));
    assert.throws(() => loadSumitsuboParts(ws), (err) => err.statusCode === 403);
  });
  await t.test('上限を超えるファイル', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const p = loadSumitsuboParts(ws, { maxBytes: 100 }).parts[0];
    assert.ok(p.errors[0].includes('大きすぎます'));
  });
  await t.test('不正なフォルダ名は読まない', (tt) => {
    const { ws } = makeWorkspace(tt, []);
    fs.mkdirSync(path.join(ws, 'sumitsubo', '.hidden'));
    fs.mkdirSync(path.join(ws, 'sumitsubo', 'with space'));
    const loaded = loadSumitsuboParts(ws);
    assert.equal(loaded.parts.length, 0);
    assert.deepEqual(loaded.skipped.map((s) => s.name).sort(), ['.hidden', 'with space']);
  });
  await t.test('部品数の上限で打ち切る', (tt) => {
    const { ws } = makeWorkspace(tt, ['pass', 'unverified', 'artifact-fail']);
    const loaded = loadSumitsuboParts(ws, { maxParts: 2 });
    assert.equal(loaded.parts.length, 2);
    assert.equal(loaded.truncated, true);
  });
  await t.test('sumitsubo/ が無ければ空', (tt) => {
    const { ws } = makeWorkspace(tt, []);
    fs.rmSync(path.join(ws, 'sumitsubo'), { recursive: true });
    assert.deepEqual(loadSumitsuboParts(ws), { found: false, truncated: false, parts: [], skipped: [] });
  });
  await t.test('result.json が書き手のいない FIFO でも待機せず拒否する', { skip: process.platform === 'win32' }, (tt) => {
    const { ws } = makeWorkspace(tt, ['pass']);
    const target = path.join(ws, 'sumitsubo', 'pass', 'result.json');
    fs.rmSync(target);
    const made = spawnSync('mkfifo', [target]);
    if (made.status !== 0) {
      tt.skip('mkfifo が使えない');
      return;
    }
    const p = loadSumitsuboParts(ws).parts[0];
    assert.ok(p.errors[0].includes('通常ファイルではありません'), JSON.stringify(p.errors));
  });
  await t.test('readPartJson: 配列やディレクトリは拒否', (tt) => {
    const { base } = makeWorkspace(tt, []);
    fs.writeFileSync(path.join(base, 'arr.json'), '[1,2]');
    assert.ok(readPartJson(path.join(base, 'arr.json')).error);
    assert.ok(readPartJson(base).error);
    assert.deepEqual(readPartJson(path.join(base, 'none.json')), { missing: true });
  });
});

test('補助関数: 状態の正規化・深い比較・仕様の平坦化', () => {
  assert.equal(normalizeStatus('pass'), 'pass');
  assert.equal(normalizeStatus('PASS'), 'unverified');
  assert.equal(normalizeStatus(undefined), 'unverified');
  assert.equal(deepEqual({ a: [1, 3.0] }, { a: [1, 3] }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 1, b: null }), false);
  assert.equal(deepEqual([1], { 0: 1 }), false);
  const { rows, truncated } = specRows({ a: { b: 1, c: [1, 2] }, d: [{ id: 'x', v: 1 }, { v: 2 }] });
  assert.deepEqual(rows, [
    { section: 'a', item: 'b', value: '1' },
    { section: 'a', item: 'c', value: '[1,2]' },
    { section: 'd', item: 'x', value: '{"v":1}' },
    { section: 'd', item: '[1]', value: '{"v":2}' },
  ]);
  assert.equal(truncated, false);
  assert.equal(specRows({ a: { b: 1, c: 2, d: 3 } }, { maxRows: 2 }).truncated, true);
});

test('GET /api/sumitsubo と /sumitsubo.js（読み取り専用）', async (t) => {
  const { ws } = makeWorkspace(t);
  const server = createAppServer({ allowDirs: [ws] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}/api/sumitsubo?workspace=ws-0`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.found, true);
  assert.equal(data.dir, 'sumitsubo');
  assert.match(data.note, /再検証しません/);
  assert.deepEqual(data.parts.map((p) => p.provenance.state), ['failed', 'verified', 'unverified']);

  const missing = await fetch(`${baseUrl}/api/sumitsubo?workspace=ws-9`);
  assert.equal(missing.status, 404);

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const r = await fetch(`${baseUrl}/api/sumitsubo`, { method });
    assert.equal(r.status, 405);
  }

  const js = await fetch(`${baseUrl}/sumitsubo.js`);
  assert.equal(js.status, 200);
  assert.match(js.headers.get('content-type'), /javascript/);
  const body = await js.text();
  assert.equal(body.includes('.innerHTML'), false);
  const html = await (await fetch(`${baseUrl}/`)).text();
  assert.ok(html.includes('id="tab-sumitsubo"'));
  assert.ok(html.includes('id="sumitsubo-layout"'));
});
