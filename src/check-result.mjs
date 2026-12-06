import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ANALYSIS_TIMEOUT_MS, HttpError, MAX_RESPONSE_BYTES } from './security.mjs';

/**
 * 検査結果（ADR 0043 決定 3 の `CheckResult`）の暫定実装。
 *
 * - 検査は `sigil check --json --root <ws> <file>` を shell なしで実行するだけ（`--trust-base` は付けない）。
 * - 現行の `sigil check --json` は `{format, ok, diagnostics}` だけを返し、契約の静的証明の結果は持たない。
 *   したがって実機の出力から作る `ContractVerification` は常に `Unverified`（「証明済み」にはしない）。
 * - 将来の `sigil check --json` が契約の結果（`contracts`）を足した場合に備え、その形を受け付ける（下の `normalizeContracts`）。
 *   この形は ADR 0043 の DTO に合わせた**暫定の仮定**で、固定ベクタ（試験）でだけ「証明済み」「反例あり」を確認している。
 */

export const CHECK_KINDS = ['TypeCheck', 'EffectCheck', 'ContractVerification'];
export const CHECK_STATUSES = ['Passed', 'Failed', 'CounterExample', 'Unverified', 'Stale'];

/** 画面表示の 6 状態（ADR 0043 決定 1）。`status` と `kind` から決める。 */
export function displayState(kind, status) {
  switch (status) {
    case 'Passed':
      return kind === 'ContractVerification' ? 'Verified' : 'TypeChecked';
    case 'Failed':
      return 'Failed';
    case 'CounterExample':
      return 'CounterExample';
    case 'Stale':
      return 'Stale';
    default:
      return 'Unverified';
  }
}

/**
 * `sigil check --json` を実行する。診断があると終了コード 1 で JSON を返すので、その場合も出力を解釈する。
 */
export function runSigilCheck({
  sigilBin = 'sigil',
  rootDir,
  absFilePath,
  timeoutMs = ANALYSIS_TIMEOUT_MS,
  maxBuffer = MAX_RESPONSE_BYTES,
}) {
  return new Promise((resolve, reject) => {
    const args = ['check', '--json', '--root', rootDir, absFilePath];
    execFile(
      sigilBin,
      args,
      { shell: false, timeout: timeoutMs, maxBuffer, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          if (err.killed || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM') {
            reject(
              new HttpError(
                504,
                `sigil check の実行がタイムアウトしました（上限 ${Math.floor(timeoutMs / 1000)} 秒）`,
                'ANALYSIS_TIMEOUT',
              ),
            );
            return;
          }
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(new HttpError(413, 'sigil check の出力サイズが上限を超過しました', 'RESPONSE_TOO_LARGE'));
            return;
          }
          if (err.code === 'ENOENT') {
            reject(new HttpError(502, `sigil 実行ファイルが見つかりません: ${sigilBin}`, 'SIGIL_BIN_NOT_FOUND'));
            return;
          }
          // 終了コード 1 は「診断あり」。stdout が JSON ならそれを結果として使う
          if (err.code !== 1 || !stdout) {
            const detail = (stderr || err.message || '').trim();
            reject(
              new HttpError(
                502,
                `sigil check の実行に失敗しました${detail ? `: ${detail}` : ''}`,
                'SIGIL_EXEC_FAILED',
              ),
            );
            return;
          }
        }
        try {
          const parsed = JSON.parse(stdout);
          if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
            throw new Error('ok フィールドがありません');
          }
          resolve(parsed);
        } catch (parseErr) {
          reject(
            new HttpError(
              502,
              `sigil check の JSON 出力を解釈できませんでした: ${parseErr.message}`,
              'INVALID_SIGIL_JSON',
            ),
          );
        }
      },
    );
  });
}

function isEffectDiagnostic(d) {
  return typeof d?.kind === 'string' && /effect/i.test(d.kind);
}

/** 将来の `contracts` 配列を `CheckResult`（ContractVerification）の形へ寄せる。未知の status は Unverified にする。 */
function normalizeContracts(contracts) {
  if (!Array.isArray(contracts)) {
    return [];
  }
  const map = { proved: 'Passed', verified: 'Passed', failed: 'Failed', counter_example: 'CounterExample' };
  return contracts.map((c) => {
    const status = map[c?.status] || 'Unverified';
    const out = {
      item: typeof c?.item === 'string' ? c.item : null,
      kind: 'ContractVerification',
      status,
      diagnostics: Array.isArray(c?.diagnostics) ? c.diagnostics : [],
    };
    if (c?.contract !== undefined) {
      out.contract = c.contract;
    }
    if (status === 'CounterExample') {
      out.counter_example = c.counter_example ?? null;
    }
    return out;
  });
}

/**
 * `sigil check --json` の出力から、種類ごとの `CheckResult` を作る。
 * 型検査と効果検査は `sigil check` の同じ実行で行われるので、診断の `kind` に Effect を含むものを効果検査へ、
 * それ以外を型検査（構文・字句の誤りを含む）へ振り分ける。
 */
export function buildCheckResults(checkJson, { timestamp }) {
  const diags = Array.isArray(checkJson.diagnostics) ? checkJson.diagnostics : [];
  const effectDiags = diags.filter(isEffectDiagnostic);
  const typeDiags = diags.filter((d) => !isEffectDiagnostic(d));
  const syntaxBroken = typeDiags.some((d) => d?.phase === 'lex' || d?.phase === 'syntax');

  const results = [];
  results.push({
    kind: 'TypeCheck',
    status: checkJson.ok ? 'Passed' : typeDiags.length > 0 || diags.length === 0 ? 'Failed' : 'Passed',
    diagnostics: typeDiags,
    timestamp,
  });
  results.push({
    kind: 'EffectCheck',
    // 構文が壊れていると効果検査まで進まない。実行されていないものを「成功」とも「失敗」とも言わない
    status: checkJson.ok ? 'Passed' : effectDiags.length > 0 ? 'Failed' : syntaxBroken ? 'Unverified' : 'Passed',
    diagnostics: effectDiags,
    timestamp,
  });

  const contracts = normalizeContracts(checkJson.contracts);
  if (contracts.length === 0) {
    results.push({
      kind: 'ContractVerification',
      status: 'Unverified',
      diagnostics: [],
      reason: '契約の静的証明は現行の sigil check に未実装のため、未検証です（型検査の成功は証明済みではありません）',
      timestamp,
    });
  } else {
    for (const c of contracts) {
      results.push({ ...c, timestamp });
    }
  }
  return results;
}

/** ワークスペース内の全 `.sigil`（走査済みの一覧）の相対パスと内容から指紋を作る。`use` の先の変更も検出するため全体を見る。 */
export function fingerprintFiles(files) {
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.relPath < b.relPath ? -1 : 1))) {
    h.update(f.relPath);
    h.update('\0');
    h.update(fs.readFileSync(f.absPath));
    h.update('\0');
  }
  return h.digest('hex');
}

/** 最後に実行した検査結果の保管（メモリのみ・ワークスペースへは書かない）。 */
export class CheckStore {
  constructor(limit = 500) {
    this.map = new Map();
    this.limit = limit;
  }

  set(key, entry) {
    this.map.delete(key);
    this.map.set(key, entry);
    if (this.map.size > this.limit) {
      this.map.delete(this.map.keys().next().value);
    }
  }

  get(key) {
    return this.map.get(key);
  }
}

/**
 * 保管済みの結果と現在の指紋から、返す DTO を決める。
 * 保管なし → 全種類 Unverified（未実行）。指紋が違う → 保管済みの各結果を Stale にする。
 */
export function presentCheck({ stored, currentFingerprint }) {
  if (!stored) {
    return {
      ran: false,
      stale: false,
      ok: null,
      timestamp: null,
      results: CHECK_KINDS.map((kind) => ({
        kind,
        status: 'Unverified',
        diagnostics: [],
        reason: 'まだ検査を実行していません',
        timestamp: null,
      })),
    };
  }
  const stale = stored.fingerprint !== currentFingerprint;
  return {
    ran: true,
    stale,
    ok: stored.ok,
    timestamp: stored.timestamp,
    results: stored.results.map((r) => (stale ? { ...r, status: 'Stale', previous_status: r.status } : r)),
  };
}
