# 工房段 (iii-b): 司令塔・ガードレール・記録庫

### 工房段 (iii-b) の司令塔インタフェース・ガードレール・記録庫

設計書 [`docs/workshop3-design.md`](workshop3-design.md) に基づき、司令塔の席（ローカル HTTP/JSON + SSE）、27 項目のガードレール分類表、追記専用 NDJSON 記録庫（`ArchiveStore`）、および見習い CLI の汎用運転（`ApprenticeManager`）を実装しています。

- **安全境界**: 待ち受けは `127.0.0.1` 限定。`/api/coordinator/*` は起動時生成トークンの `Authorization: Bearer` 認証が必須。親方 UI の状態変更 API（`/api/workshop/instructions`, `/api/workshop/decisions`, `/api/workshop/seats/:seatId/stop`）は `Content-Type: application/json`・`X-Atelier-Action: confirm`・`Sec-Fetch-Site: same-origin` を必須とし、ブラウザからのターミナル直接入力およびコマンド文字列実行は禁止しています。
- **記録庫の置き場所**: 既定で `~/.local/share/sigil-atelier-desk/archive/<workspaceKey>/`（環境変数 `ATELIER_ARCHIVE_DIR` で変更可、`0700` / `0600`）。`workspaceKey` は許可ワークスペースの正規化実体パス（`rootReal`）の SHA-256 先頭 32 桁です。
- **記録庫の追記専用性の限界（設計書 2.3）**: Atelier サーバー・司令塔・見習い CLI が同一マシン・同一 OS ユーザー権限で動作する構成では、悪意あるまたは暴走したローカルプロセスが OS のファイルシステム経由で記録庫ファイルを直接書き換え・削除・末尾切り詰めすることを **OS レベルで完全に防ぐことはできません**。SHA-256 ハッシュチェーンは途中改変の検知を目的としており、ファイル全体の再構築や末尾切り詰めを単独ファイルだけで防ぐものではありません。より強い隔離（別 OS ユーザー実行、`chattr +a`、外部チェックポイント等）は将来の強化課題です。
