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
