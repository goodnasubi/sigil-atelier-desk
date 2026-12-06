// 段1 先行原型（暫定構成）— 読み取り専用の仕様表示 UI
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
    const intentRow = createEl('div', 'meta-grid');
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
    return;
  }

  const spec = mod.spec || {};
  const moduleInfo = spec.module || {};

  const metaGrid = createEl('div', 'meta-grid');
  appendMetaRow(metaGrid, 'format', spec.format);
  appendMetaRow(metaGrid, 'targets', moduleInfo.targets);
  appendMetaRow(metaGrid, 'uses', moduleInfo.uses);
  appendMetaRow(metaGrid, 'trust_base', moduleInfo.trust_base);
  appendMetaRow(metaGrid, 'unchecked_fns', moduleInfo.unchecked_fns);
  appendMetaRow(metaGrid, 'globals', moduleInfo.globals);
  headCard.appendChild(metaGrid);

  if (moduleInfo.text) {
    headCard.appendChild(createEl('div', 'spec-text', moduleInfo.text));
  }
  detailContainer.appendChild(headCard);

  const items = Array.isArray(spec.items) ? spec.items : [];
  const typeItems = items.filter((it) => ['type', 'struct', 'enum'].includes(it?.kind));
  const fnItems = items.filter((it) => !['type', 'struct', 'enum'].includes(it?.kind));

  const typeSection = createEl('section', 'section-card');
  typeSection.appendChild(createEl('h3', '', `型定義 (${typeItems.length})`));
  if (typeItems.length === 0) {
    typeSection.appendChild(createEl('p', 'placeholder', '型定義はありません。'));
  } else {
    for (const item of typeItems) {
      typeSection.appendChild(renderItemCard(item));
    }
  }
  detailContainer.appendChild(typeSection);

  const fnSection = createEl('section', 'section-card');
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
    await fetchSpecTree(workspaceSelect.value);
  } catch (err) {
    showBanner(`初期化に失敗しました: ${err.message}`, true);
  }
}

workspaceSelect.addEventListener('change', () => {
  selectedPath = null;
  fetchSpecTree(workspaceSelect.value);
});

reloadBtn.addEventListener('click', () => {
  fetchSpecTree(workspaceSelect.value);
});

filterInput.addEventListener('input', () => {
  renderTree();
});

init();
