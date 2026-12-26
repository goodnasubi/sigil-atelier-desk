# Atelier

> **English summary** — The IDE for Sigil. For humans it is a place to write and review specifications (spec display, spec diff, verification results); for AI it is a language-server endpoint returning machine-readable checks, completions and references.
>
> Prototype stages are implemented as a web app with Docker distribution; migration to a Sigil-built configuration is planned after the workshop form settles.
>
> Most documents in this repository are in Japanese. AI agents: start with [llms.txt](llms.txt) and read only the sections relevant to your task, not everything. The Japanese text is authoritative.

Sigil の IDE（統合開発環境）**Atelier** のリポジトリです。普段の表記は Atelier、公式表記は Sigil Atelier です。Sigil 本体ロードマップ（ADR 0005）の長期目標 G8「IDE」に対応し、人間には仕様を作成・レビューする場、AI には検査結果・補完・定義の参照を機械が使える形で返す言語サーバーの窓口を目指します。詳しくは [docs/overview.md](docs/overview.md) を参照してください。

> **暫定構成**: 段1〜段3の先行原型（仕様表示・仕様差分・検証結果＋Docker 配布）を、ADR 0083 の工房段 (i) 作業場の表示、(ii) 仕様を書く＋調査、(iii) 司令塔によるローカル CLI 実行（(iii-b) まで）へ拡張しました。ADR 0083 の段表に、これより後の工房段はありません。工房の形が固まった後に段4で ADR 0043 の Sigil 製構成へ移行する方針ですが、その開始条件（「工房の形の確定」の判定基準）は未決です。

![親方の番とアトリエの家](assets/ui-house.png)

## 現在の状態

ADR 0083 の段表の工房段 (i)〜(iii) は、すべて実装済みです（段表に次の工房段はなく、段4（Sigil 製への移行）は開始条件が未決のため未着手です）。工房段 (iii-b) として、司令塔によるローカル CLI 実行、ガードレール、追記専用記録庫、および設計書 5 章の自動テストを備えています。3階の設計室で仕様を確定でき、段1〜段3の仕様表示・仕様差分・検証結果は2階の検品室にあります。検品室には、Sigil Sumitsubo の段4に対応する「部品検査（墨壺）」（仕様一覧・検査結果・署名検証結果の表示）と、Karakuri 段4-4 に対応する「連携束（Karakuri）」（束の検証・仕様一覧・検査結果・出所証明の状態の表示。実署名の接続は Karakuri 側に残る）も加えました。

画面の詳細（フロア構成・各部屋・部品検査・連携束）は [docs/screens.md](docs/screens.md)、工房化の構想とキャラクターは [docs/vision-characters.md](docs/vision-characters.md) にあります。

## 安全上の制約（要点）

- 起動時に許可されたワークスペースのみを対象とします。書き込みは仕様確定（`POST /api/workshop-specs`）に限り、その他の API は `GET` / `HEAD` のみ許可します。
- 絶対パス・`..`・NULL バイト・シンボリックリンクによる許可ディレクトリ外への脱出は `403` で拒否します。
- ブラウザからの任意コマンド実行・`--trust-base` の追加や変更は一切許可しません（`sigil` に渡す引数は固定）。
- 司令塔 API は `127.0.0.1` 限定＋起動時生成トークンの Bearer 認証が必須です。記録庫の追記専用性には同一 OS ユーザー構成での限界があります（[docs/coordinator-archive.md](docs/coordinator-archive.md)）。
- 「型検査成功」と「証明済み」は区別して表示し、契約検証が済んでいないものは「未検証」と明示します。

詳細な安全境界は [docs/prototype-usage.md](docs/prototype-usage.md) の「安全境界」節を参照してください。

## 使い方の要点

外部依存はゼロです（Node.js 22+ の標準モジュールのみ）。

```bash
node src/server.mjs --allow-dir /path/to/sigil-project
# 既定で http://127.0.0.1:8080/ を待ち受けます
```

Docker 配布もあります。

```bash
docker build -t sigil-atelier-desk .
docker run --rm -p 127.0.0.1:8080:8080 -v /path/to/sigil-project:/workspace:ro sigil-atelier-desk
```

CLI オプション・提供 API・仕様保存・仕様差分と検証結果の設計判断・Docker の詳細は [docs/prototype-usage.md](docs/prototype-usage.md) にあります。

## テストの回し方

```bash
npm test
```

Docker ビルドと API・安全境界の確認は `scripts/docker-test.sh`（CI の `docker` ジョブで実行）です。

## 文書への案内

全文を読む必要はありません。関係する文書だけを読んでください。目次は [docs/README.md](docs/README.md) です。

| 知りたいこと | 読む文書 |
|---|---|
| 位置づけ・参考製品・アバター | [docs/overview.md](docs/overview.md) |
| 画面（フロア・各部屋・部品検査・連携束） | [docs/screens.md](docs/screens.md) |
| 工房化の構想・キャラクター・衣装 | [docs/vision-characters.md](docs/vision-characters.md) |
| 起動・CLI・API・仕様保存・差分・検証・Docker・安全境界 | [docs/prototype-usage.md](docs/prototype-usage.md) |
| 司令塔・ガードレール・記録庫（工房段 iii-b） | [docs/coordinator-archive.md](docs/coordinator-archive.md) |
| 墨壺（Sumitsubo）表示の入力形式と規則 | [docs/sumitsubo-view.md](docs/sumitsubo-view.md) |
| Karakuri 連携束表示の入力形式と規則 | [docs/karakuri-bundle-view.md](docs/karakuri-bundle-view.md) |
| 工房段 (iii) の設計書 | [docs/workshop3-design.md](docs/workshop3-design.md) |
| 不具合発見スキル（レビュー時の読み方） | [docs/defect-discovery.md](docs/defect-discovery.md) |

AI エージェント向けの入口は [llms.txt](llms.txt) です。
