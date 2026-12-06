import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAppServer } from '../src/server.mjs';
import { deepEqual, diffFields, diffModuleSpec, diffSnapshots, keyItems } from '../src/spec-diff.mjs';

// ---- 純粋な差分計算 ----

function fnItem(name, overrides = {}) {
  return {
    kind: 'fn',
    name,
    span: { line: 1, col: 1 },
    text: `関数 ${name}`,
    visibility: 'private',
    intent: null,
    params: [{ name: 'x', mode: 'own', type: 'Int' }],
    returns: 'Int',
    requires: null,
    ensures: null,
    effects: [],
    generics: [],
    unchecked: null,
    raw_ops: [],
    uninferred_effects: [],
    unchecked_unresolved: false,
    trait: null,
    ...overrides,
  };
}

function spec(name, items, moduleOverrides = {}) {
  return {
    format: 1,
    module: {
      kind: 'module',
      name,
      span: { line: 1, col: 1 },
      text: `モジュール ${name}`,
      uses: [],
      targets: ['server'],
      trust_base: false,
      unchecked_fns: 0,
      ...moduleOverrides,
    },
    items,
  };
}

const mod = (p, s) => ({ path: p, ok: true, spec: s });

test('deepEqual: キーの順序を無視し、配列の順序は区別する', () => {
  assert.equal(deepEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true);
  assert.equal(deepEqual({ a: [1, 2] }, { a: [2, 1] }), false);
  assert.equal(deepEqual({ a: null }, { a: undefined }), false);
  assert.equal(deepEqual([], {}), false);
});

test('diffFields: span だけの変更は差分にしない', () => {
  const a = fnItem('f');
  const b = fnItem('f', { span: { line: 99, col: 5 } });
  assert.deepEqual(diffFields(a, b), []);
});

test('diffFields: フィールドを分類し、before / after を保持する', () => {
  const a = fnItem('f', { requires: 'x > 0', effects: ['io'] });
  const b = fnItem('f', {
    requires: 'x >= 0',
    ensures: 'result >= 0',
    returns: 'Bool',
    params: [{ name: 'x', mode: 'ref', type: 'Int' }],
    effects: ['io', 'net'],
  });
  const byField = Object.fromEntries(diffFields(a, b).map((c) => [c.field, c]));
  assert.deepEqual(Object.keys(byField).sort(), ['effects', 'ensures', 'params', 'requires', 'returns']);
  assert.equal(byField.requires.category, 'contract');
  assert.deepEqual([byField.requires.before, byField.requires.after], ['x > 0', 'x >= 0']);
  assert.equal(byField.ensures.category, 'contract');
  assert.deepEqual([byField.ensures.before, byField.ensures.after], [null, 'result >= 0']);
  assert.equal(byField.effects.category, 'effects');
  assert.equal(byField.returns.category, 'signature');
  assert.equal(byField.params.category, 'signature');
});

test('keyItems: 同じ kind / trait / name が複数あっても取りこぼさない', () => {
  const keyed = keyItems([fnItem('f'), fnItem('f'), fnItem('f', { trait: 'Show' }), fnItem('g')]);
  assert.equal(keyed.size, 4);
});

test('diffModuleSpec: 同一の仕様（span だけ違う）は null', () => {
  const a = spec('m', [fnItem('f')]);
  const b = spec('m', [fnItem('f', { span: { line: 42, col: 1 } })], { span: { line: 9, col: 1 } });
  assert.equal(diffModuleSpec(a, b), null);
});

test('diffModuleSpec: 項目の追加・削除・変更とリネームの扱い', () => {
  const a = spec('m', [fnItem('keep'), fnItem('old_name'), fnItem('gone'), fnItem('edit', { requires: 'x > 0' })]);
  const b = spec('m', [fnItem('keep'), fnItem('new_name'), fnItem('fresh'), fnItem('edit', { requires: 'x > 1' })]);
  const d = diffModuleSpec(a, b);
  // リネームは「旧項目の削除」と「新項目の追加」（同一性の推測はしない）
  assert.deepEqual(d.added_items.map((i) => i.name).sort(), ['fresh', 'new_name']);
  assert.deepEqual(d.removed_items.map((i) => i.name).sort(), ['gone', 'old_name']);
  assert.equal(d.modified_items.length, 1);
  assert.equal(d.modified_items[0].name, 'edit');
  assert.deepEqual(d.modified_items[0].categories, ['contract']);
});

test('diffModuleSpec: モジュール宣言の変更（uses / targets / trust_base）', () => {
  const a = spec('m', [], { uses: ['std.io'] });
  const b = spec('m', [], { uses: ['std.io', 'std.net'], targets: ['server', 'bare'] });
  const d = diffModuleSpec(a, b);
  assert.deepEqual(d.module_changes.map((c) => c.field).sort(), ['targets', 'uses']);
});

test('diffSnapshots: 追加・削除・変更・変更なし・比較不能に分類し集計する', () => {
  const A = [
    mod('a.sigil', spec('a', [fnItem('f')])),
    mod('removed.sigil', spec('removed', [fnItem('r')])),
    mod('same.sigil', spec('same', [fnItem('s')])),
    { path: 'broken.sigil', ok: true, spec: spec('broken', []) },
  ];
  const B = [
    mod('a.sigil', spec('a', [fnItem('f', { effects: ['io'] }), fnItem('g')])),
    mod('added.sigil', spec('added', [fnItem('n')])),
    mod('same.sigil', spec('same', [fnItem('s')])),
    { path: 'broken.sigil', ok: false, error: '型エラー' },
  ];
  const d = diffSnapshots(A, B);
  assert.deepEqual(d.added_modules.map((m) => m.path), ['added.sigil']);
  assert.deepEqual(d.added_modules[0].items, [{ kind: 'fn', name: 'n' }]);
  assert.deepEqual(d.removed_modules.map((m) => m.path), ['removed.sigil']);
  assert.deepEqual(d.modified_modules.map((m) => m.path), ['a.sigil']);
  assert.deepEqual(d.unanalyzed_modules, [
    { path: 'broken.sigil', a: { ok: true }, b: { ok: false, error: '型エラー' } },
  ]);
  assert.deepEqual(d.summary, {
    added_modules: 1,
    removed_modules: 1,
    modified_modules: 1,
    unanalyzed_modules: 1,
    unchanged_modules: 1,
    added_items: 1,
    removed_items: 0,
    modified_items: 1,
  });
});

// ---- サーバー（ダミーの sigil 実行ファイル。.sigil の中身の JSON をそのまま仕様として返す） ----

function makeEchoSigilBin(dir, { delayMs = 0 } = {}) {
  const binPath = path.join(dir, `echo-sigil-${delayMs}.mjs`);
  fs.writeFileSync(
    binPath,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const text = fs.readFileSync(args[args.length - 1], 'utf8');
if (text.trim() === 'FAIL') {
  process.stderr.write('型エラー: ダミー');
  process.exit(1);
}
setTimeout(() => process.stdout.write(text), ${delayMs});
`,
    { mode: 0o755 },
  );
  return binPath;
}

function writeSpec(file, s) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(s), 'utf8');
}

function makeSnapshots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-diff-'));
  const workspace = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'v3'), { recursive: true });

  // v1 → v2: 追加 1 / 削除 1 / 変更 1 / 変更なし 1 / 片側だけ失敗 1
  writeSpec(path.join(workspace, 'v1', 'src', 'keep.sigil'), spec('src.keep', [fnItem('f')]));
  writeSpec(path.join(workspace, 'v1', 'src', 'edit.sigil'), spec('src.edit', [fnItem('g', { requires: 'x > 0' })]));
  writeSpec(path.join(workspace, 'v1', 'src', 'gone.sigil'), spec('src.gone', [fnItem('h')]));
  writeSpec(path.join(workspace, 'v1', 'src', 'flaky.sigil'), spec('src.flaky', []));
  writeSpec(path.join(workspace, 'v2', 'src', 'keep.sigil'), spec('src.keep', [fnItem('f', { span: { line: 7, col: 1 } })]));
  writeSpec(
    path.join(workspace, 'v2', 'src', 'edit.sigil'),
    spec('src.edit', [fnItem('g', { requires: 'x >= 0', effects: ['io'] }), fnItem('extra')]),
  );
  writeSpec(path.join(workspace, 'v2', 'src', 'new.sigil'), spec('src.new', [fnItem('n')]));
  fs.mkdirSync(path.join(workspace, 'v2', 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'v2', 'src', 'flaky.sigil'), 'FAIL', 'utf8');

  fs.writeFileSync(path.join(workspace, '.git', 'x.sigil'), '{}', 'utf8');
  fs.writeFileSync(path.join(outside, 'v3', 'secret.sigil'), '{}', 'utf8');
  fs.symlinkSync(path.join(outside, 'v3'), path.join(workspace, 'escape'));
  return { base, workspace, outside };
}

async function startTestServer(options) {
  const server = createAppServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function withServer(t, opts = {}) {
  const env = makeSnapshots();
  const sigilBin = makeEchoSigilBin(env.base, { delayMs: opts.delayMs ?? 0 });
  const srv = await startTestServer({ allowDirs: [env.workspace], sigilBin, ...opts.server });
  t.after(async () => {
    await srv.close();
    fs.rmSync(env.base, { recursive: true, force: true });
  });
  return { ...env, srv };
}

test('GET /api/spec-diff: 2 つのスナップショットの追加・削除・変更を SpecDiff 形状で返す', async (t) => {
  const { srv } = await withServer(t);
  const res = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  assert.equal(res.status, 200);
  const d = await res.json();

  assert.equal(d.provisional, true);
  assert.equal(d.snapshot_a.path, 'v1');
  assert.equal(d.snapshot_b.path, 'v2');
  assert.deepEqual(d.added_modules.map((m) => m.path), ['src/new.sigil']);
  assert.deepEqual(d.removed_modules.map((m) => m.path), ['src/gone.sigil']);
  assert.deepEqual(d.modified_modules.map((m) => m.path), ['src/edit.sigil']);
  assert.deepEqual(d.unanalyzed_modules.map((m) => m.path), ['src/flaky.sigil']);
  assert.equal(d.summary.unchanged_modules, 1); // keep.sigil は span だけの違い

  const edit = d.modified_modules[0];
  assert.deepEqual(edit.added_items, [{ kind: 'fn', name: 'extra' }]);
  assert.equal(edit.modified_items.length, 1);
  assert.deepEqual(edit.modified_items[0].categories, ['contract', 'effects']);
});

test('GET /api/spec-diff: 画面の差分は /api/spec（= sigil spec --json）の出力の差分と一致する', async (t) => {
  const { srv } = await withServer(t);
  const get = async (p) => (await (await fetch(`${srv.baseUrl}${p}`)).json()).spec;
  const diff = await (await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`)).json();

  // 独立に取得した 2 つの仕様から、変更前後の値が同じ内容で報告されていること
  const before = await get('/api/spec?workspace=ws-0&path=v1/src/edit.sigil');
  const after = await get('/api/spec?workspace=ws-0&path=v2/src/edit.sigil');
  const change = diff.modified_modules[0].modified_items[0].changes.find((c) => c.field === 'requires');
  assert.equal(change.before, before.items[0].requires);
  assert.equal(change.after, after.items[0].requires);
});

test('GET /api/spec-diff: 同じ入力なら差分なし（変更なしの集計のみ）', async (t) => {
  const { srv } = await withServer(t);
  const d = await (await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v1`)).json();
  assert.equal(d.added_modules.length + d.removed_modules.length + d.modified_modules.length, 0);
  assert.equal(d.summary.unchanged_modules, 4);
  assert.equal(d.summary.unanalyzed_modules, 0);
});

test('安全境界: スナップショット指定のパストラバーサル・絶対パス・NULL・シンボリックリンク脱出を拒否する', async (t) => {
  const { srv, outside } = await withServer(t);
  const status = async (a, b = 'v1') =>
    (await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`)).status;

  assert.equal(await status('../outside/v3'), 403);
  assert.equal(await status('v1/../../outside'), 403);
  assert.equal(await status(path.join(outside, 'v3')), 403);
  assert.equal(await status('v1\u0000'), 403);
  assert.equal(await status('v1\\..'), 403);
  assert.equal(await status('escape'), 403); // 許可ディレクトリ外を指すシンボリックリンク
  assert.equal(await status('.git'), 403);
  assert.equal(await status('v1', '../outside/v3'), 403);
  assert.equal(await status(''), 403);
  assert.equal(await status('missing-dir'), 404);
  assert.equal(await status('v1/src/keep.sigil'), 403); // ファイルはスナップショットにできない

  const noParams = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0`);
  assert.equal(noParams.status, 403);
  const badWs = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-9&a=v1&b=v2`);
  assert.equal(badWs.status, 404);
});

test('安全境界: 差分 API も読み取り専用（POST / PUT / DELETE は 405）', async (t) => {
  const { srv } = await withServer(t);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`, { method });
    assert.equal(res.status, 405);
  }
});

test('安全境界: 差分の解析も並行上限を共有し、超過時は 429', async (t) => {
  const { srv } = await withServer(t, { delayMs: 200, server: { maxConcurrent: 1 } });
  const first = fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  await new Promise((r) => setTimeout(r, 60));
  const second = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  assert.equal(second.status, 429);
  assert.equal((await first).status, 200);
});

test('安全境界: 差分の解析がタイムアウトしたら 504', async (t) => {
  const { srv } = await withServer(t, { delayMs: 400, server: { timeoutMs: 100 } });
  const res = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  assert.equal(res.status, 504);
});

test('安全境界: 差分レスポンスが上限を超えたら 413', async (t) => {
  const { srv } = await withServer(t, { server: { maxResponseBytes: 600 } });
  const res = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  assert.equal(res.status, 413);
});

test('GET /api/snapshots: 比較候補のディレクトリを返す（.git・許可範囲外のリンクは除く）', async (t) => {
  const { srv } = await withServer(t);
  const d = await (await fetch(`${srv.baseUrl}/api/snapshots?workspace=ws-0`)).json();
  assert.equal(d.snapshots[0], '.');
  for (const expected of ['v1', 'v1/src', 'v2', 'v2/src']) {
    assert.ok(d.snapshots.includes(expected), expected);
  }
  assert.equal(d.snapshots.includes('.git'), false);
  assert.equal(d.snapshots.includes('escape'), false);
});

test('画面: 仕様差分のタブがあり、app.js は innerHTML を使わない', async (t) => {
  const { srv } = await withServer(t);
  const html = await (await fetch(`${srv.baseUrl}/`)).text();
  assert.ok(html.includes('id="tab-diff"'));
  assert.ok(html.includes('暫定構成'));
  const js = await (await fetch(`${srv.baseUrl}/app.js`)).text();
  assert.equal(js.includes('.innerHTML'), false);
  assert.ok(js.includes('/api/spec-diff'));
});

test('GET /api/spec-diff: どちらかの走査が上限で打ち切られたら比較を拒否する（誤った追加・削除を出さない）', async (t) => {
  const { srv } = await withServer(t, { server: { maxFiles: 2 } });
  const res = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.error.code, 'SNAPSHOT_SCAN_TRUNCATED');
});

test('GET /api/spec-diff: 収集中の解析結果の累積が応答の上限を超えたら 413（差分の構築前に止める）', async (t) => {
  const { srv } = await withServer(t, { server: { maxResponseBytes: 600 } });
  const res = await fetch(`${srv.baseUrl}/api/spec-diff?workspace=ws-0&a=v1&b=v2`);
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error.code, 'RESPONSE_TOO_LARGE');
});
