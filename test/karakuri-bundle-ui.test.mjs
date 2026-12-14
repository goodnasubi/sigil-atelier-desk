import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadKarakuriBundles } from '../src/karakuri-bundle-view.mjs';

// public/karakuri.js の描画を、最小限の DOM の代役で動かして確かめる（ブラウザは使わない）。
// 確かめるのは、実行時に落ちないことと、表示される文言（出所の状態・3 値・未検証の範囲・反例・仕様一覧）。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures', 'karakuri');
const NOW = Date.parse('2026-12-15T00:00:00Z');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

class FakeNode {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.className = '';
    this._text = '';
    const self = this;
    this.classList = {
      toggle(name, on) {
        const set = new Set(self.className.split(' ').filter(Boolean));
        const want = on === undefined ? !set.has(name) : Boolean(on);
        if (want) set.add(name); else set.delete(name);
        self.className = [...set].join(' ');
      },
      contains(name) {
        return self.className.split(' ').includes(name);
      },
    };
  }
  get firstChild() {
    return this.children[0] || null;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
  }
  set textContent(v) {
    this._text = v;
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.findAll(pred, out);
    return out;
  }
}

function hasClass(name) {
  return (n) => n.className.split(' ').includes(name);
}

function attest(ws, name, result = 'Verified') {
  const dir = path.join(ws, 'karakuri', name);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'bundle.json'), 'utf8'));
  const bytes = Buffer.from('模擬の証明');
  fs.writeFileSync(path.join(dir, 'bundle.json.attest.json'), bytes);
  const payload = {
    artifact_kind: 'karakuri-bundle',
    artifact_name: m.spec_name,
    artifact_version: m.spec_digest,
    artifact_sha256: sha(fs.readFileSync(path.join(dir, 'bundle.json'))),
    built_at: '2026-12-15T00:00:00Z',
    source_repo: m.source.repo,
    source_commit: m.source.commit,
    dependencies: [
      { name: 'karakuri-exporter', source: m.source.repo, pin: m.source.commit, sha256: m.generator.exporter.sha256 },
      { name: 'karakuri-checker', source: m.source.repo, pin: m.source.commit, sha256: m.generator.checker.sha256 },
      { name: 'karakuri-spec', source: 'karakuri-bundle/spec.json', pin: 'spec-v3', sha256: m.spec_digest },
    ],
  };
  fs.writeFileSync(
    path.join(ws, 'karakuri', `${name}.attest-result.json`),
    JSON.stringify({ schema: 'karakuri-attest-result-v1', result, bundle_sha256: sha(fs.readFileSync(path.join(dir, 'bundle.json'))), attest_sha256: sha(bytes), payload }),
  );
}

async function render(t, bundles, setup = () => {}) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-kara-ui-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ws, 'karakuri'));
  for (const b of bundles) {
    fs.cpSync(path.join(FIXTURES, b), path.join(ws, 'karakuri', b), { recursive: true });
  }
  setup(ws);
  const payload = { note: 'Atelier は署名を検証しません。', ...loadKarakuriBundles(ws, { now: NOW }) };
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (tag) => new FakeNode(tag) };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(payload)) });
  t.after(() => {
    delete globalThis.Node;
    delete globalThis.document;
    delete globalThis.fetch;
  });
  const { loadKarakuriView } = await import('../public/karakuri.js');
  const container = new FakeNode('div');
  const banner = new FakeNode('div');
  await loadKarakuriView(container, banner, 'ws-0');
  return { container, banner };
}

test('連携束の描画: 出所確認済みの束は、3 値・未検証の範囲・層・coverage・仕様一覧を出し、verified を全域の保証として見せない', async (t) => {
  const { container, banner } = await render(t, ['verified'], (ws) => attest(ws, 'verified'));
  assert.match(banner.textContent, /署名を検証しません/);
  const cards = container.findAll(hasClass('kara-bundle'));
  assert.equal(cards.length, 1);
  const text = cards[0].textContent;
  assert.match(text, /出所確認済み/);
  assert.match(text, /検証済み/);
  assert.match(text, /未検証の範囲あり/);
  assert.match(text, /保証ではなく、全域の保証でもありません/);
  assert.match(text, /層ごとの検査/);
  assert.match(text, /static/);
  assert.match(text, /exhaustive/);
  assert.match(text, /runtime/);
  assert.match(text, /確かめた範囲（coverage）/);
  assert.match(text, /grid_points/);
  assert.match(text, /仕様一覧/);
  assert.match(text, /パラメータ/);
  assert.match(text, /不変条件/);
  assert.match(text, /karakuri-spec/);
  assert.match(text, /反例はありません（検査した範囲で）/);
  // 「全域」「保証」を肯定する文言を出さない
  assert.doesNotMatch(text, /全域を保証|正しいことを保証します|完全に検証/);
  for (const kind of ['checks', 'coverage', 'spec', 'meta', 'manifest']) {
    assert.ok(container.findAll(hasClass(`sumi-table-${kind}`)).length > 0, `sumi-table-${kind} がある`);
  }
});

test('連携束の描画: 反例ありの束は、反例の種別・対象・再現情報が出る', async (t) => {
  const { container } = await render(t, ['counterexample'], (ws) => attest(ws, 'counterexample'));
  const text = container.findAll(hasClass('kara-bundle'))[0].textContent;
  assert.match(text, /反例あり/);
  assert.match(text, /stretch_ratio/);
  assert.match(text, /part_stretched/);
  assert.match(text, /再現情報/);
  assert.match(text, /observed/);
  assert.match(text, /未検証の範囲あり/);
});

test('連携束の描画: 証明のない束は enforce で遮断され、検査結果・仕様の文言が出ない。warn では「出所不明」印', async (t) => {
  const blocked = await render(t, ['verified', 'counterexample']);
  const cards = blocked.container.findAll(hasClass('kara-bundle'));
  assert.equal(cards.length, 2);
  for (const c of cards) {
    assert.match(c.textContent, /遮断/);
    assert.match(c.textContent, /Unsigned/);
    assert.match(c.textContent, /表示しません/);
    assert.doesNotMatch(c.textContent, /仕様一覧|stretch_ratio|層ごとの検査|確かめた範囲|未検証の範囲あり|検証済み|反例あり/);
  }
  const warn = await render(t, ['verified'], (ws) => {
    fs.writeFileSync(path.join(ws, 'karakuri', 'attest-policy.json'), JSON.stringify({ mode: 'warn', reason: '開発中の束', expires_at: new Date(NOW + 30 * 86400000).toISOString() }));
  });
  const text = warn.container.findAll(hasClass('kara-bundle'))[0].textContent;
  assert.match(text, /出所不明/);
  assert.match(text, /期限つき warn/);
  assert.match(text, /検査結果/);
  assert.match(text, /未検証の範囲あり/);
  assert.match(warn.banner.textContent, /期限つき warn で動作中/);
});

test('連携束の描画: 束の検証に失敗した束は理由の語だけを出し、中身は出さない（証明が Verified でも）', async (t) => {
  const { container } = await render(t, ['verified'], (ws) => {
    attest(ws, 'verified');
    fs.appendFileSync(path.join(ws, 'karakuri', 'verified', 'spec.json'), ' ');
  });
  const text = container.findAll(hasClass('kara-bundle'))[0].textContent;
  assert.match(text, /束の検証に失敗したため表示しません/);
  assert.match(text, /BundleDigestMismatch/);
  assert.doesNotMatch(text, /仕様一覧|層ごとの検査|出所確認済み|未検証の範囲あり/);
});

test('連携束の CSS: スマホ幅で横はみ出し・チップの縦割れを防ぐ指定を共用し、出所不明と未検証の範囲が目立つ', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\.sumitsubo-container \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(css, /\.sumi-table \{[^}]*table-layout: fixed/);
  assert.match(css, /\.kara-prov-unknown_origin \{[^}]*border: 2px solid/);
  assert.match(css, /\.kara-scope \{[^}]*border: 1px solid/);
});
