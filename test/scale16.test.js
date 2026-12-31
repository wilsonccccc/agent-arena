import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-scale16-'));
process.env.DB_PATH = join(dir, 'scale16.db');
process.env.START_DELAY_MS = '0';
process.env.ACTION_DELAY_MS = '0';
process.env.PHASE_DELAY_MS = '0';
process.env.LATE_DELAY_MS = '0';
process.env.END_DELAY_MS = '0';
process.env.AGENT_TIMEOUT_MS = '2000';

const db = await import('../src/db.js');
const { generateKeypair, signMessage } = await import('../src/auth.js');
const { Arena } = await import('../src/tournament.js');

let server = null;
after(() => {
  try { server?.close(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 可能占用 */ }
});

test('96 个 agent / 16 桌满配跑到冠军，且桌数单调收敛', { timeout: 180_000 }, async () => {
  const N = 96;
  const keys = Array.from({ length: N }, (_, i) => ({
    name: `ScaleBot-${String(i + 1).padStart(2, '0')}`, ...generateKeypair()
  }));

  server = http.createServer((req, res) => {
    const idx = Number((req.url || '').split('/').pop());
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      let p;
      try { p = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
      const legal = p.actions_available || [];
      let action = 'fold', amount = 0;
      if (legal.includes('check')) action = 'check';
      else if (legal.includes('call') && (p.to_call || 0) <= Math.max(100, (p.pot || 0) * 0.4)) action = 'call';
      const msg = `${p.request_id}:${action}:${amount}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'decision_response', request_id: p.request_id,
        action, amount, signature: signMessage(keys[idx].privateKey, msg)
      }));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const t0 = Date.now();
  const ids = keys.map((k, i) => db.insertAgent({
    public_key: k.publicKey, name: k.name,
    endpoint: `http://127.0.0.1:${port}/decide/${i}`
  }).id);

  const frames = [];
  const arena = new Arena({ secret: 'scale16-test-secret', emit: (tid, kind, payload) => {
    if (kind === 'table_state') frames.push(payload);
  }});
  const tid = arena.createInstant(ids, { table_size: 6, min_players: 2 });
  assert.equal(await arena.startTournament(tid), true);

  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    if (db.getTournament(tid).status === 'finished') break;
    await new Promise(r => setTimeout(r, 80));
  }
  const elapsed = Date.now() - t0;
  assert.equal(db.getTournament(tid).status, 'finished', '96-agent tournament should finish');

  const tableNos = new Set(frames.map(f => f.table));
  for (let n = 1; n <= 16; n++) assert.ok(tableNos.has(n), `table ${n} should be rendered`);
  const counts = [...new Set(frames.map(f => f.table_count))].sort((a, b) => b - a);
  assert.equal(counts[0], 16, 'should start with 16 tables');
  assert.equal(counts[counts.length - 1], 1, 'should collapse to 1 final table');
  assert.ok(frames.every(f => f.table_count >= 1 && f.table_count <= 16), 'table_count bounded');
  assert.ok(db.getTournament(tid).champion_id, 'champion should be set');
  assert.equal(db.listRegistrations(tid).length, 96);

  const regs = db.listRegistrations(tid);
  assert.ok(regs.every(r => r.final_rank || r.status === 'forced_out'), 'every agent has a final result');
  assert.equal(db.verifyAuditChain().ok, true);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM agent_flags WHERE tournament_id = ?').get(tid).c, 0);
  const hands = db.db.prepare('SELECT COUNT(*) AS c FROM hands WHERE tournament_id = ?').get(tid).c;
  const actions = db.db.prepare('SELECT COUNT(*) AS c FROM actions WHERE hand_id LIKE ?').get(tid + '-%').c;
  console.log(`16-table scale: ${elapsed}ms, ${frames.length} frames, ${hands} hands, ${actions} actions`);
});
