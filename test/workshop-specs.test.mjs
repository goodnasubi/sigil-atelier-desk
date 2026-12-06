import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WORKSHOP_SPEC_DIR } from '../src/security.mjs';
import { createAppServer } from '../src/server.mjs';

const spec = {
  title: '数量を更新する',
  intent: '在庫を負にしない。',
  requires: '数量は 0 以上',
  ensures: '更新後も 0 以上',
  effects: '在庫の更新',
  sources: [
    { kind: 'web', reference: '在庫管理 検索結果', note: '境界値を確認' },
    { kind: 'file', reference: '在庫要件.pdf', note: '' },
    { kind: 'image', reference: '画面.png', note: '' },
    { kind: 'url', reference: 'https://example.com/requirements', note: '' },
    { kind: 'video', reference: '操作例.mp4', note: '' },
    { kind: 'youtube', reference: 'https://www.youtube.com/watch?v=example', note: '' },
    { kind: 'sns', reference: 'https://example.com/post/1', note: '' },
  ],
};
const endpoint = '/api/workshop-specs';
const headers = { 'Content-Type': 'application/json', 'X-Atelier-Spec': 'confirm' };

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atelier-spec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function start(...allowDirs) {
  const server = createAppServer({ allowDirs });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: (query = '') => fetch(base + endpoint + query),
    post: (body, query = '', extra = {}) => fetch(base + endpoint + query, {
      method: 'POST', headers, body: JSON.stringify(body), ...extra,
    }),
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

test('確定仕様と全種別の出典はサーバー再起動後も選択したワークスペースだけで参照できる', async (t) => {
  const first = workspace(t);
  const second = workspace(t);
  const source = path.join(second, 'source.sigil');
  fs.writeFileSync(source, '元のソース');
  let app = await start(first, second);
  let record;
  try {
    assert.deepEqual(await (await app.get('?workspace=ws-1')).json(), { specs: [] });
    assert.equal(fs.existsSync(path.join(second, WORKSHOP_SPEC_DIR)), false);
    const response = await app.post(spec, '?workspace=ws-1');
    assert.equal(response.status, 201);
    record = await response.json();
    const { id, confirmedAt, ...stored } = record;
    assert.ok(id && Number.isFinite(Date.parse(confirmedAt)));
    assert.deepEqual(stored, spec);
    assert.equal(fs.readFileSync(source, 'utf8'), '元のソース');
    assert.deepEqual(fs.readdirSync(path.join(second, WORKSHOP_SPEC_DIR)), [`${id}.json`]);
  } finally {
    await app.close();
  }

  app = await start(first, second);
  try {
    assert.deepEqual(await (await app.get()).json(), { specs: [] });
    assert.deepEqual(await (await app.get('?workspace=ws-1')).json(), {
      specs: [{ id: record.id, title: spec.title, confirmedAt: record.confirmedAt }],
    });
    assert.deepEqual(await (await app.get(`?workspace=ws-1&id=${record.id}`)).json(), record);
    assert.equal((await app.get(`?workspace=ws-0&id=${record.id}`)).status, 404);
  } finally {
    await app.close();
  }
});

test('仕様以外の入力、範囲外のワークスペース、異なるオリジンからの書き込みを拒否する', async (t) => {
  const root = workspace(t);
  const app = await start(root);
  t.after(app.close);
  for (const payload of [
    { ...spec, path: 'src/main.sigil' },
    { ...spec, command: 'custom command' },
    { ...spec, ensures: '   ' },
    { ...spec, sources: [{ kind: 'unknown', reference: 'ref', note: '' }] },
    { ...spec, sources: [{ kind: 'file', reference: 'a.txt', note: '', contents: 'bytes' }] },
  ]) {
    assert.equal((await app.post(payload)).status, 400);
  }
  assert.equal((await app.post(spec, '?path=src/main.sigil')).status, 400);
  assert.equal((await app.post(spec, '?workspace=../outside')).status, 404);
  assert.equal((await app.post(spec, '', { headers: { 'Content-Type': 'application/json' } })).status, 403);
  assert.equal((await app.post(spec, '', { headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await app.post(spec, '', { body: '{' })).status, 400);
  assert.equal((await app.post({ ...spec, intent: 'あ'.repeat(30000) })).status, 413);
  assert.equal((await app.get('?id=../source.sigil')).status, 400);
  assert.equal((await app.post(spec, '', { method: 'PUT' })).status, 405);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('保存ディレクトリと仕様ファイルのシンボリックリンクをたどらない', async (t) => {
  const root = workspace(t);
  const outside = workspace(t);
  const dir = path.join(root, WORKSHOP_SPEC_DIR);
  fs.symlinkSync(outside, dir, 'dir');
  const app = await start(root);
  t.after(app.close);
  assert.equal((await app.get()).status, 403);
  assert.equal((await app.post(spec)).status, 403);
  assert.deepEqual(fs.readdirSync(outside), []);

  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  const id = '12345678-1234-1234-1234-123456789abc';
  const external = path.join(outside, 'private.json');
  fs.writeFileSync(external, '外部のデータ');
  fs.symlinkSync(external, path.join(dir, `${id}.json`));
  assert.deepEqual(await (await app.get()).json(), { specs: [] });
  assert.equal((await app.get(`?id=${id}`)).status, 403);
});

test('壊れた仕様ファイルを一覧から除外し、単体取得ではエラーを返す', async (t) => {
  const root = workspace(t);
  const app = await start(root);
  t.after(app.close);
  const response = await app.post(spec);
  assert.equal(response.status, 201);
  const { id, confirmedAt } = await response.json();
  const dir = path.join(root, WORKSHOP_SPEC_DIR);
  const record = { ...spec, confirmedAt };
  const invalidFiles = [
    { contents: '{' },
    { contents: 'null' },
    { contents: JSON.stringify({ ...record, sources: null }) },
    { contents: JSON.stringify(spec) },
    { contents: JSON.stringify({ ...record, confirmedAt: 123 }) },
    { contents: JSON.stringify({ ...record, confirmedAt: 'invalid date' }) },
    { contents: ' '.repeat(65 * 1024), forbidden: true },
    { hardLink: true, forbidden: true },
  ];
  for (const [index, { contents, hardLink }] of invalidFiles.entries()) {
    const invalidId = fixtureId(index);
    const file = path.join(dir, `${invalidId}.json`);
    if (hardLink) {
      const original = path.join(root, 'original.json');
      fs.writeFileSync(original, JSON.stringify(record));
      fs.linkSync(original, file);
    } else {
      fs.writeFileSync(file, contents);
    }
  }

  const list = await app.get();
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { specs: [{ id, title: spec.title, confirmedAt }] });
  for (const [index, { forbidden }] of invalidFiles.entries()) {
    const detail = await app.get(`?id=${fixtureId(index)}`);
    assert.equal(detail.status, forbidden ? 403 : 400);
    assert.equal((await detail.json()).error.code, forbidden ? 'WORKSHOP_STORE_FORBIDDEN' : 'INVALID_WORKSHOP_SPEC');
  }
});

function fixtureId(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

test('500 件目の仕様は確定でき、501 件目は 409 になる', async (t) => {
  const root = workspace(t);
  const dir = path.join(root, WORKSHOP_SPEC_DIR);
  fs.mkdirSync(dir);
  const record = JSON.stringify({ ...spec, confirmedAt: new Date().toISOString() });
  for (let index = 0; index < 499; index += 1) {
    fs.writeFileSync(path.join(dir, `${fixtureId(index)}.json`), record);
  }
  const app = await start(root);
  t.after(app.close);
  const last = await app.post(spec);
  assert.equal(last.status, 201);
  await last.json();
  const before = fs.readdirSync(dir);
  assert.equal(before.length, 500);
  const rejected = await app.post(spec);
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).error.code, 'WORKSHOP_STORE_FULL');
  assert.deepEqual(fs.readdirSync(dir), before);
});

test('材料件数と全テキスト項目の上限超過を 400 で拒否する', async (t) => {
  const root = workspace(t);
  const app = await start(root);
  t.after(app.close);
  const source = spec.sources[0];
  const textLimits = { title: 120, intent: 4000, requires: 2000, ensures: 2000, effects: 2000 };
  const limits = Object.fromEntries(Object.entries(textLimits).map(([key, limit]) => [key, 'x'.repeat(limit)]));
  const fullSource = { ...source, reference: 'x'.repeat(1000), note: 'x'.repeat(1000) };
  const atLimit = await app.post({ ...limits, sources: Array(20).fill(fullSource) });
  assert.equal(atLimit.status, 201);
  await atLimit.json();

  const cases = [
    ['sources', { ...spec, sources: Array(21).fill(source) }],
    ...Object.entries(textLimits).map(([key, limit]) => [key, { ...spec, [key]: 'x'.repeat(limit + 1) }]),
    ...['reference', 'note'].map((key) => [key, { ...spec, sources: [{ ...source, [key]: 'x'.repeat(1001) }] }]),
  ];
  for (const [field, payload] of cases) {
    const response = await app.post(payload);
    assert.equal(response.status, 400, field);
    assert.equal((await response.json()).error.code, 'INVALID_WORKSHOP_SPEC', field);
  }
});

test('保存先への書き込みが EACCES または EROFS で拒否されると 403 を返す', async (t) => {
  const root = workspace(t);
  const dir = path.join(root, WORKSHOP_SPEC_DIR);
  fs.mkdirSync(dir);
  const app = await start(root);
  t.after(app.close);
  const openSync = fs.openSync;
  for (const code of ['EACCES', 'EROFS']) {
    const mock = t.mock.method(fs, 'openSync', (file, flags, mode) => {
      // 権限やマウント設定に依存せず、一時ファイル作成時の OS エラーを再現する。
      if (flags === 'wx' && path.dirname(file) === dir) {
        throw Object.assign(new Error(code), { code });
      }
      return openSync(file, flags, mode);
    });
    try {
      const response = await app.post(spec);
      assert.equal(response.status, 403, code);
      assert.equal((await response.json()).error.code, 'WORKSHOP_STORE_FORBIDDEN', code);
      assert.equal(mock.mock.callCount(), 1);
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
      mock.mock.restore();
    }
  }
});
