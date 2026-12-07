import crypto from 'node:crypto';
import { HttpError } from './security.mjs';
import { GUARDRAIL_DECISIONS, evaluateGuardrail } from './guardrail.mjs';

const MAX_JSON_BODY_BYTES = 256 * 1024; // 256 KiB
const MAX_SUMMARY_LENGTH = 4_000;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VALID_PRIORITIES = new Set(['normal', 'high']);

export const VALID_INSTRUCTION_TRANSITIONS = Object.freeze({
  received: new Set(['planning', 'stopped']),
  planning: new Set(['assigned', 'stopped', 'awaiting_master']),
  assigned: new Set(['running', 'stopped', 'awaiting_master']),
  running: new Set(['completed', 'awaiting_master', 'stopped', 'failed']),
  awaiting_master: new Set(['running', 'rejected', 'stopped']),
  completed: new Set(),
  rejected: new Set(),
  stopped: new Set(),
  failed: new Set(),
});

function canonicalizeValue(value) {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(value[k])}`).join(',')}}`;
}

/**
 * 司令塔向けエンドポイントの Bearer トークン認証を検証する（設計書 3.2）。
 * 未認証は 401、不正トークンは 403 を返す。
 */
export function verifyCoordinatorAuth(req, expectedToken) {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) {
    throw new HttpError(401, '司令塔認証トークン（Authorization: Bearer）が必要です', 'COORDINATOR_UNAUTHORIZED');
  }
  const provided = auth.slice('Bearer '.length).trim();
  if (!provided) {
    throw new HttpError(401, '司令塔認証トークンが空です', 'COORDINATOR_UNAUTHORIZED');
  }

  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new HttpError(403, '司令塔認証トークンが不正です', 'COORDINATOR_FORBIDDEN');
  }
}

/**
 * 親方 UI 側の状態変更 API の CSRF 対策ヘッダーを検証する（設計書 3.2）。
 * Content-Type: application/json、X-Atelier-Action: confirm、Sec-Fetch-Site: same-origin が必須。
 */
export function verifyMasterActionHeaders(req) {
  const contentType = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  const actionHeader = req.headers['x-atelier-action'];
  const fetchSite = req.headers['sec-fetch-site'];

  if (contentType !== 'application/json' || actionHeader !== 'confirm' || fetchSite !== 'same-origin') {
    throw new HttpError(
      403,
      '親方 UI からの状態変更は Content-Type: application/json、X-Atelier-Action: confirm、Sec-Fetch-Site: same-origin が必須です',
      'MASTER_ACTION_FORBIDDEN',
    );
  }
}

export async function readJsonBody(req, { maxBytes = MAX_JSON_BODY_BYTES } = {}) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new HttpError(413, 'リクエストボディが上限を超えています', 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'JSON ボディの形式が不正です', 'INVALID_JSON');
  }
}

/**
 * 司令塔の席・指示ライフサイクル・承認キュー・SSE イベントバスを管理する（設計書 3 章）。
 */
export class WorkshopCoordinator {
  constructor({ registry, archiveStore, apprenticeManager }) {
    this.registry = registry;
    this.archiveStore = archiveStore;
    this.apprenticeManager = apprenticeManager;
    this.instructions = new Map();
    this.approvals = new Map();
    this.sseClients = new Set();
  }

  /**
   * ワークスペース ID を厳格に検証する（未指定・未登録は 403）。
   */
  resolveWorkspaceStrict(workspaceId) {
    if (typeof workspaceId !== 'string' || workspaceId.trim().length === 0) {
      throw new HttpError(403, '許可された workspaceId の指定が必須です', 'WORKSPACE_FORBIDDEN');
    }
    try {
      return this.registry.get(workspaceId);
    } catch {
      throw new HttpError(403, `許可されていないワークスペースです: ${workspaceId}`, 'WORKSPACE_FORBIDDEN');
    }
  }

  emitEvent(eventName, data) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.sseClients) {
      try {
        res.write(frame);
      } catch {
        this.sseClients.delete(res);
      }
    }
  }

  attachCoordinatorEvents(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    this.sseClients.add(res);
    req.on('close', () => {
      this.sseClients.delete(res);
    });
  }

  /**
   * 親方の指示を作成する（設計書 3.3）。コマンド文字列フィールドは受け付けない。
   */
  createInstruction(body) {
    const allowedKeys = new Set(['workspaceId', 'specId', 'summary', 'priority']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        throw new HttpError(
          400,
          `指示 DTO に未許可のフィールドが含まれています: ${key}`,
          'INVALID_INSTRUCTION_FIELD',
        );
      }
    }

    const ws = this.resolveWorkspaceStrict(body.workspaceId);

    if (typeof body.summary !== 'string' || body.summary.trim().length === 0 || body.summary.length > MAX_SUMMARY_LENGTH) {
      throw new HttpError(
        400,
        `summary は 1〜${MAX_SUMMARY_LENGTH} 文字の文字列で指定してください`,
        'INVALID_INSTRUCTION_SUMMARY',
      );
    }

    let specId = null;
    if (body.specId !== undefined && body.specId !== null) {
      if (typeof body.specId !== 'string' || !UUID_RE.test(body.specId)) {
        throw new HttpError(400, 'specId は UUID 形式で指定してください', 'INVALID_SPEC_ID');
      }
      specId = body.specId;
    }

    const priority = body.priority ?? 'normal';
    if (!VALID_PRIORITIES.has(priority)) {
      throw new HttpError(400, 'priority は normal または high を指定してください', 'INVALID_PRIORITY');
    }

    const id = `inst-${crypto.randomUUID()}`;
    const now = new Date().toISOString();
    const instruction = {
      id,
      workspaceId: ws.id,
      specId,
      summary: body.summary.trim(),
      priority,
      status: 'received',
      createdAt: now,
      updatedAt: now,
    };

    this.instructions.set(id, instruction);

    this.archiveStore.append(ws.rootReal, {
      kind: 'instruction',
      actor: 'master',
      instructionId: id,
      specId,
      payload: {
        action: 'created',
        status: 'received',
        summary: instruction.summary,
        priority: instruction.priority,
      },
    });

    this.emitEvent('instruction_created', instruction);
    return instruction;
  }

  listInstructions(workspaceId) {
    const ws = this.resolveWorkspaceStrict(workspaceId);
    const list = [];
    for (const inst of this.instructions.values()) {
      if (inst.workspaceId === ws.id) {
        list.push(inst);
      }
    }
    return list;
  }

  /**
   * 司令塔による指示の状態更新（設計書 3.3 状態遷移）。
   */
  updateInstructionStatus(instructionId, body) {
    const inst = this.instructions.get(instructionId);
    if (!inst) {
      throw new HttpError(404, `指示が見つかりません: ${instructionId}`, 'INSTRUCTION_NOT_FOUND');
    }
    const ws = this.resolveWorkspaceStrict(body.workspaceId ?? inst.workspaceId);
    if (ws.id !== inst.workspaceId) {
      throw new HttpError(403, '指示のワークスペースが一致しません', 'WORKSPACE_MISMATCH');
    }

    const nextStatus = body.status;
    if (typeof nextStatus !== 'string') {
      throw new HttpError(400, 'status を指定してください', 'INVALID_STATUS');
    }
    const allowed = VALID_INSTRUCTION_TRANSITIONS[inst.status];
    if (!allowed || !allowed.has(nextStatus)) {
      throw new HttpError(
        409,
        `状態遷移が不正です: ${inst.status} -> ${nextStatus}`,
        'INVALID_STATUS_TRANSITION',
      );
    }

    const prevStatus = inst.status;
    inst.status = nextStatus;
    inst.updatedAt = new Date().toISOString();

    this.archiveStore.append(ws.rootReal, {
      kind: 'instruction',
      actor: 'coordinator',
      instructionId: inst.id,
      specId: inst.specId,
      payload: {
        action: 'status_changed',
        from: prevStatus,
        to: nextStatus,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
      },
    });

    this.emitEvent('instruction_status_changed', {
      instructionId: inst.id,
      workspaceId: ws.id,
      from: prevStatus,
      to: nextStatus,
    });

    return inst;
  }

  /**
   * ガードレール判定を行い、記録庫へ `guardrail_event` を追記する。
   * - `deny`: 403 を返す
   * - `awaiting_master`: 承認待ちレコードを作成し、指示があれば `awaiting_master` へ遷移させる
   * - `allow`: 通過
   */
  evaluateOperation({ workspaceId, instructionId = null, operation, summary = null, approvalId = null }) {
    const ws = this.resolveWorkspaceStrict(workspaceId);
    const evaluation = evaluateGuardrail(operation, { workspaceRootReal: ws.rootReal });

    // 禁止は承認の有無にかかわらず拒否（403）＋記録
    if (evaluation.decision === GUARDRAIL_DECISIONS.DENY) {
      this.archiveStore.append(ws.rootReal, {
        kind: 'guardrail_event',
        actor: 'atelier',
        instructionId,
        payload: {
          decision: evaluation.decision,
          category: evaluation.category,
          reason: evaluation.reason,
          operation,
        },
      });
      this.emitEvent('guardrail_denied', {
        workspaceId: ws.id,
        instructionId,
        category: evaluation.category,
        reason: evaluation.reason,
      });
      throw new HttpError(403, evaluation.reason, 'GUARDRAIL_DENIED');
    }

    // 親方の所で止まる: 既に親方が明示承認済みの approvalId が、同一ワークスペース・同一指示・同一操作に一致する場合のみ通過
    if (evaluation.decision === GUARDRAIL_DECISIONS.AWAITING_MASTER) {
      const normalizedInstructionId = instructionId ?? null;
      const operationFingerprint = canonicalizeValue(operation);
      if (approvalId) {
        const existing = this.approvals.get(approvalId);
        if (
          existing &&
          existing.workspaceId === ws.id &&
          existing.status === 'approved' &&
          existing.instructionId === normalizedInstructionId &&
          existing.operationFingerprint === operationFingerprint
        ) {
          this.archiveStore.append(ws.rootReal, {
            kind: 'guardrail_event',
            actor: 'atelier',
            instructionId: normalizedInstructionId,
            payload: {
              decision: 'approved_by_master',
              approvalId,
              category: evaluation.category,
              reason: evaluation.reason,
              operation,
            },
          });
          return {
            decision: 'allow',
            approvedByMaster: true,
            approvalId,
            category: evaluation.category,
            reason: evaluation.reason,
            details: evaluation.details,
          };
        }
      }

      const newApprovalId = `appr-${crypto.randomUUID()}`;
      const approval = {
        approvalId: newApprovalId,
        workspaceId: ws.id,
        instructionId: normalizedInstructionId,
        category: evaluation.category,
        reason: evaluation.reason,
        summary: summary || evaluation.reason,
        operation,
        operationFingerprint,
        status: 'awaiting_master',
        createdAt: new Date().toISOString(),
        decidedAt: null,
        comment: null,
      };
      this.approvals.set(newApprovalId, approval);

      if (instructionId && this.instructions.has(instructionId)) {
        const inst = this.instructions.get(instructionId);
        if (VALID_INSTRUCTION_TRANSITIONS[inst.status]?.has('awaiting_master')) {
          inst.status = 'awaiting_master';
          inst.updatedAt = new Date().toISOString();
        }
      }

      this.archiveStore.append(ws.rootReal, {
        kind: 'guardrail_event',
        actor: 'atelier',
        instructionId,
        payload: {
          decision: GUARDRAIL_DECISIONS.AWAITING_MASTER,
          approvalId: newApprovalId,
          category: evaluation.category,
          reason: evaluation.reason,
          summary: approval.summary,
          operation,
        },
      });

      this.emitEvent('awaiting_master', {
        approvalId: newApprovalId,
        workspaceId: ws.id,
        instructionId,
        category: evaluation.category,
        reason: evaluation.reason,
        summary: approval.summary,
      });

      return {
        decision: GUARDRAIL_DECISIONS.AWAITING_MASTER,
        approvalId: newApprovalId,
        category: evaluation.category,
        reason: evaluation.reason,
        details: evaluation.details,
      };
    }

    // レール内
    this.archiveStore.append(ws.rootReal, {
      kind: 'guardrail_event',
      actor: 'atelier',
      instructionId,
      payload: {
        decision: GUARDRAIL_DECISIONS.ALLOW,
        category: evaluation.category,
        reason: evaluation.reason,
        operation,
      },
    });

    return evaluation;
  }

  /**
   * 親方の番での承認・差し戻し・停止判断（設計書 2.2 / 3.3）。
   */
  recordMasterDecision(body) {
    const ws = this.resolveWorkspaceStrict(body.workspaceId);
    const { decision, approvalId = null, instructionId = null, comment = '' } = body;

    if (!['approve', 'reject', 'stop'].includes(decision)) {
      throw new HttpError(400, 'decision は approve / reject / stop のいずれかを指定してください', 'INVALID_DECISION');
    }

    let approval = null;
    if (approvalId) {
      approval = this.approvals.get(approvalId);
      if (!approval || approval.workspaceId !== ws.id) {
        throw new HttpError(404, `承認待ち案件が見つかりません: ${approvalId}`, 'APPROVAL_NOT_FOUND');
      }
      approval.status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'stopped';
      approval.decidedAt = new Date().toISOString();
      approval.comment = typeof comment === 'string' ? comment : '';
    }

    const targetInstId = instructionId || approval?.instructionId || null;
    let inst = null;
    if (targetInstId) {
      inst = this.instructions.get(targetInstId);
      if (!inst || inst.workspaceId !== ws.id) {
        throw new HttpError(404, `指示が見つかりません: ${targetInstId}`, 'INSTRUCTION_NOT_FOUND');
      }
      const nextStatus = decision === 'approve' ? 'running' : decision === 'reject' ? 'rejected' : 'stopped';
      if (VALID_INSTRUCTION_TRANSITIONS[inst.status]?.has(nextStatus)) {
        inst.status = nextStatus;
        inst.updatedAt = new Date().toISOString();
      }
    }

    const record = this.archiveStore.append(ws.rootReal, {
      kind: 'master_decision',
      actor: 'master',
      instructionId: targetInstId,
      specId: inst?.specId ?? null,
      payload: {
        decision,
        approvalId,
        comment: typeof comment === 'string' ? comment : '',
        instructionStatus: inst?.status ?? null,
      },
    });

    this.emitEvent('master_decision', {
      workspaceId: ws.id,
      decision,
      approvalId,
      instructionId: targetInstId,
      instructionStatus: inst?.status ?? null,
      comment: typeof comment === 'string' ? comment : '',
    });

    return {
      decision,
      approval,
      instruction: inst,
      record,
    };
  }

  /**
   * 司令塔専用 API 経由での記録追記（設計書 2.1 / 2.2）。
   */
  appendCoordinatorRecord(body) {
    const ws = this.resolveWorkspaceStrict(body.workspaceId);
    const { kind, runId = null, instructionId = null, specId = null, payload = {} } = body;
    return this.archiveStore.append(ws.rootReal, {
      kind,
      actor: 'coordinator',
      runId,
      instructionId,
      specId,
      payload,
    });
  }
}
