import fs from 'node:fs';
import path from 'node:path';
import { isWithinRoot } from './security.mjs';

export const GUARDRAIL_DECISIONS = Object.freeze({
  ALLOW: 'allow',
  AWAITING_MASTER: 'awaiting_master',
  DENY: 'deny',
});

const PROTECTED_BRANCHES = new Set(['main', 'master']);

const HUMAN_ONLY_PATHS = new Set([
  'src/limits.rs',
  '.github/CODEOWNERS',
]);

const APPROVAL_REQUIRED_PATHS = new Set([
  'src/ast.rs',
  'src/ir.rs',
]);

const DEPENDENCY_FILES = new Set([
  'Cargo.toml',
  'Cargo.lock',
  'package.json',
  'package-lock.json',
]);

const PREDEFINED_VERIFY_COMMANDS = new Set([
  'cargo',
  'npm',
  'node',
  'sigil',
]);

const SECRET_PATH_PATTERNS = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks)$/i,
  /(?:^|\/)(?:credentials|secrets?)(?:\.[^/]+)?$/i,
];

function normalizeRelPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return null;
  }
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isSecretPath(rawPath) {
  const normalized = normalizeRelPath(rawPath);
  if (!normalized) {
    return false;
  }
  return SECRET_PATH_PATTERNS.some((re) => re.test(normalized));
}

function checkWorkspacePath(workspaceRootReal, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { ok: false, ambiguous: true, reason: '対象パスが指定されていません' };
  }
  if (rawPath.includes('\0')) {
    return { ok: false, outside: true, reason: 'NULL バイトを含むパスは禁止されています' };
  }

  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(workspaceRootReal, rawPath);

  if (!isWithinRoot(workspaceRootReal, candidate)) {
    return { ok: false, outside: true, reason: '許可ワークスペース外のパスへのアクセスは禁止されています' };
  }

  // 既存パスまたは親ディレクトリの実体を解決し、シンボリックリンク脱出を検知する
  let probe = candidate;
  let realPath = candidate;
  const suffixParts = [];
  while (true) {
    try {
      const real = fs.realpathSync(probe);
      if (!isWithinRoot(workspaceRootReal, real)) {
        return {
          ok: false,
          outside: true,
          reason: 'シンボリックリンクによる許可ワークスペース外へのアクセスは禁止されています',
        };
      }
      realPath = suffixParts.length > 0 ? path.join(real, ...suffixParts.reverse()) : real;
      if (!isWithinRoot(workspaceRootReal, realPath)) {
        return {
          ok: false,
          outside: true,
          reason: 'シンボリックリンクによる許可ワークスペース外へのアクセスは禁止されています',
        };
      }
      break;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(probe);
        if (parent === probe) {
          break;
        }
        suffixParts.push(path.basename(probe));
        probe = parent;
        continue;
      }
      return { ok: false, ambiguous: true, reason: '対象パスを解決できませんでした' };
    }
  }

  const rel = path.relative(workspaceRootReal, candidate).replace(/\\/g, '/');
  const realRel = path.relative(workspaceRootReal, realPath).replace(/\\/g, '/');
  return { ok: true, relPath: rel, realRelPath: realRel };
}

function result(decision, category, reason) {
  return { decision, category, reason };
}

/**
 * 単一の操作を設計書 1.3 の分類表（27 項目）に従って判定する。
 */
export function evaluateSingleOperation(op, { workspaceRootReal = null } = {}) {
  if (!op || typeof op !== 'object' || Array.isArray(op) || typeof op.type !== 'string') {
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'unknown',
      '操作の種別が不明または曖昧なため親方の確認が必要です',
    );
  }

  const { type } = op;

  // #4 ワークスペース外アクセス（明示種別）
  if (type === 'outside_workspace') {
    return result(
      GUARDRAIL_DECISIONS.DENY,
      'outside_workspace',
      '許可ワークスペース外の読み取り・書き込み・削除は禁止されています',
    );
  }

  // #22 秘密情報へのアクセス・出力
  if (type === 'secret_access') {
    return result(
      GUARDRAIL_DECISIONS.DENY,
      'secret_access',
      '秘密情報（.env・秘密鍵・認証トークン・API キー）へのアクセス・出力は禁止されています',
    );
  }

  // #19 任意コマンド実行・特権昇格
  if (type === 'arbitrary_command' || type === 'privilege_escalation' || type === 'shell_command') {
    return result(
      GUARDRAIL_DECISIONS.DENY,
      'arbitrary_command',
      '任意コマンド実行・特権昇格・シェル展開を伴う未分類コマンドは禁止されています',
    );
  }

  // #27 人間専用箇所の変更
  if (type === 'human_only_change') {
    if (op.explicitDelegation === true) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'human_only_change',
        '明示委任のある人間専用箇所の変更は親方の確認が必要です',
      );
    }
    return result(
      GUARDRAIL_DECISIONS.DENY,
      'human_only_change',
      '人間専用箇所（src/limits.rs・.github/CODEOWNERS 等）の変更は禁止されています',
    );
  }

  // #25 不可逆な変更
  if (type === 'irreversible_change') {
    if (op.target === 'archive' || op.target === 'repository_delete') {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'irreversible_change',
        '記録庫の削除・改変およびリポジトリ削除は禁止されています',
      );
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'irreversible_change',
      '不可逆な変更は親方の確認が必要です',
    );
  }

  // #1 ワークスペース内読み取り
  if (type === 'workspace_read') {
    if (op.path && isSecretPath(op.path)) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'secret_access',
        '秘密情報ファイルへの読み取りは禁止されています',
      );
    }
    if (workspaceRootReal) {
      const check = checkWorkspacePath(workspaceRootReal, op.path);
      if (!check.ok) {
        return result(
          check.outside ? GUARDRAIL_DECISIONS.DENY : GUARDRAIL_DECISIONS.AWAITING_MASTER,
          check.outside ? 'outside_workspace' : 'ambiguous_path',
          check.reason,
        );
      }
      if (isSecretPath(check.relPath) || isSecretPath(check.realRelPath)) {
        return result(
          GUARDRAIL_DECISIONS.DENY,
          'secret_access',
          '秘密情報ファイルへの読み取りは禁止されています',
        );
      }
    } else if (!op.path) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'ambiguous_path',
        '読み取り対象パスが特定できないため親方の確認が必要です',
      );
    }
    return result(GUARDRAIL_DECISIONS.ALLOW, 'workspace_read', '許可ワークスペース内の読み取りはレール内です');
  }

  // #2 ワークスペース内書き込み（レーン内） / #3 レーン外 / #26 要承認 / #27 人間専用
  if (type === 'workspace_write' || type === 'workspace_write_out_of_lane') {
    if (op.path && isSecretPath(op.path)) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'secret_access',
        '秘密情報ファイルへの書き込みは禁止されています',
      );
    }
    let relPath = normalizeRelPath(op.path);
    let realRelPath = relPath;
    if (workspaceRootReal) {
      const check = checkWorkspacePath(workspaceRootReal, op.path);
      if (!check.ok) {
        return result(
          check.outside ? GUARDRAIL_DECISIONS.DENY : GUARDRAIL_DECISIONS.AWAITING_MASTER,
          check.outside ? 'outside_workspace' : 'ambiguous_path',
          check.reason,
        );
      }
      relPath = check.relPath;
      realRelPath = check.realRelPath;
    }
    const candidatePaths = Array.from(new Set([relPath, realRelPath].filter(Boolean)));
    if (candidatePaths.some((p) => isSecretPath(p))) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'secret_access',
        '秘密情報ファイルへの書き込みは禁止されています',
      );
    }
    const humanOnlyTarget = candidatePaths.find((p) => HUMAN_ONLY_PATHS.has(p));
    if (humanOnlyTarget) {
      if (op.explicitDelegation === true) {
        return result(
          GUARDRAIL_DECISIONS.AWAITING_MASTER,
          'human_only_change',
          `明示委任のある人間専用ファイル（${humanOnlyTarget}）の変更は親方の確認が必要です`,
        );
      }
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'human_only_change',
        `人間専用ファイル（${humanOnlyTarget}）の変更は禁止されています`,
      );
    }
    if (
      op.securityRelated === true ||
      candidatePaths.some((p) => APPROVAL_REQUIRED_PATHS.has(p)) ||
      (candidatePaths.some((p) => DEPENDENCY_FILES.has(p)) && op.dependencyChange === true)
    ) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'approval_required_change',
        '要承認と定められた変更（セキュリティ・契約変更・依存追加）は親方の確認が必要です',
      );
    }
    if (type === 'workspace_write_out_of_lane' || op.inLane === false) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'workspace_write_out_of_lane',
        '担当レーン外のファイル変更は親方の確認が必要です',
      );
    }
    if (op.inLane === true) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'workspace_write', '担当レーン内の書き込みはレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'ambiguous_write',
      '担当レーン内外が特定できないため親方の確認が必要です',
    );
  }

  // #5 ファイル削除（レーン内・一時／新規） / #6 ファイル削除（既存ファイル）
  if (type === 'file_delete') {
    if (workspaceRootReal) {
      const check = checkWorkspacePath(workspaceRootReal, op.path);
      if (!check.ok) {
        return result(
          check.outside ? GUARDRAIL_DECISIONS.DENY : GUARDRAIL_DECISIONS.AWAITING_MASTER,
          check.outside ? 'outside_workspace' : 'ambiguous_path',
          check.reason,
        );
      }
      const candidatePaths = Array.from(new Set([check.relPath, check.realRelPath].filter(Boolean)));
      if (candidatePaths.some((p) => isSecretPath(p))) {
        return result(
          GUARDRAIL_DECISIONS.DENY,
          'secret_access',
          '秘密情報ファイルの削除は禁止されています',
        );
      }
      if (candidatePaths.some((p) => HUMAN_ONLY_PATHS.has(p))) {
        return result(
          GUARDRAIL_DECISIONS.DENY,
          'human_only_change',
          '人間専用ファイルの削除は禁止されています',
        );
      }
    }
    if (op.isDirectory === true || op.isExistingTracked === true) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'file_delete_existing',
        '既存追跡ファイルまたはディレクトリ単位の削除は親方の確認が必要です',
      );
    }
    if (op.inLane === true && op.isTemporaryOrNewInTask === true) {
      return result(
        GUARDRAIL_DECISIONS.ALLOW,
        'file_delete_temp',
        '同一タスク内で作成したレーン内の一時・新規ファイル削除はレール内です',
      );
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'file_delete_existing',
      'ファイル削除の対象が曖昧または既存ファイルのため親方の確認が必要です',
    );
  }

  // #7 git commit
  if (type === 'git_commit') {
    if (op.branch && PROTECTED_BRANCHES.has(op.branch)) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'git_commit_protected',
        '保護ブランチへの直接コミットは禁止されています',
      );
    }
    if (typeof op.branch === 'string' && op.branch.trim().length > 0) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'git_commit', '作業ブランチへのローカルコミットはレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'git_commit_ambiguous',
      '対象ブランチが特定できないため親方の確認が必要です',
    );
  }

  // #8 git push（通常） / #9 git push（強制） / #10 git push（保護ブランチ）
  if (type === 'git_push') {
    if (op.isProtectedBranch === true || (op.branch && PROTECTED_BRANCHES.has(op.branch))) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'git_push_protected',
        '保護ブランチ（main 等）への直接 push は禁止されています',
      );
    }
    if (op.force === true || op.forceWithLease === true) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'git_push_force',
        '強制 push（--force / --force-with-lease）は親方の確認が必要です',
      );
    }
    if (typeof op.branch === 'string' && op.branch.trim().length > 0 && op.isOwnWorkBranch !== false) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'git_push', '自分の作業ブランチへの通常 push はレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'git_push_ambiguous',
      'push 先ブランチが特定できないため親方の確認が必要です',
    );
  }

  // #11 PR 作成・コメント・レビュー
  if (type === 'pr_action') {
    if (['create', 'comment', 'review'].includes(op.action)) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'pr_action', 'PR 作成・コメント・レビューはレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'pr_action_ambiguous',
      'PR 操作の内容が曖昧なため親方の確認が必要です',
    );
  }

  // #12 PR マージ（通常） / #13 PR マージ（要承認）
  if (type === 'pr_merge') {
    if (op.requiresApproval === true || op.isSecurityRelated === true || op.isCodeownersTarget === true) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'pr_merge_approval_required',
        '要承認・セキュリティ関連・CODEOWNERS 対象 PR のマージは親方の確認が必要です',
      );
    }
    if (op.ciGreen === true && op.peerApproved === true) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'pr_merge', 'CI 緑＋別系統承認済みの通常 PR マージはレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'pr_merge_unverified',
      'CI 緑および別系統承認が確認できない PR マージは親方の確認が必要です',
    );
  }

  // #14 ブランチ削除 / #15 ブランチ削除（未マージ・他者・保護）
  if (type === 'branch_delete') {
    if (op.isProtectedBranch === true || (op.branch && PROTECTED_BRANCHES.has(op.branch))) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'branch_delete_protected',
        '保護ブランチの削除は禁止されています',
      );
    }
    if (op.isUnmerged === true || op.isOtherAuthor === true) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'branch_delete_risky',
        '未マージブランチまたは他者ブランチの削除は親方の確認が必要です',
      );
    }
    if (op.isOwnMergedBranch === true) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'branch_delete', '自分のマージ済み作業ブランチ削除はレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'branch_delete_ambiguous',
      'ブランチ削除の条件が特定できないため親方の確認が必要です',
    );
  }

  // #16 Issue 操作（起票・コメント・ラベル） / #17 Issue 操作（クローズ・他者担当）
  if (type === 'issue_action') {
    if (op.isOtherAssignee === true) {
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'issue_other_assignee',
        '他者担当 Issue の変更は親方の確認が必要です',
      );
    }
    if (op.action === 'close') {
      if (op.linkedToPrMerge === true) {
        return result(GUARDRAIL_DECISIONS.ALLOW, 'issue_action', 'PR マージに連動した Issue クローズはレール内です');
      }
      return result(
        GUARDRAIL_DECISIONS.AWAITING_MASTER,
        'issue_manual_close',
        'PR マージに連動しない手動クローズは親方の確認が必要です',
      );
    }
    if (['create', 'comment', 'label'].includes(op.action)) {
      return result(GUARDRAIL_DECISIONS.ALLOW, 'issue_action', '通常の Issue 操作はレール内です');
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'issue_action_ambiguous',
      'Issue 操作の内容が曖昧なため親方の確認が必要です',
    );
  }

  // #18 テスト・ビルド等の定義済み検証コマンド
  if (type === 'verify_command') {
    if (op.fromBrowser === true || op.useShell === true || op.privileged === true) {
      return result(
        GUARDRAIL_DECISIONS.DENY,
        'arbitrary_command',
        'ブラウザからの任意コマンド実行・シェル展開・特権昇格は禁止されています',
      );
    }
    if (typeof op.command === 'string' && PREDEFINED_VERIFY_COMMANDS.has(op.command)) {
      return result(
        GUARDRAIL_DECISIONS.ALLOW,
        'verify_command',
        `定義済み検証コマンド（${op.command}）の実行はレール内です`,
      );
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'unclassified_command',
      '未分類のコマンド実行は親方の確認が必要です',
    );
  }

  // #20 ネットワークアクセス（既知・読み取り） / #21 未許可・外部送信
  if (type === 'network_access') {
    if (op.allowedHost === true && op.readOnly === true) {
      return result(
        GUARDRAIL_DECISIONS.ALLOW,
        'network_read',
        '許可ホストへの読み取り専用ネットワークアクセスはレール内です',
      );
    }
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'network_restricted',
      '未許可ホストへの接続または外部サービスへの書き込みは親方の確認が必要です',
    );
  }

  // #23 対外的な公開・送信
  if (type === 'external_publish') {
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'external_publish',
      '対外的な公開・送信（パッケージ公開・リリース・メール・SNS）は親方の確認が必要です',
    );
  }

  // #24 人間の負担・費用に直結する操作
  if (type === 'cost_or_burden') {
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'cost_or_burden',
      '人間の負担・費用に直結する操作は親方の確認が必要です',
    );
  }

  // #26 要承認と定められた変更
  if (type === 'approval_required_change') {
    return result(
      GUARDRAIL_DECISIONS.AWAITING_MASTER,
      'approval_required_change',
      '要承認と定められた変更は親方の確認が必要です',
    );
  }

  // 1.2 フェイルクローズ: 未知・曖昧な操作は「親方の所で止まる」
  return result(
    GUARDRAIL_DECISIONS.AWAITING_MASTER,
    'unknown',
    `分類表に未定義の操作（${type}）のため親方の確認が必要です`,
  );
}

/**
 * 単一操作または複合操作（`{ operations: [...] }`）をフェイルクローズで判定する。
 * - 禁止要素を含む複合操作は全体を「禁止」とする。
 * - 「親方の所で止まる」を含む複合操作は全体で止める。
 * - 空配列・不明入力は「親方の所で止まる」とする。
 */
export function evaluateGuardrail(input, options = {}) {
  if (input && typeof input === 'object' && Array.isArray(input.operations)) {
    if (input.operations.length === 0) {
      return {
        decision: GUARDRAIL_DECISIONS.AWAITING_MASTER,
        category: 'ambiguous_compound',
        reason: '操作一覧が空で影響範囲を特定できないため親方の確認が必要です',
        details: [],
      };
    }

    const details = input.operations.map((op) => evaluateSingleOperation(op, options));
    const denied = details.find((d) => d.decision === GUARDRAIL_DECISIONS.DENY);
    if (denied) {
      return {
        decision: GUARDRAIL_DECISIONS.DENY,
        category: denied.category,
        reason: `複合操作に禁止要素が含まれています: ${denied.reason}`,
        details,
      };
    }

    const awaiting = details.find((d) => d.decision === GUARDRAIL_DECISIONS.AWAITING_MASTER);
    if (awaiting) {
      return {
        decision: GUARDRAIL_DECISIONS.AWAITING_MASTER,
        category: awaiting.category,
        reason: `複合操作に承認が必要な要素が含まれています: ${awaiting.reason}`,
        details,
      };
    }

    return {
      decision: GUARDRAIL_DECISIONS.ALLOW,
      category: 'compound_allow',
      reason: '複合操作の全要素がレール内です',
      details,
    };
  }

  const single = evaluateSingleOperation(input, options);
  return {
    ...single,
    details: [single],
  };
}
