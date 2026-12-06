const byId = (name) => document.getElementById(`design-${name}`);
const workspace = byId('workspace');
const form = byId('form');
const fields = byId('fields');
const sourceRows = byId('source-rows');
const addSource = byId('add-source');
const review = byId('review');
const edit = byId('edit');
const confirm = byId('confirm');
const reviewStatus = byId('review-status');
const listStatus = byId('list-status');
const saveStatus = byId('save-status');
const orders = byId('orders');
const detail = byId('order-detail');

const kinds = new Map([
  ['web', 'Web 検索'], ['file', 'ファイル'], ['image', '画像'], ['url', 'URL'],
  ['video', '動画'], ['youtube', 'YouTube'], ['sns', 'SNS'],
]);
const specFields = new Map([
  ['title', '件名'], ['intent', '自由文・意図'], ['requires', '事前条件'],
  ['ensures', '事後条件・受け入れ基準'], ['effects', '効果'],
]);
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });

let loadingWorkspaces = false;
let listRequest = 0;
let detailRequest = 0;
let draft;
let saving = false;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function labeled(text, control) {
  const label = element('label', text);
  label.append(control);
  return label;
}

function textInput(name, maxLength, required = false) {
  const input = element('input');
  input.name = name;
  input.maxLength = maxLength;
  input.required = required;
  return input;
}

function appendSourceRow() {
  const row = element('fieldset');
  row.className = 'design-source';
  const kind = element('select');
  kind.name = 'kind';
  for (const [value, label] of kinds) kind.add(new Option(label, value));
  const reference = textInput('reference', 1000, true);
  const note = textInput('note', 1000);
  const remove = element('button', '材料を削除');
  remove.type = 'button';
  remove.addEventListener('click', () => {
    row.remove();
    addSource.disabled = false;
    addSource.focus();
  });
  row.append(
    element('legend', '調査材料の詳細'),
    labeled('種別', kind),
    labeled('出典（必須）', reference),
    labeled('根拠メモ', note),
    remove,
  );
  sourceRows.append(row);
  addSource.disabled = sourceRows.children.length >= 20;
  kind.focus();
}

function renderReference(reference) {
  // URL はリンクとしてだけ扱う。出典文字列を HTML に渡さない。
  if (/^https?:\/\//i.test(reference)) {
    try {
      const url = new URL(reference);
      const link = element('a', reference);
      link.href = url.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return link;
    } catch {
      // URL として解釈できない出典は文字列で表示する。
    }
  }
  return document.createTextNode(reference);
}

function renderSpec(container, spec) {
  const summary = element('dl');
  for (const [key, label] of specFields) {
    summary.append(element('dt', label), element('dd', spec[key] || '—'));
  }
  if (spec.confirmedAt) {
    summary.append(element('dt', '確定日時'), element('dd', dateFormat.format(new Date(spec.confirmedAt))));
  }
  const sources = element('ul');
  for (const { kind, reference, note } of spec.sources) {
    const row = element('li', `${kinds.get(kind)} · `);
    row.append(renderReference(reference));
    if (note) row.append(element('p', note));
    sources.append(row);
  }
  container.replaceChildren(summary, element('h4', '調査材料'), sources.childElementCount ? sources : element('p', '材料なし'));
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `HTTP ${response.status}`);
  return result;
}

function specsUrl(workspaceId, id) {
  const params = new URLSearchParams({ workspace: workspaceId });
  if (id) params.set('id', id);
  return `/api/workshop-specs?${params}`;
}

async function showOrder(id) {
  const request = ++detailRequest;
  detail.textContent = '仕様を読み込んでいます…';
  try {
    const spec = await fetchJson(specsUrl(workspace.value, id));
    if (request === detailRequest) renderSpec(detail, spec);
  } catch (error) {
    if (request === detailRequest) detail.textContent = error.message;
  }
}

async function loadOrders() {
  const request = ++listRequest;
  detailRequest += 1;
  orders.replaceChildren();
  detail.replaceChildren();
  listStatus.textContent = '一覧を読み込んでいます…';
  try {
    const { specs } = await fetchJson(specsUrl(workspace.value));
    if (request !== listRequest) return;
    listStatus.textContent = specs.length ? '' : '確定仕様はまだありません。';
    for (const spec of specs) {
      const row = element('li');
      const button = element('button', spec.title);
      button.type = 'button';
      button.addEventListener('click', () => showOrder(spec.id));
      row.append(button, element('span', dateFormat.format(new Date(spec.confirmedAt))));
      orders.append(row);
    }
  } catch (error) {
    if (request === listRequest) listStatus.textContent = `一覧を取得できませんでした。 ${error.message}`;
  }
}

export async function openDesignRoom() {
  if (workspace.options.length) {
    if (!saving) await loadOrders();
    return;
  }
  if (loadingWorkspaces) return;
  loadingWorkspaces = true;
  try {
    const health = await fetchJson('/api/health');
    for (const { id, name } of health.workspaces) workspace.add(new Option(`${name} (${id})`, id));
    workspace.disabled = false;
    fields.disabled = false;
    await loadOrders();
  } catch (error) {
    listStatus.textContent = `ワークスペースを取得できませんでした。 ${error.message}`;
  } finally {
    loadingWorkspaces = false;
  }
}

workspace.addEventListener('change', () => {
  saveStatus.textContent = '';
  loadOrders();
});
addSource.addEventListener('click', appendSourceRow);
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(form);
  const spec = Object.fromEntries([...specFields.keys()].map((key) => [key, data.get(key).trim()]));
  spec.sources = Array.from(sourceRows.children, (row) => ({
    kind: row.elements.kind.value,
    reference: row.elements.reference.value.trim(),
    note: row.elements.note.value.trim(),
  }));
  if (!spec.title || !spec.ensures || spec.sources.some(({ reference }) => !reference)) {
    saveStatus.textContent = '件名・事後条件・各材料の出典を入力してください。';
    return;
  }
  draft = { workspaceId: workspace.value, spec };
  saveStatus.textContent = '';
  reviewStatus.textContent = '';
  byId('review-workspace').textContent = `保存先：${workspace.selectedOptions[0].textContent}`;
  renderSpec(byId('preview'), spec);
  review.showModal();
});

edit.addEventListener('click', () => review.close());
review.addEventListener('cancel', (event) => {
  if (saving) event.preventDefault();
});
confirm.addEventListener('click', async () => {
  saving = true;
  confirm.disabled = true;
  edit.disabled = true;
  reviewStatus.textContent = '確定仕様を保存しています…';
  try {
    const record = await fetchJson(specsUrl(draft.workspaceId), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Atelier-Spec': 'confirm' },
      body: JSON.stringify(draft.spec),
    });
    form.reset();
    sourceRows.replaceChildren();
    addSource.disabled = false;
    review.close();
    saveStatus.textContent = `「${record.title}」を確定しました。`;
    await loadOrders();
    if (workspace.value === draft.workspaceId) await showOrder(record.id);
  } catch (error) {
    reviewStatus.textContent = `保存できませんでした。 ${error.message}`;
  } finally {
    saving = false;
    confirm.disabled = false;
    edit.disabled = false;
  }
});
