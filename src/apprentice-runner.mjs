import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { HttpError } from './security.mjs';

export const DEFAULT_MAX_CONCURRENT_APPRENTICES = 4;
export const DEFAULT_APPRENTICE_TIMEOUT_MS = 10 * 60 * 1000; // 10 分
export const DEFAULT_KILL_GRACE_MS = 5_000; // 5 秒

const FORBIDDEN_ENV_KEYS = new Set([
  'ATELIER_ARCHIVE_DIR',
  'ATELIER_COORDINATOR_TOKEN',
]);

const DEFAULT_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'USER', 'TMPDIR'];

export function createDefaultAdapters() {
  return [
    {
      id: 'claude',
      family: 'claude',
      command: 'claude',
      buildArgs: (task) => ['-p', task.taskPrompt],
      envAllowlist: [...DEFAULT_ENV_ALLOWLIST],
      defaultTimeoutMs: DEFAULT_APPRENTICE_TIMEOUT_MS,
    },
    {
      id: 'codex',
      family: 'codex',
      command: 'codex',
      buildArgs: (task) => ['exec', task.taskPrompt],
      envAllowlist: [...DEFAULT_ENV_ALLOWLIST],
      defaultTimeoutMs: DEFAULT_APPRENTICE_TIMEOUT_MS,
    },
    {
      id: 'agy',
      family: 'agy',
      command: 'agy',
      buildArgs: (task) => ['-p', task.taskPrompt],
      envAllowlist: [...DEFAULT_ENV_ALLOWLIST],
      defaultTimeoutMs: DEFAULT_APPRENTICE_TIMEOUT_MS,
    },
  ];
}

function buildFilteredEnv(allowlist, sourceEnv = process.env) {
  const filtered = {};
  const list = Array.isArray(allowlist) ? allowlist : DEFAULT_ENV_ALLOWLIST;
  for (const key of list) {
    if (FORBIDDEN_ENV_KEYS.has(key)) {
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(sourceEnv, key) && sourceEnv[key] !== undefined) {
      filtered[key] = sourceEnv[key];
    }
  }
  return filtered;
}

/**
 * 見習いプロセスの起動・監視・停止・生出力配信を管理する（設計書 3.4 / 4 章）。
 * stdin への書き込み手段は一切提供しない。
 */
export class ApprenticeManager {
  constructor({
    archiveStore,
    adapters = createDefaultAdapters(),
    maxConcurrent = Number(process.env.MAX_CONCURRENT_APPRENTICES) || DEFAULT_MAX_CONCURRENT_APPRENTICES,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    onCoordinatorEvent = () => {},
  }) {
    this.archiveStore = archiveStore;
    this.adapters = new Map();
    for (const adapter of adapters) {
      this.registerAdapter(adapter);
    }
    this.maxConcurrent = Math.max(1, Number(maxConcurrent) || DEFAULT_MAX_CONCURRENT_APPRENTICES);
    this.killGraceMs = killGraceMs;
    this.onCoordinatorEvent = onCoordinatorEvent;
    this.seats = new Map();
    this.activeSeatIds = new Set();
  }

  registerAdapter(adapter) {
    if (!adapter || typeof adapter.id !== 'string' || typeof adapter.command !== 'string' || typeof adapter.buildArgs !== 'function') {
      throw new Error('ApprenticeAdapter の定義が不正です');
    }
    this.adapters.set(adapter.id, adapter);
  }

  listAdapters() {
    return [...this.adapters.values()].map(({ id, family, command, envAllowlist, defaultTimeoutMs }) => ({
      id,
      family,
      command,
      envAllowlist: [...(envAllowlist || [])],
      defaultTimeoutMs: defaultTimeoutMs || DEFAULT_APPRENTICE_TIMEOUT_MS,
    }));
  }

  listSeats(workspaceId = null) {
    const out = [];
    for (const seat of this.seats.values()) {
      if (workspaceId && seat.workspaceId !== workspaceId) {
        continue;
      }
      out.push(this.#publicSeat(seat));
    }
    return out;
  }

  getSeat(seatId) {
    const seat = this.seats.get(seatId);
    if (!seat) {
      throw new HttpError(404, `指定された席が見つかりません: ${seatId}`, 'SEAT_NOT_FOUND');
    }
    return seat;
  }

  #publicSeat(seat) {
    return {
      seatId: seat.seatId,
      runId: seat.runId,
      adapterId: seat.adapterId,
      family: seat.family,
      workspaceId: seat.workspaceId,
      instructionId: seat.instructionId,
      lane: seat.lane,
      characterId: seat.characterId,
      status: seat.status,
      startedAt: seat.startedAt,
      endedAt: seat.endedAt,
      exitCode: seat.exitCode,
      signal: seat.signal,
      timedOut: seat.timedOut,
      forcedStop: seat.forcedStop,
      outputLimitExceeded: seat.outputLimitExceeded,
      outputBytes: seat.outputBytes,
    };
  }

  /**
   * 見習い席を起動する。
   */
  spawnSeat({
    adapterId,
    workspace,
    instructionId = null,
    lane = null,
    taskPrompt,
    characterId,
    timeoutMs,
  }) {
    if (this.shuttingDown) {
      throw new HttpError(503, 'サーバー終了処理中のため新規の見習いを起動できません', 'SERVER_SHUTTING_DOWN');
    }
    const adapter = this.adapters.get(adapterId);
    if (!adapter) {
      throw new HttpError(400, `未登録のアダプタです: ${adapterId}`, 'UNKNOWN_ADAPTER');
    }
    if (typeof taskPrompt !== 'string' || taskPrompt.trim().length === 0) {
      throw new HttpError(400, 'taskPrompt は必須です', 'INVALID_TASK_PROMPT');
    }
    if (typeof characterId !== 'string' || characterId.trim().length === 0) {
      throw new HttpError(400, 'characterId は必須です', 'INVALID_CHARACTER_ID');
    }

    // 記録庫容量上限（100% 超過時はフェイルクローズで新規 CLI 実行を停止）
    const archiveStatus = this.archiveStore.getStatus(workspace.rootReal);
    if (archiveStatus.full) {
      this.onCoordinatorEvent('archive_capacity_exceeded', {
        workspaceId: workspace.id,
        workspaceKey: archiveStatus.workspaceKey,
        totalBytes: archiveStatus.totalBytes,
        maxTotalBytes: archiveStatus.maxTotalBytes,
      });
      throw new HttpError(
        507,
        '記録庫の容量上限（100%）に達したため新規 CLI 実行を停止しました。親方の承認による退避・整理が必要です',
        'ARCHIVE_CAPACITY_EXCEEDED',
      );
    }

    // 同時実行数上限チェック（超過時は 429）
    if (this.activeSeatIds.size >= this.maxConcurrent) {
      throw new HttpError(
        429,
        `見習いの同時実行上限（${this.maxConcurrent}）を超過しました`,
        'TOO_MANY_CONCURRENT_APPRENTICES',
      );
    }

    const seatId = `seat-${randomUUID()}`;
    const runId = `run-${randomUUID()}`;
    const args = adapter.buildArgs({
      seatId,
      runId,
      workspaceId: workspace.id,
      instructionId,
      lane,
      taskPrompt,
      characterId,
    });
    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
      throw new HttpError(500, 'アダプタの引数生成結果が不正です', 'INVALID_ADAPTER_ARGS');
    }

    const filteredEnv = buildFilteredEnv(adapter.envAllowlist);
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, adapter.defaultTimeoutMs || DEFAULT_APPRENTICE_TIMEOUT_MS)
      : (adapter.defaultTimeoutMs || DEFAULT_APPRENTICE_TIMEOUT_MS);

    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();

    // 監査されない実行を防ぐため、プロセス起動前に exec_start を確実に記録する
    this.archiveStore.append(workspace.rootReal, {
      kind: 'exec_start',
      actor: `apprentice:${seatId}`,
      runId,
      instructionId,
      payload: {
        seatId,
        adapterId: adapter.id,
        family: adapter.family,
        characterId,
        command: adapter.command,
        args,
        cwd: workspace.rootReal,
        envNames: Object.keys(filteredEnv),
      },
    });

    // 設計書 3.4: shell: false, stdio: ['ignore', 'pipe', 'pipe'] を厳守
    // POSIX 環境ではプロセスグループを作成し、停止時に子孫プロセスごと終了できるようにする
    const useProcessGroup = process.platform !== 'win32';
    const child = spawn(adapter.command, args, {
      shell: false,
      cwd: workspace.rootReal,
      env: filteredEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: useProcessGroup,
    });

    let resolveDone = () => {};
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const seat = {
      seatId,
      runId,
      adapterId: adapter.id,
      family: adapter.family,
      workspaceId: workspace.id,
      workspaceRootReal: workspace.rootReal,
      instructionId,
      lane,
      characterId,
      status: 'running',
      startedAt,
      startedAtMs,
      endedAt: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      forcedStop: false,
      outputLimitExceeded: false,
      outputBytes: 0,
      chunkSeq: 0,
      child,
      useProcessGroup,
      timeoutTimer: null,
      killTimer: null,
      recentChunks: [],
      subscribers: new Set(),
      finished: false,
      donePromise,
      resolveDone,
    };

    this.seats.set(seatId, seat);
    this.activeSeatIds.add(seatId);

    const handleChunk = (streamName, chunk) => {
      const text = chunk.toString('utf8');
      seat.chunkSeq += 1;
      seat.outputBytes += chunk.length;

      const chunkEvent = {
        seatId,
        runId,
        stream: streamName,
        chunkSeq: seat.chunkSeq,
        data: text,
      };

      // 直近チャンクをメモリに保持（最大 200 チャンク）して途中接続の閲覧者にも見せる
      seat.recentChunks.push(chunkEvent);
      if (seat.recentChunks.length > 200) {
        seat.recentChunks.shift();
      }

      try {
        this.archiveStore.append(workspace.rootReal, {
          kind: 'exec_output',
          actor: `apprentice:${seatId}`,
          runId,
          instructionId,
          payload: chunkEvent,
        });
      } catch {
        // 記録失敗は後続の検証で検知
      }

      this.#broadcastToSeatSubscribers(seat, 'output', chunkEvent);

      // 1 実行あたり生出力上限（既定 16 MiB）超過時はプロセスを停止
      if (!seat.outputLimitExceeded && seat.outputBytes > this.archiveStore.maxExecOutputBytes) {
        seat.outputLimitExceeded = true;
        try {
          this.archiveStore.append(workspace.rootReal, {
            kind: 'guardrail_event',
            actor: 'atelier',
            runId,
            instructionId,
            payload: {
              seatId,
              decision: 'deny',
              category: 'exec_output_limit_exceeded',
              reason: `1 実行あたりの生出力上限（${this.archiveStore.maxExecOutputBytes} バイト）を超過したため停止しました`,
              outputBytes: seat.outputBytes,
            },
          });
        } catch {
          // ignore
        }
        this.stopSeat(seatId, { reason: 'output_limit_exceeded', forcedStop: true });
      }
    };

    child.stdout?.on('data', (chunk) => handleChunk('stdout', chunk));
    child.stderr?.on('data', (chunk) => handleChunk('stderr', chunk));

    const finalize = (exitCode, signal, spawnError = null) => {
      if (seat.finished) {
        return;
      }
      seat.finished = true;
      this.activeSeatIds.delete(seatId);
      if (seat.timeoutTimer) {
        clearTimeout(seat.timeoutTimer);
        seat.timeoutTimer = null;
      }
      if (seat.killTimer) {
        clearTimeout(seat.killTimer);
        seat.killTimer = null;
      }

      const endedAtMs = Date.now();
      seat.endedAt = new Date(endedAtMs).toISOString();
      seat.exitCode = exitCode;
      seat.signal = signal;
      const durationMs = endedAtMs - seat.startedAtMs;

      if (seat.timedOut || seat.forcedStop || seat.outputLimitExceeded) {
        seat.status = 'stopped';
      } else if (spawnError || exitCode !== 0 || signal) {
        seat.status = 'failed';
      } else {
        seat.status = 'completed';
      }

      const endPayload = {
        seatId,
        exitCode,
        signal,
        durationMs,
        timedOut: seat.timedOut,
        forcedStop: seat.forcedStop,
        outputLimitExceeded: seat.outputLimitExceeded,
        ...(spawnError ? { error: spawnError.message } : {}),
      };

      try {
        this.archiveStore.append(workspace.rootReal, {
          kind: 'exec_end',
          actor: `apprentice:${seatId}`,
          runId,
          instructionId,
          payload: endPayload,
        });
      } catch {
        // ignore
      }

      this.#broadcastToSeatSubscribers(seat, 'end', endPayload);
      for (const res of seat.subscribers) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      seat.subscribers.clear();

      this.onCoordinatorEvent('seat_ended', {
        workspaceId: workspace.id,
        instructionId,
        ...endPayload,
        status: seat.status,
      });
      seat.resolveDone();
    };

    child.on('error', (err) => finalize(null, null, err));
    child.on('close', (code, signal) => finalize(code, signal, null));

    seat.timeoutTimer = setTimeout(() => {
      seat.timedOut = true;
      this.stopSeat(seatId, { reason: 'timeout', timedOut: true });
    }, effectiveTimeoutMs);
    if (seat.timeoutTimer.unref) {
      seat.timeoutTimer.unref();
    }

    return this.#publicSeat(seat);
  }

  /**
   * 実行中の見習い席を SIGTERM → 猶予（既定 5 秒）→ SIGKILL で停止する。
   */
  stopSeat(seatId, { reason = 'manual_stop', timedOut = false, forcedStop = true } = {}) {
    const seat = this.getSeat(seatId);
    if (seat.finished) {
      return this.#publicSeat(seat);
    }
    if (timedOut) {
      seat.timedOut = true;
    }
    if (forcedStop) {
      seat.forcedStop = true;
    }

    this.#signalSeatProcessTree(seat, 'SIGTERM');

    if (!seat.killTimer) {
      seat.killTimer = setTimeout(() => {
        if (!seat.finished) {
          this.#signalSeatProcessTree(seat, 'SIGKILL');
        }
      }, this.killGraceMs);
      if (seat.killTimer.unref) {
        seat.killTimer.unref();
      }
    }

    return {
      ...this.#publicSeat(seat),
      stopReason: reason,
    };
  }

  #signalSeatProcessTree(seat, signal) {
    if (seat.useProcessGroup && Number.isInteger(seat.child?.pid) && seat.child.pid > 0) {
      try {
        process.kill(-seat.child.pid, signal);
        return;
      } catch {
        // プロセスグループが既に終了している場合は直下プロセスへのフォールバックを試す
      }
    }
    try {
      seat.child.kill(signal);
    } catch {
      // already exited
    }
  }

  /**
   * 1 階「作業場」の読み取り専用 SSE ストリームへ接続する。
   */
  attachSeatStream(seatId, req, res) {
    const seat = this.getSeat(seatId);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });

    // 直近チャンクを再生
    for (const chunk of seat.recentChunks) {
      res.write(`event: output\ndata: ${JSON.stringify(chunk)}\n\n`);
    }

    if (seat.finished) {
      res.write(`event: end\ndata: ${JSON.stringify({
        seatId: seat.seatId,
        exitCode: seat.exitCode,
        signal: seat.signal,
        timedOut: seat.timedOut,
        forcedStop: seat.forcedStop,
        outputLimitExceeded: seat.outputLimitExceeded,
      })}\n\n`);
      res.end();
      return;
    }

    seat.subscribers.add(res);
    req.on('close', () => {
      seat.subscribers.delete(res);
    });
  }

  #broadcastToSeatSubscribers(seat, eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of seat.subscribers) {
      try {
        res.write(frame);
      } catch {
        seat.subscribers.delete(res);
      }
    }
  }

  /**
   * サーバー終了時に実行中の全見習いプロセスを停止する。
   */
  stopAll() {
    this.shuttingDown = true;
    for (const seatId of [...this.activeSeatIds]) {
      try {
        this.stopSeat(seatId, { reason: 'server_shutdown', forcedStop: true });
      } catch {
        // ignore
      }
    }
  }

  /**
   * 全席の SSE ストリーム購読を終了する。
   */
  closeAllSubscribers() {
    for (const seat of this.seats.values()) {
      for (const res of seat.subscribers) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      seat.subscribers.clear();
    }
  }

  /**
   * 実行中の全見習いプロセスを停止し、猶予超過時の強制終了および exec_end 記録の完了まで待つ。
   */
  async stopAllAndWait() {
    this.shuttingDown = true;
    const targetSeats = [];
    for (const seatId of [...this.activeSeatIds]) {
      const seat = this.seats.get(seatId);
      if (seat && !seat.finished) {
        targetSeats.push(seat);
      }
      try {
        this.stopSeat(seatId, { reason: 'server_shutdown', forcedStop: true });
      } catch {
        // ignore
      }
    }
    if (targetSeats.length === 0) {
      return;
    }

    // SIGTERM 無視時の killGraceMs 後の SIGKILL と close/exec_end 記録までイベントループを維持する
    const maxWaitMs = this.killGraceMs + 3_000;
    let fallbackTimer = null;
    try {
      await Promise.race([
        Promise.all(targetSeats.map((s) => s.donePromise)),
        new Promise((resolve) => {
          fallbackTimer = setTimeout(resolve, maxWaitMs);
        }),
      ]);
    } finally {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
      }
    }
  }
}
