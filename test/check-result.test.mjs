import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildCheckResults, displayState, presentCheck } from '../src/check-result.mjs';
import { createAppServer } from '../src/server.mjs';

const TS = '2026-12-06T00:00:00.000Z';
const byKind = (results, kind) => results.filter((r) => r.kind === kind);

test('displayState: 型検査成功と証明済みを区別する', () => {
  assert.equal(displayState('TypeCheck', 'Passed'), 'TypeChecked');
  assert.equal(displayState('EffectCheck', 'Passed'), 'TypeChecked');
  assert.equal(displayState('ContractVerification', 'Passed'), 'Verified');
  assert.equal(displayState('ContractVerification', 'Failed'), 'Failed');
  assert.equal(displayState('ContractVerification', 'CounterExample'), 'CounterExample');
  assert.equal(displayState('TypeCheck', 'Unverified'), 'Unverified');
  assert.equal(displayState('TypeCheck', 'Stale'), 'Stale');
});

test('buildCheckResults: 実機形式の成功は型検査成功で、契約は未検証のまま', () => {
  const r = buildCheckResults({ format: 1, ok: true, diagnostics: [] }, { timestamp: TS });
  assert.equal(byKind(r, 'TypeCheck')[0].status, 'Passed');
  assert.equal(byKind(r, 'EffectCheck')[0].status, 'Passed');
  const cv = byKind(r, 'ContractVerification');
  assert.equal(cv.length, 1);
  assert.equal(cv[0].status, 'Unverified');
});

test('buildCheckResults: 型エラーは失敗、構文エラーでは効果検査を未検証にする', () => {
  const type = buildCheckResults(
    { format: 1, ok: false, diagnostics: [{ file: 'a.sigil', kind: 'TypeMismatch', phase: 'check', line: 1, col: 1, message: 'm' }] },
    { timestamp: TS },
  );
  assert.equal(byKind(type, 'TypeCheck')[0].status, 'Failed');
  assert.equal(byKind(type, 'TypeCheck')[0].diagnostics.length, 1);
  assert.equal(byKind(type, 'ContractVerification')[0].status, 'Unverified');

  const syn = buildCheckResults(
    { format: 1, ok: false, diagnostics: [{ kind: 'ModuleMissing', phase: 'syntax', message: 'm' }] },
    { timestamp: TS },
  );
  assert.equal(byKind(syn, 'TypeCheck')[0].status, 'Failed');
  assert.equal(byKind(syn, 'EffectCheck')[0].status, 'Unverified');

  const eff = buildCheckResults(
    { format: 1, ok: false, diagnostics: [{ kind: 'EffectMismatch', phase: 'check', message: 'm' }] },
    { timestamp: TS },
  );
  assert.equal(byKind(eff, 'EffectCheck')[0].status, 'Failed');
  assert.equal(byKind(eff, 'TypeCheck')[0].status, 'Passed');
});

test('buildCheckResults: 固定ベクタ（contracts）で「証明済み」と「反例あり」を表せる', () => {
  const r = buildCheckResults(
    {
      format: 1,
      ok: true,
      diagnostics: [],
      contracts: [
        { item: 'add_tax', status: 'proved' },
        { item: 'sub', status: 'counter_example', contract: 'result >= 0', counter_example: { x: -1 } },
        { item: 'weird', status: 'something-new' },
      ],
    },
    { timestamp: TS },
  );
  const cv = byKind(r, 'ContractVerification');
  assert.deepEqual(cv.map((c) => [c.item, c.status]), [
    ['add_tax', 'Passed'],
    ['sub', 'CounterExample'],
    ['weird', 'Unverified'],
  ]);
  assert.deepEqual(cv[1].counter_example, { x: -1 });
  assert.equal(displayState(cv[0].kind, cv[0].status), 'Verified');
  assert.equal(displayState(cv[1].kind, cv[1].status), 'CounterExample');
});

test('presentCheck: 未実行は未検証、指紋が変わると陳腐化', () => {
  const none = presentCheck({ stored: undefined, currentFingerprint: 'a' });
  assert.equal(none.ran, false);
  assert.ok(none.results.every((x) => x.status === 'Unverified'));
  const results = buildCheckResults({ ok: true, diagnostics: [] }, { timestamp: TS });
  const stored = { fingerprint: 'a', ok: true, timestamp: TS, results };
  assert.equal(presentCheck({ stored, currentFingerprint: 'a' }).stale, false);
  const stale = presentCheck({ stored, currentFingerprint: 'b' });
  assert.equal(stale.stale, true);
  assert.ok(stale.results.every((x) => x.status === 'Stale'));
  assert.equal(stale.results[0].previous_status, 'Passed');
});

function dummyCheckBin(dir, argsLog) {
  const bin = path.join(dir, 'dummy-check.mjs');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n');
const file = args[args.length - 1];
const src = fs.readFileSync(file, 'utf8');
if (src.includes('MUTATE')) {
  fs.appendFileSync(file, '// edited during the check\\n');
}
if (src.includes('BAD')) {
  process.stdout.write(JSON.stringify({ format: 1, ok: false, diagnostics: [{ file, kind: 'TypeMismatch', phase: 'check', line: 1, col: 1, message: 'x' }] }));
  process.exit(1);
}
if (src.includes('PROVED')) {
  process.stdout.write(JSON.stringify({ format: 1, ok: true, diagnostics: [], contracts: [{ item: 'f', status: 'proved' }, { item: 'g', status: 'counter_example', counter_example: { x: -1 } }] }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ format: 1, ok: true, diagnostics: [] }));
`,
    { mode: 0o755 },
  );
  return bin;
}

async function start(options) {
  const server = createAppServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('/api/check-run・/api/check-result: 6 状態の遷移と安全境界', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-check-'));
  const ws = path.join(base, 'ws');
  fs.mkdirSync(ws);
  fs.writeFileSync(path.join(base, 'secret.sigil'), 'x', 'utf8');
  fs.writeFileSync(path.join(ws, 'a.sigil'), '// OK\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'b.sigil'), '// BAD\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'c.sigil'), '// PROVED\n', 'utf8');
  const argsLog = path.join(base, 'args.log');
  const srv = await start({ allowDirs: [ws], sigilBin: dummyCheckBin(base, argsLog) });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const get = async (p) => {
    const res = await fetch(`${srv.base}${p}`);
    return { status: res.status, body: await res.json() };
  };

  // 未実行 → 未検証
  let r = await get('/api/check-result?workspace=ws-0&path=a.sigil');
  assert.equal(r.status, 200);
  assert.equal(r.body.ran, false);
  assert.ok(r.body.results.every((x) => x.status === 'Unverified'));

  // 実行 → 型検査成功（契約は未検証）
  r = await get('/api/check-run?workspace=ws-0&path=a.sigil');
  assert.equal(r.body.ran, true);
  assert.equal(r.body.stale, false);
  assert.equal(r.body.results.find((x) => x.kind === 'TypeCheck').status, 'Passed');
  assert.equal(r.body.results.find((x) => x.kind === 'ContractVerification').status, 'Unverified');
  assert.ok(r.body.timestamp);

  // 失敗
  r = await get('/api/check-run?workspace=ws-0&path=b.sigil');
  assert.equal(r.body.ok, false);
  assert.equal(r.body.results.find((x) => x.kind === 'TypeCheck').status, 'Failed');
  assert.equal(r.body.results.find((x) => x.kind === 'TypeCheck').diagnostics[0].kind, 'TypeMismatch');

  // 証明済み・反例あり（固定ベクタ）
  r = await get('/api/check-run?workspace=ws-0&path=c.sigil');
  const cv = r.body.results.filter((x) => x.kind === 'ContractVerification');
  assert.deepEqual(cv.map((x) => x.status), ['Passed', 'CounterExample']);
  assert.deepEqual(cv[1].counter_example, { x: -1 });

  // ソース変更 → 陳腐化（読み取りだけの /api/check-result で判定され、再実行されない）
  const before = fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).length;
  fs.writeFileSync(path.join(ws, 'a.sigil'), '// OK changed\n', 'utf8');
  r = await get('/api/check-result?workspace=ws-0&path=a.sigil');
  assert.equal(r.body.stale, true);
  assert.ok(r.body.results.every((x) => x.status === 'Stale'));
  assert.equal(fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean).length, before);
  // 別ファイルの変更でも（use 先の変更を想定して）陳腐化する
  r = await get('/api/check-result?workspace=ws-0&path=c.sigil');
  assert.equal(r.body.stale, true);
  // 再検査で最新に戻る
  r = await get('/api/check-run?workspace=ws-0&path=a.sigil');
  assert.equal(r.body.stale, false);

  // 安全境界: 実行した引数に --trust-base や任意のオプションが無い
  for (const line of fs.readFileSync(argsLog, 'utf8').split('\n').filter(Boolean)) {
    const args = JSON.parse(line);
    assert.deepEqual(args.slice(0, 3), ['check', '--json', '--root']);
    assert.equal(args.length, 5);
    assert.ok(!args.includes('--trust-base'));
  }
  // 許可範囲外・不正パス・非 GET
  assert.equal((await get('/api/check-run?workspace=ws-0&path=..%2Fsecret.sigil')).status, 403);
  assert.equal((await get('/api/check-run?workspace=ws-0&path=%2Fetc%2Fpasswd')).status, 403);
  assert.equal((await get('/api/check-run?workspace=ws-0&path=missing.sigil')).status, 404);
  const post = await fetch(`${srv.base}/api/check-run?workspace=ws-0&path=a.sigil`, { method: 'POST' });
  assert.equal(post.status, 405);
});

test('検査中のソース変更と、走査が除外するディレクトリ内の対象も陳腐化として扱う', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-check-'));
  const ws = path.join(base, 'ws');
  fs.mkdirSync(path.join(ws, 'target'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'm.sigil'), '// MUTATE\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'target', 'a.sigil'), '// OK\n', 'utf8');
  const srv = await start({ allowDirs: [ws], sigilBin: dummyCheckBin(base, path.join(base, 'args.log')) });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  const get = async (p) => (await fetch(`${srv.base}${p}`)).json();

  // 検査の実行中にソースが変わったら、実行直後の応答でも陳腐化（最新と偽らない）
  const run = await get('/api/check-run?workspace=ws-0&path=m.sigil');
  assert.equal(run.stale, true);
  assert.ok(run.results.every((x) => x.status === 'Stale'));

  // target/ 配下のファイルでも、対象自身の変更を検出する
  let r = await get('/api/check-run?workspace=ws-0&path=target%2Fa.sigil');
  assert.equal(r.stale, false);
  fs.writeFileSync(path.join(ws, 'target', 'a.sigil'), '// OK changed\n', 'utf8');
  r = await get('/api/check-result?workspace=ws-0&path=target%2Fa.sigil');
  assert.equal(r.stale, true);
});

test('走査が除外するディレクトリ内の対象にも走査上限を適用する', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-check-'));
  const ws = path.join(base, 'ws');
  fs.mkdirSync(path.join(ws, 'target'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'target', 'a.sigil'), '12345', 'utf8');
  const srv = await start({ allowDirs: [ws], sigilBin: dummyCheckBin(base, path.join(base, 'args.log')), maxTotalBytes: 4 });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const ep of ['check-result', 'check-run']) {
    const res = await fetch(`${srv.base}/api/${ep}?workspace=ws-0&path=target%2Fa.sigil`);
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error.code, 'SNAPSHOT_SCAN_TRUNCATED');
  }
});
