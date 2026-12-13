# 検品室「部品検査（墨壺）」の入力形式

検品室の「部品検査（墨壺）」タブは、CAD ソフト Sigil Sumitsubo（goodnasubi/sigil-sumitsubo-line）の
JSON 出力を読み込み、部品ごとに仕様一覧・検査結果・署名検証結果を表示します。
Sumitsubo の段4（出所証明とレビュー画面、同リポジトリの ADR 0001 決定8・ADR 0005）に対応する画面です。
Atelier 自身の段4（Sigil 製構成への移行）とは別のものです。

画面は読み取り専用です。ファイルを書かず、外部コマンドも実行しません。
**Atelier は署名を再検証しません**（forge-attest を呼びません）。表示するのは Sumitsubo の
`attest.py verify` が出した結果で、その結果が今のファイルに対するものかを確かめてから表示します。

## 置き場所

許可ワークスペース（`--allow-dir`）の直下に `sumitsubo/` を作り、部品ごとにフォルダを置きます。

```
<ワークスペース>/
  sumitsubo/
    <部品フォルダ>/
      result.json     必須。sumitsubo.py の標準出力（検査結果）
      manifest.json   任意。attest.py manifest の出力（マニフェスト）
      verify.json     任意。attest.py verify の標準出力か --report の出力（署名と照合の結果）
```

作り方の例（Sumitsubo のリポジトリで実行）:

```sh
python3 sumitsubo.py examples/mounting_bracket.json --python .venv/bin/python > result.json
python3 attest.py manifest --spec examples/mounting_bracket.json --result result.json --out manifest.json
python3 attest.py sign ...      # forge-attest で署名（鍵・信頼束は forge-attest の作法）
python3 attest.py verify ... --report verify.json
mkdir -p <ワークスペース>/sumitsubo/mounting_bracket
cp result.json manifest.json verify.json <ワークスペース>/sumitsubo/mounting_bracket/
```

`verify.json` は、検証したときの `result.json`・`manifest.json` と同じファイル（バイト列まで同じ）と一緒に
置いてください。整形し直しただけでも、ハッシュが合わなくなり「未検証」と表示されます。

## 読み込みの規則

- 部品フォルダ名は英数字と `._-` の 64 文字まで（先頭は英数字）。それ以外は読まず、画面に「読まなかったもの」として示します。
- `sumitsubo/` 自体・部品フォルダ・各 JSON がシンボリックリンクなら辿りません（`sumitsubo/` がリンクなら `403`）。
- 各 JSON は通常ファイルで 4 MiB まで（Sumitsubo 側の読み込み上限と同じ）。部品は名前順に 50 件まで。
- `GET /api/sumitsubo?workspace=<id>` が読み込み結果を返します（`GET` / `HEAD` のみ）。

## 使うキー

### result.json（`sumitsubo.py` の出力）

| キー | 表示 |
|---|---|
| `name`・`version` | 部品名と版 |
| `overall`・`conformance`・`conformance_reason` | 総合判定・成果物適合判定とその理由 |
| `stage1`・`stage2`・`stage3` | 段ごとの判定 |
| `spec` | 仕様一覧。節（材料・寸法・穴・すきま・製造条件・効果など）・項目・宣言値の表に平らにする（500 行まで） |
| `checks[]` | 検査結果。`id`・`scope`・`status`・`reason`、`measured`／`declared` は折りたたみで表示 |
| `files[]` | 生成物の形式・ファイル名（パスは名前だけ表示）・バイト数 |

状態は `pass`（合格）・`fail`（不合格）・`unverified`（未検証）の3つです。
これ以外の値は「未検証」と表示し、合格とは表示しません。

### manifest.json（`sumitsubo-manifest-v1`）

`part`・`spec.content`・`result`（要約）・`artifacts[]`（形式・名前・バイト数・SHA-256）・
`backend`（名前・Python の版・`packages`・`pin_mismatch`）・`tool`・`identity_note` を使います。
`identity_note` のとおり、ハッシュは作成時点の成果物の同定で、再生成したときのバイト列の一致（再現性）は主張しません。

### verify.json（`sumitsubo-verify-v1`）

`manifest_sha256`・`inputs.result_file_sha256`・`part`・`verified`・`signature`
（`status`・`result`・`action`・`key_id`・`verified_at`）・`checks[]`（`id`・`status`・`reason`）を使います。

## 署名検証の表示

| 表示 | 条件 |
|---|---|
| 検証済み | 下の「今のファイルに対する結果か」をすべて満たし、`verified` が `pass`、`signature.status` が `pass`・`result` が `Verified`・`action` が `pass`、`checks` が1件以上ですべて `pass` |
| 検証不合格 | 「今のファイルに対する結果か」を満たし、`verified` が `fail` か、`checks` に `fail` がある（生成物の改変・仕様や検査結果の変更・信頼されない鍵など） |
| 未検証 | `verify.json` が無い・読めない・`schema` が違う、「今のファイルに対する結果か」を満たさない、署名を検証できなかった（`verified` が `unverified`）、内訳が合格の条件を満たさない |
| 出所証明なし | `manifest.json` も `verify.json` も無い |

「今のファイルに対する結果か」の確かめ:

1. `verify.json` の `manifest_sha256` が、今の `manifest.json` の生のバイト列の SHA-256 と一致する。
2. `verify.json` の `inputs.result_file_sha256` が、今の `result.json` の生のバイト列の SHA-256 と一致する。
3. `verify.json` と `manifest.json` の `part` が一致する。
4. `manifest.json` の仕様（`spec.content`）と検査結果の要約（`result` から `sha256` を除いたもの）が、今の `result.json` の `spec` と要約に一致する。

生成物（STEP/STL/DXF）そのものは Atelier では読みません。生成物の照合は `attest.py verify` を実行した時点のもので、
その時刻の区間を「検証時刻の区間（UTC）」として表示します。その後に生成物が変わっていないことは、
もう一度 `attest.py verify` を実行して確かめてください。

検査結果の合否と署名検証の結果は別の欄です。たとえば生成物を書き換えた部品は、検査結果は合格のまま、
署名検証が「検証不合格」になります。
