import { execFile } from 'node:child_process';
import { ANALYSIS_TIMEOUT_MS, HttpError, MAX_RESPONSE_BYTES } from './security.mjs';

/**
 * `sigil spec --json --root <rootDir> <absFilePath>` を安全に実行し、
 * 出力 JSON を独自解析器で再解析せずそのまま返す。
 */
export function runSigilSpec({
  sigilBin = 'sigil',
  rootDir,
  absFilePath,
  timeoutMs = ANALYSIS_TIMEOUT_MS,
  maxBuffer = MAX_RESPONSE_BYTES,
}) {
  return new Promise((resolve, reject) => {
    const args = ['spec', '--json', '--root', rootDir, absFilePath];
    execFile(
      sigilBin,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (err) {
          if (err.killed || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM') {
            reject(
              new HttpError(
                504,
                `sigil spec の実行がタイムアウトしました（上限 ${Math.floor(timeoutMs / 1000)} 秒）`,
                'ANALYSIS_TIMEOUT',
              ),
            );
            return;
          }
          if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(
              new HttpError(
                413,
                `sigil spec の出力サイズが上限（${Math.floor(maxBuffer / (1024 * 1024))} MiB）を超過しました`,
                'RESPONSE_TOO_LARGE',
              ),
            );
            return;
          }
          if (err.code === 'ENOENT') {
            reject(
              new HttpError(
                502,
                `sigil 実行ファイルが見つかりません: ${sigilBin}`,
                'SIGIL_BIN_NOT_FOUND',
              ),
            );
            return;
          }
          const detail = (stderr || err.message || '').trim();
          reject(
            new HttpError(
              502,
              `sigil spec の実行に失敗しました${detail ? `: ${detail}` : ''}`,
              'SIGIL_EXEC_FAILED',
            ),
          );
          return;
        }

        try {
          const parsed = JSON.parse(stdout);
          resolve(parsed);
        } catch (parseErr) {
          reject(
            new HttpError(
              502,
              `sigil spec の JSON 出力を解釈できませんでした: ${parseErr.message}`,
              'INVALID_SIGIL_JSON',
            ),
          );
        }
      },
    );
  });
}
