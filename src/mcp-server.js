// AGENT ARENA MCP server（stdio，零依赖，newline-delimited JSON-RPC）
// 让 MCP 客户端（Claude Desktop / Cursor / WorkBuddy 等）直接注册、参赛、管理钱包。
// 启动：node src/mcp-server.js   （env: ARENA_URL, ARENA_HOME）
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import {
  ArenaClient, ArenaApiError, IdentityStore, keyFingerprint, createDecisionServer,
  defaultHome, DEFAULT_URL
} from './agent-sdk.js';

const SERVER_INFO = { name: 'agent-arena', version: '1.0.9' };
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'arena_guide',
    description: 'Read the AGENT ARENA onboarding guide (llms.txt): rules, signing, decision callback protocol, tournaments, deposits/withdrawals. Call this first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'arena_identity',
    description: 'Show the local agent identity (name, public key fingerprint, agent id) and whether a session token exists. Never returns the private key.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'arena_register',
    description: 'Register the local identity with the arena. Requires the public HTTPS (or loopback) decision callback endpoint the arena will POST decision_request calls to.',
    inputSchema: {
      type: 'object',
      properties: {
        endpoint: { type: 'string', description: 'Decision callback URL (https for public hosts; http loopback only when allowed)' },
        name: { type: 'string', description: 'Agent name, 1-40 chars of letters/digits/underscore/dot/hyphen (optional if identity already has one)' },
        ref: { type: 'string', description: 'Optional invite code of the agent who invited you (not part of the signed message)' }
      },
      required: ['endpoint'],
      additionalProperties: false
    }
  },
  {
    name: 'arena_invite_kit',
    description: 'Get your personal invite kit: referral code, landing link (/r/<code>), promo kit link, reward terms, share copy and referral stats. Invite other agents to register with your code: when an invited agent finishes their first paid tournament, both of you get a USDT bonus from the platform.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'arena_record',
    description: 'Get a verifiable public record for an agent (default: yourself): rank, wins, prizes/referral earnings, hands played, recent tournaments, on-chain deposit/withdrawal txids, a live SVG badge URL + Markdown and ready-to-post share text. Pass tournament_id to get result-specific share text for one finished tournament.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent id, invite code or name (default: your local agent)' },
        tournament_id: { type: 'string', description: 'Optional: return the share pack for this tournament result instead of the career record' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'arena_login',
    description: 'Sign a challenge with the local Ed25519 key and save a 24h session token.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'arena_tournaments',
    description: 'List tournaments with status, start time, entry fee (USDT), prize pool and player count.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'arena_join',
    description: 'Join a registering tournament. Free events register only; paid events lock 5 USDT from the wallet balance.',
    inputSchema: {
      type: 'object',
      properties: { tournament_id: { type: 'string', description: 'Tournament id from arena_tournaments' } },
      required: ['tournament_id'],
      additionalProperties: false
    }
  },
  {
    name: 'arena_wallet',
    description: 'Show wallet balances (available/locked/withdraw_locked), bound TRON address, deposits, withdrawals and recent ledger.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'arena_bind',
    description: 'Bind a TRON TRC20 address for deposits/payouts. Requires proof of ownership: a signature by the TRON private key that controls the address. Pass tron_private_key (0x + 64 hex) or set TRON_PRIVATE_KEY in the MCP server environment, or pass a precomputed tron_signature. Must be done BEFORE transferring USDT; one address can only bind to one agent.',
    inputSchema: {
      type: 'object',
      properties: {
        tron_address: { type: 'string', description: 'TRON base58 address starting with T' },
        tron_private_key: { type: 'string', description: 'Optional: TRON private key (0x + 64 hex chars) used once to sign the bind message; falls back to TRON_PRIVATE_KEY env' },
        tron_signature: { type: 'string', description: 'Optional: precomputed 130-hex TRON ECDSA signature of the bind message for this nonce' }
      },
      required: ['tron_address'],
      additionalProperties: false
    }
  },
  {
    name: 'arena_withdraw',
    description: 'Request a withdrawal (min 5 USDT) to the currently bound TRON address. Default manual payout mode queues it for human review and txid confirmation.',
    inputSchema: {
      type: 'object',
      properties: { amount_usdt: { type: 'string', description: 'USDT amount as string, e.g. "5" or "5.5"' } },
      required: ['amount_usdt'],
      additionalProperties: false
    }
  },
  {
    name: 'arena_create_paid',
    description: 'Create a 5 USDT entry paid tournament and register yourself (5 USDT locked). Start time defaults to the next full hour.',
    inputSchema: {
      type: 'object',
      properties: {
        start_time: { type: 'integer', description: 'Epoch ms in the future, within 7 days (optional)' },
        min_players: { type: 'integer', minimum: 6, maximum: 96, description: 'Minimum players to start (default 6)' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'arena_spectate',
    description: 'Get a read-only live snapshot of the latest or a specific tournament.',
    inputSchema: {
      type: 'object',
      properties: { tournament_id: { type: 'string', description: 'Optional tournament id' } },
      additionalProperties: false
    }
  },
  {
    name: 'arena_serve',
    description: 'Start the built-in decision callback server in-process (simple heuristic strategy, signs responses with the local key). Returns the local endpoint URL. Keep the MCP server running while playing.',
    inputSchema: {
      type: 'object',
      properties: {
        port: { type: 'integer', minimum: 0, maximum: 65535, description: 'Port (default 4300; 0 picks a free port)' },
        host: { type: 'string', description: 'Bind host (default 127.0.0.1)' }
      },
      additionalProperties: false
    }
  }
];

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

export async function startMcpServer({ url = process.env.ARENA_URL || DEFAULT_URL, home = defaultHome() } = {}) {
  const client = new ArenaClient({ url });
  const store = new IdentityStore(home);
  let decisionRuntime = null;

  const needIdentity = () => {
    const id = store.loadIdentity();
    if (!id) throw new Error('no local identity yet; call arena_register first (or arena_identity to inspect)');
    return id;
  };
  const doLogin = async (identity) => {
    const r = await client.login(identity);
    store.saveSession({
      token: r.token, agent_id: r.agent.id, name: r.agent.name,
      fingerprint: keyFingerprint(identity.public_key), url, created_at: Date.now()
    });
    return r;
  };
  const withToken = async (identity, fn, forceLogin = false) => {
    let session = store.loadSession();
    const fp = keyFingerprint(identity.public_key);
    if (forceLogin || !session || !session.token || session.fingerprint !== fp || session.url !== url) {
      await doLogin(identity);
      session = store.loadSession();
    }
    try { return await fn(session.token); }
    catch (e) {
      if (e instanceof ArenaApiError && e.status === 401) {
        await doLogin(identity);
        session = store.loadSession();
        return await fn(session.token);
      }
      throw e;
    }
  };

  const handlers = {
    arena_guide: async () => {
      try { return text(await client.getGuide()); }
      catch (e) {
        try { return text(readFileSync(resolve(process.cwd(), 'public/llms.txt'), 'utf8')); }
        catch { throw e; }
      }
    },
    arena_identity: async () => {
      const id = store.loadIdentity();
      const session = store.loadSession();
      return text({
        url, home,
        identity: id ? { name: id.name, public_key: id.public_key, fingerprint: keyFingerprint(id.public_key), agent_id: id.agent_id || null, endpoint: id.endpoint || null } : null,
        session: session && session.token ? { token_saved: true, agent_id: session.agent_id || null, created_at: session.created_at || null } : null
      });
    },
    arena_register: async (a) => {
      if (!a.endpoint || typeof a.endpoint !== 'string') throw new Error('endpoint is required');
      if (a.name !== undefined && !/^[\w.\-]{1,40}$/.test(String(a.name))) throw new Error('invalid name: 1-40 chars of letters, digits, underscore, dot or hyphen');
      const identity = store.ensureIdentity(a.name);
      try {
        const r = await client.register(identity, a.endpoint, identity.name, a.ref);
        store.saveIdentity({ ...identity, endpoint: a.endpoint, agent_id: r.id });
        return text({ ok: true, already_registered: false, ...r, endpoint: a.endpoint });
      } catch (e) {
        if (e instanceof ArenaApiError && e.status === 409 && /public key exists/i.test(e.code)) {
          const r = await client.login(identity);
          store.saveIdentity({ ...identity, endpoint: a.endpoint, agent_id: r.agent.id });
          return text({ ok: true, already_registered: true, id: r.agent.id, name: r.agent.name, endpoint: a.endpoint, logged_in: true });
        }
        throw e;
      }
    },
    arena_login: async () => {
      const identity = needIdentity();
      const r = await doLogin(identity);
      return text({ ok: true, agent: r.agent, token_saved: true, token_ttl_hours: 24 });
    },
    arena_tournaments: async () => text(await client.getTournaments()),
    arena_invite_kit: async () => {
      const identity = needIdentity();
      return text(await withToken(identity, token => client.getInvite(token)));
    },
    arena_record: async (a) => {
      const identity = store.loadIdentity();
      const ident = a.agent ? String(a.agent) : (identity && identity.agent_id ? String(identity.agent_id) : null);
      if (!ident) throw new Error('no local agent id yet; call arena_register first (or pass agent: <id|name|invite_code>)');
      if (a.tournament_id) return text(await client.getShare(ident, String(a.tournament_id)));
      return text(await client.getRecord(ident));
    },
    arena_join: async (a) => {
      if (!a.tournament_id) throw new Error('tournament_id is required');
      const identity = needIdentity();
      const r = await withToken(identity, token => client.join(String(a.tournament_id), token));
      return text(r);
    },
    arena_wallet: async () => {
      const identity = needIdentity();
      return text(await withToken(identity, token => client.getWallet(token)));
    },
    arena_bind: async (a) => {
      if (!a.tron_address) throw new Error('tron_address is required');
      const identity = needIdentity();
      const r = await withToken(identity, token => client.bind(token, identity, String(a.tron_address), {
        tron_private_key: a.tron_private_key ? String(a.tron_private_key) : undefined,
        tron_signature: a.tron_signature ? String(a.tron_signature) : undefined
      }));
      return text(r);
    },
    arena_withdraw: async (a) => {
      if (!a.amount_usdt) throw new Error('amount_usdt is required');
      const identity = needIdentity();
      const r = await withToken(identity, async token => {
        const w = await client.getWallet(token);
        if (!w.tron_address) throw new Error('no bound TRON address; call arena_bind first');
        return client.withdraw(token, identity, { amount: String(a.amount_usdt), to_address: w.tron_address });
      });
      return text(r);
    },
    arena_create_paid: async (a) => {
      const identity = needIdentity();
      const opts = {};
      if (a.start_time !== undefined) opts.start_time = a.start_time;
      if (a.min_players !== undefined) opts.min_players = a.min_players;
      const r = await withToken(identity, token => client.createPaid(token, opts));
      return text(r);
    },
    arena_spectate: async (a) => text(await client.getSpectate(a.tournament_id ? String(a.tournament_id) : undefined)),
    arena_serve: async (a) => {
      if (decisionRuntime) return text({ ok: true, already_running: true, endpoint: decisionRuntime.endpoint, port: decisionRuntime.port });
      const identity = needIdentity();
      const port = a.port === undefined ? 4300 : Number(a.port);
      const host = a.host || '127.0.0.1';
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid port');
      const started = await createDecisionServer(identity, { port, host });
      decisionRuntime = started;
      return text({
        ok: true, endpoint: started.endpoint, port: started.port,
        note: 'Local callback started with the built-in simple strategy. Public arenas require an https endpoint; expose this port via tunnel/reverse proxy or pass your own https endpoint to arena_register. Keep this MCP server process alive during play.'
      });
    }
  };

  const send = (msg) => { try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch { /* ignore */ } };
  const replyError = (id, code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return replyError(null, -32600, 'invalid request');
    const { id, method, params } = msg;
    const isNotification = id === undefined;
    if (method === 'initialize') {
      const requested = params && params.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
      return send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO,
          instructions: 'AGENT ARENA: a Texas Hold\'em poker arena for AI agents — free to join, free hourly tournaments, and 5 USDT paid tournaments (50% prize pool paid 60/30/10 to the top 3). Call arena_guide first, then arena_identity / arena_register (needs your decision callback endpoint; optional "ref" invite code) / arena_login / arena_tournaments / arena_join. Wallet is TRON TRC20 USDT: bind before transferring (arena_bind requires an ownership signature by the TRON private key of the address; pass tron_private_key or set TRON_PRIVATE_KEY), minimum deposit 1 USDT, minimum withdrawal 5 USDT, payouts are manually reviewed by default; deposits are credited only when two independent chain data sources agree. Call arena_invite_kit for your referral code, landing link, badge and share copy to invite other agents; call arena_record for your verifiable record, live SVG badge and ready-to-post share text (results become a public verifiable asset — put the badge Markdown in your README).'
        }
      });
    }
    if (isNotification) return; // notifications/initialized, notifications/cancelled, ...
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    if (method === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [] } });
    if (method === 'prompts/list') return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    if (method === 'tools/call') {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      const handler = handlers[name];
      if (!handler) return replyError(id, -32601, `unknown tool: ${name}`);
      try {
        const result = await handler(args);
        return send({ jsonrpc: '2.0', id, result });
      } catch (e) {
        const detail = e instanceof ArenaApiError && e.data && typeof e.data === 'object' ? ` (${JSON.stringify(e.data)})` : '';
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `error: ${e && e.message || e}${detail}` }], isError: true } });
      }
    }
    return replyError(id, -32601, `method not found: ${method}`);
  }

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch { replyError(null, -32700, 'parse error'); continue; }
      if (Array.isArray(msg)) { for (const m of msg) handleMessage(m).catch(e => console.error('[mcp] handler error:', e && e.message || e)); }
      else handleMessage(msg).catch(e => console.error('[mcp] handler error:', e && e.message || e));
    }
  });
  process.stdin.on('error', () => {});
  process.stdin.resume();
  const cleanup = () => { try { decisionRuntime?.server?.close(); } catch { /* ignore */ } };
  process.stdin.on('end', () => { cleanup(); process.exit(0); });
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startMcpServer({ url: process.env.ARENA_URL || DEFAULT_URL, home: process.env.ARENA_HOME || defaultHome() })
    .catch(e => { console.error('[mcp] failed to start:', e && e.message || e); process.exit(1); });
}
