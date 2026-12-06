import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HttpError, WORKSHOP_SPEC_DIR } from './security.mjs';
const MAX_BYTES = 64 * 1024;
const MAX_SPECS = 500;
const MAX_SOURCES = 20;
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const KINDS = new Set(['web', 'file', 'image', 'url', 'video', 'youtube', 'sns']);

function invalid(message) {
  return new HttpError(400, message, 'INVALID_WORKSHOP_SPEC');
}

function objectWithFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some((key) => !fields.includes(key))) {
    throw invalid('仕様に未対応の項目があります');
  }
}

function field(value, label, limit, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) {
    throw invalid(`${label}を確認してください（最大 ${limit} 文字）`);
  }
  return value.trim();
}

function validateSpec(value) {
  objectWithFields(value, ['title', 'intent', 'requires', 'ensures', 'effects', 'sources']);
  if (!Array.isArray(value.sources) || value.sources.length > MAX_SOURCES) {
    throw invalid(`調査材料は最大 ${MAX_SOURCES} 件です`);
  }
  return {
    title: field(value.title, '件名', 120, true),
    intent: field(value.intent, '自由文', 4000),
    requires: field(value.requires, '事前条件', 2000),
    ensures: field(value.ensures, '事後条件・受け入れ基準', 2000, true),
    effects: field(value.effects, '効果', 2000),
    sources: value.sources.map((source) => {
      objectWithFields(source, ['kind', 'reference', 'note']);
      if (!KINDS.has(source.kind)) {
        throw invalid('調査材料の種別を確認してください');
      }
      return {
        kind: source.kind,
        reference: field(source.reference, '出典', 1000, true),
        note: field(source.note, '根拠メモ', 1000),
      };
    }),
  };
}

export async function readWorkshopSpec(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
      req.headers['x-atelier-spec'] !== 'confirm' ||
      (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
    throw new HttpError(403, '設計室と同じオリジンから JSON で確定してください', 'WORKSHOP_REQUEST_FORBIDDEN');
  }
  const chunks = [];
  let size = 0;
  // for-await の早期終了でソケットを閉じないようにし、エラー応答を返す。
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BYTES) {
      req.resume();
      throw new HttpError(413, '仕様データが 64 KiB を超えています', 'WORKSHOP_SPEC_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('仕様の JSON が不正です');
  }
  return validateSpec(body);
}

function storeDirectory(root, create = false) {
  const dir = path.join(root, WORKSHOP_SPEC_DIR);
  try {
    // 起動時に登録した正規パスが、後からリンクに変わっていないことも確認する。
    if (fs.realpathSync(root) !== root) {
      throw new HttpError(403, '許可ワークスペースの実体が変わっています', 'WORKSHOP_STORE_FORBIDDEN');
    }
    if (create) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) {
      throw new HttpError(403, '仕様の保存先が不正です', 'WORKSHOP_STORE_FORBIDDEN');
    }
    return dir;
  } catch (error) {
    if (!create && error.code === 'ENOENT') return null;
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
      throw new HttpError(403, 'ワークスペースの仕様保存先にアクセスできません', 'WORKSHOP_STORE_FORBIDDEN');
    }
    throw error;
  }
}

function specIds(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && ID.test(entry.name.slice(0, -5)))
    .map((entry) => entry.name.slice(0, -5));
}

function readSpec(dir, id) {
  try {
    const fd = fs.openSync(path.join(dir, `${id}.json`),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES + 200) {
        throw new HttpError(403, '仕様ファイルを参照できません', 'WORKSHOP_STORE_FORBIDDEN');
      }
      const contents = fs.readFileSync(fd, 'utf8');
      let record;
      try {
        record = JSON.parse(contents);
      } catch {
        throw invalid('保存された仕様の JSON が不正です');
      }
      objectWithFields(record, ['confirmedAt', 'title', 'intent', 'requires', 'ensures', 'effects', 'sources']);
      const { confirmedAt, ...spec } = record;
      if (typeof confirmedAt !== 'string' || !Number.isFinite(Date.parse(confirmedAt))) {
        throw invalid('保存された仕様の確定日時が不正です');
      }
      return { id, confirmedAt, ...validateSpec(spec) };
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (['ELOOP', 'EACCES', 'EPERM'].includes(error.code)) {
      throw new HttpError(403, '仕様ファイルを参照できません', 'WORKSHOP_STORE_FORBIDDEN');
    }
    throw error;
  }
}

export function getWorkshopSpec(root, id) {
  if (!ID.test(id)) throw invalid('仕様 ID が不正です');
  const dir = storeDirectory(root);
  const spec = dir && readSpec(dir, id);
  if (!spec) throw new HttpError(404, '確定仕様が見つかりません', 'WORKSHOP_SPEC_NOT_FOUND');
  return spec;
}

export function listWorkshopSpecs(root) {
  const dir = storeDirectory(root);
  if (!dir) return [];
  const summaries = [];
  for (const id of specIds(dir)) {
    try {
      const spec = readSpec(dir, id);
      if (spec) summaries.push({ id, title: spec.title, confirmedAt: spec.confirmedAt });
    } catch (error) {
      if (!(error instanceof HttpError) ||
          !['INVALID_WORKSHOP_SPEC', 'WORKSHOP_STORE_FORBIDDEN'].includes(error.code)) {
        throw error;
      }
    }
  }
  return summaries.sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt) || a.id.localeCompare(b.id));
}

export function confirmWorkshopSpec(root, spec) {
  const dir = storeDirectory(root, true);
  if (specIds(dir).length >= MAX_SPECS) {
    throw new HttpError(409, '確定仕様が上限（500 件）に達しました', 'WORKSHOP_STORE_FULL');
  }
  const id = randomUUID();
  const record = { ...spec, confirmedAt: new Date().toISOString() };
  const target = path.join(dir, `${id}.json`);
  const temp = path.join(dir, `${id}.tmp`);
  try {
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(record));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      // サーバーが生成した新規 ID に、書き込み済みのレコードを公開する。
      fs.renameSync(temp, target);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
  } catch (error) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) {
      throw new HttpError(403, '仕様保存先に書き込めません', 'WORKSHOP_STORE_FORBIDDEN');
    }
    throw error;
  }
  return { id, ...record };
}
