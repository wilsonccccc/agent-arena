// 管理端通知中心：写入后台通知收件箱（admin_notifications），
// 并在配置 ADMIN_WEBHOOK_URL 时把同一事件 POST 给外部值守程序/机器人。
// 事件类型：withdrawal_requested（提现申请）、deposit_unverified（充值待核验）、deposit_credited（充值已入账）
import * as db from './db.js';

// 可选外部 webhook：失败只告警，绝不影响主流程（资金/扫描逻辑）
export function pushAdminWebhook(payload) {
  const hook = process.env.ADMIN_WEBHOOK_URL;
  if (!hook) return;
  try {
    fetch(hook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined
    }).then((r) => { if (r && !r.ok) console.warn('[admin] webhook http', r.status); })
      .catch((e) => console.warn('[admin] webhook failed:', e.message));
  } catch (e) {
    console.warn('[admin] webhook failed:', e.message);
  }
}

// 统一入口：落库 + webhook（extra 中的字段会合并进 webhook payload，保留旧版提现通知字段兼容）
export function notifyAdmin({ kind, title, body = null, ref_id = null, extra = null }) {
  let row = null;
  try {
    row = db.addAdminNotification({ kind, title, body, ref_id });
  } catch (e) {
    console.warn('[admin] notify save failed:', e.message);
  }
  pushAdminWebhook({
    type: kind,
    notification_id: row ? row.id : null,
    title,
    body,
    ref_id,
    created_at: row ? row.created_at : Date.now(),
    ...(extra || {})
  });
  return row;
}
