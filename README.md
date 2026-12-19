# Atelier

> **English summary** — The IDE for Sigil. For humans it is a place to write and review specifications (spec display, spec diff, verification results); for AI it is a language-server endpoint returning machine-readable checks, completions and references.
>
> Prototype stages are implemented as a web app with Docker distribution; migration to a Sigil-built configuration is planned after the workshop form settles.
>
> Most documents in this repository are in Japanese. AI agents: start with [llms.txt](llms.txt) for a machine-readable summary (what this is, how to try it, constraints, what to read next). The Japanese text below is authoritative.


Sigil の IDE（統合開発環境）**Atelier** のリポジトリです。普段の表記は Atelier、公式表記は Sigil Atelier です。

> **暫定構成**: 段1〜段3の先行原型（仕様表示・仕様差分・検証結果＋Docker 配布）を、ADR 0083 の工房段 (i) 作業場の表示、(ii) 仕様を書く＋調査、(iii) 司令塔によるローカル CLI 実行（(iii-b) まで）へ拡張しました。ADR 0083 の段表に、これより後の工房段はありません。工房の形が固まった後に段4で ADR 0043 の Sigil 製構成へ移行する方針ですが、その開始条件（「工房の形の確定」の判定基準）は未決です。

## 位置づけ

これは Sigil 本体ロードマップ（ADR 0005）の長期目標 G8「IDE（統合開発環境）」のリポジトリです。段階 P2 で作る最初の大きなアプリケーションで、Sigil で書く Web アプリ（ブラウザで動く IDE）として実装する計画です。

役割は既存の IDE とは少し違います。

- 人間に対しては、**仕様を作成し、レビューする場**（仕様の確定・仕様の表示・仕様の差分・検証結果の確認）
- AI に対しては **言語サーバー**（検査結果・補完・定義の参照などを、機械が使える形で返す窓口）

## 画面

Atelier の画面は「工房の家」です。家を縦に切った断面が主画面で、フロアごとに役割が分かれています。

- **4階 状況室**: プロジェクト全体の進み具合、次の節目、止まっているものを一望する
- **3階 設計室**: 仕様を書く机と、調査材料を置く場所
- **2階 検品室**: 仕様表示・仕様差分・検証結果と、墨壺（CAD）の部品検査と Karakuri の連携束を確認する
- **1階 作業場**: 見習い（AI）が作業する場所。状態と仕事の並び、実行の様子が見える
- **地下1階 記録庫**: 指示・割り当て・実行・調査の根拠など、全ての記録を追記専用で保管する

主画面では家の断面を眺め、フロアを押すとその部屋の詳細画面に入る二層構造です。普段の作業面にソースコードは出さず、人間が読むのは仕様（意図・事前条件・事後条件・効果）だけ、というのが Atelier の原則です。生の実行記録やターミナルは、監査のためにいつでも降りていける面として用意します。

以下の画面は見本データで撮影しています。

### 親方の番とアトリエの家

入口の最上部には「親方の番」があります。承認待ち・判断待ちの案件が仕様の要約と一緒に並び、その場で承認／差し戻しを決められます。親方の番が空であることは、工房が順調に回っている合図でもあります。その下に4階から地下1階までのフロアが並び、ドット絵のキャラクターたちが働く様子が見えます。「見本データ」の切り替えで案件が空のときの表示も確認できます。

![親方の番とアトリエの家](assets/ui-house.png)

### 3階 設計室

ワークスペースを選び、自由文で意図を書き、事前条件・事後条件・効果の欄を手入力で整えます。「確定前に確認」から見直し、必要に応じて編集に戻れます。「仕様を確定」で保存した内容は、右側の一覧から注文書・検品の受け入れ基準として参照できます。

Web 検索・ファイル・画像・URL・動画・YouTube・SNS の出典と、仕様に反映した根拠メモを一緒に保存できます。材料は URL やファイル名などで指定します。HTTP(S) の出典は仕様の詳細から開けます。

![3階 設計室](assets/ui-design.png)

### 1階 作業場

見習いの状態と仕事の並びを表示します。衣装の色が系統を示し、帽子や髪型、持ち物の異なるドット絵で同じ系統の個体を見分けられます（キャラクターの詳しい説明は後述の「キャラクターたち」を参照）。

見習いの実行は全てローカルで行い、外部クラウドのエージェント基盤は使いません。実行の様子はターミナルまで常時見えるようにし、記録は地下1階の記録庫に追記専用で残ります。レールを越える操作（承認が必要な変更、人間専用の箇所、費用や公開に直結するものなど）は自動では進まず、「親方の番」に上がって人間の判断を待ちます。

![1階 作業場](assets/ui-workshop.png)

### 2階 検品室

設計室で確定した仕様（注文書）と、実装側の仕様を照合する部屋です。静かな白基調の画面で、4つの見方があります。

#### 仕様表示

左に絞り込み検索付きのモジュールツリー、右に詳細カードを表示します。型定義と関数一覧が並び、各関数は意図・引数・戻り値・事前条件・事後条件・効果を日本語の定型文で読めます。ソースコードそのものは表示しません。

![仕様表示](assets/ui-spec.png)

#### 仕様差分

変更前と変更後のディレクトリ（スナップショット）を選んで比較し、モジュールや項目の追加・削除・変更を色分けと件数バッジで表示します。仕様のどこがどう変わったかを、コードの差分ではなく仕様の差分として確認できます。

![仕様差分](assets/ui-diff.png)

#### 検証結果

モジュールを選んで「検査を実行」すると `sigil check` の結果を表示します。型検査・効果検査の成功は表示されますが、「契約が証明されたことは意味しません」という注記が付き、契約検証は「未検証」と明示されます。「型検査成功」と「証明済み」をはっきり区別し、混同しない表示にしています。

![検証結果](assets/ui-check.png)

#### 部品検査（墨壺）

CAD ソフト Sigil Sumitsubo（[goodnasubi/sigil-sumitsubo-line](https://github.com/goodnasubi/sigil-sumitsubo-line)）の段4「出所証明とレビュー画面」に対応する画面です。ワークスペースの `sumitsubo/<部品>/` に置いた Sumitsubo の JSON 出力（検査結果 `result.json`・マニフェスト `manifest.json`・検証結果 `verify.json`）を読み込み、部品ごとに次を表示します。

- 総合判定（overall）・成果物適合判定（conformance）と段1〜段3の判定（合格／不合格／未検証）
- 仕様一覧（材料・寸法・穴・すきま・製造条件・効果などの宣言値）
- 検査結果（項目ごとの合格／不合格／未検証、理由、測定値と宣言値）
- 署名検証の結果（検証済み／検証不合格／未検証／出所証明なし）、照合の内訳、生成物のハッシュ、バックエンドの版

Atelier は署名を再検証しません。`attest.py verify` の結果を表示し、その結果が今の `manifest.json`・`result.json` に対するものかをハッシュで確かめ、合わなければ「未検証」と表示します。入力形式と表示の規則は [docs/sumitsubo-view.md](docs/sumitsubo-view.md) にあります。

#### 連携束（Karakuri）

Karakuri（[goodnasubi/sigil-karakuri-stage](https://github.com/goodnasubi/sigil-karakuri-stage)）の段4「Atelier の表示」に対応する画面です。ワークスペースの `karakuri/<束>/` に置いた連携束 `karakuri-bundle` v1（`bundle.json`・`check-result.json`・`spec.json`）を読み取り専用で読み、仕様一覧・検査結果（3 値の判定・層ごとの検査・再現できる反例・未検証の範囲・`coverage`）・出所証明の状態を表示します。

- 読み込みのたびに、束の検証（結び付け 1〜5）と、forge-attest `verify` の結果の照合を行います。束の検証に失敗した束は表示せず、理由の語だけを出します。
- 出所証明の扱いは Karakuri ADR 0004 決定 5 の表どおりです。既定の `enforce` では、証明のない束（`Unsigned` など）は**遮断**され、仕様・検査結果の中身は画面にも API にも出ません。期限つき `warn` のときだけ「出所不明」印つきで表示します。`InvalidSignature` などは常に遮断します。
- `verified` でも常に「未検証の範囲あり」を出し、全域の保証として見せません。
- Atelier は署名を検証しません。実署名・実検証の接続は Karakuri の Issue #37 に残っており、検証結果ファイルの形式は暫定です。入力形式・表示の規則・保証しないことは [docs/karakuri-bundle-view.md](docs/karakuri-bundle-view.md) にあります。

以下は、Karakuri が実際に書いた束と模擬の検証結果で撮影しました（署名は付いていません）。

![連携束 既定の enforce（証明なしは遮断）と出所確認済みの束（スマホ幅）](assets/ui-karakuri-enforce-mobile.png)

![連携束 反例あり（デスクトップ幅）](assets/ui-karakuri-counterexample-desktop.png)


## これからの姿（第2フェーズ「工房化」の構想）

![工房化のイメージ図](assets/atelier-house-concept.png)

上の図は**構想段階のイメージ図であり、実装済みの画面ではありません**。

第2フェーズ「工房化」では、外部クラウドを使わず、全ての AI をローカルで実行する形に進化させる計画です。画面は「家」のフロア構造になります。

- 4階：状況室（プロジェクト全体の状況を見渡す）
- 3階：設計室（仕様を書く）
- 2階：検品室（現在の仕様表示・仕様差分・検証結果）
- 1階：作業場（AI が作業する）
- 地下1階：記録庫（実行の記録を保管する）

設計の正本は Sigil 本体リポジトリの ADR 0083（Issue #859／PR #860）です。

触れる UI 試作のスナップショットは、[ブラウザで開く](https://goodnasubi.github.io/sigil-atelier-desk/assets/ui-prototype-house.html)（ファイルは [`assets/ui-prototype-house.html`](assets/ui-prototype-house.html)）。家の断面、「親方の番」の承認／差し戻し、各フロアの詳細画面に加え、後述するキャラクターの衣装セット12種を画面から選んで着替えさせる「キャラを選ぶ」画面と、階段を行き来する司令塔キャラまで入っています。設計の参考用のモックであり、製品コードではありません。元の試作は Muse のスペース「アトリエの家」で、こちらはその時点の写しです。

## キャラクターたち

Atelier の家には、役割の違うキャラクターたちが住んでいます。仕事の流れは3層です。

- **親方**（人間）: 仕様と方針のレベルで指示を出し、承認・差し戻しを決める。普段見るのは仕様だけで、ソースコードは読まない
- **司令塔兼秘書 AI**: 親方の指示を受け取り、仕事に分解して見習いたちへ割り当て、進み具合を見張って報告する。固定の階を持たず、指示を持って階の間を移動する
- **見習いたち**: 各 AI の CLI がローカルで実装を担当する。見習いの席は特定の AI に固定されておらず、同じ AI を複数人雇うことも、種類の違う AI を混ぜることもできる。人数は司令塔が仕事に応じて増減させる

<img src="assets/character-commander.png" alt="司令塔" width="260">

司令塔は紺のコートにインカムを着け、タブレットと指示書を持った姿です。見習いたちとは一目で区別がつき、後述の衣装の着せ替え対象にはなりません。


### 見習い8人と秘書見習い

見習いは8人のキャラクター絵を用意してあります。個体の識別は名前札や番号ではなく、髪型・帽子・持ち物などキャラクター絵そのものの違いで行います。系統（どの AI か）は衣装の色で区別します。

- 橙色の系統
- 黒＋青緑の系統
- 青＋紫の系統

同じ系統の見習いが複数人いても、絵の違いで見分けられます。書類とクリップボードを持った子は**秘書見習い**で、4階の状況室にいます。動きでも状態を表し、走っていれば作業中、手を挙げていれば「親方の番」、寝ていれば待ち、という具合です。

![見習い8人（工房版）](assets/characters-workshop.png)

### 衣装セット12種

見習い8人には、同じ8人の着せ替えとして衣装セットが12種あります。試作の「キャラを選ぶ」画面からセットを選ぶと家の中の全員がいっせいに着替わり、見習いを一人選んで好きなキャラクターを個別に割り当てることもできます。どのセットでも系統の色分けと個体の見分けは保たれ、秘書見習いは書類を持ったままです。

| セット | 姿 |
|---|---|
| 工房版 | エプロン姿の見習いたち（標準） |
| メイド版 | フリルのヘッドドレスとエプロン |
| Fate版 | 剣士・弓兵・槍兵・魔術師などサーヴァント風のクラス衣装 |
| 和風版 | 着物・巫女・忍者・侍・陰陽師など |
| 宇宙版 | 宇宙服・パイロット・管制官など |
| 季節版 | 浴衣・ハロウィン・クリスマスなど季節の衣装 |
| 動物版 | クマ・猫・うさぎなどの着ぐるみ |
| 異世界転生版 | 勇者・魔法使い・ギルド受付などの冒険者 |
| サラリーマン版 | スーツにネクタイ、缶コーヒーと書類カバン |
| 赤ちゃん版 | よだれかけとおしゃぶり |
| 食べ物版 | おにぎり・プリン・ハンバーガーなどの着ぐるみ |
| 筋肉版 | ちびキャラのまま体だけムキムキのボディビルダー |

![見習い8人（メイド版）](assets/characters-maid.png)

新しい見習いを雇うときに新しいキャラクター絵を生成して割り当てられるよう、ドット絵キャラクターの生成機能も計画しています（方式の詳細は未定）。

## 先行原型（段1 仕様表示・段2 仕様差分・段3 検証結果、暫定構成）の使い方

外部依存はゼロです（Node.js 22+ の標準モジュールのみを使用）。

```bash
node src/server.mjs --allow-dir /path/to/sigil-project
```

### CLI オプション

- `--allow-dir <dir>`: 参照を許可するワークスペースディレクトリ（複数指定可。未指定時はカレントディレクトリ）
- `--host <host>`: 待ち受けホスト（既定: `127.0.0.1`）
- `--port <port>`: 待ち受けポート（既定: `8080`）
- `--sigil-bin <path>`: `sigil` 実行ファイルのパス（既定: `sigil`）

### 提供 API

- `GET /api/health` — サーバー状態と許可ワークスペース一覧を返す
- `GET /api/spec-tree?workspace=<id>` — ワークスペース内の `.sigil` ファイルに対し `sigil spec --json` の出力（`format`, `module`, `items`）をそのまま保持した `SpecTree` DTO を返す
- `GET /api/spec?workspace=<id>&path=<relpath>` — 単一 `.sigil` ファイルの `Spec` を返す

- `GET /api/snapshots?workspace=<id>` — 比較候補のディレクトリ（ワークスペース内、`.` を含む相対パス。深さ 3・200 件まで）を返す
- `GET /api/spec-diff?workspace=<id>&a=<reldir>&b=<reldir>` — 2 つのスナップショットの仕様差分（`SpecDiff` DTO）を返す
- `GET /api/karakuri-bundle?workspace=<id>` — ワークスペースの `karakuri/<束>/` の連携束を検証して読み、仕様一覧・検査結果・出所証明の状態を返す（読み取り専用。遮断した束は中身を返さない。形式は [docs/karakuri-bundle-view.md](docs/karakuri-bundle-view.md)）
- `GET /api/sumitsubo?workspace=<id>` — ワークスペースの `sumitsubo/<部品>/` に置いた Sumitsubo の JSON 出力を読み、部品ごとの仕様一覧・検査結果・署名検証の表示状態を返す（読み取り専用。形式は [docs/sumitsubo-view.md](docs/sumitsubo-view.md)）

### 工房段 (ii) の仕様保存

- `GET /api/workshop-specs?workspace=<id>` — 確定仕様の一覧（ID・件名・確定日時）
- `GET /api/workshop-specs?workspace=<id>&id=<仕様ID>` — 確定仕様の内容と出典
- `POST /api/workshop-specs?workspace=<id>` — `Content-Type: application/json` と `X-Atelier-Spec: confirm` で仕様を確定。本文は `{ title, intent, requires, ensures, effects, sources: [{ kind, reference, note }] }`。件名と事後条件、追加した材料の出典は必須。材料の種別は `web` / `file` / `image` / `url` / `video` / `youtube` / `sns`

確定仕様はワークスペース直下の `.atelier-specs/` に、サーバーが生成した ID の JSON として 1 件ずつ保存します。仕様の確定には、このディレクトリへの書き込み権限が必要です。再起動後も同じワークスペースから参照できます。上限は 1 リクエスト 64 KiB・材料 20 件・ワークスペースごとに確定仕様 500 件です。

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

### 段3 検証結果（ADR 0081 決定 1・ADR 0043 決定 1・3）

検品室の「検証結果」タブでモジュールを選ぶと「検証結果」カードが出る。「仕様表示」タブからも同じカードを確認できる。「検査を実行」で `sigil check --json` を実行し、結果を `CheckResult`（`kind` × `status`）で表示する。

- `GET /api/check-result?workspace=<id>&path=<relpath>` — 最後に実行した結果を返す。未実行は全種類 `Unverified`。実行後にワークスペースの `.sigil` が変わっていれば全種類を `Stale`（`previous_status` つき）にする。**検査は実行しない**
- `GET /api/check-run?workspace=<id>&path=<relpath>` — `sigil check --json --root <ws> <file>` を実行して結果を保管し、同じ形で返す（再検証の起点）。読み取り専用の原則のため `GET` のまま（保管先はサーバーのメモリだけで、ワークスペースへは何も書かない）

**画面の 6 状態**（`status` と `kind` から決める）:

| 画面 | `status` | 条件 |
|---|---|---|
| 証明済み | `Passed` | `ContractVerification` が成功（契約の結果を返す `sigil` が必要） |
| 型検査成功 | `Passed` | `TypeCheck` / `EffectCheck` が成功。**証明済みではない**と画面に明記する |
| 失敗 | `Failed` | 診断あり（診断の位置・種類・メッセージを表示） |
| 反例あり | `CounterExample` | `counter_example`（具象値）を表示 |
| 未検証 | `Unverified` | 未実行、または対応する検証器が無い |
| 陳腐化 | `Stale` | 検査後にソースが変わった |

**判断の記録（Issue #5 で決める事項）**

| 事項 | 決定 | 根拠 |
|---|---|---|
| 検査の呼び出し | `sigil check --json --root <許可ワークスペース> <絶対パス>` を shell なしで実行する。オプションは固定で、`--trust-base` は付けない・受け付けない。終了コード 1（診断あり）は結果として解釈する | ADR 0081 決定 3（任意コマンド不可・`--trust-base` の追加変更なし） |
| 現行 `sigil check --json` の限界 | 出力は `{format, ok, diagnostics}` だけで、契約の静的証明の結果を持たない。このため実機の出力から作る `ContractVerification` は**常に `Unverified`**（成功しても「型検査成功」止まり） | ADR 0043 決定 1（型検査の合格をもって証明済みと表示しない） |
| 型検査と効果検査の分け方 | 1 回の `sigil check` の診断を、`kind` に `Effect` を含むものは `EffectCheck`、他は `TypeCheck`（構文・字句の誤りを含む）へ振り分ける。構文が壊れて効果検査まで進まないときは `EffectCheck` を `Unverified` とする | `sigil` の診断に検査の種類の欄が無い。推測せず、実行されていない検査を成功・失敗と言わない |
| 「証明済み」「反例あり」の確認 | 将来の `sigil check --json` が `contracts: [{item, status: proved/counter_example/failed, contract?, counter_example?}]` を返す場合の形を**仮定**して受け付ける。実機はまだ返さないため、固定ベクタ（`test/check-result.test.mjs` の試験用 `sigil`）でだけ確認している | 実機が無い状態を、固定ベクタで DTO と画面の分岐を検証する（Issue の完了条件） |
| 陳腐化の判定 | 検査時に許可ワークスペースの全 `.sigil`（相対パスと内容）の SHA-256 を保管し、`/api/check-result` で現在の値と比べる。`use` の先の変更も検出するため、ワークスペース全体を見る（走査上限に達したら `422`） | ソースの変更で前回の結果を無効にする（ADR 0043 決定 1）。mtime でなく内容で判定する |
| 保管 | サーバーのメモリのみ（上限 500 件・再起動で消える）。再起動後は `Unverified`（未実行）に戻る | 読み取り専用・ワークスペースへ書かない |
| 実行 | 検査 1 回は並行解析枠を 1 つ使い、タイムアウト 30 秒・出力上限は段1 と同じ | 段1 の安全境界を共有する |

**`CheckResult` DTO の形状**（ADR 0043 決定 3）: `{ kind, status, diagnostics, counter_example?, timestamp }`（追加で `item?` / `contract?` / `reason?` / `previous_status?`）。応答は `{ provisional, stage, workspace, path, ran, stale, ok, timestamp, results: CheckResult[] }`。

### Docker 配布

`Dockerfile` は 2 段構成: (1) `rust:1-bookworm` でピン留めした版（`SIGIL_REV`）の `sigil` をビルドし、(2) `node:22-bookworm-slim` に `sigil` と本体だけを入れる。非 root（`node`）で動き、秘密情報・ホストのパスはイメージに含まない。許可ワークスペースは起動時の引数で渡し、読み取り専用でマウントする。

```bash
docker build -t sigil-atelier-desk .
docker run --rm -p 127.0.0.1:8080:8080 -v /path/to/sigil-project:/workspace:ro sigil-atelier-desk
# 別の許可ディレクトリを使うとき: ... sigil-atelier-desk --allow-dir /workspace/sub
```

Docker から仕様を確定する場合は、コンテナの `node` ユーザーが書き込める保存用ディレクトリを別途用意し、上の起動例に `-v /path/to/atelier-specs:/workspace/.atelier-specs:rw` を追加します。ソースを置く `/workspace` のマウントには `:ro` を指定します。

ビルドと API・安全境界の確認は `scripts/docker-test.sh`（CI の `docker` ジョブで実行）。ビルド済みの `sigil` を使う場合は `--build-context localsigil=<sigil を含む dir> --build-arg SIGIL_SOURCE=localsigil` を渡す（glibc を揃えること）。

### 安全境界（ADR 0081 決定 3）

- 起動時に許可されたワークスペースのみを対象とする。書き込みは `POST /api/workshop-specs` の仕様確定に限り、その他の API は `GET` / `HEAD` のみ許可する
- 絶対パス・`..`・NULL バイト・シンボリックリンクによる許可ディレクトリ外への脱出を `403` で拒否
- ブラウザからの任意コマンド実行・`--trust-base` の追加や変更を一切許可しない（`sigil` に渡す引数は固定: `spec --json --root <ws> <file>` / `check --json --root <ws> <file>`）
- スナップショットの指定も同じ検査（絶対パス・`..`・NULL バイト・バックスラッシュ・`.git` 等の除外ディレクトリ・シンボリックリンクによる脱出を `403`、存在しなければ `404`）を通す
- 並行解析上限 4（超過時 `429`）、解析タイムアウト 30 秒（超過時 `504`）、JSON レスポンス上限 16 MiB、ワークスペース走査上限 1,000 `.sigil` ファイル / 総 50 MiB
- 仕様差分（`/api/spec-diff`）: どちらかのスナップショットの走査が上限で打ち切られたら `422`（`SNAPSHOT_SCAN_TRUNCATED`）で拒否する（不完全な一覧では追加・削除を判定できないため）。解析結果の累積が応答上限を超えたら、収集の途中で `413` にする

### テスト実行

```bash
npm test
```

## 参考にする製品

- Orca
- T3 Code

## アバター

アバターは「設計図の巻物を抱えた見習い」です。sigil リポジトリの `assets/avatars/muse/sigil-atelier-desk.png` に登録済みです。

### 工房段 (iii-b) の司令塔インタフェース・ガードレール・記録庫

設計書 [`docs/workshop3-design.md`](docs/workshop3-design.md) に基づき、司令塔の席（ローカル HTTP/JSON + SSE）、27 項目のガードレール分類表、追記専用 NDJSON 記録庫（`ArchiveStore`）、および見習い CLI の汎用運転（`ApprenticeManager`）を実装しています。

- **安全境界**: 待ち受けは `127.0.0.1` 限定。`/api/coordinator/*` は起動時生成トークンの `Authorization: Bearer` 認証が必須。親方 UI の状態変更 API（`/api/workshop/instructions`, `/api/workshop/decisions`, `/api/workshop/seats/:seatId/stop`）は `Content-Type: application/json`・`X-Atelier-Action: confirm`・`Sec-Fetch-Site: same-origin` を必須とし、ブラウザからのターミナル直接入力およびコマンド文字列実行は禁止しています。
- **記録庫の置き場所**: 既定で `~/.local/share/sigil-atelier-desk/archive/<workspaceKey>/`（環境変数 `ATELIER_ARCHIVE_DIR` で変更可、`0700` / `0600`）。`workspaceKey` は許可ワークスペースの正規化実体パス（`rootReal`）の SHA-256 先頭 32 桁です。
- **記録庫の追記専用性の限界（設計書 2.3）**: Atelier サーバー・司令塔・見習い CLI が同一マシン・同一 OS ユーザー権限で動作する構成では、悪意あるまたは暴走したローカルプロセスが OS のファイルシステム経由で記録庫ファイルを直接書き換え・削除・末尾切り詰めすることを **OS レベルで完全に防ぐことはできません**。SHA-256 ハッシュチェーンは途中改変の検知を目的としており、ファイル全体の再構築や末尾切り詰めを単独ファイルだけで防ぐものではありません。より強い隔離（別 OS ユーザー実行、`chattr +a`、外部チェックポイント等）は将来の強化課題です。

## 現在の状態

ADR 0083 の段表の工房段 (i)〜(iii) は、すべて実装済みです（段表に次の工房段はなく、段4（Sigil 製への移行）は開始条件が未決のため未着手です）。工房段 (iii-b) として、司令塔によるローカル CLI 実行、ガードレール、追記専用記録庫、および設計書 5 章の自動テストを備えています。3階の設計室で仕様を確定でき、段1〜段3の仕様表示・仕様差分・検証結果は2階の検品室にあります。検品室には、Sigil Sumitsubo の段4に対応する「部品検査（墨壺）」（仕様一覧・検査結果・署名検証結果の表示）と、Karakuri 段4-4 に対応する「連携束（Karakuri）」（束の検証・仕様一覧・検査結果・出所証明の状態の表示。実署名の接続は Karakuri 側に残る）も加えました。
