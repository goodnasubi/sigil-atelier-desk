// 検品室「部品検査（墨壺）」— Sumitsubo の仕様一覧・検査結果・署名検証結果の表示（読み取り専用）。
// XSS 防止のため innerHTML は使わず、document.createElement と textContent のみで DOM を構築する。
// Atelier は署名を再検証しない。サーバー（/api/sumitsubo）が判定した表示状態をそのまま見せる。

const STATUS_LABELS = { pass: '合格', fail: '不合格', unverified: '未検証' };
const PROVENANCE_LABELS = {
  verified: '検証済み',
  failed: '検証不合格',
  unverified: '未検証',
  not_signed: '出所証明なし',
};
const PROVENANCE_CLASS = { verified: 'pass', failed: 'fail', unverified: 'unverified', not_signed: 'unverified' };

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

function badge(status, label) {
  const s = ['pass', 'fail', 'unverified'].includes(status) ? status : 'unverified';
  return el('span', `sumi-badge sumi-badge-${s}`, label ?? STATUS_LABELS[s]);
}

function labeled(label, status) {
  const wrap = el('span', 'sumi-labeled');
  wrap.appendChild(el('span', 'sumi-label', label));
  wrap.appendChild(badge(status));
  return wrap;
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

function shortHash(h) {
  return typeof h === 'string' && h.length > 16 ? `${h.slice(0, 16)}…` : h ?? '';
}

function renderProvenance(part) {
  const p = part.provenance || { state: 'unverified', reasons: [] };
  const card = el('div', 'sumi-block');
  card.appendChild(el('h4', '', '出所証明（署名検証）'));
  const head = el('div', 'sumi-row');
  head.appendChild(badge(PROVENANCE_CLASS[p.state], PROVENANCE_LABELS[p.state] || '未検証'));
  card.appendChild(head);
  for (const reason of p.reasons || []) {
    card.appendChild(el('p', 'check-note', reason));
  }
  if (p.signature) {
    const s = p.signature;
    const at = s.verifiedAt ? `${s.verifiedAt.lower} 〜 ${s.verifiedAt.upper}` : '（なし）';
    card.appendChild(
      table(
        ['項目', '値'],
        [
          ['署名の検証結果', s.result ?? '（なし）'],
          ['動作', s.action ?? '（なし）'],
          ['鍵 ID', s.keyId ?? '（なし）'],
          ['検証時刻の区間（UTC）', at],
        ],
        'signature',
      ),
    );
  }
  if (Array.isArray(p.checks) && p.checks.length > 0) {
    card.appendChild(el('p', 'sumi-sub', '照合の内訳（attest.py verify）'));
    card.appendChild(table(['照合', '結果', '理由'], p.checks.map((c) => [c.id, badge(c.status), c.reason ?? '']), 'verify'));
  }
  if (part.manifest) {
    const m = part.manifest;
    card.appendChild(el('p', 'sumi-sub', `マニフェスト（SHA-256 ${shortHash(m.sha256)}）の生成物`));
    card.appendChild(
      table(
        ['形式', 'ファイル', 'バイト数', 'SHA-256'],
        m.artifacts.map((a) => [a.format, a.name, a.bytes ?? '', el('span', 'mono', shortHash(a.sha256))]),
        'artifacts',
      ),
    );
    const pk = m.backend.packages || {};
    const main = ['build123d', 'cadquery-ocp-novtk', 'ezdxf'].filter((n) => pk[n]).map((n) => `${n} ${pk[n]}`);
    card.appendChild(
      el('p', 'check-note', `バックエンド: ${m.backend.name ?? '（不明）'}（Python ${m.backend.python ?? '?'}、${main.join('、') || '版の記録なし'}）`),
    );
    if (m.backend.pinMismatch.length > 0) {
      card.appendChild(
        el(
          'p',
          'check-note sumi-warn',
          `固定版と違う依存: ${m.backend.pinMismatch.map((x) => `${x.name}（固定 ${x.pinned}、導入 ${x.installed ?? 'なし'}）`).join('、')}`,
        ),
      );
    }
    if (m.tool) {
      card.appendChild(el('p', 'check-note mono', `墨壺: ${m.tool.repo ?? ''} ${m.tool.commit ?? '（コミット不明）'}`));
    }
    if (m.identityNote) {
      card.appendChild(el('p', 'check-note', m.identityNote));
    }
  }
  return card;
}

function renderSpec(part) {
  const block = el('div', 'sumi-block');
  block.appendChild(el('h4', '', '仕様一覧（宣言）'));
  if (!part.specRows || part.specRows.length === 0) {
    block.appendChild(el('p', 'placeholder', '宣言仕様がありません。'));
    return block;
  }
  block.appendChild(table(['節', '項目', '宣言値'], part.specRows.map((r) => [r.section, r.item, el('span', 'mono', r.value)]), 'spec'));
  if (part.specTruncated) {
    block.appendChild(el('p', 'check-note', '行数の上限で打ち切りました。'));
  }
  return block;
}

function renderChecks(part) {
  const block = el('div', 'sumi-block');
  block.appendChild(el('h4', '', `検査結果（${part.checks.length} 項目）`));
  for (const c of part.checks) {
    const row = el('div', `check-row sumi-check-${c.status}`);
    const head = el('div', 'check-head');
    head.appendChild(badge(c.status));
    head.appendChild(el('span', 'check-kind', c.id));
    if (c.scope) {
      head.appendChild(el('span', 'check-note', c.scope));
    }
    row.appendChild(head);
    if (c.reason) {
      row.appendChild(el('p', 'check-note', c.reason));
    }
    if (c.measured !== null || c.declared !== null) {
      const details = el('details', 'sumi-details');
      details.appendChild(el('summary', '', '測定値と宣言値'));
      details.appendChild(el('p', 'mono check-diag', `測定: ${JSON.stringify(c.measured)}`));
      details.appendChild(el('p', 'mono check-diag', `宣言: ${JSON.stringify(c.declared)}`));
      row.appendChild(details);
    }
    block.appendChild(row);
  }
  return block;
}

function renderPart(part) {
  const card = el('section', 'section-card sumi-part');
  const title = part.name ? `${part.name}${part.version ? `（${part.version}）` : ''}` : part.dir;
  card.appendChild(el('h3', '', title));
  card.appendChild(el('p', 'check-note mono', part.dir));
  for (const e of part.errors || []) {
    card.appendChild(el('p', 'check-note sumi-error', e));
  }
  if (!part.checks) {
    card.appendChild(renderProvenance(part));
    return card;
  }
  const summary = el('div', 'sumi-row');
  summary.appendChild(labeled('総合（overall）', part.overall));
  summary.appendChild(labeled('適合（conformance）', part.conformance));
  summary.appendChild(labeled('段1', part.stages.stage1));
  summary.appendChild(labeled('段2', part.stages.stage2));
  summary.appendChild(labeled('段3', part.stages.stage3));
  const prov = el('span', 'sumi-labeled');
  prov.appendChild(el('span', 'sumi-label', '署名検証'));
  const p = part.provenance || { state: 'unverified' };
  prov.appendChild(badge(PROVENANCE_CLASS[p.state], PROVENANCE_LABELS[p.state] || '未検証'));
  summary.appendChild(prov);
  card.appendChild(summary);
  if (part.conformanceReason) {
    card.appendChild(el('p', 'check-note', part.conformanceReason));
  }
  card.appendChild(renderProvenance(part));
  card.appendChild(renderSpec(part));
  card.appendChild(renderChecks(part));
  return card;
}

/** `container` に、ワークスペース `workspaceId` の Sumitsubo 部品一覧を表示する。 */
export async function loadSumitsuboView(container, banner, workspaceId) {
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
    const res = await fetch(`/api/sumitsubo${query}`, { signal: controller.signal });
    const data = await res.json();
    if (requestId !== activeRequestId) {
      return;
    }
    clear(container);
    if (!res.ok) {
      showBanner(data?.error?.message || `読み込みに失敗しました（HTTP ${res.status}）`, true);
      return;
    }
    showBanner(data.note || '');
    if (!data.found) {
      container.appendChild(
        el('p', 'placeholder', 'このワークスペースに sumitsubo/ フォルダがありません。sumitsubo/<部品>/ に result.json・manifest.json・verify.json を置くと表示します。'),
      );
      return;
    }
    if (data.parts.length === 0) {
      container.appendChild(el('p', 'placeholder', 'sumitsubo/ に部品フォルダがありません。'));
    }
    for (const part of data.parts) {
      container.appendChild(renderPart(part));
    }
    if (data.truncated) {
      container.appendChild(el('p', 'check-note', '部品数の上限で打ち切りました。'));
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
export function cancelSumitsuboView() {
  activeRequestId += 1;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
}
