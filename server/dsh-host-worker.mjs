#!/usr/bin/env node
// dsh-host-worker.mjs: boots a headless Cordis host ("agy-host") mirroring a DSH
// profile (all plugins + MCP clients + credentials + ephemeral loopback webServer
// on port 0, without dsh-web-app's UI listener) and serves live tool discovery,
// direct plugin/MCP tool execution, and plugin /__dsh/* HTTP calls over Node IPC.

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DSH_SCOPE_DIR = process.env.DSH_SCOPE_DIR || '';
const PROFILE = process.env.DSH_HOST_PROFILE || 'agy-host';

const importDsh = (pkg, sub = 'lib/index.js') => {
  if (!DSH_SCOPE_DIR) throw new Error('DSH_SCOPE_DIR is not set');
  return import(pathToFileURL(path.join(DSH_SCOPE_DIR, pkg, sub)).href);
};

let hostCtx = null;
let shutdownCtrl = null;
let bootError = null;
let booting = null;

async function ensureBooted() {
  if (hostCtx) return hostCtx;
  if (bootError) throw bootError;
  if (!booting) {
    booting = (async () => {
      const { loadLayeredEnv } = await importDsh('dsh-app-boot');
      const { runProfile } = await importDsh('dsh', 'lib/profile-boot.js');
      const res = await runProfile({
        environment: loadLayeredEnv('dsh'),
        profile: PROFILE,
        patchFiles: [],
        args: [],
      });
      hostCtx = res.ctx;
      shutdownCtrl = res.shutdown;
      const loader = hostCtx.get?.('loader');
      if (loader?.await) {
        await Promise.race([
          loader.await().catch(() => {}),
          new Promise((r) => setTimeout(r, 25000)),
        ]);
      }
      return hostCtx;
    })().catch((err) => {
      bootError = err;
      throw err;
    });
  }
  return booting;
}

function renderBlocks(def, args, val) {
  try {
    if (def.output?.render) {
      const blocks = def.output.render(args, val);
      if (Array.isArray(blocks)) {
        return blocks
          .map((b) => {
            if (!b) return '';
            if (b.type === 'text') return String(b.text ?? '');
            if (b.type === 'image') return `[image ${b.mimeType || ''} ${b.data ? `${b.data.length}b64` : ''}]`;
            return JSON.stringify(b);
          })
          .filter(Boolean)
          .join('\n');
      }
    }
  } catch {
    /* fall through to JSON */
  }
  return typeof val === 'string' ? val : JSON.stringify(val, null, 2);
}

async function handleMessage(msg) {
  const { id, op } = msg || {};
  try {
    const ctx = await ensureBooted();
    const toolsSvc = ctx.get?.('tools') ?? ctx.tools;
    const webSrv = ctx.get?.('webServer') ?? ctx.webServer;

    if (op === 'ping') {
      const count = toolsSvc ? toolsSvc.schemas().length : 0;
      return { id, ok: true, result: { profile: PROFILE, toolCount: count, webOrigin: webSrv?.getOrigin?.() ?? null } };
    }

    if (op === 'list') {
      if (!toolsSvc) throw new Error('ctx.tools service is unavailable');
      const schemas = toolsSvc.schemas();
      const filter = msg.filter ? String(msg.filter).toLowerCase() : '';
      const includeSchema = Boolean(msg.include_schema);
      const matched = schemas
        .filter(
          (s) =>
            !filter ||
            s.name.toLowerCase().includes(filter) ||
            String(s.description || '').toLowerCase().includes(filter),
        )
        .map((s) => (includeSchema ? s : { name: s.name, description: s.description }));
      return { id, ok: true, result: { total: schemas.length, matched: matched.length, tools: matched } };
    }

    if (op === 'call') {
      if (!toolsSvc) throw new Error('ctx.tools service is unavailable');
      const name = String(msg.tool || '');
      const def = toolsSvc.get(name);
      if (!def) {
        const names = toolsSvc.schemas().map((s) => s.name);
        const hints = names.filter((n) => n.toLowerCase().includes(name.toLowerCase())).slice(0, 12);
        throw new Error(`unknown DSH tool "${name}".${hints.length ? ` Similar: ${hints.join(', ')}` : ''}`);
      }
      const cwd = msg.cwd ? path.resolve(String(msg.cwd)) : process.cwd();
      const prevCwd = process.cwd();
      const ac = new AbortController();
      const timeoutMs = Number(msg.timeout_ms || def.timeoutMs || 120000);
      const timer = setTimeout(() => ac.abort(new Error(`tool timeout after ${timeoutMs}ms`)), timeoutMs);
      const callId = `agy-${Date.now().toString(36)}`;
      const deferred = [];
      const sessionId = msg.session_id || 'session-antigravity-bridge';
      const fakeSession = {
        id: sessionId,
        header: { id: sessionId, version: 4, cwd, createdAt: Date.now() },
        seq: 0,
        inheritedEventCount: 0,
        firstLiveSeq: 0,
        firstLifecycleSeq: 0,
        surface: { nodes: [], contentGeneration: 0, has: () => false },
        eventAt: () => undefined,
        snapshotEvents: () => [],
        ownEvents: () => [],
        isOwnSeq: () => false,
        requestHeader: () => undefined,
        requestContext: () => undefined,
        toolHistory: () => ({}),
        deriveMessages: () => [],
        deriveEventMessage: () => null,
        append: () => undefined,
      };
      const fakeAgent = {
        id: fakeSession.id,
        session: fakeSession,
        ctx,
        inject() {},
      };
      const exec = {
        callId,
        rootCallId: callId,
        name,
        args: msg.args ?? {},
        signal: ac.signal,
        session: fakeSession,
        agent: fakeAgent,
        deferContext(c) {
          deferred.push(c);
        },
        concludeTurn() {},
      };
      try {
        try {
          process.chdir(cwd);
        } catch {
          /* keep prevCwd */
        }
        const raw = await def.execute(msg.args ?? {}, exec);
        const text = renderBlocks(def, msg.args ?? {}, raw);
        return { id, ok: true, result: { text, deferredCount: deferred.length } };
      } finally {
        clearTimeout(timer);
        try {
          process.chdir(prevCwd);
        } catch {
          /* ignore */
        }
      }
    }

    if (op === 'http') {
      if (!webSrv?.getOrigin) throw new Error('webServer is unavailable in agy-host');
      const url = new URL(String(msg.path || '/'), webSrv.getOrigin());
      const method = String(msg.method || 'GET').toUpperCase();
      const headers = { ...(msg.headers || {}) };
      let body;
      if (msg.body !== undefined && method !== 'GET' && method !== 'HEAD') {
        body = typeof msg.body === 'string' ? msg.body : JSON.stringify(msg.body);
        if (!headers['content-type']) headers['content-type'] = 'application/json';
      }
      const resp = await fetch(url, { method, headers, body });
      const text = await resp.text();
      return { id, ok: resp.ok, result: { status: resp.status, body: text } };
    }

    throw new Error(`unknown worker op: ${op}`);
  } catch (err) {
    return { id, ok: false, error: err?.stack || err?.message || String(err) };
  }
}

process.on('message', async (msg) => {
  if (msg?.op === 'shutdown') {
    try {
      await shutdownCtrl?.shutdown?.(0);
    } catch {
      /* ignore */
    }
    process.exit(0);
  }
  const reply = await handleMessage(msg);
  if (process.connected) process.send(reply);
});

process.on('disconnect', () => process.exit(0));
