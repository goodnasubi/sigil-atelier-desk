// 段2 先行原型（暫定構成）— 仕様差分の計算（純粋関数。I/O なし）
//
// 入力は `sigil spec --json` の出力（SpecTree の各モジュールの spec）そのもの。
// 独自の仕様解析器・型検査器は作らず、構造化 JSON を比較するだけにする（ADR 0081 決定 1・ADR 0043 決定 2）。
//
// 比較規則（本 Issue #3 で決定。詳細は docs/prototype-usage.md「段2 仕様差分」）:
//   - モジュールの同一性: スナップショットのルートからの相対パス（例: `src/alpha.sigil`）
//   - 項目の同一性: `kind` + 実装するトレイト名（`trait`）+ `name`。同じ組が複数あるときは出現順の番号で区別する
//   - 名前の変更（リネーム）は「旧項目の削除」と「新項目の追加」として扱い、同一性の推測はしない（ADR 0043）
//   - 比較から外すフィールドは `span`（ソース位置。行がずれただけでは仕様は変わらない）だけ。
//     `text` を含むそれ以外のフィールドは完全一致で比較する

/** 比較から外すフィールド（位置情報のみ）。 */
export const IGNORED_FIELDS = new Set(['span']);

/** 変更の分類（ADR 0043 決定 1 の差分表示の単位に対応）。 */
const CATEGORY_BY_FIELD = new Map([
  // 型定義の変更（フィールドの増減・型の変更・篩型の不変条件）
  ['fields', 'type'],
  ['variants', 'type'],
  ['type_name', 'type'],
  ['properties', 'type'],
  ['premise', 'type'],
  // 関数のシグネチャ変更（引数・戻り値など）
  ['params', 'signature'],
  ['returns', 'signature'],
  ['generics', 'signature'],
  ['visibility', 'signature'],
  ['trait', 'signature'],
  ['fns', 'signature'],
  // 効果宣言の変更
  ['effects', 'effects'],
  ['uninferred_effects', 'effects'],
  ['raw_ops', 'effects'],
  ['unchecked', 'effects'],
  ['unchecked_unresolved', 'effects'],
  // 契約式の変更（事前条件・事後条件）
  ['requires', 'contract'],
  ['ensures', 'contract'],
  // 説明文
  ['intent', 'documentation'],
  ['text', 'documentation'],
]);

function categoryOf(field) {
  return CATEGORY_BY_FIELD.get(field) ?? 'other';
}

/** JSON 値の構造的な完全一致（キーの順序は無視する）。 */
export function deepEqual(a, b) {
  if (a === b) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  if (Array.isArray(a)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !deepEqual(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

/** 2 つのオブジェクトのトップレベルのフィールド差分（`span` は除く）。キー順に安定。 */
export function diffFields(before, after) {
  const a = before && typeof before === 'object' ? before : {};
  const b = after && typeof after === 'object' ? after : {};
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)]))
    .filter((k) => !IGNORED_FIELDS.has(k))
    .sort();
  const changes = [];
  for (const field of keys) {
    const inA = Object.prototype.hasOwnProperty.call(a, field);
    const inB = Object.prototype.hasOwnProperty.call(b, field);
    if (inA && inB && deepEqual(a[field], b[field])) {
      continue;
    }
    changes.push({
      field,
      category: categoryOf(field),
      before: inA ? a[field] : null,
      after: inB ? b[field] : null,
    });
  }
  return changes;
}

/** 項目の同一性キーを作る。同じキーが複数あれば出現順の番号を付ける。 */
export function keyItems(items) {
  const seen = new Map();
  const keyed = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const base = `${item.kind ?? ''}\u0000${item.trait ?? ''}\u0000${item.name ?? ''}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    keyed.set(n === 0 ? base : `${base}\u0000#${n}`, item);
  }
  return keyed;
}

function itemSummary(item) {
  const out = {
    kind: item.kind ?? null,
    name: item.name ?? null,
  };
  if (typeof item.trait === 'string') {
    out.trait = item.trait;
  }
  return out;
}

/** 1 モジュール分の差分。差分が無ければ null。 */
export function diffModuleSpec(specA, specB) {
  const moduleChanges = diffFields(specA?.module, specB?.module);
  const formatChanged = !deepEqual(specA?.format, specB?.format);

  const itemsA = keyItems(specA?.items);
  const itemsB = keyItems(specB?.items);

  const addedItems = [];
  const removedItems = [];
  const modifiedItems = [];

  for (const [key, itemB] of itemsB) {
    if (!itemsA.has(key)) {
      addedItems.push(itemSummary(itemB));
    }
  }
  for (const [key, itemA] of itemsA) {
    const itemB = itemsB.get(key);
    if (!itemB) {
      removedItems.push(itemSummary(itemA));
      continue;
    }
    const changes = diffFields(itemA, itemB);
    if (changes.length > 0) {
      modifiedItems.push({
        ...itemSummary(itemB),
        categories: Array.from(new Set(changes.map((c) => c.category))).sort(),
        changes,
      });
    }
  }

  if (
    !formatChanged &&
    moduleChanges.length === 0 &&
    addedItems.length === 0 &&
    removedItems.length === 0 &&
    modifiedItems.length === 0
  ) {
    return null;
  }

  return {
    format: formatChanged ? { before: specA?.format ?? null, after: specB?.format ?? null } : null,
    module_changes: moduleChanges,
    added_items: addedItems,
    removed_items: removedItems,
    modified_items: modifiedItems,
  };
}

function moduleSummary(entry) {
  if (!entry.ok) {
    return { path: entry.path, ok: false, error: entry.error ?? '不明なエラー' };
  }
  const items = Array.isArray(entry.spec?.items) ? entry.spec.items : [];
  return {
    path: entry.path,
    ok: true,
    name: entry.spec?.module?.name ?? null,
    items: items.filter((it) => it && typeof it === 'object').map(itemSummary),
  };
}

function sideStatus(entry) {
  return entry.ok ? { ok: true } : { ok: false, error: entry.error ?? '不明なエラー' };
}

/**
 * 2 つのスナップショットのモジュール一覧（`{ path, ok, spec? | error? }` の配列）から
 * ADR 0043 決定 2 の SpecDiff 本体（added_modules / removed_modules / modified_modules）を作る。
 * どちらかで `sigil spec` が失敗したモジュールは比較できないので `unanalyzed_modules` に分けて示す。
 */
export function diffSnapshots(modulesA, modulesB) {
  const mapA = new Map(modulesA.map((m) => [m.path, m]));
  const mapB = new Map(modulesB.map((m) => [m.path, m]));
  const paths = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort();

  const added = [];
  const removed = [];
  const modified = [];
  const unanalyzed = [];
  let unchanged = 0;

  for (const p of paths) {
    const a = mapA.get(p);
    const b = mapB.get(p);
    if (!a && b) {
      added.push(moduleSummary(b));
    } else if (a && !b) {
      removed.push(moduleSummary(a));
    } else if (a.ok && b.ok) {
      const d = diffModuleSpec(a.spec, b.spec);
      if (d) {
        modified.push({ path: p, name: b.spec?.module?.name ?? a.spec?.module?.name ?? null, ...d });
      } else {
        unchanged += 1;
      }
    } else {
      unanalyzed.push({ path: p, a: sideStatus(a), b: sideStatus(b) });
    }
  }

  const sum = (key) => modified.reduce((n, m) => n + m[key].length, 0);
  return {
    added_modules: added,
    removed_modules: removed,
    modified_modules: modified,
    unanalyzed_modules: unanalyzed,
    summary: {
      added_modules: added.length,
      removed_modules: removed.length,
      modified_modules: modified.length,
      unanalyzed_modules: unanalyzed.length,
      unchanged_modules: unchanged,
      added_items: sum('added_items'),
      removed_items: sum('removed_items'),
      modified_items: sum('modified_items'),
    },
  };
}
