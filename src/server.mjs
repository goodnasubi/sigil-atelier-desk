import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ANALYSIS_TIMEOUT_MS,
  ConcurrencyLimiter,
  HttpError,
  MAX_CONCURRENT_ANALYSES,
  MAX_RESPONSE_BYTES,
  MAX_SCAN_TOTAL_BYTES,
  MAX_SIGIL_FILES,
  WorkspaceRegistry,
  listWorkspaceDirs,
  resolveSafeSigilPath,
  resolveSafeSnapshotDir,
  scanWorkspaceSigilFiles,
} from './security.mjs';
import {
  confirmWorkshopSpec,
  getWorkshopSpec,
  listWorkshopSpecs,
  readWorkshopSpec,
} from './workshop-specs.mjs';
import { diffSnapshots } from './spec-diff.mjs';
import { runSigilSpec } from './sigil-runner.mjs';
import {
  CHECK_KINDS,
  CHECK_STATUSES,
  CheckStore,
  buildCheckResults,
  fingerprintFiles,
  presentCheck,
  runSigilCheck,
} from './check-result.mjs';
import { ArchiveStore } from './archive.mjs';
import { loadKarakuriBundles } from './karakuri-bundle-view.mjs';
import { loadSumitsuboParts } from './sumitsubo-view.mjs';
import { ApprenticeManager, createDefaultAdapters } from './apprentice-runner.mjs';
import {
  WorkshopCoordinator,
  readJsonBody,
  verifyCoordinatorAuth,
  verifyMasterActionHeaders,
} from './coordinator.mjs';
import { GUARDRAIL_DECISIONS } from './guardrail.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const STATIC_ASSETS = new Map([
  ['/', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', contentType: 'text/html; charset=utf-8' }],
  ['/style.css', { file: 'style.css', contentType: 'text/css; charset=utf-8' }],
  ['/design.js', { file: 'design.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/app.js', { file: 'app.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/sumitsubo.js', { file: 'sumitsubo.js', contentType: 'application/javascript; charset=utf-8' }],
  ['/karakuri.js', { file: 'karakuri.js', contentType: 'application/javascript; charset=utf-8' }],
]);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function sendJson(res, statusCode, payload, { isHead = false, maxResponseBytes = MAX_RESPONSE_BYTES } = {}) {
  const body = JSON.stringify(payload);
  const byteLength = Buffer.byteLength(body, 'utf8');

  if (byteLength > maxResponseBytes) {
    const errBody = JSON.stringify({
      error: {
        code: 'RESPONSE_TOO_LARGE',
        message: `JSON レスポンスサイズが上限（${Math.floor(maxResponseBytes / (1024 * 1024))} MiB）を超過しました`,
      },
    });
    res.writeHead(413, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(errBody, 'utf8'),
    });
    res.end(isHead ? undefined : errBody);
    return;
  }

  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': byteLength,
  });
  res.end(isHead ? undefined : body);
}

function sendStaticAsset(res, pathname, isHead) {
  const asset = STATIC_ASSETS.get(pathname);
  if (!asset) {
    return false;
  }

  const filePath = path.join(PUBLIC_DIR, asset.file);
  const content = fs.readFileSync(filePath);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': asset.contentType,
    'Content-Length': content.byteLength,
  });
  res.end(isHead ? undefined : content);
  return true;
}

/**
 * CLI 引数を解析する。
 */
export function parseCliArgs(argv) {
  const allowDirs = [];
  let host = '127.0.0.1';
  let port = 8080;
  let sigilBin = 'sigil';
  let coordinatorTokenFile = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-dir') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--allow-dir にはディレクトリパスを指定してください');
      }
      allowDirs.push(value);
    } else if (arg === '--host') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--host にはホスト名を指定してください');
      }
      host = value;
    } else if (arg === '--port') {
      const value = argv[++i];
      const parsed = Number(value);
      if (!value || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`--port の値が不正です: ${value ?? ''}`);
      }
      port = parsed;
    } else if (arg === '--sigil-bin') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--sigil-bin には実行ファイルパスを指定してください');
      }
      sigilBin = value;
    } else if (arg === '--coordinator-token-file') {
      const value = argv[++i];
      if (!value) {
        throw new Error('--coordinator-token-file にはファイルパスを指定してください');
      }
      coordinatorTokenFile = value;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true, allowDirs, host, port, sigilBin, coordinatorTokenFile };
    } else {
      throw new Error(`不明なオプションです: ${arg}`);
    }
  }

  return { help: false, allowDirs, host, port, sigilBin, coordinatorTokenFile };
}

function writeCoordinatorTokenFile(filePath, token) {
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`司令塔トークンファイルにシンボリックリンクは指定できません: ${resolved}`);
    }
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
  fs.writeFileSync(resolved, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    fs.chmodSync(resolved, 0o600);
  }
  return resolved;
}

/**
 * 工房段 (iii-b) の HTTP サーバーを生成する。
 */
export function createAppServer({
  allowDirs = [],
  sigilBin = 'sigil',
  maxConcurrent = MAX_CONCURRENT_ANALYSES,
  timeoutMs = ANALYSIS_TIMEOUT_MS,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  maxFiles = MAX_SIGIL_FILES,
  maxTotalBytes = MAX_SCAN_TOTAL_BYTES,
  archiveBaseDir,
  archiveMaxBytes,
  archiveSegmentBytes,
  execMaxOutputBytes,
  archiveRetentionDays,
  adapters,
  maxConcurrentApprentices,
  killGraceMs,
  coordinatorToken,
  coordinatorTokenFile,
} = {}) {
  const registry = new WorkspaceRegistry(allowDirs);
  const limiter = new ConcurrencyLimiter(maxConcurrent);
  const checkStore = new CheckStore();
  const envToken = typeof process.env.ATELIER_COORDINATOR_TOKEN === 'string' && process.env.ATELIER_COORDINATOR_TOKEN.length > 0
    ? process.env.ATELIER_COORDINATOR_TOKEN
    : null;
  const token = coordinatorToken || envToken || crypto.randomBytes(32).toString('hex');
  let writtenTokenFile = null;

  const archiveStore = new ArchiveStore({
    ...(archiveBaseDir !== undefined ? { baseDir: archiveBaseDir } : {}),
    ...(archiveMaxBytes !== undefined ? { maxTotalBytes: archiveMaxBytes } : {}),
    ...(archiveSegmentBytes !== undefined ? { maxSegmentBytes: archiveSegmentBytes } : {}),
    ...(execMaxOutputBytes !== undefined ? { maxExecOutputBytes: execMaxOutputBytes } : {}),
    ...(archiveRetentionDays !== undefined ? { retentionDays: archiveRetentionDays } : {}),
  });

  for (const ws of registry.workspaces) {
    archiveStore.verifyWorkspaceOnStartup(ws.rootReal);
  }

  let coordinator = null;
  const apprenticeManager = new ApprenticeManager({
    archiveStore,
    adapters: adapters || createDefaultAdapters(),
    ...(maxConcurrentApprentices !== undefined ? { maxConcurrent: maxConcurrentApprentices } : {}),
    ...(killGraceMs !== undefined ? { killGraceMs } : {}),
    onCoordinatorEvent: (eventName, data) => {
      coordinator?.emitEvent(eventName, data);
    },
  });

  coordinator = new WorkshopCoordinator({
    registry,
    archiveStore,
    apprenticeManager,
  });

  const seatStreamRe = /^\/api\/workshop\/seats\/([^/]+)\/stream$/;
  const workshopSeatStopRe = /^\/api\/workshop\/seats\/([^/]+)\/stop$/;
  const coordinatorInstStatusRe = /^\/api\/coordinator\/instructions\/([^/]+)\/status$/;
  const coordinatorSeatStopRe = /^\/api\/coordinator\/seats\/([^/]+)\/stop$/;

  function allowedMethodsFor(pathname) {
    if (pathname === '/api/workshop-specs' || pathname === '/api/workshop/instructions') {
      return ['GET', 'HEAD', 'POST'];
    }
    if (
      pathname === '/api/workshop/decisions' ||
      workshopSeatStopRe.test(pathname) ||
      pathname === '/api/coordinator/records' ||
      pathname === '/api/coordinator/guardrail/evaluate' ||
      pathname === '/api/coordinator/seats/spawn' ||
      coordinatorInstStatusRe.test(pathname) ||
      coordinatorSeatStopRe.test(pathname)
    ) {
      return ['POST'];
    }
    if (
      pathname === '/api/archive/records' ||
      pathname === '/api/archive/verify' ||
      seatStreamRe.test(pathname) ||
      pathname === '/api/coordinator/events' ||
      pathname === '/api/workshop/seats'
    ) {
      return ['GET', 'HEAD'];
    }
    return ['GET', 'HEAD'];
  }

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const isHead = method === 'HEAD';

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      sendJson(
        res,
        400,
        { error: { code: 'BAD_REQUEST', message: 'リクエスト URL が不正です' } },
        { isHead, maxResponseBytes },
      );
      return;
    }

    const pathname = url.pathname;
    const workshopRoute = pathname === '/api/workshop-specs';
    const allowedMethods = allowedMethodsFor(pathname);

    if (!allowedMethods.includes(method)) {
      const body = JSON.stringify({
        error: {
          code: 'METHOD_NOT_ALLOWED',
          message: 'このエンドポイントでは指定されたメソッドを利用できません',
        },
      });
      res.writeHead(405, {
        ...SECURITY_HEADERS,
        Allow: allowedMethods.join(', '),
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
      });
      res.end(body);
      return;
    }

    try {
      // ── 司令塔向けエンドポイント（/api/coordinator/*: Bearer 認証必須） ──
      if (pathname.startsWith('/api/coordinator/')) {
        verifyCoordinatorAuth(req, token);

        if (pathname === '/api/coordinator/events' && method === 'GET') {
          coordinator.attachCoordinatorEvents(req, res);
          return;
        }

        const statusMatch = coordinatorInstStatusRe.exec(pathname);
        if (statusMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = coordinator.updateInstructionStatus(decodeURIComponent(statusMatch[1]), body);
          sendJson(res, 200, updated, { maxResponseBytes });
          return;
        }

        if (pathname === '/api/coordinator/guardrail/evaluate' && method === 'POST') {
          const body = await readJsonBody(req);
          const evaluation = coordinator.evaluateOperation({
            workspaceId: body.workspaceId,
            instructionId: body.instructionId ?? null,
            operation: body.operation,
            summary: body.summary ?? null,
            approvalId: body.approvalId ?? null,
          });
          const statusCode = evaluation.decision === GUARDRAIL_DECISIONS.AWAITING_MASTER ? 202 : 200;
          sendJson(res, statusCode, evaluation, { maxResponseBytes });
          return;
        }

        if (pathname === '/api/coordinator/records' && method === 'POST') {
          const body = await readJsonBody(req);
          const record = coordinator.appendCoordinatorRecord(body);
          sendJson(res, 201, record, { maxResponseBytes });
          return;
        }

        if (pathname === '/api/coordinator/seats/spawn' && method === 'POST') {
          const body = await readJsonBody(req);
          const ws = coordinator.resolveWorkspaceStrict(body.workspaceId);
          const evalResult = coordinator.evaluateOperation({
            workspaceId: ws.id,
            instructionId: body.instructionId ?? null,
            operation: body.operation,
            summary: body.summary ?? null,
            approvalId: body.approvalId ?? null,
          });
          if (evalResult.decision === GUARDRAIL_DECISIONS.AWAITING_MASTER) {
            sendJson(res, 202, evalResult, { maxResponseBytes });
            return;
          }
          const seat = apprenticeManager.spawnSeat({
            adapterId: body.adapterId,
            workspace: ws,
            instructionId: body.instructionId ?? null,
            lane: body.lane ?? null,
            taskPrompt: body.taskPrompt,
            characterId: body.characterId,
            timeoutMs: body.timeoutMs,
          });
          sendJson(res, 201, seat, { maxResponseBytes });
          return;
        }

        const stopMatch = coordinatorSeatStopRe.exec(pathname);
        if (stopMatch && method === 'POST') {
          const seat = apprenticeManager.stopSeat(decodeURIComponent(stopMatch[1]), {
            reason: 'coordinator_stop',
            forcedStop: true,
          });
          sendJson(res, 200, seat, { maxResponseBytes });
          return;
        }

        sendJson(
          res,
          404,
          { error: { code: 'NOT_FOUND', message: '指定されたエンドポイントは存在しません' } },
          { isHead, maxResponseBytes },
        );
        return;
      }

      // ── 地下 1 階「記録庫」閲覧 API（読み取り専用） ──
      if (pathname === '/api/archive/records') {
        const ws = coordinator.resolveWorkspaceStrict(url.searchParams.get('workspace'));
        const result = archiveStore.query(ws.rootReal, {
          runId: url.searchParams.get('runId') || undefined,
          seatId: url.searchParams.get('seatId') || undefined,
          kind: url.searchParams.get('kind') || undefined,
          from: url.searchParams.get('from') || undefined,
          to: url.searchParams.get('to') || undefined,
          cursor: url.searchParams.get('cursor') || undefined,
          limit: url.searchParams.get('limit') || undefined,
        });
        sendJson(res, 200, result, { isHead, maxResponseBytes });
        return;
      }

      if (pathname === '/api/archive/verify') {
        const ws = coordinator.resolveWorkspaceStrict(url.searchParams.get('workspace'));
        const result = archiveStore.verify(ws.rootReal);
        sendJson(res, 200, result, { isHead, maxResponseBytes });
        return;
      }

      // ── 親方 UI 向け工房 API（/api/workshop/*） ──
      if (pathname === '/api/workshop/instructions') {
        if (method === 'POST') {
          verifyMasterActionHeaders(req);
          const body = await readJsonBody(req);
          const instruction = coordinator.createInstruction(body);
          sendJson(res, 201, instruction, { maxResponseBytes });
          return;
        }
        const instructions = coordinator.listInstructions(url.searchParams.get('workspace'));
        sendJson(res, 200, { instructions }, { isHead, maxResponseBytes });
        return;
      }

      if (pathname === '/api/workshop/decisions' && method === 'POST') {
        verifyMasterActionHeaders(req);
        const body = await readJsonBody(req);
        const decision = coordinator.recordMasterDecision(body);
        sendJson(res, 200, decision, { maxResponseBytes });
        return;
      }

      if (pathname === '/api/workshop/seats') {
        const ws = coordinator.resolveWorkspaceStrict(url.searchParams.get('workspace'));
        sendJson(res, 200, { seats: apprenticeManager.listSeats(ws.id) }, { isHead, maxResponseBytes });
        return;
      }

      const streamMatch = seatStreamRe.exec(pathname);
      if (streamMatch && method === 'GET') {
        apprenticeManager.attachSeatStream(decodeURIComponent(streamMatch[1]), req, res);
        return;
      }

      const workshopStopMatch = workshopSeatStopRe.exec(pathname);
      if (workshopStopMatch && method === 'POST') {
        verifyMasterActionHeaders(req);
        const seatId = decodeURIComponent(workshopStopMatch[1]);
        const seat = apprenticeManager.stopSeat(seatId, {
          reason: 'master_stop',
          forcedStop: true,
        });
        sendJson(res, 200, seat, { maxResponseBytes });
        return;
      }

      if (workshopRoute) {
        const ws = registry.get(url.searchParams.get('workspace'));
        const id = url.searchParams.get('id');
        if (method === 'POST') {
          if ([...url.searchParams.keys()].some((key) => key !== 'workspace')) {
            throw new HttpError(400, '確定時はワークスペースだけを指定してください', 'INVALID_WORKSHOP_SPEC');
          }
          const spec = await readWorkshopSpec(req);
          sendJson(res, 201, confirmWorkshopSpec(ws.rootReal, spec), { maxResponseBytes });
        } else {
          const payload = id === null
            ? { specs: listWorkshopSpecs(ws.rootReal) }
            : getWorkshopSpec(ws.rootReal, id);
          sendJson(res, 200, payload, { isHead, maxResponseBytes });
        }
        return;
      }
      if (pathname === '/api/health') {
        sendJson(
          res,
          200,
          {
            status: 'ok',
            stage: 'stage-3-prototype',
            provisional: true,
            note: '段3 先行原型（暫定構成: 仕様表示＋仕様差分＋検証結果）。段4 で ADR 0043 正本の Sigil 製構成へ移行します。',
            workspaces: registry.listPublic(),
            limits: {
              maxConcurrent,
              timeoutMs,
              maxResponseBytes,
              maxFiles,
              maxTotalBytes,
            },
          },
          { isHead, maxResponseBytes },
        );
        return;
      }

      if (pathname === '/api/spec-tree') {
        const ws = registry.get(url.searchParams.get('workspace'));
        const release = limiter.acquireOrThrow();
        try {
          const deadline = Date.now() + timeoutMs;
          const scan = scanWorkspaceSigilFiles(ws.rootReal, { maxFiles, maxTotalBytes });
          const modules = [];
          const payload = {
            provisional: true,
            stage: 'stage-1-prototype',
            workspace: { id: ws.id, name: ws.name },
            truncated: scan.truncated,
            truncateReason: scan.truncateReason,
            totalFiles: scan.files.length,
            totalBytes: scan.totalBytes,
            modules,
          };
          const maxResponseMiB = Math.floor(maxResponseBytes / (1024 * 1024));
          let cumulativeBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
          if (cumulativeBytes > maxResponseBytes) {
            throw new HttpError(
              413,
              `JSON レスポンスサイズが上限（${maxResponseMiB} MiB）を超過しました`,
              'RESPONSE_TOO_LARGE',
            );
          }

          for (const file of scan.files) {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              throw new HttpError(
                504,
                `sigil spec の実行がタイムアウトしました（上限 ${Math.floor(timeoutMs / 1000)} 秒）`,
                'ANALYSIS_TIMEOUT',
              );
            }
            const remainingBytes = maxResponseBytes - cumulativeBytes;
            if (remainingBytes <= 0) {
              throw new HttpError(
                413,
                `JSON レスポンスサイズが上限（${maxResponseMiB} MiB）を超過しました`,
                'RESPONSE_TOO_LARGE',
              );
            }

            let moduleEntry;
            try {
              const spec = await runSigilSpec({
                sigilBin,
                rootDir: ws.rootReal,
                absFilePath: file.absPath,
                timeoutMs: remainingMs,
                maxBuffer: remainingBytes,
              });
              moduleEntry = {
                path: file.relPath,
                ok: true,
                spec,
              };
            } catch (err) {
              if (err instanceof HttpError && (err.statusCode === 504 || err.statusCode === 413)) {
                throw err;
              }
              moduleEntry = {
                path: file.relPath,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }

            const entryBytes =
              Buffer.byteLength(JSON.stringify(moduleEntry), 'utf8') + (modules.length > 0 ? 1 : 0);
            if (cumulativeBytes + entryBytes > maxResponseBytes) {
              throw new HttpError(
                413,
                `JSON レスポンスサイズが上限（${maxResponseMiB} MiB）を超過しました`,
                'RESPONSE_TOO_LARGE',
              );
            }
            cumulativeBytes += entryBytes;
            modules.push(moduleEntry);
          }

          sendJson(res, 200, payload, { isHead, maxResponseBytes });
        } finally {
          release();
        }
        return;
      }

      if (pathname === '/api/snapshots') {
        const ws = registry.get(url.searchParams.get('workspace'));
        const listing = listWorkspaceDirs(ws.rootReal);
        sendJson(
          res,
          200,
          {
            provisional: true,
            stage: 'stage-2-prototype',
            workspace: { id: ws.id, name: ws.name },
            truncated: listing.truncated,
            snapshots: listing.dirs,
          },
          { isHead, maxResponseBytes },
        );
        return;
      }

      if (pathname === '/api/spec-diff') {
        const ws = registry.get(url.searchParams.get('workspace'));
        const snapA = resolveSafeSnapshotDir(ws.rootReal, url.searchParams.get('a'));
        const snapB = resolveSafeSnapshotDir(ws.rootReal, url.searchParams.get('b'));
        const release = limiter.acquireOrThrow();
        try {
          const deadline = Date.now() + timeoutMs;
          const maxResponseMiB = Math.floor(maxResponseBytes / (1024 * 1024));

          const tooLarge = () =>
            new HttpError(
              413,
              `JSON レスポンスサイズが上限（${maxResponseMiB} MiB）を超過しました`,
              'RESPONSE_TOO_LARGE',
            );

          // 先に両方を走査する。どちらかが上限で打ち切られたら、収集した一覧に無いことは
          // 「そのスナップショットにファイルが無い」ことを意味しないので、不完全な比較は拒否する（誤った追加・削除の報告を防ぐ）
          const scanA = scanWorkspaceSigilFiles(snapA.absPath, { maxFiles, maxTotalBytes });
          const scanB = scanWorkspaceSigilFiles(snapB.absPath, { maxFiles, maxTotalBytes });
          const cut = [
            [snapA, scanA],
            [snapB, scanB],
          ].filter(([, scan]) => scan.truncated);
          if (cut.length > 0) {
            throw new HttpError(
              422,
              `走査上限に達したため、比較できません（不完全な一覧では追加・削除を判定できません）: ${cut
                .map(([snap, scan]) => `${snap.relPath}（${scan.truncateReason}）`)
                .join(' / ')}`,
              'SNAPSHOT_SCAN_TRUNCATED',
            );
          }

          // 2 つのスナップショットで解析結果の累積量を数え、応答の上限を収集の途中でも守る（/api/spec-tree と同じ方針）
          let cumulativeBytes = 0;
          const collect = async (snap, scan) => {
            const modules = [];
            for (const file of scan.files) {
              const remainingMs = deadline - Date.now();
              if (remainingMs <= 0) {
                throw new HttpError(
                  504,
                  `sigil spec の実行がタイムアウトしました（上限 ${Math.floor(timeoutMs / 1000)} 秒）`,
                  'ANALYSIS_TIMEOUT',
                );
              }
              const remainingBytes = maxResponseBytes - cumulativeBytes;
              if (remainingBytes <= 0) {
                throw tooLarge();
              }
              let entry;
              try {
                const spec = await runSigilSpec({
                  sigilBin,
                  rootDir: snap.absPath,
                  absFilePath: file.absPath,
                  timeoutMs: remainingMs,
                  maxBuffer: remainingBytes,
                });
                entry = { path: file.relPath, ok: true, spec };
              } catch (err) {
                if (err instanceof HttpError && (err.statusCode === 504 || err.statusCode === 413)) {
                  throw err;
                }
                entry = {
                  path: file.relPath,
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                };
              }
              cumulativeBytes += Buffer.byteLength(JSON.stringify(entry), 'utf8');
              if (cumulativeBytes > maxResponseBytes) {
                throw tooLarge();
              }
              modules.push(entry);
            }
            return {
              modules,
              info: {
                path: snap.relPath,
                total_files: scan.files.length,
                total_bytes: scan.totalBytes,
                truncated: scan.truncated,
                truncate_reason: scan.truncateReason,
              },
            };
          };

          // 並行解析数の上限を守るため、2 つのスナップショットは順に解析する（1 リクエスト = 同時 1 プロセス）
          const resultA = await collect(snapA, scanA);
          const resultB = await collect(snapB, scanB);
          const diff = diffSnapshots(resultA.modules, resultB.modules);

          const payload = {
            provisional: true,
            stage: 'stage-2-prototype',
            workspace: { id: ws.id, name: ws.name },
            snapshot_a: resultA.info,
            snapshot_b: resultB.info,
            ...diff,
          };
          if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxResponseBytes) {
            throw new HttpError(
              413,
              `JSON レスポンスサイズが上限（${maxResponseMiB} MiB）を超過しました`,
              'RESPONSE_TOO_LARGE',
            );
          }
          sendJson(res, 200, payload, { isHead, maxResponseBytes });
        } finally {
          release();
        }
        return;
      }

      if (pathname === '/api/check-result' || pathname === '/api/check-run') {
        const ws = registry.get(url.searchParams.get('workspace'));
        const resolved = resolveSafeSigilPath(ws.rootReal, url.searchParams.get('path'));
        const run = pathname === '/api/check-run';
        const release = limiter.acquireOrThrow();
        try {
          // 指紋は許可ワークスペース内の全 .sigil から作る（`use` の先の変更でも陳腐化を検出するため）。
          // 走査が除外するディレクトリ（target・node_modules・.git）内のファイルを検査した場合も、対象自身は必ず含める
          const computeFingerprint = () => {
            const scan = scanWorkspaceSigilFiles(ws.rootReal, { maxFiles, maxTotalBytes });
            if (scan.truncated) {
              throw new HttpError(
                422,
                `走査上限に達したため、陳腐化を判定できません: ${scan.truncateReason}`,
                'SNAPSHOT_SCAN_TRUNCATED',
              );
            }
            if (scan.files.some((f) => f.absPath === resolved.absPath)) {
              return fingerprintFiles(scan.files);
            }
            // 追加する対象にも走査と同じ上限（ファイル数・総バイト数）を適用する。読む前にサイズで判定する
            const extraBytes = fs.statSync(resolved.absPath).size;
            if (scan.files.length + 1 > maxFiles || scan.totalBytes + extraBytes > maxTotalBytes) {
              throw new HttpError(
                422,
                '走査上限に達したため、陳腐化を判定できません: 除外ディレクトリ内の対象を加えると上限を超えます',
                'SNAPSHOT_SCAN_TRUNCATED',
              );
            }
            return fingerprintFiles([...scan.files, { relPath: resolved.relPath, absPath: resolved.absPath }]);
          };
          const fingerprint = computeFingerprint();
          const key = `${ws.id}\0${resolved.relPath}`;
          if (run) {
            // 検査は sigil check --json の実行だけ。--trust-base は付けず、ワークスペースへは何も書かない
            const checkJson = await runSigilCheck({
              sigilBin,
              rootDir: ws.rootReal,
              absFilePath: resolved.absPath,
              timeoutMs,
              maxBuffer: maxResponseBytes,
            });
            const timestamp = new Date().toISOString();
            // 実行前の指紋で保管する。実行中にソースが変わっていれば、直後の比較で陳腐化になる
            checkStore.set(key, {
              fingerprint,
              ok: checkJson.ok,
              timestamp,
              results: buildCheckResults(checkJson, { timestamp }),
            });
          }
          const view = presentCheck({ stored: checkStore.get(key), currentFingerprint: run ? computeFingerprint() : fingerprint });
          sendJson(
            res,
            200,
            {
              provisional: true,
              stage: 'stage-3-prototype',
              workspace: { id: ws.id, name: ws.name },
              path: resolved.relPath,
              check_kinds: CHECK_KINDS,
              check_statuses: CHECK_STATUSES,
              ...view,
            },
            { isHead, maxResponseBytes },
          );
        } finally {
          release();
        }
        return;
      }

      if (pathname === '/api/sumitsubo') {
        // 検品室「部品検査（墨壺）」: sumitsubo/<部品>/ の JSON を読み取り専用で返す（署名は再検証しない）
        const ws = registry.get(url.searchParams.get('workspace'));
        const loaded = loadSumitsuboParts(ws.rootReal);
        sendJson(
          res,
          200,
          {
            provisional: true,
            stage: 'sumitsubo-stage-4',
            workspace: { id: ws.id, name: ws.name },
            dir: 'sumitsubo',
            note: 'Atelier は署名を再検証しません。attest.py verify の結果を表示し、今のファイルと合わない結果は未検証と表示します。',
            ...loaded,
          },
          { isHead, maxResponseBytes },
        );
        return;
      }

      if (pathname === '/api/karakuri-bundle') {
        // 検品室「連携束（Karakuri）」: karakuri/<束>/ を読み取り専用で検証して返す（署名は検証しない）。
        // 束の検証に失敗した束、出所証明の扱いで遮断した束は、中身（仕様・検査結果）を返さず理由だけを返す。
        const ws = registry.get(url.searchParams.get('workspace'));
        const loaded = loadKarakuriBundles(ws.rootReal, { now: Date.now() });
        sendJson(
          res,
          200,
          {
            provisional: true,
            stage: 'karakuri-stage-4-4',
            workspace: { id: ws.id, name: ws.name },
            dir: 'karakuri',
            note: 'Atelier は署名を検証しません。束の検証（結び付け 1〜5）と、forge-attest verify の結果の照合だけを行い、遮断した束の中身は返しません。verified は検査した範囲の結果で、全域の保証ではありません。',
            ...loaded,
          },
          { isHead, maxResponseBytes },
        );
        return;
      }

      if (pathname === '/api/spec') {
        const ws = registry.get(url.searchParams.get('workspace'));
        const rawPath = url.searchParams.get('path');
        const resolved = resolveSafeSigilPath(ws.rootReal, rawPath);
        const release = limiter.acquireOrThrow();
        try {
          const spec = await runSigilSpec({
            sigilBin,
            rootDir: ws.rootReal,
            absFilePath: resolved.absPath,
            timeoutMs,
            maxBuffer: maxResponseBytes,
          });
          sendJson(
            res,
            200,
            {
              provisional: true,
              stage: 'stage-1-prototype',
              workspace: { id: ws.id, name: ws.name },
              path: resolved.relPath,
              spec,
            },
            { isHead, maxResponseBytes },
          );
        } finally {
          release();
        }
        return;
      }

      if (sendStaticAsset(res, pathname, isHead)) {
        return;
      }

      sendJson(
        res,
        404,
        { error: { code: 'NOT_FOUND', message: '指定されたエンドポイントは存在しません' } },
        { isHead, maxResponseBytes },
      );
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(
          res,
          err.statusCode,
          { error: { code: err.code, message: err.message } },
          { isHead, maxResponseBytes },
        );
        return;
      }
      sendJson(
        res,
        500,
        { error: { code: 'INTERNAL_ERROR', message: '内部エラーが発生しました' } },
        { isHead, maxResponseBytes },
      );
    }
  });

  server.coordinatorToken = token;
  server.coordinatorTokenFile = null;
  server.archiveStore = archiveStore;
  server.apprenticeManager = apprenticeManager;
  server.coordinator = coordinator;

  server.on('listening', () => {
    if (coordinatorTokenFile && !writtenTokenFile) {
      writtenTokenFile = writeCoordinatorTokenFile(coordinatorTokenFile, token);
      server.coordinatorTokenFile = writtenTokenFile;
    }
  });

  const closeAllSseConnections = () => {
    for (const res of coordinator.sseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    coordinator.sseClients.clear();
    apprenticeManager.closeAllSubscribers();
  };

  const cleanupTokenFile = () => {
    if (writtenTokenFile) {
      try {
        const current = fs.readFileSync(writtenTokenFile, 'utf8').trim();
        if (current === token) {
          fs.unlinkSync(writtenTokenFile);
        }
      } catch {
        // ignore
      }
    }
  };

  let shutdownPromise = null;
  server.shutdown = () => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      // server.close() の完了を待つ前に SSE 接続と見習い停止を開始する
      closeAllSseConnections();
      const stopPromise = apprenticeManager.stopAllAndWait();
      const closePromise = new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
      await Promise.all([closePromise, stopPromise]);
      // 処理中要求から万一追加された席があっても確実に停止・記録完了を待つ
      await apprenticeManager.stopAllAndWait();
      cleanupTokenFile();
    })();
    return shutdownPromise;
  };

  server.on('close', () => {
    closeAllSseConnections();
    apprenticeManager.stopAll();
    cleanupTokenFile();
  });

  return server;
}

function printUsage() {
  console.log(`Sigil Atelier 先行原型（段1 仕様表示＋段2 仕様差分＋段3 検証結果・工房段 (iii-b)）

使い方:
  node src/server.mjs [オプション]

オプション:
  --allow-dir <dir>                許可するワークスペースディレクトリ（複数指定可、未指定時はカレントディレクトリ）
  --host <host>                    待ち受けホスト（既定: 127.0.0.1）
  --port <port>                    待ち受けポート（既定: 8080）
  --sigil-bin <path>               sigil 実行ファイルのパス（既定: sigil）
  --coordinator-token-file <path>  司令塔認証トークンの書き出し先ファイル（0600 権限、既定: ~/.sigil-atelier/coordinator.token）
  -h, --help                       このヘルプを表示

環境変数:
  ATELIER_COORDINATOR_TOKEN        司令塔認証トークンを明示指定（未指定時はランダム生成）
  ATELIER_COORDINATOR_TOKEN_FILE   司令塔認証トークンの書き出し先ファイル
`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      printUsage();
      process.exit(0);
    }
    const tokenFilePath = args.coordinatorTokenFile
      || process.env.ATELIER_COORDINATOR_TOKEN_FILE
      || path.join(os.homedir(), '.sigil-atelier', 'coordinator.token');
    const server = createAppServer({
      allowDirs: args.allowDirs,
      sigilBin: args.sigilBin,
      coordinatorToken: process.env.ATELIER_COORDINATOR_TOKEN || undefined,
      coordinatorTokenFile: tokenFilePath,
    });
    const shutdown = () => {
      server.shutdown().finally(() => process.exit(0));
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    server.listen(args.port, args.host, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : args.port;
      console.log(`Sigil Atelier 先行原型（工房段 (iii-b)）を起動しました: http://${args.host}:${boundPort}`);
      if (server.coordinatorTokenFile) {
        console.log(`司令塔トークンファイル（0600）: ${server.coordinatorTokenFile}`);
      }
    });
  } catch (err) {
    console.error(`起動エラー: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
