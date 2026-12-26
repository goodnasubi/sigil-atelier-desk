# Atelier 文書の目次

全文を読む必要はありません。作業に関係する文書だけを読んでください。入口はリポジトリ直下の [README.md](../README.md) と [llms.txt](../llms.txt) です。

## 概要・画面・構想

- [overview.md](overview.md) — 位置づけ（人間には仕様レビューの場、AI には言語サーバー）、参考にする製品、アバター
- [screens.md](screens.md) — 画面の詳細。親方の番とアトリエの家、3階 設計室、1階 作業場、2階 検品室（仕様表示・仕様差分・検証結果・部品検査（墨壺）・連携束（Karakuri））
- [vision-characters.md](vision-characters.md) — 第2フェーズ「工房化」の構想、キャラクターたち（親方・司令塔・見習い8人と秘書見習い・衣装セット12種）

## 使い方・API・安全境界

- [prototype-usage.md](prototype-usage.md) — 先行原型の使い方。CLI オプション、提供 API、工房段 (ii) の仕様保存、段2 仕様差分と段3 検証結果の設計判断（判断の記録・DTO の形状）、Docker 配布、安全境界（ADR 0081 決定 3）、テスト実行
- [coordinator-archive.md](coordinator-archive.md) — 工房段 (iii-b) の司令塔インタフェース・ガードレール・記録庫と、その安全境界・追記専用性の限界

## 部品連携の形式・設計書

- [sumitsubo-view.md](sumitsubo-view.md) — 墨壺（Sigil Sumitsubo）部品検査の入力形式と表示の規則
- [karakuri-bundle-view.md](karakuri-bundle-view.md) — Karakuri 連携束表示の入力形式・表示の規則・保証しないこと
- [workshop3-design.md](workshop3-design.md) — 工房段 (iii) の設計書（司令塔・ガードレール・記録庫）

## レビュー

- [defect-discovery.md](defect-discovery.md) — 不具合発見スキル（PR レビュー時の読み方。正本は sigil リポジトリ側）
