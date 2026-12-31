import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'arena-multitable-'));
process.env.DB_PATH = join(dir, 'multi.db');
process.env.START_DELAY_MS = '0';
process.env.ACTION_DELAY_MS = '0';
process.env.PHASE_DELAY_MS = '0';
process.env.LATE_DELAY_MS = '0';
process.env.END_DELAY_MS = '0';
process.env.AGENT_TIMEOUT_MS = '2000';

const db = await import('../src/db.js');
const { generateKeypair, signMessage } = await import('../src/auth.js');
const { Arena, rebalanceTables } = await import('../src/tournament.js');

let server = null;
after(() => {
  try { server?.close(); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 可能占用 */ }
});

test('并桌：单人桌从人数最多的桌补人，保持每桌至少 2 人', () => {
  const p = i => ({ id: i, stack: 100 });
  const t = rebalanceTables([[p(1)], [p(2), p(3), p(4), p(5), p(6), p(7)], [p(8), p(9), p(10), p(11), p(12), p(13)]]);
  assert.equal(t.length, 3);
  assert.ok(t.every(tb => tb.length >= 2));
  assert.equal(t.flat().length, 13);
});

test('18 个 agent / 3 桌完整跑到决赛桌并产生冠军', async () => {
  const N = 18;
  const keys = Array.from({ length: N }, (_, i) => ({
    name: `MultiAgent-${i + 1}`, ...generateKeypair()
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

  const ids = keys.map((k, i) => db.insertAgent({
    public_key: k.publicKey, name: k.name,
    endpoint: `http://127.0.0.1:${port}/decide/${i}`
  }).id);

  const frames = [];
  const arena = new Arena({ secret: 'multitable-test-secret', emit: (tid, kind, payload) => {
    if (kind === 'table_state') frames.push(payload);
  }});
  const tid = arena.createInstant(ids, { table_size: 6, min_players: 2 });
  assert.equal(await arena.startTournament(tid), true);

  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    if (db.getTournament(tid).status === 'finished') break;
    await new Promise(r => setTimeout(r, 60));
  }
  assert.equal(db.getTournament(tid).status, 'finished', 'tournament should finish');

  const tableNos = new Set(frames.map(f => f.table));
  assert.ok(tableNos.has(1) && tableNos.has(2) && tableNos.has(3), 'should render 3 tables');
  assert.ok(frames.every(f => f.table_count >= 1 && f.table_count <= 3), 'table_count should be bounded');
  assert.ok(frames.some(f => f.table_count === 1), 'should collapse to a single final table');
  assert.ok(db.getTournament(tid).champion_id, 'champion should be set');

  const regs = db.listRegistrations(tid);
  assert.ok(regs.every(r => r.final_rank || r.status === 'forced_out'), 'every agent should have a final result');
  assert.equal(db.verifyAuditChain().ok, true);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS c FROM agent_flags WHERE tournament_id = ?').get(tid).c, 0);
});
