# Atelier

Sigil の IDE（統合開発環境）**Atelier** のリポジトリです。普段の表記は Atelier、公式表記は Sigil Atelier です。

> **重要（暫定構成）**: 現在の実装は ADR 0081 決定 1 に基づく **段1: 仕様表示・段2: 仕様差分（先行原型）** であり、Node.js 標準モジュールのみで構築した薄い暫定構成です。段4 で ADR 0043 正本の Sigil 製構成へ移行します。

## 位置づけ

これは Sigil 本体ロードマップ（ADR 0005）の長期目標 G8「IDE（統合開発環境）」のリポジトリです。段階 P2 で作る最初の大きなアプリケーションで、Sigil で書く Web アプリ（ブラウザで動く IDE）として実装する計画です。

役割は既存の IDE とは少し違います。

- 人間に対しては、コードを書く場ではなく **仕様をレビューする場**（仕様の表示・仕様の差分・検証結果の確認）
- AI に対しては **言語サーバー**（検査結果・補完・定義の参照などを、機械が使える形で返す窓口）

## 先行原型（段1 仕様表示・段2 仕様差分、暫定構成）の使い方

外部依存はゼロです（Node.js 22+ の標準モジュールのみを使用）。

```bash
node src/server.mjs --allow-dir /path/to/sigil-project
```

### CLI オプション

- `--allow-dir <dir>`: 参照を許可するワークスペースディレクトリ（複数指定可。未指定時はカレントディレクトリ）
- `--host <host>`: 待ち受けホスト（既定: `127.0.0.1`）
- `--port <port>`: 待ち受けポート（既定: `8080`）
- `--sigil-bin <path>`: `sigil` 実行ファイルのパス（既定: `sigil`）

### 提供 API（読み取り専用）

- `GET /api/health` — サーバー状態と許可ワークスペース一覧を返す
- `GET /api/spec-tree?workspace=<id>` — ワークスペース内の `.sigil` ファイルに対し `sigil spec --json` の出力（`format`, `module`, `items`）をそのまま保持した `SpecTree` DTO を返す
- `GET /api/spec?workspace=<id>&path=<relpath>` — 単一 `.sigil` ファイルの `Spec` を返す

- `GET /api/snapshots?workspace=<id>` — 比較候補のディレクトリ（ワークスペース内、`.` を含む相対パス。深さ 3・200 件まで）を返す
- `GET /api/spec-diff?workspace=<id>&a=<reldir>&b=<reldir>` — 2 つのスナップショットの仕様差分（`SpecDiff` DTO）を返す

### 段2 仕様差分（ADR 0081 決定 1・ADR 0043 決定 2）

画面の「仕様差分」タブで、変更前（A）と変更後（B）のディレクトリを選んで「比較」を押す。差分の計算は `sigil spec --json` の出力を構造的に比較するだけで、独自の解析器は持たない（`src/spec-diff.mjs`）。

**判断の記録（Issue #3 で決める事項）**

| 事項 | 決定 | 根拠 |
|---|---|---|
| スナップショットの指定 | 許可ワークスペース内の **2 つのディレクトリの相対パス**（`a`・`b`。`.` はワークスペース直下）。サーバーはスナップショットを取得・保管・複製しない。比較のたびに、その時点のディレクトリを読む | ADR 0043 決定 2（相対パスで指定する 2 つのディレクトリ。Git 操作は初版の必須でない）と、読み取り専用・許可ワークスペース限定の固定事項に合う |
| モジュールの同一性 | スナップショットのルートからの相対パス（例: `src/alpha.sigil`）。`sigil spec` はそれぞれのスナップショットのルートを `--root` にして実行する | `sigil` のモジュール名はルートからのパスで決まる |
| 項目の同一性 | `kind` ＋ 実装するトレイト名（`trait`）＋ `name`。同じ組が複数あれば出現順で区別する | `sigil spec --json` の項目が持つ識別情報だけを使う |
| 名前の変更 | 「旧項目の削除」＋「新項目の追加」として扱い、同一性は推測しない | ADR 0043（リネームの推測は初版で行わない） |
| 比較から外すもの | `span`（ソース位置）だけ。行がずれただけでは仕様は変わらない。`text` を含む他のフィールドは完全一致で比較する | 位置情報は仕様ではない。他は `sigil spec --json` の出力どおり |
| 変更の分類 | 各フィールドの変更を 型定義 / シグネチャ / 効果 / 契約 / 説明 / その他 に分類して示す（変更前後の値つき） | ADR 0043 決定 1 の差分表示の単位 |
| 比較できないモジュール | どちらかの側で `sigil spec` が失敗したモジュールは `unanalyzed_modules` に分けて示す（追加・削除・変更とは数えない） | 失敗を「変更」と偽らない |
| 実行 | 1 リクエストは並行解析枠を 1 つ使い、A → B の順に解析する。タイムアウトは 2 つ合わせて 30 秒 | 段1 の安全境界を共有する |

**`SpecDiff` DTO の形状**（ADR 0043 決定 2 のフィールドに、暫定構成の付帯情報を足したもの）:

- `added_modules` / `removed_modules`: `{ path, ok, name, items: [{ kind, name, trait? }] }`（取得に失敗した場合は `{ path, ok: false, error }`）
- `modified_modules`: `{ path, name, format, module_changes, added_items, removed_items, modified_items }`。`modified_items` の各要素は `{ kind, name, categories, changes: [{ field, category, before, after }] }`
- `unanalyzed_modules`: `{ path, a: { ok, error? }, b: { ok, error? } }`
- `summary`: モジュールと項目の追加・削除・変更の件数、変更なしの件数
- `snapshot_a` / `snapshot_b`: `{ path, total_files, total_bytes, truncated, truncate_reason }`、`provisional` / `stage`（暫定構成の印）

### 安全境界（ADR 0081 決定 3）

- 起動時に `--allow-dir` で明示されたワークスペースのみを対象とし、読み取り専用（`GET` / `HEAD` のみ許可、それ以外は `405`）
- 絶対パス・`..`・NULL バイト・シンボリックリンクによる許可ディレクトリ外への脱出を `403` で拒否
- ブラウザからの任意コマンド実行・`--trust-base` の追加や変更を一切許可しない
- スナップショットの指定も同じ検査（絶対パス・`..`・NULL バイト・バックスラッシュ・`.git` 等の除外ディレクトリ・シンボリックリンクによる脱出を `403`、存在しなければ `404`）を通す
- 並行解析上限 4（超過時 `429`）、解析タイムアウト 30 秒（超過時 `504`）、JSON レスポンス上限 16 MiB、ワークスペース走査上限 1,000 `.sigil` ファイル / 総 50 MiB

### テスト実行

```bash
npm test
```

## 参考にする製品

- Orca
- T3 Code

## アバター

アバターは「設計図の巻物を抱えた見習い」です。sigil リポジトリの `assets/avatars/muse/sigil-atelier-desk.png` に登録済みです。

## 現在の状態

段1（仕様表示）・段2（仕様差分）の先行原型（暫定構成）を実装済みです。先行原型を恒久構成にはしません。段4 で ADR 0043 正本の Sigil 製構成へ移行します。
