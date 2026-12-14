// 由来（逐語の写し）: goodnasubi/sigil-karakuri-stage `browser/karakuri-backend.mjs` の 1〜444 行
//   （コミット cb6a57d。SHA-256・UTF-8・正規 JSON の数値と文字列・SPEC_SCHEMA・specDigest）。
// 目的: 連携束の検証の結び付け 2（`spec.json` の `digest` の再計算。docs/spec-format.md §2・§6.4）を、
//   Karakuri を実行せず Atelier の中で行うため。依存ゼロ・外部コマンドなしの方針（README）を保つ。
// 注意: 内容を直さない。Karakuri 側の仕様の版（karakuri-spec v3）が変わったら、この写しを入れ替える。
//   食い違いは test/karakuri-bundle-view.test.mjs が、Karakuri が書いた実物の束（test/fixtures/karakuri/）で検出する。
// Karakuri 段 2-3: ブラウザバックエンド境界（load・set_params・step・frame）と変形評価。
//
// 仕様の正本は docs/backend-boundary.md（型・契約・エラー・拒否ログ形式）と
// docs/spec-format.md、評価規則の共有先は sigil/karakuri/reference.sigil。
//
// 外部依存なしの素の ES module。ブラウザと Node.js の両方でそのまま読み込める。
// Node.js 固有 API（node: import、process、Buffer、require）は使わない。
// 失敗は閉じる: 扱えない入力は黙って近似・代替せず、理由付きの型付きエラーで拒否する。

// ---------------------------------------------------------------------------
// SHA-256（同期・自前実装。WebCrypto の非同期 API には依存しない）
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Uint8Array の SHA-256 を Uint8Array(32) で返す。 */
export function sha256Bytes(data) {
  const len = data.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  // ビット長（64 ビット big endian）。len は 2^32 バイト未満を想定するが上位も正しく書く。
  dv.setUint32(padded.length - 8, Math.floor(len / 0x20000000) >>> 0, false);
  dv.setUint32(padded.length - 4, (len << 3) >>> 0, false);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15];
      const b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) odv.setUint32(i * 4, h[i], false);
  return out;
}

function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

/** Uint8Array の SHA-256 を 64 文字小文字 16 進で返す。 */
export function sha256Hex(data) {
  return toHex(sha256Bytes(data));
}

// ---------------------------------------------------------------------------
// UTF-8 と文字列の比較
// ---------------------------------------------------------------------------

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** 文字列を UTF-8 バイト列にする。孤立サロゲートは表現できないので null を返す。 */
export function utf8Encode(str) {
  if (LONE_SURROGATE.test(str)) return null;
  const out = [];
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return Uint8Array.from(out);
}

/** UTF-8 バイト辞書順の比較（a < b なら負、等しければ 0）。UTF-16 コード単位順とは異なりうる。 */
export function compareUtf8(a, b) {
  const ab = utf8Encode(a);
  const bb = utf8Encode(b);
  // part_id は load で孤立サロゲートを拒否済み。ここへ来る入力は常に符号化できる。
  const n = Math.min(ab.length, bb.length);
  for (let i = 0; i < n; i++) {
    if (ab[i] !== bb[i]) return ab[i] < bb[i] ? -1 : 1;
  }
  return ab.length === bb.length ? 0 : ab.length < bb.length ? -1 : 1;
}

// ---------------------------------------------------------------------------
// 正規 JSON（docs/spec-format.md §2。Sigil の json.stringify の出力に合わせる）
// ---------------------------------------------------------------------------

const POW5_CACHE = new Map();
function pow5(k) {
  let v = POW5_CACHE.get(k);
  if (v === undefined) {
    v = 5n ** BigInt(k);
    POW5_CACHE.set(k, v);
  }
  return v;
}

/**
 * Float の正規 JSON 表現。Sigil の json.stringify は binary64 の値を「厳密な 10 進展開」
 * （最短表現ではない。例: 0.016 → 0.01600000000000000033306690738754696212708950042724609375）で
 * 書き、整数部と小数部の間に `.` を置き、小数部の末尾 0 を落として最低 1 桁（`1.0`）を残す。
 * 指数表記は使わない。-0.0 は 0.0 に正規化する。有限値のみ受け付ける。
 */
export function canonicalFloat(x) {
  if (typeof x !== 'number' || !Number.isFinite(x)) throw new TypeError('有限の number が必要');
  if (x === 0) return '0.0';
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, x, false);
  const hi = dv.getUint32(0, false);
  const lo = dv.getUint32(4, false);
  const negative = hi >>> 31 === 1;
  const exp = (hi >>> 20) & 0x7ff;
  const frac = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let m;
  let e;
  if (exp === 0) {
    m = frac;
    e = -1074;
  } else {
    m = frac | (1n << 52n);
    e = exp - 1075;
  }
  const sign = negative ? '-' : '';
  if (e >= 0) return sign + (m << BigInt(e)).toString() + '.0';
  const k = -e;
  const digits = (m * pow5(k)).toString().padStart(k + 1, '0');
  const intPart = digits.slice(0, digits.length - k);
  const fracPart = digits.slice(digits.length - k).replace(/0+$/, '');
  return sign + intPart + '.' + (fracPart === '' ? '0' : fracPart);
}

/**
 * 文字列の正規 JSON 表現。Sigil の json.stringify は `"` と `\` を `\"` `\\` に、
 * U+0000〜U+001F を `\u00xx`（小文字 16 進。`\n` `\t` も `\u000a` `\u0009`）にし、
 * それ以外（U+007F、非 ASCII、`/` を含む）は UTF-8 のまま出す。
 */
export function canonicalString(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += '\\\\';
    else if (c < 0x20) out += '\\u00' + c.toString(16).padStart(2, '0');
    else out += s[i];
  }
  return out + '"';
}

// ---------------------------------------------------------------------------
// 仕様スキーマ（docs/spec-format.md §3）。型検査・正規 JSON 化・複製を 1 回の走査で行う。
// ---------------------------------------------------------------------------

const T_STR = { t: 'str' };
const T_INT = { t: 'int' };
const T_BOOL = { t: 'bool' };
const T_FLOAT = { t: 'float' };
const obj = (fields, nullable = false) => ({ t: 'obj', fields, nullable });
const arr = (item) => ({ t: 'arr', item });
const vec2 = { t: 'tuple', items: [T_FLOAT, T_FLOAT] };
const tri = { t: 'tuple', items: [T_INT, T_INT, T_INT] };
const tolerance = obj({ abs: T_FLOAT, rel: T_FLOAT });

const SPEC_SCHEMA = obj({
  format: T_STR,
  spec: obj({
    name: T_STR,
    assets: arr(obj({ id: T_STR, sha256: T_STR })),
    parameters: arr(obj({ id: T_STR, type: T_STR, min: T_FLOAT, max: T_FLOAT, default: T_FLOAT, unit: T_STR })),
    input_mappings: arr(
      obj({
        id: T_STR,
        input_name: T_STR,
        input_min: T_FLOAT,
        input_max: T_FLOAT,
        target_param_id: T_STR,
        keys: arr(obj({ input: T_FLOAT, value: T_FLOAT })),
      }),
    ),
    meshes: arr(obj({ id: T_STR, vertices: arr(vec2), uvs: arr(vec2), triangles: arr(tri) })),
    deformers: arr(
      obj({
        id: T_STR,
        kind: T_STR,
        parent_id: T_STR,
        param_id: T_STR,
        transform_keys: arr(
          obj({ param: T_FLOAT, tx: T_FLOAT, ty: T_FLOAT, rot_deg: T_FLOAT, sx: T_FLOAT, sy: T_FLOAT, dz: T_FLOAT }),
        ),
        warp_grid: obj(
          {
            x_min: T_FLOAT,
            x_max: T_FLOAT,
            y_min: T_FLOAT,
            y_max: T_FLOAT,
            keys: arr(obj({ param: T_FLOAT, offsets: { t: 'tuple', items: [vec2, vec2, vec2, vec2] } })),
          },
          true,
        ),
      }),
    ),
    parts: arr(
      obj({
        id: T_STR,
        asset_id: T_STR,
        asset_hash: T_STR,
        mesh_id: T_STR,
        deformer_id: T_STR,
        draw_order: T_FLOAT,
        opacity: T_FLOAT,
      }),
    ),
    expressions: arr(obj({ id: T_STR, values: arr(obj({ param_id: T_STR, value: T_FLOAT })) })),
    motions: arr(
      obj({
        id: T_STR,
        loop: T_BOOL,
        duration_steps: T_INT,
        tracks: arr(obj({ param_id: T_STR, keys: arr(obj({ step: T_INT, value: T_FLOAT })) })),
      }),
    ),
    step_dt: T_FLOAT,
    physics: arr(
      obj({
        id: T_STR,
        model: T_STR,
        integrator: T_STR,
        dt: T_FLOAT,
        mass: T_FLOAT,
        stiffness: T_FLOAT,
        damping: T_FLOAT,
        input_param_id: T_STR,
        input_gain: T_FLOAT,
        target_param_id: T_STR,
        max_displacement: T_FLOAT,
        max_velocity: T_FLOAT,
        max_acceleration: T_FLOAT,
      }),
    ),
    invariants: obj({
      max_stretch_ratio: T_FLOAT,
      order_invariants: arr(obj({ front_part_id: T_STR, back_part_id: T_STR })),
    }),
    validation: obj({ grid_steps: T_INT, random_samples: T_INT, random_seed: T_INT, physics_steps: T_INT }),
    conformance: obj({
      reference_impl: obj({ name: T_STR, version: T_STR, digest: T_STR }),
      tolerances: obj({
        vertex_position: tolerance,
        parameter_value: tolerance,
        physics_output: tolerance,
        draw_order: tolerance,
      }),
    }),
  }),
  version: T_INT,
});

/** 走査中に見つかった入力不正。`kind` は LoadError の種別。 */
class Issue extends Error {
  constructor(kind, target, reason, expected = null, actual = null) {
    super(reason);
    this.kind = kind;
    this.target = target;
    this.reason = reason;
    this.expected = expected;
    this.actual = actual;
  }
}

function describe(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function pathKind(path) {
  // conformance 節と step_dt の不正は InvalidConformance（ADR 0002 決定 4）
  return path === '$.spec.conformance' || path.startsWith('$.spec.conformance.') || path === '$.spec.step_dt'
    ? 'InvalidConformance'
    : 'InvalidSpec';
}

function utf8KeyCompare(a, b) {
  return compareUtf8(a, b);
}

/** 値を走査し、{ text: 正規 JSON, copy: 検査済み複製 } を返す。 */
function walk(value, schema, path) {
  switch (schema.t) {
    case 'str': {
      if (typeof value !== 'string') {
        throw new Issue(pathKind(path), path, `文字列が必要（実際: ${describe(value)}）: ${path}`, 'string', describe(value));
      }
      if (LONE_SURROGATE.test(value)) {
        throw new Issue(pathKind(path), path, `UTF-8 で表現できない孤立サロゲートを含む: ${path}`);
      }
      return { text: canonicalString(value), copy: value };
    }
    case 'bool': {
      if (typeof value !== 'boolean') {
        throw new Issue(pathKind(path), path, `真偽値が必要（実際: ${describe(value)}）: ${path}`, 'boolean', describe(value));
      }
      return { text: value ? 'true' : 'false', copy: value };
    }
    case 'int': {
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        throw new Issue(
          pathKind(path),
          path,
          `安全な整数が必要（|n| <= 2^53-1。範囲外の整数は JS の number では厳密に表現できないため拒否する）: ${path}`,
          'safe integer',
          typeof value === 'number' ? String(value) : describe(value),
        );
      }
      const n = value === 0 ? 0 : value;
      return { text: String(n), copy: n };
    }
    case 'float': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Issue(
          pathKind(path),
          path,
          `有限の数値が必要: ${path}`,
          'finite number',
          typeof value === 'number' ? String(value) : describe(value),
        );
      }
      const n = value === 0 ? 0 : value; // -0.0 → 0.0
      return { text: canonicalFloat(n), copy: n };
    }
    case 'arr': {
      if (!Array.isArray(value)) {
        throw new Issue(pathKind(path), path, `配列が必要（実際: ${describe(value)}）: ${path}`, 'array', describe(value));
      }
      const texts = [];
      const copy = [];
      for (let i = 0; i < value.length; i++) {
        const r = walk(value[i], schema.item, `${path}[${i}]`);
        texts.push(r.text);
        copy.push(r.copy);
      }
      return { text: '[' + texts.join(',') + ']', copy };
    }
    case 'tuple': {
      if (!Array.isArray(value) || value.length !== schema.items.length) {
        throw new Issue(
          pathKind(path),
          path,
          `長さ ${schema.items.length} の配列が必要: ${path}`,
          `array[${schema.items.length}]`,
          Array.isArray(value) ? `array[${value.length}]` : describe(value),
        );
      }
      const texts = [];
      const copy = [];
      for (let i = 0; i < value.length; i++) {
        const r = walk(value[i], schema.items[i], `${path}[${i}]`);
        texts.push(r.text);
        copy.push(r.copy);
      }
      return { text: '[' + texts.join(',') + ']', copy };
    }
    case 'obj': {
      if (value === null && schema.nullable) return { text: 'null', copy: null };
      if (!isPlainObject(value)) {
        throw new Issue(pathKind(path), path, `オブジェクトが必要（実際: ${describe(value)}）: ${path}`, 'object', describe(value));
      }
      const have = Object.keys(value);
      for (const k of have) {
        if (!Object.prototype.hasOwnProperty.call(schema.fields, k)) {
          throw new Issue(pathKind(`${path}.${k}`), `${path}.${k}`, `未知の欄（黙って無視しない）: ${path}.${k}`);
        }
      }
      const keys = Object.keys(schema.fields).sort(utf8KeyCompare);
      const parts = [];
      const copy = {};
      for (const k of keys) {
        if (!Object.prototype.hasOwnProperty.call(value, k)) {
          throw new Issue(pathKind(`${path}.${k}`), `${path}.${k}`, `必須欄がない: ${path}.${k}`);
        }
        const r = walk(value[k], schema.fields[k], `${path}.${k}`);
        parts.push(canonicalString(k) + ':' + r.text);
        copy[k] = r.copy;
      }
      return { text: '{' + parts.join(',') + '}', copy };
    }
    default:
      throw new Error('内部エラー: 未知のスキーマ型');
  }
}

/**
 * パース済みの仕様オブジェクト（format・spec・version を持つもの。digest 欄の有無は問わない）の
 * 正規 JSON の SHA-256（64 文字小文字 16 進）を返す。スキーマに合わない入力は Error を投げる。
 * 試験が仕様を作り直して再署名するための補助であり、境界の呼び出しではない。
 */
export function specDigest(spec) {
  return sha256Hex(utf8Encode(canonicalSpecJson(spec)));
}

/**
 * `digest` 欄を除いた正規 JSON テキスト（キー UTF-8 バイト辞書順・compact・Sigil と同じ数値表現）。
 * 素材ハッシュを差し替えた仕様を書き出し、`{"digest":"<specDigest>",` + 本文の先頭 `{` を除いたもの、で再署名するための補助（段 2-5 のプレビュー用）。
 * スキーマに合わない入力は Error を投げる。
 */
export function canonicalSpecJson(spec) {
  const body = { format: spec.format, spec: spec.spec, version: spec.version };
  return walk(body, SPEC_SCHEMA, '$').text;
}

// ---------------------------------------------------------------------------
// 仕様内部の意味検査（reference.sigil の validate_spec_for_eval と checker の静的検査に対応）
