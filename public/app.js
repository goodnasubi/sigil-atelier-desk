import { openDesignRoom } from './design.js';
import { cancelKarakuriView, loadKarakuriView } from './karakuri.js';
import { cancelSumitsuboView, loadSumitsuboView } from './sumitsubo.js';

// 段1・段2 先行原型（暫定構成）— 読み取り専用の仕様表示・仕様差分 UI
// XSS 防止のため innerHTML は一切使用せず、document.createElement と textContent のみで DOM を構築する。

const workspaceSelect = document.getElementById('workspace-select');
const reloadBtn = document.getElementById('reload-btn');
const filterInput = document.getElementById('filter-input');
const treeSummary = document.getElementById('tree-summary');
const treeContainer = document.getElementById('tree-container');
const statusBanner = document.getElementById('status-banner');
const detailContainer = document.getElementById('detail-container');

let currentTree = null;
let selectedPath = null;
let activeTreeRequestId = 0;
let activeTreeAbortController = null;

function clearElement(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) {
    el.className = className;
  }
  if (text !== undefined && text !== null) {
    el.textContent = String(text);
  }
  return el;
}

function showBanner(message, isError = false) {
  if (!message) {
    statusBanner.classList.add('hidden');
    statusBanner.classList.remove('error');
    statusBanner.textContent = '';
    return;
  }
  statusBanner.textContent = message;
  statusBanner.classList.remove('hidden');
  statusBanner.classList.toggle('error', isError);
}

function formatListValue(value) {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return 'なし';
    }
    return value
      .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
      .join(', ');
  }
  if (value === undefined || value === null || value === '') {
    return 'なし';
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function buildDirectoryTree(modules) {
  const root = { dirs: new Map(), files: [] };
  for (const mod of modules) {
    const parts = mod.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const dirName = parts[i];
      if (!node.dirs.has(dirName)) {
        node.dirs.set(dirName, { dirs: new Map(), files: [] });
      }
      node = node.dirs.get(dirName);
    }
    node.files.push({ name: parts[parts.length - 1], mod });
  }
  return root;
}

function matchesFilter(mod, query) {
  if (!query) {
    return true;
  }
  const q = query.toLowerCase();
  if (mod.path.toLowerCase().includes(q)) {
    return true;
  }
  const spec = mod.spec;
  if (!spec || typeof spec !== 'object') {
    return false;
  }
  if (spec.module && typeof spec.module.name === 'string' && spec.module.name.toLowerCase().includes(q)) {
    return true;
  }
  if (Array.isArray(spec.items)) {
    for (const item of spec.items) {
      if (item && typeof item.name === 'string' && item.name.toLowerCase().includes(q)) {
        return true;
      }
    }
  }
  return false;
}

function renderTreeNode(node, parentEl) {
  const dirNames = Array.from(node.dirs.keys()).sort((a, b) => a.localeCompare(b));
  for (const dirName of dirNames) {
    const dirWrap = createEl('div', 'tree-dir');
    dirWrap.appendChild(createEl('div', 'tree-dir-label', `${dirName}/`));
    const childrenWrap = createEl('div', 'tree-children');
    renderTreeNode(node.dirs.get(dirName), childrenWrap);
    dirWrap.appendChild(childrenWrap);
    parentEl.appendChild(dirWrap);
  }

  for (const { name, mod } of node.files) {
    const btn = createEl('button', 'tree-file-btn');
    btn.type = 'button';
    btn.setAttribute('role', 'treeitem');
    if (mod.path === selectedPath) {
      btn.classList.add('selected');
    }
    if (!mod.ok) {
      btn.classList.add('error');
    }
    btn.appendChild(createEl('span', 'mono', name));
    if (!mod.ok) {
      btn.appendChild(createEl('span', 'kind-badge warn', 'ERR'));
    }
    btn.addEventListener('click', () => {
      selectedPath = mod.path;
      renderTree();
      renderDetail(mod);
    });
    parentEl.appendChild(btn);
  }
}

function renderTree() {
  clearElement(treeContainer);
  if (!currentTree) {
    treeSummary.textContent = 'データ未取得';
    return;
  }

  const query = filterInput.value.trim();
  const filtered = currentTree.modules.filter((m) => matchesFilter(m, query));
  treeSummary.textContent = `${filtered.length} / ${currentTree.totalFiles} モジュール`;

  if (filtered.length === 0) {
    treeContainer.appendChild(createEl('p', 'placeholder', '一致するモジュールがありません。'));
    return;
  }

  const dirTree = buildDirectoryTree(filtered);
  renderTreeNode(dirTree, treeContainer);
}

function appendMetaRow(grid, key, value) {
  grid.appendChild(createEl('div', 'meta-key', key));
  grid.appendChild(createEl('div', 'mono', formatListValue(value)));
}

function appendLabeledList(container, label, items) {
  if (!Array.isArray(items) || items.length === 0) {
    return;
  }
  container.appendChild(createEl('div', 'meta-key', label));
  const ul = createEl('ul', 'kv-list');
  for (const entry of items) {
    const text = typeof entry === 'string' ? entry : JSON.stringify(entry);
    ul.appendChild(createEl('li', 'mono', text));
  }
  container.appendChild(ul);
}

function renderItemCard(item) {
  const card = createEl('div', 'item-card');
  const header = createEl('div', 'item-header');

  const kind = item.kind || 'item';
  header.appendChild(createEl('span', 'kind-badge', kind));

  const sig = item.signature || item.name || '(無名)';
  header.appendChild(createEl('span', 'item-sig', sig));

  if (item.unchecked) {
    header.appendChild(createEl('span', 'kind-badge warn', 'unchecked'));
  }
  card.appendChild(header);

  if (item.text) {
    card.appendChild(createEl('div', 'spec-text', item.text));
  }

  if (item.intent) {
    const intentRow = createEl('div', 'meta-grid spec-only');
    appendMetaRow(intentRow, 'intent', item.intent);
    card.appendChild(intentRow);
  }

  appendLabeledList(card, 'properties', item.properties);
  appendLabeledList(card, 'requires', item.requires);
  appendLabeledList(card, 'ensures', item.ensures);
  appendLabeledList(card, 'effects', item.effects);
  appendLabeledList(card, 'uninferred_effects', item.uninferred_effects);
  appendLabeledList(card, 'touched_globals', item.touched_globals);
  appendLabeledList(card, 'raw_ops', item.raw_ops);

  return card;
}

// --- 段3: 検証結果（ADR 0043 決定 1・3 の 6 状態） ---
const CHECK_KIND_LABELS = {
  TypeCheck: '型検査',
  EffectCheck: '効果検査',
  ContractVerification: '契約の検証',
};
const STATE_LABELS = {
  Verified: '証明済み',
  TypeChecked: '型検査成功',
  Failed: '失敗',
  CounterExample: '反例あり',
  Unverified: '未検証',
  Stale: '陳腐化',
};
let activeCheckRequestId = 0;

function displayState(kind, status) {
  if (status === 'Passed') {
    return kind === 'ContractVerification' ? 'Verified' : 'TypeChecked';
  }
  if (status === 'Failed' || status === 'CounterExample' || status === 'Stale') {
    return status;
  }
  return 'Unverified';
}

function formatCounterExample(value) {
  if (value && typeof value === 'object') {
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join(', ')} }`;
  }
  return String(value);
}

function renderCheckResult(result) {
  const state = displayState(result.kind, result.status);
  const row = createEl('div', `check-row check-${state}`);
  const head = createEl('div', 'check-head');
  head.appendChild(createEl('span', `check-badge check-badge-${state}`, STATE_LABELS[state]));
  const kindLabel = CHECK_KIND_LABELS[result.kind] || result.kind;
  head.appendChild(createEl('span', 'check-kind', result.item ? `${kindLabel}（${result.item}）` : kindLabel));
  if (result.status === 'Stale' && result.previous_status) {
    head.appendChild(createEl('span', 'check-note', `前回の結果: ${result.previous_status}`));
  }
  row.appendChild(head);
  if (result.status === 'Passed' && result.kind !== 'ContractVerification') {
    // この種類の検査だけについて述べる（もう一方の結果とは独立。契約の証明でもない）
    const what = result.kind === 'EffectCheck' ? '効果' : '型';
    row.appendChild(createEl('p', 'check-note', `${what}の検査に合格しました。契約が証明されたことは意味しません。`));
  }
  if (result.reason) {
    row.appendChild(createEl('p', 'check-note', result.reason));
  }
  if (result.contract) {
    row.appendChild(createEl('p', 'mono check-note', `契約: ${result.contract}`));
  }
  if (result.status === 'CounterExample') {
    row.appendChild(createEl('p', 'mono check-counter', `反例: ${formatCounterExample(result.counter_example)}`));
  }
  for (const d of result.diagnostics || []) {
    const where = d.line ? `${d.file || ''}:${d.line}:${d.col ?? ''} ` : '';
    row.appendChild(createEl('p', 'mono check-diag', `${where}[${d.kind || ''}] ${d.message || ''}`));
  }
  return row;
}

function renderCheckCard(modulePath) {
  // カードを作った時点のワークスペースに結び付ける（切り替え中の旧カードが新しいワークスペースを検査しないように）
  const ws = workspaceSelect.value;
  const card = createEl('section', 'section-card');
  card.appendChild(createEl('h3', '', '検証結果'));
  const actions = createEl('div', 'check-actions');
  const runBtn = createEl('button', '', '検査を実行');
  runBtn.type = 'button';
  actions.appendChild(runBtn);
  const meta = createEl('span', 'check-note', '');
  actions.appendChild(meta);
  card.appendChild(actions);
  const body = createEl('div', 'check-body');
  card.appendChild(body);

  async function load(run) {
    const requestId = ++activeCheckRequestId;
    const endpoint = run ? '/api/check-run' : '/api/check-result';
    runBtn.disabled = true;
    try {
      const res = await fetch(
        `${endpoint}?workspace=${encodeURIComponent(ws)}&path=${encodeURIComponent(modulePath)}`,
      );
      const data = await res.json();
      if (requestId !== activeCheckRequestId) {
        return;
      }
      if (!res.ok) {
        throw new Error(data?.error?.message || `HTTP ${res.status}`);
      }
      clearElement(body);
      for (const r of data.results) {
        body.appendChild(renderCheckResult(r));
      }
      meta.textContent = !data.ran
        ? '未実行'
        : `${data.stale ? '陳腐化（ソースが変更されました。再実行してください）' : '最新'} / ${data.timestamp}`;
    } catch (err) {
      if (requestId === activeCheckRequestId) {
        clearElement(body);
        body.appendChild(createEl('p', 'status-banner error', `検査結果の取得に失敗しました: ${err.message}`));
      }
    } finally {
      runBtn.disabled = false;
    }
  }
  runBtn.addEventListener('click', () => load(true));
  load(false);
  return card;
}

function renderDetail(mod) {
  clearElement(detailContainer);

  if (!mod) {
    detailContainer.appendChild(createEl('p', 'placeholder', '左のツリーからモジュールを選択してください。'));
    return;
  }

  const headCard = createEl('section', 'section-card');
  headCard.appendChild(createEl('h2', 'mono', mod.path));

  if (!mod.ok) {
    headCard.appendChild(createEl('p', 'status-banner error', `仕様の取得に失敗しました: ${mod.error || '不明なエラー'}`));
    detailContainer.appendChild(headCard);
    // 仕様を取れないモジュールこそ検査結果（診断）が要る
    detailContainer.appendChild(renderCheckCard(mod.path));
    return;
  }

  const spec = mod.spec || {};
  const moduleInfo = spec.module || {};

  const metaGrid = createEl('div', 'meta-grid spec-only');
  appendMetaRow(metaGrid, 'format', spec.format);
  appendMetaRow(metaGrid, 'targets', moduleInfo.targets);
  appendMetaRow(metaGrid, 'uses', moduleInfo.uses);
  appendMetaRow(metaGrid, 'trust_base', moduleInfo.trust_base);
  appendMetaRow(metaGrid, 'unchecked_fns', moduleInfo.unchecked_fns);
  appendMetaRow(metaGrid, 'globals', moduleInfo.globals);
  headCard.appendChild(metaGrid);

  if (moduleInfo.text) {
    headCard.appendChild(createEl('div', 'spec-text spec-only', moduleInfo.text));
  }
  detailContainer.appendChild(headCard);
  detailContainer.appendChild(renderCheckCard(mod.path));

  const items = Array.isArray(spec.items) ? spec.items : [];
  const typeItems = items.filter((it) => ['type', 'struct', 'enum'].includes(it?.kind));
  const fnItems = items.filter((it) => !['type', 'struct', 'enum'].includes(it?.kind));

  const typeSection = createEl('section', 'section-card spec-only');
  typeSection.appendChild(createEl('h3', '', `型定義 (${typeItems.length})`));
  if (typeItems.length === 0) {
    typeSection.appendChild(createEl('p', 'placeholder', '型定義はありません。'));
  } else {
    for (const item of typeItems) {
      typeSection.appendChild(renderItemCard(item));
    }
  }
  detailContainer.appendChild(typeSection);

  const fnSection = createEl('section', 'section-card spec-only');
  fnSection.appendChild(createEl('h3', '', `関数・メソッド・トレイト (${fnItems.length})`));
  if (fnItems.length === 0) {
    fnSection.appendChild(createEl('p', 'placeholder', '関数・メソッド・トレイトはありません。'));
  } else {
    for (const item of fnItems) {
      fnSection.appendChild(renderItemCard(item));
    }
  }
  detailContainer.appendChild(fnSection);
}

async function fetchSpecTree(workspaceId) {
  const requestId = ++activeTreeRequestId;
  if (activeTreeAbortController) {
    activeTreeAbortController.abort();
  }
  const controller = new AbortController();
  activeTreeAbortController = controller;

  showBanner('');
  treeSummary.textContent = '解析中...';
  try {
    const query = workspaceId ? `?workspace=${encodeURIComponent(workspaceId)}` : '';
    const res = await fetch(`/api/spec-tree${query}`, { signal: controller.signal });
    const data = await res.json();
    if (requestId !== activeTreeRequestId) {
      return;
    }
    if (!res.ok) {
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
    }
    currentTree = data;
    if (data.truncated) {
      showBanner(`走査上限により一部ファイルのみ表示しています: ${data.truncateReason || ''}`, false);
    }
    const existing = data.modules.find((m) => m.path === selectedPath);
    if (existing) {
      renderDetail(existing);
    } else if (data.modules.length > 0) {
      selectedPath = data.modules[0].path;
      renderDetail(data.modules[0]);
    } else {
      selectedPath = null;
      renderDetail(null);
    }
    renderTree();
  } catch (err) {
    if (requestId !== activeTreeRequestId || err?.name === 'AbortError') {
      return;
    }
    currentTree = null;
    renderTree();
    renderDetail(null);
    showBanner(`仕様ツリーの取得に失敗しました: ${err.message}`, true);
  } finally {
    if (activeTreeAbortController === controller) {
      activeTreeAbortController = null;
    }
  }
}

async function init() {
  try {
    const res = await fetch('/api/health');
    const health = await res.json();
    if (!res.ok) {
      throw new Error(health?.error?.message || `HTTP ${res.status}`);
    }
    clearElement(workspaceSelect);
    for (const ws of health.workspaces || []) {
      const opt = createEl('option', '', `${ws.name} (${ws.id})`);
      opt.value = ws.id;
      workspaceSelect.appendChild(opt);
    }
    if (!diffLayout.classList.contains('hidden')) {
      loadSnapshots();
    }
    await fetchSpecTree(workspaceSelect.value);
  } catch (err) {
    const message = `初期化に失敗しました: ${err.message}`;
    showBanner(message, true);
    showDiffBanner(message, true);
  }
}

workspaceSelect.addEventListener('change', () => {
  selectedPath = null;
  // 旧ワークスペースの詳細（検査ボタンを含む）と保留中の検査応答を、新しいツリーの読込前に捨てる
  activeCheckRequestId += 1;
  renderDetail(null);
  fetchSpecTree(workspaceSelect.value);
});

reloadBtn.addEventListener('click', () => {
  fetchSpecTree(workspaceSelect.value);
  // 部品検査（墨壺）を表示中なら、検査結果・検証結果も読み直す
  if (!sumitsuboLayout.classList.contains('hidden')) {
    loadSumitsuboView(sumitsuboContainer, sumitsuboBanner, workspaceSelect.value);
  }
  if (!karakuriLayout.classList.contains('hidden')) {
    loadKarakuriView(karakuriContainer, karakuriBanner, workspaceSelect.value);
  }
});

filterInput.addEventListener('input', () => {
  renderTree();
});

// ---- 段2: 仕様差分 ----

const tabSpec = document.getElementById('tab-spec');
const tabDiff = document.getElementById('tab-diff');
const tabCheck = document.getElementById('tab-check');
const tabSumitsubo = document.getElementById('tab-sumitsubo');
const sumitsuboLayout = document.getElementById('sumitsubo-layout');
const sumitsuboContainer = document.getElementById('sumitsubo-container');
const sumitsuboBanner = document.getElementById('sumitsubo-banner');
const tabKarakuri = document.getElementById('tab-karakuri');
const karakuriLayout = document.getElementById('karakuri-layout');
const karakuriContainer = document.getElementById('karakuri-container');
const karakuriBanner = document.getElementById('karakuri-banner');
const specLayout = document.querySelector('.workspace-layout');
const diffLayout = document.getElementById('diff-layout');
const snapshotA = document.getElementById('snapshot-a');
const snapshotB = document.getElementById('snapshot-b');
const diffBtn = document.getElementById('diff-btn');
const diffBanner = document.getElementById('diff-banner');
const diffSummary = document.getElementById('diff-summary');
const diffContainer = document.getElementById('diff-container');

let activeDiffRequestId = 0;
let activeSnapshotsRequestId = 0;
let activeDiffAbortController = null;

const CATEGORY_LABELS = {
  type: '型定義',
  signature: 'シグネチャ',
  effects: '効果',
  contract: '契約',
  documentation: '説明',
  other: 'その他',
};

function showDiffBanner(message, isError = false) {
  if (!message) {
    diffBanner.classList.add('hidden');
    diffBanner.classList.remove('error');
    diffBanner.textContent = '';
    return;
  }
  diffBanner.textContent = message;
  diffBanner.classList.remove('hidden');
  diffBanner.classList.toggle('error', isError);
}

function setMode(mode) {
  const isDiff = mode === 'diff';
  const isSumitsubo = mode === 'sumitsubo';
  const isKarakuri = mode === 'karakuri';
  document.getElementById('module-detail').setAttribute('aria-label', mode === 'check' ? '検証結果' : '仕様詳細');
  for (const [tabMode, tab] of [['spec', tabSpec], ['diff', tabDiff], ['check', tabCheck], ['sumitsubo', tabSumitsubo], ['karakuri', tabKarakuri]]) {
    const active = mode === tabMode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-pressed', String(active));
  }
  specLayout.classList.toggle('check-mode', mode === 'check');
  specLayout.classList.toggle('hidden', isDiff || isSumitsubo || isKarakuri);
  diffLayout.classList.toggle('hidden', !isDiff);
  sumitsuboLayout.classList.toggle('hidden', !isSumitsubo);
  karakuriLayout.classList.toggle('hidden', !isKarakuri);
  if (isDiff && workspaceSelect.value) {
    loadSnapshots();
  }
  if (isSumitsubo) {
    loadSumitsuboView(sumitsuboContainer, sumitsuboBanner, workspaceSelect.value);
  }
  if (isKarakuri) {
    loadKarakuriView(karakuriContainer, karakuriBanner, workspaceSelect.value);
  }
}

function formatValue(value) {
  if (value === null || value === undefined) {
    return '（なし）';
  }
  if (typeof value === 'string') {
    return value;
  }
  return JSON.stringify(value);
}

function itemLabel(item) {
  const trait = item.trait ? `${item.trait} for ` : '';
  return `${item.kind} ${trait}${item.name}`;
}

function appendChip(parent, className, text) {
  parent.appendChild(createEl('span', `diff-chip ${className}`, text));
}

function renderDiffSummary(diff) {
  clearElement(diffSummary);
  const s = diff.summary;
  appendChip(diffSummary, 'added', `追加モジュール ${s.added_modules}`);
  appendChip(diffSummary, 'removed', `削除モジュール ${s.removed_modules}`);
  appendChip(diffSummary, 'modified', `変更モジュール ${s.modified_modules}`);
  appendChip(diffSummary, 'added', `追加項目 ${s.added_items}`);
  appendChip(diffSummary, 'removed', `削除項目 ${s.removed_items}`);
  appendChip(diffSummary, 'modified', `変更項目 ${s.modified_items}`);
  appendChip(diffSummary, '', `変更なし ${s.unchanged_modules}`);
  if (s.unanalyzed_modules > 0) {
    appendChip(diffSummary, 'removed', `比較不能 ${s.unanalyzed_modules}`);
  }
}

function renderModuleSummaryEntry(entry, kind) {
  const wrap = createEl('div', `diff-entry ${kind}`);
  wrap.appendChild(createEl('div', 'mono', `${kind === 'added' ? '＋' : '－'} ${entry.path}`));
  if (!entry.ok) {
    wrap.appendChild(createEl('div', 'spec-text', `仕様の取得に失敗: ${entry.error}`));
    return wrap;
  }
  const ul = createEl('ul', 'kv-list');
  for (const item of entry.items) {
    ul.appendChild(createEl('li', 'mono', itemLabel(item)));
  }
  wrap.appendChild(ul);
  return wrap;
}

function renderChange(change) {
  const row = createEl('div', 'diff-change');
  row.appendChild(
    createEl('div', 'meta-key', `${CATEGORY_LABELS[change.category] || change.category}: ${change.field}`),
  );
  const values = createEl('div');
  values.appendChild(createEl('div', 'diff-before mono', `－ ${formatValue(change.before)}`));
  values.appendChild(createEl('div', 'diff-after mono', `＋ ${formatValue(change.after)}`));
  row.appendChild(values);
  return row;
}

function renderModifiedModule(mod) {
  const wrap = createEl('div', 'diff-entry modified');
  wrap.appendChild(createEl('div', 'mono', `～ ${mod.path}`));

  if (mod.format) {
    wrap.appendChild(
      renderChange({ field: 'format', category: 'other', before: mod.format.before, after: mod.format.after }),
    );
  }
  for (const change of mod.module_changes) {
    wrap.appendChild(renderChange({ ...change, field: `module.${change.field}` }));
  }
  for (const item of mod.added_items) {
    wrap.appendChild(createEl('div', 'diff-entry added mono', `＋ ${itemLabel(item)}`));
  }
  for (const item of mod.removed_items) {
    wrap.appendChild(createEl('div', 'diff-entry removed mono', `－ ${itemLabel(item)}`));
  }
  for (const item of mod.modified_items) {
    const itemWrap = createEl('div', 'diff-entry modified');
    const cats = item.categories.map((c) => CATEGORY_LABELS[c] || c).join('・');
    itemWrap.appendChild(createEl('div', 'mono', `～ ${itemLabel(item)}（${cats}）`));
    for (const change of item.changes) {
      itemWrap.appendChild(renderChange(change));
    }
    wrap.appendChild(itemWrap);
  }
  return wrap;
}

function renderDiffSection(title, entries, renderEntry) {
  if (entries.length === 0) {
    return null;
  }
  const section = createEl('section', 'diff-section');
  section.appendChild(createEl('h3', '', `${title} (${entries.length})`));
  for (const entry of entries) {
    section.appendChild(renderEntry(entry));
  }
  return section;
}

function renderDiff(diff) {
  clearElement(diffContainer);
  renderDiffSummary(diff);

  const sections = [
    renderDiffSection('追加されたモジュール', diff.added_modules, (e) => renderModuleSummaryEntry(e, 'added')),
    renderDiffSection('削除されたモジュール', diff.removed_modules, (e) => renderModuleSummaryEntry(e, 'removed')),
    renderDiffSection('変更されたモジュール', diff.modified_modules, renderModifiedModule),
    renderDiffSection('比較できなかったモジュール', diff.unanalyzed_modules, (e) => {
      const wrap = createEl('div', 'diff-entry removed');
      wrap.appendChild(createEl('div', 'mono', e.path));
      wrap.appendChild(createEl('div', 'spec-text', `A: ${e.a.ok ? 'OK' : e.a.error}`));
      wrap.appendChild(createEl('div', 'spec-text', `B: ${e.b.ok ? 'OK' : e.b.error}`));
      return wrap;
    }),
  ].filter(Boolean);

  if (sections.length === 0) {
    diffContainer.appendChild(createEl('p', 'placeholder', '2 つのスナップショットの仕様に差分はありません。'));
    return;
  }
  for (const section of sections) {
    diffContainer.appendChild(section);
  }
}

async function loadSnapshots() {
  const requestId = ++activeSnapshotsRequestId;
  try {
    const query = workspaceSelect.value ? `?workspace=${encodeURIComponent(workspaceSelect.value)}` : '';
    const res = await fetch(`/api/snapshots${query}`);
    const data = await res.json();
    if (requestId !== activeSnapshotsRequestId) {
      return;
    }
    if (!res.ok) {
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
    }
    for (const select of [snapshotA, snapshotB]) {
      const previous = select.value;
      clearElement(select);
      for (const dir of data.snapshots) {
        const opt = createEl('option', '', dir);
        opt.value = dir;
        select.appendChild(opt);
      }
      if (previous && data.snapshots.includes(previous)) {
        select.value = previous;
      }
    }
    if (data.snapshots.length > 1 && snapshotA.value === snapshotB.value) {
      snapshotB.value = data.snapshots[1];
    }
    showDiffBanner(data.truncated ? 'ディレクトリ候補が上限に達したため、一部のみ表示しています。' : '');
  } catch (err) {
    if (requestId !== activeSnapshotsRequestId) {
      return;
    }
    showDiffBanner(`スナップショット候補の取得に失敗しました: ${err.message}`, true);
  }
}

async function runDiff() {
  const requestId = ++activeDiffRequestId;
  if (activeDiffAbortController) {
    activeDiffAbortController.abort();
  }
  const controller = new AbortController();
  activeDiffAbortController = controller;

  showDiffBanner('');
  diffSummary.textContent = '比較中...';
  try {
    const params = new URLSearchParams({ a: snapshotA.value, b: snapshotB.value });
    if (workspaceSelect.value) {
      params.set('workspace', workspaceSelect.value);
    }
    const res = await fetch(`/api/spec-diff?${params.toString()}`, { signal: controller.signal });
    const data = await res.json();
    if (requestId !== activeDiffRequestId) {
      return;
    }
    if (!res.ok) {
      throw new Error(data?.error?.message || `HTTP ${res.status}`);
    }
    renderDiff(data);
    const truncated = [data.snapshot_a, data.snapshot_b].filter((x) => x.truncated);
    if (truncated.length > 0) {
      showDiffBanner(`走査上限により一部ファイルのみ比較しています: ${truncated.map((x) => `${x.path}（${x.truncate_reason}）`).join(' / ')}`);
    }
  } catch (err) {
    if (requestId !== activeDiffRequestId || err?.name === 'AbortError') {
      return;
    }
    clearElement(diffSummary);
    clearElement(diffContainer);
    showDiffBanner(`仕様差分の取得に失敗しました: ${err.message}`, true);
  } finally {
    if (activeDiffAbortController === controller) {
      activeDiffAbortController = null;
    }
  }
}

tabSpec.addEventListener('click', () => setMode('spec'));
tabDiff.addEventListener('click', () => setMode('diff'));
tabCheck.addEventListener('click', () => setMode('check'));
tabSumitsubo.addEventListener('click', () => setMode('sumitsubo'));
tabKarakuri.addEventListener('click', () => setMode('karakuri'));
diffBtn.addEventListener('click', runDiff);
workspaceSelect.addEventListener('change', () => {
  // 差分タブが隠れていても、前のワークスペースの比較結果と保留中の要求を必ず無効化する
  activeDiffRequestId += 1;
  // 保留中のスナップショット一覧の応答も無効化する（古いワークスペースの候補で上書きされないように）
  activeSnapshotsRequestId += 1;
  if (activeDiffAbortController) {
    activeDiffAbortController.abort();
    activeDiffAbortController = null;
  }
  clearElement(diffSummary);
  clearElement(diffContainer);
  showDiffBanner('');
  if (!diffLayout.classList.contains('hidden')) {
    loadSnapshots();
  }
  // 部品検査（墨壺）も、前のワークスペースの表示と保留中の要求を無効化してから読み直す
  cancelSumitsuboView();
  if (!sumitsuboLayout.classList.contains('hidden')) {
    loadSumitsuboView(sumitsuboContainer, sumitsuboBanner, workspaceSelect.value);
  }
  // 連携束（Karakuri）も同じく無効化してから読み直す
  cancelKarakuriView();
  if (!karakuriLayout.classList.contains('hidden')) {
    loadKarakuriView(karakuriContainer, karakuriBanner, workspaceSelect.value);
  }
});

// ---- 工房段 (i): 家と読み取り用の見本データ ----

const masterQueue = document.getElementById('master-queue');
const queueSample = document.getElementById('queue-sample');
const pendingReviews = [
  {
    status: '承認待ち',
    title: '検証結果に対象の仕様を添える',
    summary: '同じ関数に複数の契約があるとき、どの契約の結果か識別できるようにする。',
  },
  {
    status: '判断待ち',
    title: '比較できなかった仕様の扱い',
    summary: '片方の仕様が読み取れない場合、変更件数に含めず、理由を一覧に表示する。',
  },
];

function renderMasterQueue() {
  clearElement(masterQueue);
  const entries = queueSample.value === 'empty' ? [] : pendingReviews;
  if (entries.length === 0) {
    masterQueue.appendChild(createEl('p', 'queue-empty', '親方の番は空です。工房は順調に回っています。'));
    return;
  }
  const list = createEl('ul', 'queue-list');
  for (const entry of entries) {
    const row = createEl('li');
    row.append(
      createEl('span', 'work-status', entry.status),
      createEl('h3', '', entry.title),
      createEl('p', '', entry.summary),
    );
    list.appendChild(row);
  }
  masterQueue.appendChild(list);
}

const families = new Map([
  ['claude', '#a54a29'],
  ['codex', '#18716b'],
  ['agy', '#6548a3'],
]);
const workStates = {
  working: '作業中',
  blocked: '詰まり',
  waiting: '待ち',
};
const apprentices = [
  { name: 'ミナ', family: 'claude', portrait: 'cap', state: 'working', job: '仕様差分に変更理由を添える' },
  { name: 'レン', family: 'claude', portrait: 'hood', state: 'working', job: '契約の表示例を整理する' },
  { name: 'ノア', family: 'codex', portrait: 'glasses', state: 'blocked', job: '比較不能の表示方針を確かめる' },
  { name: 'ハル', family: 'agy', portrait: 'braids', state: 'waiting', job: 'モジュール検索の仕様を確認する' },
];

// 席の系統色 (a) と、個体ごとに作り置いた輪郭・顔・持ち物を重ねる。
const portraits = {
  cap: [
    '...aaaa.....', '..aaaaaa....', '..aaaaaaa...', '...ssf.ss...',
    '...ssssss...', '....ssss..d.', '..daaaad.dd.', '..daaaaddd..',
    '...aaaa.....', '...d..d.....',
  ],
  hood: [
    '....aa......', '...aaaa.....', '..aaaaaa....', '..assssa....',
    '..asffsa....', '..assssa....', '.aaaddaaa...', '.daaaaaad...',
    '...aaaa.....', '...ddddd....',
  ],
  glasses: [
    '..fff.f.....', '..ffffff....', '..fssssf..s.', '..sddsdds.s.',
    '..ssssss..d.', '...ssss...d.', '..daaaadddd.', '..daaaa.....',
    '...aaaa.....', '...d..d.....',
  ],
  braids: [
    '........fff.', '...ffff..f..', '..fffffffff.', '..fssssf....',
    '..fsffsff...', '.ffssssff...', '.f.aaaa.f...', '...daaad....',
    '...aaaa.....', '...dddd.....',
  ],
};

function renderPortrait(apprentice, color) {
  const pixels = portraits[apprentice.portrait];
  const canvas = createEl('canvas', 'pixel-portrait');
  canvas.width = pixels[0].length;
  canvas.height = pixels.length;
  canvas.setAttribute('aria-hidden', 'true');
  const pen = canvas.getContext('2d');
  const palette = { a: color, s: '#f5c89d', f: '#543829', d: '#292739' };
  pixels.forEach((row, y) => {
    [...row].forEach((pixel, x) => {
      if (pixel !== '.') {
        pen.fillStyle = palette[pixel];
        pen.fillRect(x, y, 1, 1);
      }
    });
  });
  return canvas;
}

function renderWorkshop() {
  const seats = document.getElementById('apprentices');
  const jobs = document.getElementById('jobs');
  for (const apprentice of apprentices) {
    const { name, family, state, job } = apprentice;
    const color = families.get(family) ?? '#53606b';
    const seat = createEl('li', `apprentice ${state}`);
    seat.style.setProperty('--family-color', color);
    const identity = createEl('div');
    identity.append(createEl('strong', '', name), createEl('span', 'family', family));
    seat.append(renderPortrait(apprentice, color), identity, createEl('span', `work-status ${state}`, workStates[state]));
    seats.appendChild(seat);

    const entry = createEl('li');
    entry.append(
      createEl('span', `work-status ${state}`, workStates[state]),
      createEl('strong', '', job),
      createEl('span', 'job-apprentice', name),
    );
    jobs.appendChild(entry);
  }
}

const floors = new Map([
  ['status', ['4階 状況室', 'プロジェクト全体の進捗、節目、詰まりを見渡す画面は今後の段で作ります。']],
  ['design', ['3階 設計室']],
  ['inspection', ['2階 検品室']],
  ['workshop', ['1階 作業場']],
  ['archive', ['地下1階 記録庫', '実行と判断の記録を閲覧する画面は工房段 (iii) で作ります。']],
]);
const house = document.getElementById('house');
const floorDetail = document.getElementById('floor-detail');
const floorTitle = document.getElementById('floor-title');
const floorPlan = document.getElementById('floor-plan');
const workshop = document.getElementById('workshop');
const inspection = document.getElementById('inspection');
let inspectionStarted = false;

function showFloor({ moveFocus = false } = {}) {
  const room = window.location.hash.slice(1);
  const [title, plan] = floors.get(room) ?? [];
  house.classList.toggle('hidden', Boolean(title));
  floorDetail.classList.toggle('hidden', !title);
  document.getElementById('design').classList.toggle('hidden', room !== 'design');
  if (room === 'design') openDesignRoom();
  workshop.classList.toggle('hidden', room !== 'workshop');
  inspection.classList.toggle('hidden', room !== 'inspection');
  floorTitle.textContent = title ?? '';
  floorPlan.textContent = plan ?? '';
  floorPlan.classList.toggle('hidden', !plan);
  if (room === 'inspection' && !inspectionStarted) {
    inspectionStarted = true;
    init();
  }
  if (moveFocus) {
    const heading = title ? floorTitle : document.getElementById('master-title');
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

queueSample.addEventListener('change', renderMasterQueue);
window.addEventListener('hashchange', () => showFloor({ moveFocus: true }));
renderMasterQueue();
renderWorkshop();
showFloor();
