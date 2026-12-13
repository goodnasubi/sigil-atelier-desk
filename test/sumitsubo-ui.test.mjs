import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadSumitsuboParts } from '../src/sumitsubo-view.mjs';

// public/sumitsubo.js の描画を、最小限の DOM の代役で動かして確かめる（ブラウザは使わない）。
// 確かめるのは、実行時に落ちないことと、表示される文言（状態の表示・仕様一覧・検査結果）。

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures', 'sumitsubo');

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

async function render(t, parts, mutate = () => {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sigil-atelier-sumi-ui-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  fs.mkdirSync(path.join(base, 'sumitsubo'));
  for (const p of parts) {
    fs.cpSync(path.join(FIXTURES, p), path.join(base, 'sumitsubo', p), { recursive: true });
  }
  mutate(path.join(base, 'sumitsubo'));
  const payload = { note: 'Atelier は署名を再検証しません。', ...loadSumitsuboParts(base) };
  globalThis.Node = FakeNode;
  globalThis.document = { createElement: (tag) => new FakeNode(tag) };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(payload)) });
  t.after(() => {
    delete globalThis.Node;
    delete globalThis.document;
    delete globalThis.fetch;
  });
  const { loadSumitsuboView } = await import('../public/sumitsubo.js');
  const container = new FakeNode('div');
  const banner = new FakeNode('div');
  await loadSumitsuboView(container, banner, 'ws-0');
  return { container, banner };
}

test('部品検査（墨壺）の描画: 状態・仕様一覧・検査結果・署名検証結果が出る', async (t) => {
  const { container, banner } = await render(t, ['artifact-fail', 'pass', 'unverified']);
  assert.match(banner.textContent, /再検証しません/);
  const cards = container.findAll(hasClass('sumi-part'));
  assert.equal(cards.length, 3);
  const text = cards.map((c) => c.textContent);
  // 並びはフォルダ名順: artifact-fail, pass, unverified
  assert.match(text[0], /検証不合格/);
  assert.match(text[1], /検証済み/);
  assert.match(text[2], /未検証/);
  assert.doesNotMatch(text[2], /検証済み/);
  for (const s of text) {
    assert.match(s, /mounting_bracket（0\.1\.0）/);
    assert.match(s, /総合（overall）合格/);
    assert.match(s, /適合（conformance）合格/);
    assert.match(s, /仕様一覧（宣言）/);
    assert.match(s, /aluminum_5052/);
    assert.match(s, /検査結果（16 項目）/);
    assert.match(s, /dxf_flat_pattern/);
  }
  assert.match(text[0], /artifact:step:mounting_bracket\.step不合格/);
  assert.match(text[1], /Verified/);
  assert.match(text[1], /build123d 0\.14\.0/);
  assert.match(text[1], /再現性/);
  // 表は種類ごとのクラスを持ち、CSS が列幅を固定できる（スマホ幅で列が潰れないため、Issue #19）
  for (const kind of ['signature', 'verify', 'artifacts', 'spec']) {
    assert.ok(container.findAll(hasClass(`sumi-table-${kind}`)).length > 0, `sumi-table-${kind} がある`);
  }
});

test('部品検査（墨壺）の CSS: スマホ幅で横はみ出し・チップの縦割れを防ぐ指定がある', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\.sumitsubo-container \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(css, /\.sumi-badge \{[^}]*white-space: nowrap/);
  assert.match(css, /\.sumi-table \{[^}]*table-layout: fixed/);
  assert.match(css, /\.sumi-details \.check-diag \{[^}]*overflow-wrap: anywhere/);
});

test('部品検査（墨壺）の描画: 出所証明なし・result.json 欠落', async (t) => {
  const { container } = await render(t, ['pass', 'unverified'], (dir) => {
    fs.rmSync(path.join(dir, 'pass', 'manifest.json'));
    fs.rmSync(path.join(dir, 'pass', 'verify.json'));
    fs.rmSync(path.join(dir, 'unverified', 'result.json'));
  });
  const cards = container.findAll(hasClass('sumi-part'));
  assert.equal(cards.length, 2);
  assert.match(cards[0].textContent, /出所証明なし/);
  assert.match(cards[0].textContent, /検査結果（16 項目）/);
  assert.doesNotMatch(cards[0].textContent, /検証済み/);
  assert.match(cards[1].textContent, /result\.json がありません/);
  assert.match(cards[1].textContent, /未検証/);
});
