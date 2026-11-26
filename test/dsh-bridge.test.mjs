import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { decodeSessionDir, encodeProjectKey, syncMirrorProfile, TOOLS } from '../server/dsh-bridge.mjs';
import { compareSemver, locateDsh, saveUserDshConfig } from '../server/locate-dsh.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.resolve(__dirname, '..', 'server', 'dsh-bridge.mjs');

test('compareSemver orders versions accurately', () => {
  assert.equal(compareSemver('24.22.1', '22.20.0'), 2);
  assert.equal(compareSemver('v22.13.0', '22.13.0'), 0);
  assert.equal(compareSemver('20.11.1', '24.9.0'), -4);
});

test('encodeProjectKey and decodeSessionDir handle ASCII and Unicode paths', () => {
  const sampleDir = path.join(os.tmpdir(), 'demo_project');
  const encoded = encodeProjectKey(sampleDir);
  assert.match(encoded, /^--.+--$/);

  assert.equal(decodeSessionDir('--D-workspace-~6D4B~8BD5--'), 'D:\\workspace\\测试');
  assert.equal(decodeSessionDir('--home-dev-app--'), '/home/dev/app');
  assert.equal(decodeSessionDir('--root--'), '/');
});

test('TOOLS manifest exposes all 9 expected MCP tools', () => {
  const names = TOOLS.map((t) => t.name);
  assert.deepEqual(names, [
    'dsh_status',
    'dsh_memory',
    'dsh_context',
    'dsh_list_tools',
    'dsh_call_tool',
    'dsh_list_sessions',
    'dsh_read_session',
    'dsh_list_plugins',
    'dsh_run',
  ]);
});

function createSyntheticPortableFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-dsh-test-'));
  const baseDir = path.join(root, 'portable-dsh');
  const runtimeDir = path.join(baseDir, 'runtime');
  const dshHome = path.join(runtimeDir, 'dsh-home');
  const binDir = path.join(runtimeDir, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib');
  const workspaceDir = path.join(baseDir, 'workspace', 'sample-app');
  const pluginDataDir = path.join(root, 'plugin-data');

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'skills', 'demo-skill'), { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
  fs.mkdirSync(path.join(dshHome, 'profiles', 'web', 'node_modules', 'demo-plugin'), { recursive: true });

  fs.writeFileSync(
    path.join(runtimeDir, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-test' }),
  );

  // Synthetic mock bin.js supporting `--profile agy --json -`
  fs.writeFileSync(
    path.join(binDir, 'bin.js'),
    [
      "import readline from 'node:readline';",
      'let prompt = "";',
      'for await (const chunk of process.stdin) prompt += chunk;',
      'const sid = "session-00000000-1111-2222-3333-444444444444";',
      'process.stdout.write(JSON.stringify({ type: "session", sessionId: sid, cwd: process.cwd() }) + "\\n");',
      'process.stdout.write(JSON.stringify({ type: "final", sessionId: sid, reason: { kind: "completed" }, text: "mock-echo:" + prompt.trim() }) + "\\n");',
    ].join('\n'),
  );

  fs.writeFileSync(path.join(dshHome, 'prompt-inject.md'), 'Always verify facts before concluding.\n');
  fs.writeFileSync(path.join(dshHome, 'rules', 'user-rules.md'), 'Prefer concise technical answers.\n');
  fs.writeFileSync(
    path.join(dshHome, 'skills', 'demo-skill', 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Synthetic skill for automated testing\n---\n\n# Demo Skill\nFollow step A then step B.\n',
  );
  fs.writeFileSync(path.join(dshHome, 'skills', 'demo-skill', 'checklist.md'), '- [ ] Done\n');

  fs.writeFileSync(
    path.join(dshHome, 'storages', 'workspace.json'),
    JSON.stringify({
      tables: {
        workspaces: {
          'ws-1': {
            title: 'sample-app',
            path: workspaceDir,
            sessionIds: ['session-aaaa1111-2222-3333-4444-555566667777'],
            updatedAt: '2026-11-26T00:00:00.000Z',
          },
        },
      },
    }),
  );

  fs.writeFileSync(
    path.join(dshHome, 'profiles', 'web', 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-web',
      private: true,
      dependencies: { 'demo-plugin': 'file:../../plugins/demo-plugin' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'demo-plugin'] } },
    }),
  );
  fs.writeFileSync(
    path.join(dshHome, 'profiles', 'web', 'node_modules', 'demo-plugin', 'package.json'),
    JSON.stringify({ name: 'demo-plugin', version: '1.0.0', description: 'Synthetic Cordis plugin' }),
  );
  fs.writeFileSync(
    path.join(dshHome, 'profiles', 'web', 'cordis.patch.yml'),
    [
      '- insert:',
      '    - id: mcp-demo',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: demo-mcp',
      '- id: agent-default-model',
      '  config:',
      '    provider: demo-provider',
      '    model: demo-model-v1',
    ].join('\n'),
  );

  // Write a zstd-compressed session log
  const projKey = encodeProjectKey(workspaceDir);
  const sessId = 'session-aaaa1111-2222-3333-4444-555566667777';
  const sessDir = path.join(dshHome, 'sessions', projKey, sessId);
  fs.mkdirSync(sessDir, { recursive: true });
  const events = [
    { type: 'session', version: 4, id: sessId, createdAt: 1760000000000, cwd: workspaceDir, agentPreset: 'standard' },
    { type: 'session/title', data: { title: 'Widget Refactor Session' } },
    { type: 'model/selection', data: { provider: 'demo-provider', model: 'demo-model-v1' } },
    { type: 'user/message', data: { source: { kind: 'plugin' }, content: [{ type: 'text', text: 'injected-plugin-banner' }] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please refactor the parser module' }] } },
    {
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Refactored parser.js with unit tests.' }] } },
    },
  ];
  const zstdBuf = zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n')));
  fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), zstdBuf);

  return { root, baseDir, dshHome, workspaceDir, pluginDataDir, sessId };
}

test('locateDsh + syncMirrorProfile work on synthetic portable install', (t) => {
  const fx = createSyntheticPortableFixture();
  t.after(() => fs.rmSync(fx.root, { recursive: true, force: true }));

  const loc = locateDsh({ cwd: fx.workspaceDir, pluginDataDir: fx.pluginDataDir, env: {} });
  assert.equal(loc.mode, 'green-portable');
  assert.equal(loc.baseDir, fx.baseDir);
  assert.equal(loc.dshHome, fx.dshHome);

  const headlessSync = syncMirrorProfile(loc.profilesDir, { target: 'agy', mode: 'headless', source: 'web' });
  assert.deepEqual(headlessSync.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless', 'demo-plugin']);

  const hostSync = syncMirrorProfile(loc.profilesDir, { target: 'agy-host', mode: 'host', source: 'web' });
  assert.deepEqual(hostSync.bundles, ['@deepseek-ai/dsh-base', 'demo-plugin']);

  const saved = saveUserDshConfig(fx.pluginDataDir, { baseDir: fx.baseDir });
  assert.ok(fs.existsSync(saved.configPath));
});

test('MCP stdio server end-to-end JSON-RPC round-trip', async (t) => {
  const fx = createSyntheticPortableFixture();

  const child = spawn(process.execPath, [BRIDGE_SCRIPT, `--plugin-data=${fx.pluginDataDir}`], {
    cwd: fx.workspaceDir,
    env: { ...process.env, DSH_BASE_DIR: fx.baseDir, DSH_HOME: fx.dshHome },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill();
      await exited;
    }
    fs.rmSync(fx.root, { recursive: true, force: true });
  });

  const replies = new Map();
  const waiters = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      if (waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      } else {
        replies.set(msg.id, msg);
      }
    }
  });

  let seq = 0;
  const rpc = (method, params = {}) => {
    const id = ++seq;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    if (replies.has(id)) {
      const m = replies.get(id);
      replies.delete(id);
      return Promise.resolve(m);
    }
    return new Promise((resolve) => waiters.set(id, resolve));
  };

  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.serverInfo.name, 'dsh-bridge');

  const list = await rpc('tools/list');
  assert.equal(list.result.tools.length, 9);

  const statusRes = await rpc('tools/call', { name: 'dsh_status', arguments: {} });
  assert.equal(statusRes.result.isError, false);
  const statusJson = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusJson.dshVersion, '0.2.2-test');
  assert.equal(statusJson.defaultModel.model, 'demo-model-v1');

  const ctxOverview = await rpc('tools/call', { name: 'dsh_context', arguments: { action: 'overview', cwd: fx.workspaceDir } });
  const overviewJson = JSON.parse(ctxOverview.result.content[0].text);
  assert.ok(overviewJson.skills.some((s) => s.name === 'demo-skill'));

  const ctxSkill = await rpc('tools/call', { name: 'dsh_context', arguments: { action: 'skill', name: 'demo-skill', cwd: fx.workspaceDir } });
  assert.match(ctxSkill.result.content[0].text, /Follow step A then step B/);
  assert.match(ctxSkill.result.content[0].text, /checklist\.md/);

  const pluginsRes = await rpc('tools/call', { name: 'dsh_list_plugins', arguments: {} });
  const pluginsJson = JSON.parse(pluginsRes.result.content[0].text);
  assert.equal(pluginsJson.mcpServers[0].serverName, 'demo-mcp');
  assert.equal(pluginsJson.plugins[0].name, 'demo-plugin');

  // Verify plugin-injected user messages are NOT falsely matched by session search
  const noMatch = await rpc('tools/call', { name: 'dsh_list_sessions', arguments: { query: 'injected-plugin-banner' } });
  assert.deepEqual(JSON.parse(noMatch.result.content[0].text), []);

  const hitSessions = await rpc('tools/call', { name: 'dsh_list_sessions', arguments: { query: 'parser module' } });
  const hits = JSON.parse(hitSessions.result.content[0].text);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sessionId, fx.sessId);
  assert.equal(hits[0].title, 'Widget Refactor Session');

  const readSess = await rpc('tools/call', { name: 'dsh_read_session', arguments: { session_id: fx.sessId } });
  assert.match(readSess.result.content[0].text, /Refactored parser\.js/);
  assert.doesNotMatch(readSess.result.content[0].text, /injected-plugin-banner/);

  const runRes = await rpc('tools/call', {
    name: 'dsh_run',
    arguments: { task: 'hello bridge', cwd: fx.workspaceDir, model: 'override-m1' },
  });
  assert.equal(runRes.result.isError, false);
  assert.match(runRes.result.content[0].text, /status: completed/);
  assert.match(runRes.result.content[0].text, /mock-echo:hello bridge/);

  child.stdin.end();
});
