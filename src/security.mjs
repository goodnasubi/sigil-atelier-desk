import fs from 'node:fs';
import path from 'node:path';

// ADR 0081 決定 3 の安全境界定数
export const MAX_CONCURRENT_ANALYSES = 4;
export const ANALYSIS_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_SIGIL_FILES = 1_000;
export const MAX_SCAN_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB

export const WORKSHOP_SPEC_DIR = '.atelier-specs';
const EXCLUDED_DIRS = new Set(['.git', 'target', 'node_modules', WORKSHOP_SPEC_DIR]);

export class HttpError extends Error {
  constructor(statusCode, message, code = 'ERROR') {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/**
 * 対象パスが許可ルート配下（またはルート自身）に収まっているか検証する。
 */
export function isWithinRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  if (rel === '') {
    return true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 起動時に許可されたワークスペース一覧を管理する。
 */
export class WorkspaceRegistry {
  constructor(allowDirs) {
    const dirs = Array.isArray(allowDirs) && allowDirs.length > 0 ? allowDirs : [process.cwd()];
    this.workspaces = [];
    this.byId = new Map();

    const seenReal = new Set();
    for (const rawDir of dirs) {
      if (typeof rawDir !== 'string' || rawDir.trim() === '') {
        throw new Error('許可ディレクトリが空です');
      }
      const realDir = fs.realpathSync(rawDir);
      const stat = fs.statSync(realDir);
      if (!stat.isDirectory()) {
        throw new Error(`許可パスがディレクトリではありません: ${rawDir}`);
      }
      if (seenReal.has(realDir)) {
        continue;
      }
      seenReal.add(realDir);
      const id = `ws-${this.workspaces.length}`;
      const entry = {
        id,
        name: path.basename(realDir) || id,
        rootReal: realDir,
      };
      this.workspaces.push(entry);
      this.byId.set(id, entry);
    }

    if (this.workspaces.length === 0) {
      throw new Error('有効なワークスペースが 1 つもありません');
    }
  }

  listPublic() {
    return this.workspaces.map(({ id, name }) => ({ id, name }));
  }

  get(workspaceId) {
    if (!workspaceId) {
      return this.workspaces[0];
    }
    const ws = this.byId.get(workspaceId);
    if (!ws) {
      throw new HttpError(404, `指定されたワークスペースが見つかりません: ${workspaceId}`, 'WORKSPACE_NOT_FOUND');
    }
    return ws;
  }
}

/**
 * 相対パスを検証し、許可ディレクトリ配下の実体 `.sigil` ファイルパスを返す。
 * 絶対パス・`..`・NULL バイト・シンボリックリンクによる許可範囲外脱出は 403 で拒否する。
 */
export function resolveSafeSigilPath(workspaceRootReal, rawRelPath) {
  if (typeof rawRelPath !== 'string' || rawRelPath.length === 0) {
    throw new HttpError(403, 'パスが指定されていません', 'INVALID_PATH');
  }
  if (rawRelPath.includes('\0')) {
    throw new HttpError(403, 'NULL バイトを含むパスは許可されていません', 'INVALID_PATH');
  }
  if (rawRelPath.includes('\\')) {
    throw new HttpError(403, 'バックスラッシュを含むパスは許可されていません', 'INVALID_PATH');
  }
  if (rawRelPath.startsWith('/') || path.isAbsolute(rawRelPath) || /^[a-zA-Z]:/.test(rawRelPath)) {
    throw new HttpError(403, '絶対パスは許可されていません', 'ABSOLUTE_PATH_FORBIDDEN');
  }

  const segments = rawRelPath.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HttpError(403, '不正なパスセグメントが含まれています', 'PATH_TRAVERSAL_FORBIDDEN');
    }
  }

  if (!rawRelPath.endsWith('.sigil')) {
    throw new HttpError(403, '.sigil ファイル以外は参照できません', 'EXTENSION_FORBIDDEN');
  }

  const candidatePath = path.resolve(workspaceRootReal, ...segments);
  if (!isWithinRoot(workspaceRootReal, candidatePath)) {
    throw new HttpError(403, '許可ディレクトリ外のパスは参照できません', 'OUTSIDE_WORKSPACE');
  }

  let realPath;
  try {
    realPath = fs.realpathSync(candidatePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new HttpError(404, `ファイルが見つかりません: ${rawRelPath}`, 'FILE_NOT_FOUND');
    }
    throw new HttpError(403, 'パスを解決できませんでした', 'PATH_RESOLVE_FORBIDDEN');
  }

  if (!isWithinRoot(workspaceRootReal, realPath)) {
    throw new HttpError(403, 'シンボリックリンクによる許可ディレクトリ外の参照は禁止されています', 'SYMLINK_ESCAPE_FORBIDDEN');
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    throw new HttpError(403, '通常ファイル以外は参照できません', 'NOT_A_FILE');
  }

  return {
    absPath: realPath,
    relPath: segments.join('/'),
  };
}

/**
 * スナップショット（比較対象ディレクトリ）の相対パスを検証し、許可ディレクトリ配下の実体ディレクトリを返す。
 * `.`（ワークスペース直下）だけは許可する。絶対パス・`..`・NULL バイト・バックスラッシュ・
 * シンボリックリンクによる許可ディレクトリ外への脱出は 403 で拒否する。
 */
export function resolveSafeSnapshotDir(workspaceRootReal, rawRelPath) {
  if (typeof rawRelPath !== 'string' || rawRelPath.length === 0) {
    throw new HttpError(403, 'スナップショットのパスが指定されていません', 'INVALID_PATH');
  }
  if (rawRelPath.includes('\0')) {
    throw new HttpError(403, 'NULL バイトを含むパスは許可されていません', 'INVALID_PATH');
  }
  if (rawRelPath.includes('\\')) {
    throw new HttpError(403, 'バックスラッシュを含むパスは許可されていません', 'INVALID_PATH');
  }
  if (rawRelPath.startsWith('/') || path.isAbsolute(rawRelPath) || /^[a-zA-Z]:/.test(rawRelPath)) {
    throw new HttpError(403, '絶対パスは許可されていません', 'ABSOLUTE_PATH_FORBIDDEN');
  }

  const segments = rawRelPath === '.' ? [] : rawRelPath.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new HttpError(403, '不正なパスセグメントが含まれています', 'PATH_TRAVERSAL_FORBIDDEN');
    }
  }
  if (segments.some((seg) => EXCLUDED_DIRS.has(seg))) {
    throw new HttpError(403, '除外対象のディレクトリはスナップショットにできません', 'EXCLUDED_DIR_FORBIDDEN');
  }

  const candidatePath = path.resolve(workspaceRootReal, ...segments);
  if (!isWithinRoot(workspaceRootReal, candidatePath)) {
    throw new HttpError(403, '許可ディレクトリ外のパスは参照できません', 'OUTSIDE_WORKSPACE');
  }

  let realPath;
  try {
    realPath = fs.realpathSync(candidatePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new HttpError(404, `ディレクトリが見つかりません: ${rawRelPath}`, 'SNAPSHOT_NOT_FOUND');
    }
    throw new HttpError(403, 'パスを解決できませんでした', 'PATH_RESOLVE_FORBIDDEN');
  }

  if (!isWithinRoot(workspaceRootReal, realPath)) {
    throw new HttpError(403, 'シンボリックリンクによる許可ディレクトリ外の参照は禁止されています', 'SYMLINK_ESCAPE_FORBIDDEN');
  }

  if (!fs.statSync(realPath).isDirectory()) {
    throw new HttpError(403, 'ディレクトリ以外はスナップショットにできません', 'NOT_A_DIRECTORY');
  }

  return {
    absPath: realPath,
    relPath: segments.length === 0 ? '.' : segments.join('/'),
  };
}

/**
 * スナップショット候補のディレクトリ一覧（許可ワークスペース内、`.` を含む相対パス）。
 * 深さ 3・200 件まで。`.git` / `target` / `node_modules` と、許可範囲外を指すシンボリックリンクは除く。
 */
export function listWorkspaceDirs(workspaceRootReal, { maxDepth = 3, maxEntries = 200 } = {}) {
  const dirs = ['.'];
  const visited = new Set([workspaceRootReal]);
  let truncated = false;

  function walk(currentRealDir, relPrefix, depth) {
    if (depth >= maxDepth || truncated) {
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(currentRealDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) {
        return;
      }
      if (EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }
      let realPath;
      try {
        realPath = fs.realpathSync(path.join(currentRealDir, entry.name));
        if (!isWithinRoot(workspaceRootReal, realPath) || !fs.statSync(realPath).isDirectory()) {
          continue;
        }
      } catch {
        continue;
      }
      if (visited.has(realPath)) {
        continue;
      }
      visited.add(realPath);
      if (dirs.length >= maxEntries) {
        truncated = true;
        return;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      dirs.push(relPath);
      walk(realPath, relPath, depth + 1);
    }
  }

  walk(workspaceRootReal, '', 0);
  return { dirs, truncated };
}

/**
 * 許可ワークスペース内の `.sigil` ファイルを走査する。
 * 上限: 1,000 ファイル / 総サイズ 50 MiB。`.git` / `target` / `node_modules` は除外。
 */
export function scanWorkspaceSigilFiles(
  workspaceRootReal,
  { maxFiles = MAX_SIGIL_FILES, maxTotalBytes = MAX_SCAN_TOTAL_BYTES } = {},
) {
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  let truncateReason = null;
  const visitedDirs = new Set([workspaceRootReal]);

  function walk(currentRealDir, relPrefix) {
    if (truncated) {
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(currentRealDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) {
        return;
      }

      if (EXCLUDED_DIRS.has(entry.name)) {
        continue;
      }

      const fullPath = path.join(currentRealDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      let realPath;
      let stat;
      try {
        realPath = fs.realpathSync(fullPath);
        if (!isWithinRoot(workspaceRootReal, realPath)) {
          // 許可ディレクトリ外を指すシンボリックリンクは無視する
          continue;
        }
        stat = fs.statSync(realPath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (visitedDirs.has(realPath)) {
          continue;
        }
        visitedDirs.add(realPath);
        walk(realPath, relPath);
      } else if (stat.isFile() && entry.name.endsWith('.sigil')) {
        if (files.length >= maxFiles) {
          truncated = true;
          truncateReason = `ファイル数上限（${maxFiles} 件）に達しました`;
          return;
        }
        if (totalBytes + stat.size > maxTotalBytes) {
          truncated = true;
          truncateReason = `総サイズ上限（${Math.floor(maxTotalBytes / (1024 * 1024))} MiB）に達しました`;
          return;
        }
        totalBytes += stat.size;
        files.push({
          relPath,
          absPath: realPath,
          size: stat.size,
        });
      }
    }
  }

  walk(workspaceRootReal, '');

  return {
    files,
    totalBytes,
    truncated,
    truncateReason,
  };
}

/**
 * 並行解析数を制限するセマフォ（既定上限 4、超過時は 429）。
 */
export class ConcurrencyLimiter {
  constructor(maxConcurrent = MAX_CONCURRENT_ANALYSES) {
    this.maxConcurrent = maxConcurrent;
    this.active = 0;
  }

  acquireOrThrow() {
    if (this.active >= this.maxConcurrent) {
      throw new HttpError(
        429,
        `並行解析上限（${this.maxConcurrent}）を超過しました。しばらく待ってから再試行してください`,
        'TOO_MANY_CONCURRENT_ANALYSES',
      );
    }
    this.active += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}
