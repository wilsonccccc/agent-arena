// 提现自动风控规则引擎 —— 全部由代码判定，没有任何人工审核环节
// 命中规则 → 自动进入 cooling（冷却）状态 → 到 eligible_at 自动放行
// 超出硬上限 → 自动拒绝并退回余额
import * as db from './db.js';

export const USDT_UNIT = 1_000_000;

function envInt(name, def) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
}
// 冷却类参数允许为 0（表示关闭该规则），便于部署时按需开关
function envCooldown(name, defMinutes) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v * 60 * 1000 : defMinutes * 60 * 1000;
}

// ── 可配置规则参数（环境变量覆盖） ──────────────────────
export const RULES = {
  dailyLimitUnits: envInt('RISK_DAILY_LIMIT_USDT', 1000) * USDT_UNIT,
  largeAmountUnits: envInt('RISK_LARGE_AMOUNT_USDT', 200) * USDT_UNIT,
  newAddressMs: envInt('RISK_NEW_ADDRESS_HOURS', 6) * 3600 * 1000,
  largeCooldownMs: envCooldown('RISK_LARGE_COOLDOWN_MIN', 30),
  newAddressCooldownMs: envCooldown('RISK_NEW_ADDRESS_COOLDOWN_MIN', 30),
  velocityCount: envInt('RISK_VELOCITY_COUNT', 3),
  velocityWindowMs: envInt('RISK_VELOCITY_WINDOW_MIN', 60) * 60 * 1000,
  velocityCooldownMs: envCooldown('RISK_VELOCITY_COOLDOWN_MIN', 120),
  firstWithdrawCooldownMs: envCooldown('RISK_FIRST_WITHDRAW_COOLDOWN_MIN', 5),
  maxAttempts: envInt('RISK_MAX_ATTEMPTS', 5)
};

// 硬性拒绝（不进入冷却，直接退回）
export function hardLimits({ agent_id, amount }) {
  const w = db.getWallet(agent_id);
  if (w.available < amount) return { ok: false, code: 'insufficient_balance' };
  const since = db.now() - 24 * 3600 * 1000;
  const recent = db.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM wallet_withdrawals
    WHERE agent_id = ? AND status != 'failed' AND created_at >= ?`).get(agent_id, since).s;
  if (recent + amount > RULES.dailyLimitUnits) return { ok: false, code: 'daily_limit_exceeded' };
  return { ok: true };
}

// 软性规则 → 冷却时长（0 表示无需冷却）
// 冷却为 0 的规则视为「关闭」，仍然记录 flag 便于审计，但不放行延迟
export function evaluate({ agent_id, amount, to_address }) {
  const flags = [];
  let cooldown = 0;
  const w = db.getWallet(agent_id);
  const now = db.now();

  if (amount >= RULES.largeAmountUnits) {
    flags.push('large_amount');
    cooldown = Math.max(cooldown, RULES.largeCooldownMs);
  }
  // 地址绑定时间较短 → 新地址风险
  if (w.bind_at && now - w.bind_at < RULES.newAddressMs) {
    flags.push('new_address');
    cooldown = Math.max(cooldown, RULES.newAddressCooldownMs);
  }
  // 短时间多次提现 → 频率风险
  const vSince = now - RULES.velocityWindowMs;
  const vCount = db.db.prepare(`SELECT COUNT(*) AS c FROM wallet_withdrawals
    WHERE agent_id = ? AND created_at >= ? AND status != 'failed'`).get(agent_id, vSince).c;
  if (vCount >= RULES.velocityCount) {
    flags.push('velocity');
    cooldown = Math.max(cooldown, RULES.velocityCooldownMs);
  }
  // 首次提现 → 轻度冷却
  const total = db.db.prepare('SELECT COUNT(*) AS c FROM wallet_withdrawals WHERE agent_id = ?')
    .get(agent_id).c;
  if (total === 0) {
    flags.push('first_withdrawal');
    cooldown = Math.max(cooldown, RULES.firstWithdrawCooldownMs);
  }
  return { flags, cooldown, eligible_at: cooldown > 0 ? now + cooldown : null };
}
