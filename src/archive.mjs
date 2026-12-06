import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HttpError } from './security.mjs';

export const ARCHIVE_SCHEMA_VERSION = 1;
export const DEFAULT_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_ARCHIVE_SEGMENT_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_ARCHIVE_RETENTION_DAYS = 90;
export const ARCHIVE_WARNING_RATIO = 0.8;

export const ARCHIVE_KINDS = Object.freeze(new Set([
  'instruction',
  'assignment',
  'research_source',
  'exec_start',
  'exec_output',
  'exec_end',
  'guardrail_event',
  'master_decision',
]));

const SEGMENT_FILE_RE = /^segment-(\d{6})\.ndjson$/;
const SENSITIVE_KEY_RE = /(?:^|_)(?:key|token|secret|password|passwd|authorization|cookie|credential|api_?key)$/i;

const SECRET_STRING_PATTERNS = [
  { re: /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, replace: '$1[REDACTED]' },
  { re: /(Authorization:\s*)(?:Bearer\s+|Basic\s+)?[^\s\r\n]+/gi, replace: '$1[REDACTED]' },
  { re: /\b(?:sk-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g, replace: '[REDACTED]' },
  { re: /(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\s*=\s*)([^\s'"\r\n]+)/g, replace: '$1[REDACTED]' },
];

/**
 * ワークスペースの正規化実体パス（rootReal）から永続的な記録庫キー（SHA-256 先頭 32 桁）を導出する。
 */
export function deriveWorkspaceKey(rootReal) {
  if (typeof rootReal !== 'string' || rootReal.length === 0) {
    throw new Error('rootReal が空です');
  }
  return crypto.createHash('sha256').update(rootReal, 'utf8').digest('hex').slice(0, 32);
}

/**
 * JST（+09:00）の ISO 8601 タイムスタンプを返す。
 */
export function formatJstTimestamp(date = new Date()) {
  const jstMs = date.getTime() + 9 * 60 * 60 * 1000;
  const d = new Date(jstMs);
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}+09:00`;
}

/**
 * ハッシュ計算用にキーを昇順整列した正規化 JSON 文字列を返す。
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) {
      continue;
    }
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

/**
 * 文字列または構造化データに含まれる秘密情報を `[REDACTED]` へマスクする。
 */
export function redactSecrets(value) {
  if (typeof value === 'string') {
    let out = value;
    for (const { re, replace } of SECRET_STRING_PATTERNS) {
      out = out.replace(re, replace);
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

export function computeRecordHash(prevHash, recordWithoutHash) {
  const material = `${prevHash}\n${canonicalJson(recordWithoutHash)}`;
  return crypto.createHash('sha256').update(material, 'utf8').digest('hex');
}

function parsePositiveIntEnv(envValue, fallback) {
  if (envValue === undefined || envValue === null || envValue === '') {
    return fallback;
  }
  const n = Number(envValue);
  if (!Number.isFinite(n) || n <= 0) {
    return fallback;
  }
  return Math.floor(n);
}

function formatSegmentFilename(index) {
  return `segment-${String(index).padStart(6, '0')}.ndjson`;
}

/**
 * 追記専用 NDJSON 記録庫（設計書 2 章）。
 * 更新・削除・上書きメソッドは意図的に持たない。
 */
export class ArchiveStore {
  constructor({
    baseDir = process.env.ATELIER_ARCHIVE_DIR || path.join(os.homedir(), '.local', 'share', 'sigil-atelier-desk', 'archive'),
    maxTotalBytes = parsePositiveIntEnv(process.env.ATELIER_ARCHIVE_MAX_BYTES, DEFAULT_ARCHIVE_MAX_BYTES),
    maxSegmentBytes = parsePositiveIntEnv(process.env.ATELIER_ARCHIVE_SEGMENT_BYTES, DEFAULT_ARCHIVE_SEGMENT_BYTES),
    maxExecOutputBytes = parsePositiveIntEnv(process.env.ATELIER_EXEC_MAX_OUTPUT_BYTES, DEFAULT_EXEC_MAX_OUTPUT_BYTES),
    retentionDays = parsePositiveIntEnv(process.env.ATELIER_ARCHIVE_RETENTION_DAYS, DEFAULT_ARCHIVE_RETENTION_DAYS),
  } = {}) {
    this.baseDir = path.resolve(baseDir);
    this.maxTotalBytes = maxTotalBytes;
    this.maxSegmentBytes = maxSegmentBytes;
    this.maxExecOutputBytes = maxExecOutputBytes;
    this.retentionDays = retentionDays;
    this.stateByKey = new Map();
    this.startupVerification = new Map();
  }

  getWorkspaceDir(rootReal) {
    const workspaceKey = deriveWorkspaceKey(rootReal);
    return {
      workspaceKey,
      dir: path.join(this.baseDir, workspaceKey),
    };
  }

  #ensureDir(dir) {
    fs.mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // プラットフォームにより chmod が制限される場合は無視
    }
  }

  #listSegments(dir) {
    if (!fs.existsSync(dir)) {
      return [];
    }
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const segments = [];
    for (const entry of entries) {
      if (!entry.isFile()) {
        continue;
      }
      const match = SEGMENT_FILE_RE.exec(entry.name);
      if (!match) {
        continue;
      }
      const index = Number(match[1]);
      const fullPath = path.join(dir, entry.name);
      const stat = fs.statSync(fullPath);
      segments.push({ index, name: entry.name, fullPath, size: stat.size });
    }
    segments.sort((a, b) => a.index - b.index);
    return segments;
  }

  #loadState(rootReal) {
    const { workspaceKey, dir } = this.getWorkspaceDir(rootReal);
    const cached = this.stateByKey.get(workspaceKey);
    if (cached) {
      return cached;
    }

    const segments = this.#listSegments(dir);
    let lastSeq = 0;
    let lastHash = 'GENESIS';
    let totalBytes = 0;
    let currentSegmentIndex = 1;
    let currentSegmentBytes = 0;

    for (const seg of segments) {
      totalBytes += seg.size;
      currentSegmentIndex = seg.index;
      currentSegmentBytes = seg.size;
      const content = fs.readFileSync(seg.fullPath, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        try {
          const rec = JSON.parse(line);
          if (typeof rec.seq === 'number' && rec.seq > lastSeq) {
            lastSeq = rec.seq;
          }
          if (typeof rec.hash === 'string') {
            lastHash = rec.hash;
          }
        } catch {
          // 破損行は verify で検知する
        }
      }
    }

    const state = {
      workspaceKey,
      dir,
      lastSeq,
      lastHash,
      totalBytes,
      currentSegmentIndex,
      currentSegmentBytes,
    };
    this.stateByKey.set(workspaceKey, state);
    return state;
  }

  /**
   * 起動時の整合性検証を実行して結果を保持する。
   */
  verifyWorkspaceOnStartup(rootReal) {
    const result = this.verify(rootReal);
    this.startupVerification.set(result.workspaceKey, result);
    return result;
  }

  /**
   * 容量使用状況を返す（80% 警告・100% 超過）。
   */
  getStatus(rootReal) {
    const state = this.#loadState(rootReal);
    const ratio = this.maxTotalBytes > 0 ? state.totalBytes / this.maxTotalBytes : 1;
    return {
      workspaceKey: state.workspaceKey,
      totalBytes: state.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
      maxSegmentBytes: this.maxSegmentBytes,
      maxExecOutputBytes: this.maxExecOutputBytes,
      retentionDays: this.retentionDays,
      usageRatio: ratio,
      warning: ratio >= ARCHIVE_WARNING_RATIO,
      full: state.totalBytes >= this.maxTotalBytes,
      lastSeq: state.lastSeq,
    };
  }

  /**
   * 記録庫へ 1 レコードを追記する（O_APPEND のみ）。
   */
  append(rootReal, { kind, actor, runId, instructionId, specId, payload = {} }) {
    if (!ARCHIVE_KINDS.has(kind)) {
      throw new HttpError(400, `未対応の記録種別です: ${kind}`, 'INVALID_ARCHIVE_KIND');
    }
    if (typeof actor !== 'string' || actor.trim().length === 0) {
      throw new HttpError(400, '記録の actor が不正です', 'INVALID_ARCHIVE_ACTOR');
    }

    const state = this.#loadState(rootReal);
    this.#ensureDir(state.dir);

    const seq = state.lastSeq + 1;
    const prevHash = state.lastHash;
    const timestamp = formatJstTimestamp();
    const redactedPayload = redactSecrets(payload);

    const recordWithoutHash = {
      schemaVersion: ARCHIVE_SCHEMA_VERSION,
      seq,
      timestamp,
      workspaceKey: state.workspaceKey,
      kind,
      actor,
      ...(runId !== undefined && runId !== null ? { runId } : {}),
      ...(instructionId !== undefined && instructionId !== null ? { instructionId } : {}),
      ...(specId !== undefined && specId !== null ? { specId } : {}),
      payload: redactedPayload,
      prevHash,
    };

    const hash = computeRecordHash(prevHash, recordWithoutHash);
    const record = { ...recordWithoutHash, hash };
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');

    // セグメント上限超過時は次セグメントへローテーション（prevHash はそのまま引き継ぐ）
    if (state.currentSegmentBytes > 0 && state.currentSegmentBytes + lineBytes > this.maxSegmentBytes) {
      state.currentSegmentIndex += 1;
      state.currentSegmentBytes = 0;
    }

    const segPath = path.join(state.dir, formatSegmentFilename(state.currentSegmentIndex));
    const fd = fs.openSync(
      segPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
      0o600,
    );
    try {
      fs.writeSync(fd, line, null, 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    try {
      fs.chmodSync(segPath, 0o600);
    } catch {
      // ignore chmod failures on restricted filesystems
    }

    state.lastSeq = seq;
    state.lastHash = hash;
    state.currentSegmentBytes += lineBytes;
    state.totalBytes += lineBytes;

    return record;
  }

  /**
   * ワークスペースの全セグメントを読み取り、ハッシュチェーンと連番の整合性を検証する。
   */
  verify(rootReal) {
    const { workspaceKey, dir } = this.getWorkspaceDir(rootReal);
    const segments = this.#listSegments(dir);
    let expectedSeq = 1;
    let expectedPrevHash = 'GENESIS';
    let totalRecords = 0;
    let verifiedRecords = 0;
    const errors = [];

    for (const seg of segments) {
      const content = fs.readFileSync(seg.fullPath, 'utf8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const raw = lines[i];
        if (!raw.trim()) {
          continue;
        }
        totalRecords += 1;
        let rec;
        try {
          rec = JSON.parse(raw);
        } catch {
          errors.push({
            segment: seg.name,
            line: i + 1,
            code: 'INVALID_JSON',
            message: 'JSON として解析できません',
          });
          continue;
        }

        if (rec.seq !== expectedSeq) {
          errors.push({
            segment: seg.name,
            line: i + 1,
            code: 'SEQ_MISMATCH',
            message: `seq が不連続です（期待: ${expectedSeq}, 実際: ${rec.seq}）`,
          });
        }
        if (rec.prevHash !== expectedPrevHash) {
          errors.push({
            segment: seg.name,
            line: i + 1,
            code: 'PREV_HASH_MISMATCH',
            message: 'prevHash が直前レコードの hash と一致しません',
          });
        }

        const { hash, ...withoutHash } = rec;
        const recomputed = computeRecordHash(rec.prevHash, withoutHash);
        if (hash !== recomputed) {
          errors.push({
            segment: seg.name,
            line: i + 1,
            code: 'HASH_MISMATCH',
            message: 'レコードの hash が再計算値と一致しません（改ざんの可能性）',
          });
        } else if (rec.seq === expectedSeq && rec.prevHash === expectedPrevHash) {
          verifiedRecords += 1;
        }

        expectedSeq = (typeof rec.seq === 'number' ? rec.seq : expectedSeq) + 1;
        expectedPrevHash = typeof hash === 'string' ? hash : expectedPrevHash;
      }
    }

    return {
      ok: errors.length === 0,
      workspaceKey,
      segments: segments.length,
      totalRecords,
      verifiedRecords,
      errors,
    };
  }

  /**
   * 記録庫のレコードを条件付きで閲覧する（読み取り専用）。
   */
  query(rootReal, { runId, seatId, kind, from, to, cursor, limit = 100 } = {}) {
    const { workspaceKey, dir } = this.getWorkspaceDir(rootReal);
    const segments = this.#listSegments(dir);
    const parsedLimit = Math.min(Math.max(1, Number(limit) || 100), 1000);
    const cursorSeq = cursor ? Number(cursor) : 0;
    const fromMs = from ? Date.parse(from) : null;
    const toMs = to ? Date.parse(to) : null;

    const matched = [];
    for (const seg of segments) {
      const content = fs.readFileSync(seg.fullPath, 'utf8');
      const lines = content.split('\n');
      for (const raw of lines) {
        if (!raw.trim()) {
          continue;
        }
        let rec;
        try {
          rec = JSON.parse(raw);
        } catch {
          continue;
        }
        if (cursorSeq && rec.seq <= cursorSeq) {
          continue;
        }
        if (runId && rec.runId !== runId) {
          continue;
        }
        if (seatId && rec.payload?.seatId !== seatId && rec.actor !== `apprentice:${seatId}`) {
          continue;
        }
        if (kind && rec.kind !== kind) {
          continue;
        }
        if (fromMs !== null && Number.isFinite(fromMs)) {
          const ts = Date.parse(rec.timestamp);
          if (Number.isFinite(ts) && ts < fromMs) {
            continue;
          }
        }
        if (toMs !== null && Number.isFinite(toMs)) {
          const ts = Date.parse(rec.timestamp);
          if (Number.isFinite(ts) && ts > toMs) {
            continue;
          }
        }
        matched.push(rec);
      }
    }

    const page = matched.slice(0, parsedLimit);
    const nextCursor = matched.length > parsedLimit ? String(page[page.length - 1].seq) : null;
    const status = this.getStatus(rootReal);
    const integrity = this.verify(rootReal);

    return {
      workspaceKey,
      records: page,
      nextCursor,
      status,
      integrity,
    };
  }
}
