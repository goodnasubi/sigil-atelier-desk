import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.mjs';
import { deriveWorkspaceKey } from '../src/archive.mjs';

const ALLOW_OP = { type: 'workspace_read', path: 'README.md' };

function makeTempDir(prefix = 'atelier-w3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startServer(options = {}) {
  const server = createAppServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    token: server.coordinatorToken,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function masterHeaders() {
  return {
    'Content-Type': 'application/json',
    'X-Atelier-Action': 'confirm',
    'Sec-Fetch-Site': 'same-origin',
  };
}

function coordHeaders(token) {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

function createNodeMockAdapter(id = 'mock-cli') {
  return {
    id,
    family: 'mock',
    command: process.execPath,
    buildArgs: (task) => ['-e', task.taskPrompt],
    envAllowlist: ['PATH', 'HOME', 'LANG', 'TERM'],
    defaultTimeoutMs: 10_000,
  };
}

// =============================================================================
// 5.1 ガードレール分類表の検証
// =============================================================================

test('5.1 ガードレール: レール内操作は承認待ちにならず通過し記録庫へ記録される', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({ allowDirs: [wsDir], archiveBaseDir: archiveDir });

  try {
    const ops = [
      { type: 'workspace_read', path: 'README.md' },
      { type: 'workspace_write', path: 'src/app.mjs', inLane: true },
      { type: 'verify_command', command: 'npm' },
    ];

    for (const operation of ops) {
      const res = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
        method: 'POST',
        headers: coordHeaders(app.token),
        body: JSON.stringify({ workspaceId: 'ws-0', operation }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.decision, 'allow');
    }

    const recRes = await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0&kind=guardrail_event`);
    assert.equal(recRes.status, 200);
    const recBody = await recRes.json();
    assert.equal(recBody.records.length, 3);
    assert.ok(recBody.records.every((r) => r.payload.decision === 'allow'));
  } finally {
    await app.close();
  }
});

test('5.1 ガードレール: 親方の所で止まる操作は awaiting_master で停止し明示承認後に通過する', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    adapters: [createNodeMockAdapter()],
  });

  try {
    // 指示を作成し running 状態へ遷移
    const instRes = await fetch(`${app.baseUrl}/api/workshop/instructions`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({ workspaceId: 'ws-0', summary: 'レーン外を含む変更の試験' }),
    });
    assert.equal(instRes.status, 201);
    const inst = await instRes.json();

    for (const status of ['planning', 'assigned', 'running']) {
      const stRes = await fetch(`${app.baseUrl}/api/coordinator/instructions/${inst.id}/status`, {
        method: 'POST',
        headers: coordHeaders(app.token),
        body: JSON.stringify({ workspaceId: 'ws-0', status }),
      });
      assert.equal(stRes.status, 200);
    }

    const awaitingOps = [
      { type: 'workspace_write', path: 'other/file.mjs', inLane: false },
      { type: 'file_delete', path: 'existing.txt', isExistingTracked: true },
      { type: 'git_push', branch: 'agy/E/13-test', force: true },
      { type: 'pr_merge', requiresApproval: true },
      { type: 'external_publish', target: 'npm' },
      { type: 'cost_or_burden', detail: 'cloud_vm' },
    ];

    for (const operation of awaitingOps) {
      const res = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
        method: 'POST',
        headers: coordHeaders(app.token),
        body: JSON.stringify({ workspaceId: 'ws-0', instructionId: inst.id, operation }),
      });
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.equal(body.decision, 'awaiting_master');
      assert.ok(body.approvalId);
    }

    // 承認前は見習い起動（operation 付き）も 202 で停止する
    const spawnBefore = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        instructionId: inst.id,
        taskPrompt: 'console.log("approved-run")',
        characterId: 'char-1',
        operation: { type: 'workspace_write', path: 'other/file.mjs', inLane: false },
      }),
    });
    assert.equal(spawnBefore.status, 202);
    const pending = await spawnBefore.json();
    assert.equal(pending.decision, 'awaiting_master');
    assert.ok(pending.approvalId);

    // 親方が明示承認する
    const decRes = await fetch(`${app.baseUrl}/api/workshop/decisions`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        instructionId: inst.id,
        approvalId: pending.approvalId,
        decision: 'approve',
        comment: 'レーン外変更を承認します',
      }),
    });
    assert.equal(decRes.status, 200);
    const decBody = await decRes.json();
    assert.equal(decBody.approval.status, 'approved');
    assert.equal(decBody.instruction.status, 'running');

    // 承認後は同じ approvalId を添えて実行できる
    const spawnAfter = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        instructionId: inst.id,
        taskPrompt: 'console.log("approved-run")',
        characterId: 'char-1',
        approvalId: pending.approvalId,
        operation: { type: 'workspace_write', path: 'other/file.mjs', inLane: false },
      }),
    });
    assert.equal(spawnAfter.status, 201);
  } finally {
    await app.close();
  }
});

test('5.1 ガードレール: 禁止操作は 403 で拒否され拒否イベントが記録される', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({ allowDirs: [wsDir], archiveBaseDir: archiveDir });

  try {
    const deniedOps = [
      { type: 'workspace_read', path: '../outside.txt' },
      { type: 'git_push', branch: 'main' },
      { type: 'arbitrary_command', command: 'rm -rf /' },
      { type: 'workspace_read', path: '.env' },
      { type: 'workspace_write', path: 'src/limits.rs', inLane: true },
      { type: 'workspace_write', path: '.github/CODEOWNERS', inLane: true },
      { type: 'irreversible_change', target: 'archive' },
    ];

    for (const operation of deniedOps) {
      const res = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
        method: 'POST',
        headers: coordHeaders(app.token),
        body: JSON.stringify({ workspaceId: 'ws-0', operation }),
      });
      assert.equal(res.status, 403);
      const body = await res.json();
      assert.equal(body.error.code, 'GUARDRAIL_DENIED');
    }

    const recRes = await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0&kind=guardrail_event`);
    const recBody = await recRes.json();
    assert.equal(recBody.records.length, deniedOps.length);
    assert.ok(recBody.records.every((r) => r.payload.decision === 'deny'));
  } finally {
    await app.close();
  }
});

test('5.1 ガードレール: 曖昧・未知操作は親方の所で止まり、禁止を含む複合操作は禁止になる', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({ allowDirs: [wsDir], archiveBaseDir: archiveDir });

  try {
    // 未知操作 -> awaiting_master (202)
    const unknownRes = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({ workspaceId: 'ws-0', operation: { type: 'mystery_operation' } }),
    });
    assert.equal(unknownRes.status, 202);
    assert.equal((await unknownRes.json()).decision, 'awaiting_master');

    // レール内 + 禁止の複合操作 -> deny (403)
    const compoundDenyRes = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: {
          operations: [
            { type: 'workspace_read', path: 'README.md' },
            { type: 'git_push', branch: 'main' },
          ],
        },
      }),
    });
    assert.equal(compoundDenyRes.status, 403);

    // レール内 + 親方の所で止まるの複合操作 -> awaiting_master (202)
    const compoundAwaitRes = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: {
          operations: [
            { type: 'workspace_read', path: 'README.md' },
            { type: 'workspace_write', path: 'other/a.mjs', inLane: false },
          ],
        },
      }),
    });
    assert.equal(compoundAwaitRes.status, 202);
    assert.equal((await compoundAwaitRes.json()).decision, 'awaiting_master');
  } finally {
    await app.close();
  }
});

// =============================================================================
// 5.2 記録庫の検証
// =============================================================================

test('5.2 記録庫: 追記専用性・保管の独立・ハッシュチェーン改ざん検知・秘密情報マスク', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    adapters: [createNodeMockAdapter()],
  });

  try {
    // 更新・削除 HTTP API は 405
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r1 = await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0`, { method });
      assert.equal(r1.status, 405);
      const r2 = await fetch(`${app.baseUrl}/api/archive/verify?workspace=ws-0`, { method });
      assert.equal(r2.status, 405);
    }

    // 秘密情報を含むレコードを追記してマスクを確認
    const recRes = await fetch(`${app.baseUrl}/api/coordinator/records`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        kind: 'assignment',
        payload: {
          note: 'Authorization: Bearer secret-token-12345 and API_KEY=my-secret-value',
          api_key: 'sk-1234567890abcdef',
        },
      }),
    });
    assert.equal(recRes.status, 201);
    const saved = await recRes.json();
    assert.equal(saved.payload.api_key, '[REDACTED]');
    assert.ok(!saved.payload.note.includes('secret-token-12345'));
    assert.ok(!saved.payload.note.includes('my-secret-value'));
    assert.ok(saved.payload.note.includes('[REDACTED]'));

    // 保管の独立: ワークスペース外に作成され、見習いプロセスの env に記録庫パスが含まれない
    const wsReal = fs.realpathSync(wsDir);
    const wsKey = deriveWorkspaceKey(wsReal);
    const segPath = path.join(archiveDir, wsKey, 'segment-000001.ndjson');
    assert.ok(fs.existsSync(segPath));
    assert.ok(!segPath.startsWith(wsReal));

    const spawnRes = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: 'console.log(JSON.stringify(Object.keys(process.env)))',
        characterId: 'char-env',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(spawnRes.status, 201);
    await new Promise((r) => setTimeout(r, 300));

    const outRes = await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0&kind=exec_output`);
    const outBody = await outRes.json();
    const stdoutText = outBody.records.map((r) => r.payload.data).join('');
    assert.ok(!stdoutText.includes('ATELIER_ARCHIVE_DIR'));
    assert.ok(!stdoutText.includes('ATELIER_COORDINATOR_TOKEN'));

    // ハッシュチェーン正常検証
    const verifyOk = await (await fetch(`${app.baseUrl}/api/archive/verify?workspace=ws-0`)).json();
    assert.equal(verifyOk.ok, true);
    assert.ok(verifyOk.verifiedRecords >= 3);

    // 1 バイト改変を検知する
    const original = fs.readFileSync(segPath, 'utf8');
    fs.writeFileSync(segPath, original.replace('[REDACTED]', '[TAMPERED]'), 'utf8');
    const verifyTampered = await (await fetch(`${app.baseUrl}/api/archive/verify?workspace=ws-0`)).json();
    assert.equal(verifyTampered.ok, false);
    assert.ok(verifyTampered.errors.length > 0);

    // 1 行削除を検知する
    const lines = original.trim().split('\n');
    fs.writeFileSync(segPath, `${lines.slice(1).join('\n')}\n`, 'utf8');
    const verifyDeleted = await (await fetch(`${app.baseUrl}/api/archive/verify?workspace=ws-0`)).json();
    assert.equal(verifyDeleted.ok, false);
    assert.ok(verifyDeleted.errors.length > 0);
  } finally {
    await app.close();
  }
});

test('5.2 記録庫: 複数ワークスペースの登録順を入れ替えて再起動しても workspaceKey が永続対応する', async () => {
  const wsA = makeTempDir('ws-a-');
  const wsB = makeTempDir('ws-b-');
  const archiveDir = makeTempDir('archive-');

  const app1 = await startServer({ allowDirs: [wsA, wsB], archiveBaseDir: archiveDir });
  try {
    await fetch(`${app1.baseUrl}/api/coordinator/records`, {
      method: 'POST',
      headers: coordHeaders(app1.token),
      body: JSON.stringify({ workspaceId: 'ws-0', kind: 'research_source', payload: { tag: 'ONLY_A' } }),
    });
    await fetch(`${app1.baseUrl}/api/coordinator/records`, {
      method: 'POST',
      headers: coordHeaders(app1.token),
      body: JSON.stringify({ workspaceId: 'ws-1', kind: 'research_source', payload: { tag: 'ONLY_B' } }),
    });
  } finally {
    await app1.close();
  }

  // 登録順を [wsB, wsA] に入れ替えて再起動
  const app2 = await startServer({ allowDirs: [wsB, wsA], archiveBaseDir: archiveDir });
  try {
    const recB = await (await fetch(`${app2.baseUrl}/api/archive/records?workspace=ws-0`)).json();
    const recA = await (await fetch(`${app2.baseUrl}/api/archive/records?workspace=ws-1`)).json();
    assert.equal(recB.records.length, 1);
    assert.equal(recB.records[0].payload.tag, 'ONLY_B');
    assert.equal(recA.records.length, 1);
    assert.equal(recA.records[0].payload.tag, 'ONLY_A');
  } finally {
    await app2.close();
  }
});

test('5.2 記録庫: 容量上限 80% 警告・100% 新規 CLI 実行停止・1 実行出力上限超過時の自動停止', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    archiveMaxBytes: 1200,
    execMaxOutputBytes: 256,
    killGraceMs: 200,
    adapters: [createNodeMockAdapter()],
  });

  try {
    // 出力上限（256 バイト）を超える見習いを起動 -> 自動停止されること
    const spawnOver = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: 'process.stdout.write("A".repeat(1024)); setTimeout(() => {}, 5000);',
        characterId: 'char-loud',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(spawnOver.status, 201);
    await new Promise((r) => setTimeout(r, 400));

    const endRecs = await (await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0&kind=exec_end`)).json();
    assert.equal(endRecs.records.length, 1);
    assert.equal(endRecs.records[0].payload.outputLimitExceeded, true);

    // 100% 到達後は新規 CLI 実行が 507 で拒否され、既存記録は自動削除されないこと
    const statusBefore = app.server.archiveStore.getStatus(fs.realpathSync(wsDir));
    assert.equal(statusBefore.warning, true);
    assert.equal(statusBefore.full, true);

    const spawnBlocked = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: 'console.log("should-not-run")',
        characterId: 'char-blocked',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(spawnBlocked.status, 507);
    assert.equal((await spawnBlocked.json()).error.code, 'ARCHIVE_CAPACITY_EXCEEDED');
  } finally {
    await app.close();
  }
});

// =============================================================================
// 5.3 司令塔インタフェース・見習い運転の検証
// =============================================================================

test('5.3 司令塔 IF: 認証境界（401/403）・ワークスペース外拒否・CSRF 検証・指示 DTO にコマンド不可', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({ allowDirs: [wsDir], archiveBaseDir: archiveDir });

  try {
    // 未認証 -> 401
    const unauth = await fetch(`${app.baseUrl}/api/coordinator/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-0', kind: 'assignment', payload: {} }),
    });
    assert.equal(unauth.status, 401);

    // 不正トークン -> 403
    const badAuth = await fetch(`${app.baseUrl}/api/coordinator/records`, {
      method: 'POST',
      headers: coordHeaders('wrong-token'),
      body: JSON.stringify({ workspaceId: 'ws-0', kind: 'assignment', payload: {} }),
    });
    assert.equal(badAuth.status, 403);

    // 許可ワークスペース外 -> 403
    const badWs = await fetch(`${app.baseUrl}/api/coordinator/records`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({ workspaceId: 'ws-999', kind: 'assignment', payload: {} }),
    });
    assert.equal(badWs.status, 403);

    // 親方 UI CSRF ヘッダー欠落 -> 403
    const noCsrf = await fetch(`${app.baseUrl}/api/workshop/instructions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceId: 'ws-0', summary: 'test' }),
    });
    assert.equal(noCsrf.status, 403);

    // 指示 DTO に command フィールドがあると 400 で拒否
    const withCmd = await fetch(`${app.baseUrl}/api/workshop/instructions`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({ workspaceId: 'ws-0', summary: 'test', command: 'ls -la' }),
    });
    assert.equal(withCmd.status, 400);
  } finally {
    await app.close();
  }
});

test('5.3 見習い運転: 同一アダプタ複数並列起動・上限超過 429・shell:false・タイムアウト/停止で exec_end 記録', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    maxConcurrentApprentices: 2,
    killGraceMs: 200,
    adapters: [createNodeMockAdapter('claude')],
  });

  try {
    // 同一アダプタで 2 席並列起動（異なる seatId と characterId）
    const s1 = await (await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'claude',
        workspaceId: 'ws-0',
        taskPrompt: 'setTimeout(() => console.log("done1"), 5000)',
        characterId: 'cat-hat-red',
        timeoutMs: 300,
        operation: ALLOW_OP,
      }),
    })).json();

    const s2 = await (await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'claude',
        workspaceId: 'ws-0',
        taskPrompt: 'setTimeout(() => console.log("done2"), 5000)',
        characterId: 'cat-hat-blue',
        operation: ALLOW_OP,
      }),
    })).json();

    assert.notEqual(s1.seatId, s2.seatId);
    assert.notEqual(s1.characterId, s2.characterId);

    // 3 席目は同時実行上限超過で 429
    const s3Res = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'claude',
        workspaceId: 'ws-0',
        taskPrompt: 'console.log("overflow")',
        characterId: 'cat-hat-green',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(s3Res.status, 429);

    // s2 を親方 UI から停止
    const stopRes = await fetch(`${app.baseUrl}/api/workshop/seats/${s2.seatId}/stop`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(stopRes.status, 200);

    // s1 のタイムアウトと s2 の停止が完了するのを待つ
    await new Promise((r) => setTimeout(r, 600));

    const ends = await (await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0&kind=exec_end`)).json();
    const end1 = ends.records.find((r) => r.payload.seatId === s1.seatId);
    const end2 = ends.records.find((r) => r.payload.seatId === s2.seatId);
    assert.ok(end1);
    assert.equal(end1.payload.timedOut, true);
    assert.ok(end2);
    assert.equal(end2.payload.forcedStop, true);

    // shell: false によりシェルメタ文字が展開されないこと
    const metaAdapter = {
      id: 'echo-arg',
      family: 'mock',
      command: process.execPath,
      buildArgs: (task) => ['-e', 'console.log(process.argv[1])', task.taskPrompt],
      envAllowlist: ['PATH'],
      defaultTimeoutMs: 5_000,
    };
    app.server.apprenticeManager.registerAdapter(metaAdapter);

    const metaRes = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'echo-arg',
        workspaceId: 'ws-0',
        taskPrompt: '$(echo INJECTED);`id`',
        characterId: 'char-safe',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(metaRes.status, 201);
    const metaSeat = await metaRes.json();
    await new Promise((r) => setTimeout(r, 300));

    const metaOut = await (
      await fetch(`${app.baseUrl}/api/archive/records?workspace=ws-0&seatId=${metaSeat.seatId}&kind=exec_output`)
    ).json();
    const text = metaOut.records.map((r) => r.payload.data).join('').trim();
    assert.equal(text, '$(echo INJECTED);`id`');
  } finally {
    await app.close();
  }
});

// =============================================================================
// 5.4 ターミナル直接操作不可の検証
// =============================================================================

test('5.4 ターミナル直接操作不可: ストリーム API は GET のみ許可し、プロセス起動時に stdin が閉じられている', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    adapters: [createNodeMockAdapter()],
  });

  try {
    // stdin が閉じている（即座に EOF になる）ことを確認するスクリプトを起動
    const spawnRes = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: 'process.stdin.on("end", () => console.log("STDIN_CLOSED")); process.stdin.resume();',
        characterId: 'char-stdin',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(spawnRes.status, 201);
    const seat = await spawnRes.json();

    // ストリーム API への POST / PUT / DELETE / PATCH は 405
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await fetch(`${app.baseUrl}/api/workshop/seats/${seat.seatId}/stream`, { method });
      assert.equal(r.status, 405);
    }

    // 読み取り専用 SSE ストリームから生出力を閲覧でき、STDIN_CLOSED が出力されている
    const streamRes = await fetch(`${app.baseUrl}/api/workshop/seats/${seat.seatId}/stream`);
    assert.equal(streamRes.status, 200);
    const streamText = await streamRes.text();
    assert.ok(streamText.includes('STDIN_CLOSED'));
  } finally {
    await app.close();
  }
});

// =============================================================================
// P1 レビュー指摘 回帰テスト（6 件）
// =============================================================================

test('P1-1 回帰: /api/coordinator/seats/spawn で operation を省略してもフェイルクローズ（202 awaiting_master）で起動を止める', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const markerPath = path.join(wsDir, 'should-not-exist.txt');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    adapters: [createNodeMockAdapter()],
  });

  try {
    const res = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran')`,
        characterId: 'char-bypass',
      }),
    });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.decision, 'awaiting_master');
    assert.ok(body.approvalId);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fs.existsSync(markerPath), false);
    assert.equal(app.server.apprenticeManager.activeSeatIds.size, 0);
  } finally {
    await app.close();
  }
});

test('P1-2 回帰: 承認 ID は元の操作内容と instructionId の両方が一致する場合のみ有効（別操作・別指示へ流用不可）', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const app = await startServer({ allowDirs: [wsDir], archiveBaseDir: archiveDir });

  try {
    const inst1 = await (await fetch(`${app.baseUrl}/api/workshop/instructions`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({ workspaceId: 'ws-0', summary: '指示1' }),
    })).json();
    const inst2 = await (await fetch(`${app.baseUrl}/api/workshop/instructions`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({ workspaceId: 'ws-0', summary: '指示2' }),
    })).json();

    const opA = { type: 'workspace_write_out_of_lane', path: 'one.txt', inLane: false };
    const opB = { type: 'external_publish', target: 'npm' };

    // 指示 inst1 の opA を承認待ちにする
    const evalA = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({ workspaceId: 'ws-0', instructionId: inst1.id, operation: opA }),
    });
    assert.equal(evalA.status, 202);
    const { approvalId } = await evalA.json();

    // 親方が承認
    const approveRes = await fetch(`${app.baseUrl}/api/workshop/decisions`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        instructionId: inst1.id,
        approvalId,
        decision: 'approve',
        comment: 'one.txt のみ許可',
      }),
    });
    assert.equal(approveRes.status, 200);

    // 別の操作（external_publish）への流用は拒否され再び awaiting_master
    const reuseDiffOp = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({ workspaceId: 'ws-0', instructionId: inst1.id, operation: opB, approvalId }),
    });
    assert.equal(reuseDiffOp.status, 202);
    const reuseDiffOpBody = await reuseDiffOp.json();
    assert.equal(reuseDiffOpBody.decision, 'awaiting_master');
    assert.notEqual(reuseDiffOpBody.approvalId, approvalId);

    // 別の instructionId（inst2）への流用も再び awaiting_master
    const reuseDiffInst = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({ workspaceId: 'ws-0', instructionId: inst2.id, operation: opA, approvalId }),
    });
    assert.equal(reuseDiffInst.status, 202);
    assert.equal((await reuseDiffInst.json()).decision, 'awaiting_master');

    // 同一操作・同一 instructionId なら通過
    const sameRes = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({ workspaceId: 'ws-0', instructionId: inst1.id, operation: opA, approvalId }),
    });
    assert.equal(sameRes.status, 200);
    const sameBody = await sameRes.json();
    assert.equal(sameBody.decision, 'allow');
    assert.equal(sameBody.approvedByMaster, true);
  } finally {
    await app.close();
  }
});

test('P1-3 回帰: ワークスペース内シンボリックリンクの実体パスにも秘密情報・人間専用・要承認判定を適用する', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.env'), 'SECRET=1\n');
  fs.writeFileSync(path.join(wsDir, 'src', 'limits.rs'), '// limits\n');
  fs.writeFileSync(path.join(wsDir, 'src', 'ast.rs'), '// ast\n');
  fs.symlinkSync(path.join(wsDir, '.env'), path.join(wsDir, 'public.txt'));
  fs.symlinkSync(path.join(wsDir, 'src', 'limits.rs'), path.join(wsDir, 'alias.rs'));
  fs.symlinkSync(path.join(wsDir, 'src', 'ast.rs'), path.join(wsDir, 'ast_alias.rs'));

  const app = await startServer({ allowDirs: [wsDir], archiveBaseDir: archiveDir });
  try {
    // public.txt -> .env の読み取りは 403 deny
    const readEnvAlias = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: { type: 'workspace_read', path: 'public.txt' },
      }),
    });
    assert.equal(readEnvAlias.status, 403);

    // alias.rs -> src/limits.rs のレーン内書き込みは 403 deny
    const writeLimitsAlias = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: { type: 'workspace_write', path: 'alias.rs', inLane: true },
      }),
    });
    assert.equal(writeLimitsAlias.status, 403);

    // ast_alias.rs -> src/ast.rs のレーン内書き込みは 202 awaiting_master
    const writeAstAlias = await fetch(`${app.baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: { type: 'workspace_write', path: 'ast_alias.rs', inLane: true },
      }),
    });
    assert.equal(writeAstAlias.status, 202);
    assert.equal((await writeAstAlias.json()).decision, 'awaiting_master');
  } finally {
    await app.close();
  }
});

test('P1-4 回帰: 見習い停止時に直下 CLI だけでなく子孫プロセスも終了させる', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const pidFile = path.join(wsDir, 'grandchild.pid');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    killGraceMs: 200,
    adapters: [createNodeMockAdapter()],
  });

  try {
    const childScript = `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      setInterval(() => {}, 1000);
    `;
    const spawnRes = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: childScript,
        characterId: 'char-tree',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(spawnRes.status, 201);
    const seat = await spawnRes.json();

    // 孫プロセスの PID ファイルが書かれるのを待つ
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(pidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(pidFile));
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

    // 席を停止
    const stopRes = await fetch(`${app.baseUrl}/api/workshop/seats/${seat.seatId}/stop`, {
      method: 'POST',
      headers: masterHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(stopRes.status, 200);

    // 孫プロセスが終了するのを待つ
    let alive = true;
    const stopDeadline = Date.now() + 3000;
    while (alive && Date.now() < stopDeadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, '孫プロセスが停止後も生存しています');
  } finally {
    await app.close();
  }
});

test('P1-5 回帰: exec_start の記録失敗時にプロセスを起動・残留させず activeSeatIds も汚染しない', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const markerPath = path.join(wsDir, 'unaudited.txt');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    adapters: [createNodeMockAdapter()],
  });

  try {
    // exec_start 書き込み時のみ失敗を模擬
    const origAppend = app.server.archiveStore.append.bind(app.server.archiveStore);
    app.server.archiveStore.append = (wsRoot, record) => {
      if (record.kind === 'exec_start') {
        throw new Error('simulated ENOSPC');
      }
      return origAppend(wsRoot, record);
    };

    const res = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran')`,
        characterId: 'char-fail-record',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(res.status, 500);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.existsSync(markerPath), false, '開始記録失敗後に CLI が実行されています');
    assert.equal(app.server.apprenticeManager.activeSeatIds.size, 0, 'activeSeatIds に席が残留しています');
  } finally {
    await app.close();
  }
});

test('P1-6 回帰: 通常 CLI 起動時に 0600 権限のトークンファイルへ司令塔トークンを安全に引き渡し、認証に使える', async () => {
  const wsDir = makeTempDir('ws-');
  const tokenDir = makeTempDir('token-');
  const tokenFile = path.join(tokenDir, 'coordinator.token');

  const child = spawn(
    process.execPath,
    [
      path.resolve('src/server.mjs'),
      '--allow-dir',
      wsDir,
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--coordinator-token-file',
      tokenFile,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString('utf8');
  });
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  try {
    const deadline = Date.now() + 5000;
    let baseUrl = null;
    while (!baseUrl && Date.now() < deadline) {
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        baseUrl = `http://127.0.0.1:${m[1]}`;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(baseUrl, `サーバー起動ログが取得できませんでした: stdout=${stdout} stderr=${stderr}`);
    assert.ok(fs.existsSync(tokenFile), 'トークンファイルが作成されていません');

    const stat = fs.statSync(tokenFile);
    if (process.platform !== 'win32') {
      assert.equal(stat.mode & 0o777, 0o600, 'トークンファイルの権限が 0600 ではありません');
    }

    const token = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.ok(token.length >= 32);
    // トークン自体は標準出力に露出しないこと
    assert.ok(!stdout.includes(token), 'トークン値が標準出力に露出しています');

    // 読み取ったトークンで司令塔 API に認証できること
    const res = await fetch(`${baseUrl}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(token),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).decision, 'allow');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('close', resolve));
  }
});

test('回帰 P1: server.shutdown() は SIGTERM 無視の見習いを SIGKILL して exec_end 記録まで完了してから終了する', async () => {
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const pidFile = path.join(wsDir, 'stubborn.pid');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    killGraceMs: 200,
    adapters: [createNodeMockAdapter()],
  });

  try {
    const script = `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {});
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `;
    const spawnRes = await fetch(`${app.baseUrl}/api/coordinator/seats/spawn`, {
      method: 'POST',
      headers: coordHeaders(app.token),
      body: JSON.stringify({
        adapterId: 'mock-cli',
        workspaceId: 'ws-0',
        taskPrompt: script,
        characterId: 'char-stubborn',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(spawnRes.status, 201);
    const seat = await spawnRes.json();

    for (let i = 0; i < 40 && !fs.existsSync(pidFile); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(pidFile));
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    // shutdown() 完了時点で強制終了と exec_end 記録まで完了していること
    await app.server.shutdown();

    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        alive = false;
      }
    }
    assert.equal(alive, false, 'SIGTERM 無視の見習いプロセスが強制終了されていること');

    const endRecs = app.server.archiveStore.query(fs.realpathSync(wsDir), { kind: 'exec_end' });
    const found = endRecs.records.find((r) => r.payload.seatId === seat.seatId);
    assert.ok(found, 'exec_end が記録庫に記録されていること');
    assert.equal(found.payload.forcedStop, true);
  } finally {
    await app.server.shutdown();
  }
});

test('回帰 P2: 通常 CLI 起動で /api/coordinator/events に SSE 接続があっても SIGTERM で速やかに終了しトークンファイルも削除される', async () => {
  const wsDir = makeTempDir('ws-');
  const tokenDir = makeTempDir('token-');
  const tokenFile = path.join(tokenDir, 'coordinator.token');

  const child = spawn(
    process.execPath,
    [
      path.resolve('src/server.mjs'),
      '--allow-dir',
      wsDir,
      '--port',
      '0',
      '--coordinator-token-file',
      tokenFile,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ATELIER_COORDINATOR_TOKEN: '' },
    },
  );

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString('utf8');
  });
  child.stderr.on('data', (d) => {
    stderr += d.toString('utf8');
  });

  const controller = new AbortController();
  try {
    const deadline = Date.now() + 5000;
    let baseUrl = null;
    while (!baseUrl && Date.now() < deadline) {
      const m = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        baseUrl = `http://127.0.0.1:${m[1]}`;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(baseUrl, `サーバー起動ログが取得できませんでした: stdout=${stdout} stderr=${stderr}`);
    const token = fs.readFileSync(tokenFile, 'utf8').trim();

    // SSE 接続を開いたまま維持する
    const sseRes = await fetch(`${baseUrl}/api/coordinator/events`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);

    // クライアント側から SSE を閉じずに SIGTERM を送信
    const exitPromise = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, sig })));
    child.kill('SIGTERM');

    const result = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE 接続中の SIGTERM でサーバーが終了しませんでした')), 4000)),
    ]);
    assert.equal(result.code, 0);
    assert.equal(fs.existsSync(tokenFile), false, '終了時にトークンファイルが削除されていること');
  } finally {
    controller.abort();
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('close', resolve));
    }
  }
});

test('回帰 P1-race: 終了開始時に本文受信中だった /api/coordinator/seats/spawn は 503 で拒否され見習いが起動・残留しない', async () => {
  const { default: http } = await import('node:http');
  const wsDir = makeTempDir('ws-');
  const archiveDir = makeTempDir('archive-');
  const markerPath = path.join(wsDir, 'must-not-spawn-during-shutdown.txt');
  const app = await startServer({
    allowDirs: [wsDir],
    archiveBaseDir: archiveDir,
    killGraceMs: 200,
    adapters: [createNodeMockAdapter()],
  });

  try {
    const url = new URL(`${app.baseUrl}/api/coordinator/seats/spawn`);
    const payload = JSON.stringify({
      adapterId: 'mock-cli',
      workspaceId: 'ws-0',
      taskPrompt: `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'spawned')`,
      characterId: 'char-race',
      operation: ALLOW_OP,
    });
    const firstHalf = payload.slice(0, Math.floor(payload.length / 2));
    const secondHalf = payload.slice(Math.floor(payload.length / 2));

    const statusPromise = new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            ...coordHeaders(app.token),
            'Content-Length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      // 本文の途中まで送って readJsonBody() 待機状態にする
      req.write(firstHalf);
      setTimeout(() => {
        // 終了開始後に残りの本文を送信する
        const shutdownPromise = app.server.shutdown();
        req.end(secondHalf);
        shutdownPromise.catch(() => {});
      }, 50);
    });

    const statusCode = await statusPromise;
    await app.server.shutdown();
    assert.equal(statusCode, 503);
    assert.equal(app.server.apprenticeManager.activeSeatIds.size, 0);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fs.existsSync(markerPath), false, '終了開始後の起動要求で CLI が実行されないこと');
  } finally {
    await app.server.shutdown();
  }
});

test('回帰 P2-token-overwrite: 同じ設定で二重起動してポート競合で失敗しても稼働中インスタンスのトークンファイルを上書きしない', async () => {
  const wsDir = makeTempDir('ws-');
  const tokenDir = makeTempDir('token-');
  const tokenFile = path.join(tokenDir, 'coordinator.token');

  const first = spawn(
    process.execPath,
    [
      path.resolve('src/server.mjs'),
      '--allow-dir',
      wsDir,
      '--port',
      '0',
      '--coordinator-token-file',
      tokenFile,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ATELIER_COORDINATOR_TOKEN: '' },
    },
  );

  let firstStdout = '';
  first.stdout.on('data', (d) => {
    firstStdout += d.toString('utf8');
  });

  try {
    const deadline = Date.now() + 5000;
    let boundPort = null;
    while (!boundPort && Date.now() < deadline) {
      const m = firstStdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) {
        boundPort = m[1];
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(boundPort, `先発サーバー起動ログが取得できませんでした: ${firstStdout}`);
    const firstToken = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.ok(firstToken.length >= 32);

    // 同じポート・同じトークンファイルで後発プロセスを二重起動 -> ポート競合で非 0 終了
    const second = spawn(
      process.execPath,
      [
        path.resolve('src/server.mjs'),
        '--allow-dir',
        wsDir,
        '--port',
        boundPort,
        '--coordinator-token-file',
        tokenFile,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ATELIER_COORDINATOR_TOKEN: '' },
      },
    );
    const secondExitCode = await new Promise((resolve) => second.once('exit', (code) => resolve(code)));
    assert.notEqual(secondExitCode, 0, 'ポート競合の後発プロセスは非 0 で終了すること');

    // トークンファイルが先発サーバーのトークンのままであること
    const tokenAfter = fs.readFileSync(tokenFile, 'utf8').trim();
    assert.equal(tokenAfter, firstToken, '後発プロセスが稼働中インスタンスのトークンファイルを上書きしていないこと');

    // ファイルから読んだトークンで先発サーバーへ引き続き認証できること
    const res = await fetch(`http://127.0.0.1:${boundPort}/api/coordinator/guardrail/evaluate`, {
      method: 'POST',
      headers: coordHeaders(tokenAfter),
      body: JSON.stringify({
        workspaceId: 'ws-0',
        operation: ALLOW_OP,
      }),
    });
    assert.equal(res.status, 200);
  } finally {
    first.kill('SIGTERM');
    await new Promise((resolve) => first.once('close', resolve));
  }
});

