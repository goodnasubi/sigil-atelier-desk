# 検品室「連携束（Karakuri）」の入力形式と表示の規則

検品室の「連携束（Karakuri）」タブは、Karakuri（[goodnasubi/sigil-karakuri-stage](https://github.com/goodnasubi/sigil-karakuri-stage)）の
連携束 `karakuri-bundle` v1 を読み取り専用で読み、仕様一覧・検査結果・出所証明の状態を表示します。
Karakuri 段 4-4（同リポジトリの ADR 0004 決定 1・3・5、形式の正本は `docs/spec-format.md` §4.1・§6）に対応する画面です。
Atelier 自身の段4（Sigil 製構成への移行）とは別のものです。

画面は読み取り専用です。ファイルを書かず、外部コマンドも実行しません。**Atelier は署名を検証しません**（forge-attest を呼びません）。
束の検証（結び付け 1〜5）は Atelier の中で行い、署名の検証は別に実行された forge-attest `verify` の結果を照合して表示します。

## 前提と現状（実署名はまだ無い）

- 段 4-3（Karakuri PR #38）は、出所証明の扱いの表（決定 5）の模擬試験と CI 雛形までです。**実署名・実検証の接続は Karakuri の Issue #37 に残っています。**
  このため、現状の束は証明が付いておらず、既定の `enforce` では「遮断」と表示されます（決定 5 の表どおり。証明のない束は見せません）。
- `artifact_kind` = `karakuri-bundle` とペイロードの対応は、sigil の ADR 0100（マージ済み）で決まっています。Atelier は、
  forge-attest の検証が通ったあとに、そのペイロードが束と一致するかを確かめます（ADR 0100 決定 2）。
- 次の「検証結果ファイル」の形式は **Atelier 側の暫定の取り込み形式**です。forge-attest の構造化レポートの形はこの環境から確認できていないため、
  実署名の接続時に、レポートをこの形へ写す（または Atelier がレポートを直接読む）段で見直します。

## 置き場所

許可ワークスペース（`--allow-dir`）の直下に `karakuri/` を作り、束ごとにフォルダを置きます。

```
<ワークスペース>/
  karakuri/
    attest-policy.json            任意。warn の設定（無ければ enforce）
    <束>/                         bundle.json・check-result.json・spec.json（と、任意で bundle.json.attest.json）だけ
    <束>.attest-result.json       任意。forge-attest verify の結果（束のフォルダの外に置く）
```

束のフォルダには余剰ファイルを置けません（`ExtraFile` で拒否されます）。検証結果ファイルが束の外にあるのはこのためです。

### `<束>.attest-result.json`（暫定）

```json
{
  "schema": "karakuri-attest-result-v1",
  "result": "Verified",
  "bundle_sha256": "<bundle.json の SHA-256>",
  "attest_sha256": "<bundle.json.attest.json の SHA-256>",
  "payload": { "artifact_kind": "karakuri-bundle", "...": "ADR 0100 決定 2・4 のペイロード" }
}
```

`result` は ADR 0076 の 7 分類（`Verified`・`Unsigned`・`UnverifiedDependency`・`ExpiredKey`・`InvalidSignature`・`RevokedKey`・`PolicyError`）です。

### `attest-policy.json`

```json
{ "mode": "warn", "reason": "開発中の束", "expires_at": "2027-01-31T00:00:00Z" }
```

`warn` が有効なのは、理由が空白だけでなく、期限が現在より先で 90 日以内のときだけです。それ以外（期限切れ・90 日超・理由なし・読めない）は `enforce` に戻ります。

## 読み込みの規則

- 束のフォルダ名は英数字と `._-` の 64 文字まで（先頭は英数字）。それ以外は読まず、画面に「読まなかったもの」として示します。
- `karakuri/` 自体・束のフォルダ・各ファイルがシンボリックリンクなら辿りません（`karakuri/` がリンクなら `403`）。
- 束のファイルは spec-format.md §6.3 のサイズ上限（`bundle.json` 64 KiB、`check-result.json` 1 MiB、`spec.json` 16 MiB）まで。束は名前順に 50 件まで。
- `GET /api/karakuri-bundle?workspace=<id>` が結果を返します（`GET` / `HEAD` のみ）。

## 検証と表示（決定 5 の表）

読み込みのたびに、次の順で行います。

1. **束の検証**（結び付け 1〜5: 実測の SHA-256・バイト数、`spec.json` の `digest` の再計算、`spec_digest` と仕様名の三者一致、既知の形式・版・必須欄、サイズ上限）。
   失敗した束は表示せず、理由の語（`BundleDigestMismatch`・`SpecDigestMismatch`・`UnknownFormat`・`MissingField`・`ExtraFile`・`PathEscape`・`SizeLimitExceeded`）だけを出します。証明の有無によりません。
   検査結果が `unverified` の束（束にできない結果）も拒否します。
2. **証明の結果の照合**: 結果ファイルが今の `bundle.json`・証明ファイルに対するものか（SHA-256）、7 分類にあるか、ペイロードが束と一致するか（種別・仕様名・ダイジェスト・ソース・`dependencies`）を確かめます。
   証明ファイルも結果も無ければ `Unsigned`。照合できないもの・欠落・未知は `PolicyError`（失敗は閉じる）。

| 結果 | `enforce`（既定） | 期限つき `warn` |
|---|---|---|
| 束の検証に失敗 | 表示しない（理由の語） | 表示しない |
| `Verified` | 表示（「出所確認済み」） | 表示 |
| `Unsigned` / `ExpiredKey` / `UnverifiedDependency` | 表示しない（遮断。理由を出す） | 「出所不明」印つきで表示 |
| `InvalidSignature` / `RevokedKey` / `PolicyError` | 表示しない | 表示しない |

遮断した束は、仕様・検査結果の中身を API からも返しません。

## 表示するもの（決定 3）

- **検査結果**: 3 値の判定（検証済み・反例あり・未検証）、層ごと（static・exhaustive・runtime）の検査、再現できる反例（種別・対象・再現情報）、未検証の範囲、`coverage`。
  **`verified` でも常に「未検証の範囲あり」を出し、全域の保証として見せません。**
- **仕様一覧**: 素材・パラメータ・入力写像・メッシュ・デフォーマ・パーツ・物理・表情・モーション・不変条件・検査の設定・適合宣言の要約と、仕様の `digest`・版（500 行まで）。
- **束の由来**: `bundle.json` の SHA-256、ソース、書き出し器・チェッカ・参照実装。
- 契約にない欄は「未知の欄」として、未知の反例種別は「未知の種別」の印つきで、黙って捨てずに表示します。
- 見せない・やらないこと: 仕様の編集・書き戻し、動作プレビューの描画の埋め込み、素材のバイト列の表示、Karakuri の実行。

## 保証しないこと

- 表示は、検査した範囲（有限のサンプル点と静的検査）の結果です。仕様が正しいこと・動きが良いこと・かわいいか自然かは保証しません。
- 「出所確認済み」は、別に実行された forge-attest `verify` の結果と束の照合の結果で、Atelier が署名を再検証したものではありません。署名鍵を持つ CI 基盤の非侵害も保証しません。
- 束の検証（`src/karakuri-bundle-view.mjs`）と `digest` の再計算（`src/karakuri-spec-digest.mjs`）は、Karakuri（コミット `cb6a57d`）の実装の写しです。
  Karakuri 側の形式の版が変わったら入れ替えが要ります。食い違いは、Karakuri が実際に書いた束（`test/fixtures/karakuri/`）を使う試験で検出します。
