import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.mjs';
import { deriveWorkspaceKey } from '../src/archive.mjs';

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
