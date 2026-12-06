import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAppServer } from '../src/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-test-'));
  const workspace = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  fs.writeFileSync(path.join(workspace, 'src', 'alpha.sigil'), 'fn alpha() -> Int { 1 }\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'src', 'beta.sigil'), 'fn beta() -> Int { 2 }\n', 'utf8');
  fs.writeFileSync(path.join(workspace, '.git', 'ignored.sigil'), 'fn ignored() -> Int { 0 }\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.sigil'), 'fn secret() -> Int { 99 }\n', 'utf8');
  fs.symlinkSync(path.join(outside, 'secret.sigil'), path.join(workspace, 'src', 'escape.sigil'));

  return { base, workspace, outside };
}

function makeDummySigilBin(dir, { delayMs = 0 } = {}) {
  const binPath = path.join(dir, `dummy-sigil-${delayMs}.mjs`);
  const script = `#!/usr/bin/env node
import path from 'node:path';

const args = process.argv.slice(2);
const rootIdx = args.indexOf('--root');
const rootDir = rootIdx >= 0 ? args[rootIdx + 1] : '';
const filePath = args[args.length - 1] || '';
const rel = path.relative(rootDir, filePath).split(path.sep).join('/');

const payload = {
  format: 'sigil-spec-v1',
  module: {
    name: rel.replace(/\\.sigil$/, ''),
    targets: ['linux-x86_64'],
    uses: ['std/io'],
    trust_base: [],
    unchecked_fns: [],
    globals: [],
    text: 'モジュール ' + rel + ' の仕様です。',
  },
  items: [
    {
      kind: 'struct',
      name: 'Sample',
      signature: 'struct Sample { value: Int }',
      properties: ['value >= 0'],
      text: '型 Sample を定義します。',
    },
    {
      kind: 'fn',
      name: 'run',
      signature: 'fn run(x: Int) -> Int',
      intent: '入力を処理する',
      requires: ['x >= 0'],
      ensures: ['result >= 0'],
      effects: ['io'],
      uninferred_effects: [],
      touched_globals: [],
      unchecked: false,
      raw_ops: [],
      text: '関数 run は非負整数を受け取り非負整数を返します。',
    },
  ],
};

setTimeout(() => {
  process.stdout.write(JSON.stringify(payload));
}, ${delayMs});
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

async function startTestServer(options) {
  const server = createAppServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('GET /api/health・/api/spec-tree・/api/spec が DTO 形状をそのまま返す', async (t) => {
  const { base, workspace } = makeTempWorkspace();
  const sigilBin = makeDummySigilBin(base, { delayMs: 0 });
  const srv = await startTestServer({ allowDirs: [workspace], sigilBin });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  // /api/health
  const healthRes = await fetch(`${srv.baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');
  assert.equal(health.provisional, true);
  assert.equal(health.workspaces.length, 1);

  // /api/spec-tree (.git 配下や許可範囲外 symlink は除外される)
  const treeRes = await fetch(`${srv.baseUrl}/api/spec-tree?workspace=ws-0`);
  assert.equal(treeRes.status, 200);
  const tree = await treeRes.json();
  assert.equal(tree.provisional, true);
  assert.equal(tree.totalFiles, 2);
  assert.deepEqual(
    tree.modules.map((m) => m.path),
    ['src/alpha.sigil', 'src/beta.sigil'],
  );
  for (const mod of tree.modules) {
    assert.equal(mod.ok, true);
    assert.equal(mod.spec.format, 'sigil-spec-v1');
    assert.ok(mod.spec.module);
    assert.ok(Array.isArray(mod.spec.items));
  }

  // /api/spec 単一ファイル一致検証
  const specRes = await fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=src/alpha.sigil`);
  assert.equal(specRes.status, 200);
  const specData = await specRes.json();
  assert.equal(specData.path, 'src/alpha.sigil');
  assert.deepEqual(specData.spec, tree.modules[0].spec);
});

test('安全境界: パストラバーサル・絶対パス・NULL バイト・シンボリックリンク脱出を 403 で拒否する', async (t) => {
  const { base, workspace, outside } = makeTempWorkspace();
  const sigilBin = makeDummySigilBin(base, { delayMs: 0 });
  const srv = await startTestServer({ allowDirs: [workspace], sigilBin });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  // .. パストラバーサル
  const traversalRes = await fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=../outside/secret.sigil`);
  assert.equal(traversalRes.status, 403);

  // 絶対パス
  const absPath = path.join(outside, 'secret.sigil');
  const absRes = await fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=${encodeURIComponent(absPath)}`);
  assert.equal(absRes.status, 403);

  // NULL バイト
  const nullRes = await fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=src/alpha.sigil%00.sigil`);
  assert.equal(nullRes.status, 403);

  // シンボリックリンクによる許可ディレクトリ外参照
  const symlinkRes = await fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=src/escape.sigil`);
  assert.equal(symlinkRes.status, 403);
});

test('安全境界: 読み取り専用のため POST / PUT / DELETE を 405 で拒否する', async (t) => {
  const { base, workspace } = makeTempWorkspace();
  const sigilBin = makeDummySigilBin(base, { delayMs: 0 });
  const srv = await startTestServer({ allowDirs: [workspace], sigilBin });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await fetch(`${srv.baseUrl}/api/health`, { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  }
});

test('安全境界: 並行解析上限（4）を超過した場合に 429 を返す', async (t) => {
  const { base, workspace } = makeTempWorkspace();
  const sigilBin = makeDummySigilBin(base, { delayMs: 250 });
  const srv = await startTestServer({ allowDirs: [workspace], sigilBin, maxConcurrent: 4 });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const requests = Array.from({ length: 5 }, () =>
    fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=src/alpha.sigil`),
  );
  const responses = await Promise.all(requests);
  const statuses = responses.map((r) => r.status).sort((a, b) => a - b);

  assert.equal(statuses.filter((s) => s === 200).length, 4);
  assert.equal(statuses.filter((s) => s === 429).length, 1);
});

test('安全境界: 解析タイムアウト超過時に 504 を返す', async (t) => {
  const { base, workspace } = makeTempWorkspace();
  const sigilBin = makeDummySigilBin(base, { delayMs: 500 });
  const srv = await startTestServer({ allowDirs: [workspace], sigilBin, timeoutMs: 80 });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const res = await fetch(`${srv.baseUrl}/api/spec?workspace=ws-0&path=src/alpha.sigil`);
  assert.equal(res.status, 504);
});

test('静的配信と XSS 対策（app.js で innerHTML を使用していないこと）', async (t) => {
  const { base, workspace } = makeTempWorkspace();
  const sigilBin = makeDummySigilBin(base, { delayMs: 0 });
  const srv = await startTestServer({ allowDirs: [workspace], sigilBin });
  t.after(async () => {
    await srv.close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const htmlRes = await fetch(`${srv.baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('暫定構成'));

  const jsRes = await fetch(`${srv.baseUrl}/app.js`);
  assert.equal(jsRes.status, 200);
  const jsText = await jsRes.text();
  assert.equal(jsText.includes('.innerHTML'), false);

  const rawAppJs = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  assert.equal(rawAppJs.includes('.innerHTML'), false);
});
