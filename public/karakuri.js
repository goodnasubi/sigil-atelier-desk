// 検品室「連携束（Karakuri）」— Karakuri の連携束の仕様一覧・検査結果・出所証明の状態の表示（読み取り専用）。
// XSS 防止のため innerHTML は使わず、document.createElement と textContent のみで DOM を構築する。
// Atelier は署名を検証しない。サーバー（/api/karakuri-bundle）が束の検証と結果の照合を済ませ、遮断した束の中身は返さない。

const VERDICT_LABELS = { verified: '検証済み', counterexample: '反例あり', unverified: '未検証', unknown: '未知' };
const VERDICT_CLASS = { verified: 'pass', counterexample: 'fail', unverified: 'unverified', unknown: 'unverified' };
const PROVENANCE_LABELS = { verified: '出所確認済み', unknown_origin: '出所不明', blocked: '遮断' };
const PROVENANCE_CLASS = { verified: 'pass', unknown_origin: 'warn', blocked: 'fail' };
const SCOPE_NOTICE = '未検証の範囲あり: これは検査した範囲（有限のサンプル点と静的検査）の結果です。仕様が正しいこと・動きが良いことの保証ではなく、全域の保証でもありません。';

let activeRequestId = 0;
let activeAbort = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) {
    node.className = className;
  }
  if (text !== undefined && text !== null) {
    node.textContent = String(text);
  }
  return node;
}

function clear(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function badge(cls, label) {
  return el('span', `sumi-badge sumi-badge-${cls}`, label);
}

function table(headers, rows, kind) {
  const t = el('table', kind ? `sumi-table sumi-table-${kind}` : 'sumi-table');
  const thead = el('thead');
  const tr = el('tr');
  for (const h of headers) {
    tr.appendChild(el('th', '', h));
  }
  thead.appendChild(tr);
  t.appendChild(thead);
  const tbody = el('tbody');
  for (const row of rows) {
    const r = el('tr');
    for (const cell of row) {
      if (cell instanceof Node) {
        const td = el('td');
        td.appendChild(cell);
        r.appendChild(td);
      } else {
        r.appendChild(el('td', '', cell ?? ''));
      }
    }
    tbody.appendChild(r);
  }
  t.appendChild(tbody);
  return t;
}

const shortHash = (h) => (typeof h === 'string' && h.length > 16 ? `${h.slice(0, 16)}…` : h ?? '');

function renderProvenance(view) {
  const p = view.provenance;
  const block = el('div', `sumi-block kara-prov kara-prov-${p.state}`);
  block.appendChild(el('h4', '', '出所証明の状態'));
  const head = el('div', 'sumi-row');
  head.appendChild(badge(PROVENANCE_CLASS[p.state] || 'fail', PROVENANCE_LABELS[p.state] || '遮断'));
  if (p.code) {
    head.appendChild(el('span', 'mono', p.code));
  }
  block.appendChild(head);
  block.appendChild(el('p', 'check-note', p.text));
  for (const n of p.notes || []) {
    block.appendChild(el('p', 'check-note sumi-warn', n));
  }
  if (p.state === 'unknown_origin') {
    block.appendChild(el('p', 'check-note sumi-warn', '出所を確認できていない束です。期限つき warn の間だけ表示しています。'));
  }
  return block;
}

function renderBundleFailure(view) {
  const block = el('div', 'sumi-block');
  block.appendChild(el('h4', '', '束の検証に失敗したため表示しません'));
  const head = el('div', 'sumi-row');
  head.appendChild(badge('fail', view.bundle.reason));
  block.appendChild(head);
  block.appendChild(el('p', 'check-note', view.bundle.detail));
  return block;
}

function renderCheck(view) {
  const c = view.check;
  const block = el('div', 'sumi-block');
  block.appendChild(el('h4', '', '検査結果'));
  const head = el('div', 'sumi-row');
  head.appendChild(badge(VERDICT_CLASS[c.verdict] || 'unverified', c.verdictJa || VERDICT_LABELS[c.verdict] || '未知'));
  head.appendChild(el('span', 'mono', c.verdict));
  block.appendChild(head);
  if (c.reason) {
    block.appendChild(el('p', 'check-note', c.reason));
  }
  // verified でも常に出す。全域の保証として見せない。
  const notice = el('div', 'kara-scope');
  notice.appendChild(el('strong', '', '未検証の範囲あり'));
  notice.appendChild(el('p', 'check-note', SCOPE_NOTICE.replace('未検証の範囲あり: ', '')));
  if (c.unverifiedScope.length > 0) {
    const ul = el('ul', 'kara-list');
    for (const s of c.unverifiedScope) {
      ul.appendChild(el('li', '', s));
    }
    notice.appendChild(ul);
  }
  block.appendChild(notice);

  block.appendChild(el('p', 'sumi-sub', '層ごとの検査'));
  for (const layer of c.layers) {
    const row = el('div', 'check-row');
    const lh = el('div', 'check-head');
    lh.appendChild(badge(VERDICT_CLASS[layer.verdict] || 'unverified', VERDICT_LABELS[layer.verdict] || '未知'));
    lh.appendChild(el('span', 'check-kind', layer.name));
    row.appendChild(lh);
    if (layer.reason) {
      row.appendChild(el('p', 'check-note', layer.reason));
    }
    if (layer.checks.length > 0) {
      row.appendChild(table(['検査', '結果', '理由'], layer.checks.map((k) => [k.id, badge(VERDICT_CLASS[k.verdict] || 'unverified', VERDICT_LABELS[k.verdict] || '未知'), k.reason ?? '']), 'checks'));
    }
    block.appendChild(row);
  }

  block.appendChild(el('p', 'sumi-sub', `反例（${c.counterexamples.length} 件）`));
  if (c.counterexamples.length === 0) {
    block.appendChild(el('p', 'check-note', '反例はありません（検査した範囲で）。'));
  }
  for (const ce of c.counterexamples) {
    const row = el('div', 'check-row sumi-check-fail');
    const h = el('div', 'check-head');
    h.appendChild(badge('fail', '反例'));
    h.appendChild(el('span', 'check-kind', ce.kind));
    if (!ce.known) {
      h.appendChild(badge('unverified', '未知の種別'));
    }
    if (ce.layer) {
      h.appendChild(el('span', 'check-note', ce.layer));
    }
    row.appendChild(h);
    if (ce.targetId) {
      row.appendChild(el('p', 'check-note mono', `対象: ${ce.targetId}`));
    }
    if (ce.detail) {
      row.appendChild(el('p', 'check-note', ce.detail));
    }
    if (ce.repro.length > 0) {
      const details = el('details', 'sumi-details');
      details.appendChild(el('summary', '', '再現情報'));
      for (const r of ce.repro) {
        details.appendChild(el('p', 'mono check-diag', `${r.name}: ${r.value}`));
      }
      row.appendChild(details);
    }
    block.appendChild(row);
  }
  if (c.counterexamplesTruncated) {
    block.appendChild(el('p', 'check-note', '反例の件数の上限で打ち切りました。'));
  }

  if (c.coverage) {
    block.appendChild(el('p', 'sumi-sub', '確かめた範囲（coverage）'));
    block.appendChild(table(['項目', '値'], c.coverage.map((x) => [x.name, el('span', 'mono', x.value)]), 'coverage'));
  } else {
    block.appendChild(el('p', 'check-note', 'coverage はありません。'));
  }
  if (c.unknownFields.length > 0) {
    block.appendChild(el('p', 'sumi-sub', '未知の欄（契約に無い欄。捨てずに表示しています）'));
    block.appendChild(table(['欄', '値'], c.unknownFields.map((x) => [x.name, el('span', 'mono', x.value)]), 'unknown'));
  }
  return block;
}

function renderSpec(view) {
  const s = view.spec;
  const block = el('div', 'sumi-block');
  block.appendChild(el('h4', '', '仕様一覧'));
  block.appendChild(
    table(
      ['項目', '値'],
      [
        ['仕様名', s.name ?? ''],
        ['digest', el('span', 'mono', s.digest ?? '')],
        ['仕様の版（karakuri-spec）', s.version ?? ''],
        ['固定刻み（step_dt）', s.stepDt ?? ''],
      ],
      'meta',
    ),
  );
  block.appendChild(table(['種別', 'ID・項目', '内容'], s.rows.map((r) => [r.section, r.item, el('span', 'mono', r.value)]), 'spec'));
  if (s.truncated) {
    block.appendChild(el('p', 'check-note', '行数の上限で打ち切りました。'));
  }
  return block;
}

function renderManifest(view) {
  const m = view.manifest;
  const block = el('div', 'sumi-block');
  block.appendChild(el('h4', '', '束の由来（bundle.json）'));
  const rows = [
    ['bundle.json の SHA-256', el('span', 'mono', shortHash(m.bundleSha256))],
    ['ソース', m.source.repo ? `${m.source.repo} ${shortHash(m.source.commit)}` : '（なし。署名されない束）'],
    ['書き出し器', `${m.generator.exporter.id}（${shortHash(m.generator.exporter.sha256)}）`],
    ['チェッカ', `${m.generator.checker.id}（${shortHash(m.generator.checker.sha256)}）`],
    ['参照実装', m.generator.referenceImpl],
  ];
  block.appendChild(table(['項目', '値'], rows, 'manifest'));
  return block;
}

function renderBundle(view) {
  const card = el('section', `section-card sumi-part kara-bundle kara-${view.shown ? 'shown' : 'blocked'}`);
  card.appendChild(el('h3', '', view.manifest ? view.manifest.specName : view.name));
  card.appendChild(el('p', 'check-note mono', view.dir));
  if (!view.bundle.ok) {
    card.appendChild(renderBundleFailure(view));
    card.appendChild(renderProvenance({ provenance: { state: 'blocked', code: null, text: view.provenance.text, notes: [] } }));
    return card;
  }
  const summary = el('div', 'sumi-row');
  const prov = el('span', 'sumi-labeled');
  prov.appendChild(el('span', 'sumi-label', '出所'));
  prov.appendChild(badge(PROVENANCE_CLASS[view.provenance.state] || 'fail', PROVENANCE_LABELS[view.provenance.state] || '遮断'));
  summary.appendChild(prov);
  if (view.shown) {
    const v = el('span', 'sumi-labeled');
    v.appendChild(el('span', 'sumi-label', '判定'));
    v.appendChild(badge(VERDICT_CLASS[view.check.verdict] || 'unverified', view.check.verdictJa || VERDICT_LABELS[view.check.verdict] || '未知'));
    summary.appendChild(v);
    const u = el('span', 'sumi-labeled');
    u.appendChild(badge('unverified', '未検証の範囲あり'));
    summary.appendChild(u);
  }
  card.appendChild(summary);
  card.appendChild(renderProvenance(view));
  if (!view.shown) {
    card.appendChild(el('p', 'check-note', '出所証明の扱いにより、この束の仕様・検査結果は表示しません。'));
    return card;
  }
  card.appendChild(renderCheck(view));
  card.appendChild(renderSpec(view));
  card.appendChild(renderManifest(view));
  return card;
}

function policyMessage(policy) {
  if (!policy) {
    return '';
  }
  if (policy.mode === 'warn' && policy.declared) {
    return `期限つき warn で動作中（期限 ${policy.declared.expiresAt}、理由: ${policy.declared.reason}）。出所不明の束も「出所不明」印つきで表示します。`;
  }
  if (policy.lapsed) {
    return 'warn の設定は期限切れ・不備のため enforce（既定）に戻っています。';
  }
  return policy.note || '';
}

/** `container` に、ワークスペース `workspaceId` の連携束を表示する。 */
export async function loadKarakuriView(container, banner, workspaceId) {
  const requestId = ++activeRequestId;
  if (activeAbort) {
    activeAbort.abort();
  }
  const controller = new AbortController();
  activeAbort = controller;
  const showBanner = (message, isError = false) => {
    banner.textContent = message || '';
    banner.classList.toggle('hidden', !message);
    banner.classList.toggle('error', Boolean(message) && isError);
  };
  clear(container);
  container.appendChild(el('p', 'placeholder', '読込中...'));
  showBanner('');
  try {
    const query = workspaceId ? `?workspace=${encodeURIComponent(workspaceId)}` : '';
    const res = await fetch(`/api/karakuri-bundle${query}`, { signal: controller.signal });
    const data = await res.json();
    if (requestId !== activeRequestId) {
      return;
    }
    clear(container);
    if (!res.ok) {
      showBanner(data?.error?.message || `読み込みに失敗しました（HTTP ${res.status}）`, true);
      return;
    }
    showBanner([data.note, policyMessage(data.policy)].filter(Boolean).join(' '));
    if (!data.found) {
      container.appendChild(el('p', 'placeholder', 'このワークスペースに karakuri/ フォルダがありません。karakuri/<束>/ に連携束（bundle.json・check-result.json・spec.json）を置くと表示します。'));
      return;
    }
    if (data.bundles.length === 0) {
      container.appendChild(el('p', 'placeholder', 'karakuri/ に束のフォルダがありません。'));
    }
    for (const b of data.bundles) {
      container.appendChild(renderBundle(b));
    }
    if (data.truncated) {
      container.appendChild(el('p', 'check-note', '束の数の上限で打ち切りました。'));
    }
    for (const s of data.skipped || []) {
      container.appendChild(el('p', 'check-note', `読まなかったもの: ${s.name}（${s.reason}）`));
    }
  } catch (err) {
    if (err?.name === 'AbortError' || requestId !== activeRequestId) {
      return;
    }
    clear(container);
    showBanner(`読み込みに失敗しました: ${err.message}`, true);
  } finally {
    if (activeAbort === controller) {
      activeAbort = null;
    }
  }
}

/** ワークスペース切り替え時に、保留中の要求を無効化する。 */
export function cancelKarakuriView() {
  activeRequestId += 1;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
}
