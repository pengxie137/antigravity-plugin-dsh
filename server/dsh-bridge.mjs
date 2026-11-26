#!/usr/bin/env node
// dsh-bridge.mjs: zero-dependency MCP (stdio) server connecting Google Antigravity
// to a local DeepSeek Harness (DSH) installation — its persistent data (Omni Memory,
// documents, context archives, sessions, rules, skills, workspaces), its live Cordis
// plugins & MCP tools, and its autonomous headless agent.

import { fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { compareSemver, locateDsh, readJsonSafe, resolvePluginDataDir, saveUserDshConfig } from './locate-dsh.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PLUGIN_DATA_DIR = resolvePluginDataDir();
const DEFAULT_TIMEOUT = Number(process.env.DSH_RUN_TIMEOUT_SEC || 1800);
const SERVER_INFO = { name: 'dsh-bridge', version: '0.2.0' };

function currentLocation() {
  return locateDsh({ cwd: process.cwd(), pluginRoot: PLUGIN_ROOT, pluginDataDir: PLUGIN_DATA_DIR });
}

// ---------- basic helpers ----------

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

export function clip(s, n) {
  if (typeof s !== 'string') s = JSON.stringify(s ?? '');
  return s.length > n ? `${s.slice(0, n)}…[+${s.length - n} chars]` : s;
}

function buildEnv(loc, extra = {}) {
  const env = { ...process.env, ...extra };
  env.DSH_HOME = loc.dshHome;
  if (loc.baseDir) env.DSH_BASE_DIR = loc.baseDir;
  if (loc.dshScopeDir) env.DSH_SCOPE_DIR = loc.dshScopeDir;
  if (loc.runtimeDir) {
    env.npm_config_cache = path.join(loc.runtimeDir, 'npm-cache');
    env.npm_config_userconfig = path.join(loc.runtimeDir, 'npm-userconfig');
    env.PNPM_HOME = path.join(loc.runtimeDir, 'pnpm-home');
    env.npm_config_store_dir = path.join(loc.runtimeDir, 'pnpm-store');
    const tmp = loc.launcherCfg?.tmp_dir || path.join(loc.runtimeDir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    env.TEMP = tmp;
    env.TMP = tmp;
  }
  env.PATH = `${path.dirname(loc.nodePath)}${path.delimiter}${env.PATH || ''}`;
  return env;
}

function probePort(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (ok) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function latestAuthUrl(loc) {
  const candidates = [];
  if (loc.runtimeDir) candidates.push(path.join(loc.runtimeDir, 'server.log'));
  candidates.push(path.join(loc.dshHome, 'server.log'));
  for (const logFile of candidates) {
    const text = readText(logFile);
    if (!text) continue;
    const urls = text.match(/https?:\/\/[^\s"']+[?&]token=[A-Za-z0-9._~-]+/g);
    if (urls?.length) return urls[urls.length - 1];
  }
  return null;
}

function writeIfChanged(p, content) {
  try {
    if (fs.readFileSync(p, 'utf8') === content) return;
  } catch {
    /* missing */
  }
  fs.writeFileSync(p, content);
}

// ---------- upstream-compatible project directory encoding ----------

export function encodeProjectKey(cwd) {
  const abs = path.resolve(cwd).replace(/[\\/]+$/, '') || '/';
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < abs.length; i++) {
    const code = abs.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

export function decodeSessionDir(name) {
  let s = String(name).replace(/^--/, '').replace(/--$/, '');
  if (s === 'root') return '/';
  s = s.replace(/~([0-9A-Fa-f]{4,6})/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
  const parts = s.split('-');
  if (parts.length && /^[A-Za-z]$/.test(parts[0])) {
    parts[0] = `${parts[0]}:`;
    return parts.join('\\');
  }
  return `/${parts.join('/')}`;
}

// ---------- profile mirroring (agy & agy-host) ----------

function buildAgyPatchTail({ enableChromeMcp = false }) {
  const lines = [
    '',
    '# ── antigravity dsh-bridge (auto-generated from profiles/web; edit profiles/web instead) ──',
    '# Ephemeral loopback webServer (port 0) so host plugins injecting webServer',
    '# mount cleanly without conflicting with a running DSH Web listener.',
    '- insert:',
    '    - id: agy-webserver',
    "      name: '@deepseek-ai/dsh-host-webserver'",
    '      config:',
    '        host: 127.0.0.1',
    '        port: 0',
    '# Restore GUI-saved credentials (.credentials.yaml) in non-web profiles.',
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
    '- id: hmr',
    '  disabled: true',
    '- id: remote-web-ui',
    '  disabled: true',
  ];
  if (!enableChromeMcp) {
    lines.push(
      '# Prevent background Chrome window popups unless explicitly requested.',
      '- id: mcp-chrome-devtools',
      '  disabled: true',
    );
  }
  return `${lines.join('\n')}\n`;
}

export function syncMirrorProfile(profilesDir, { target, mode, source = 'web', enableChromeMcp = false }) {
  const src = path.join(profilesDir, source);
  const dst = path.join(profilesDir, target);
  const srcPkg = readJsonSafe(path.join(src, 'package.json'));
  if (!srcPkg) throw new Error(`source DSH profile not found: ${src}`);
  fs.mkdirSync(dst, { recursive: true });

  const srcNm = path.join(src, 'node_modules');
  if (fs.existsSync(srcNm)) {
    const nm = path.join(dst, 'node_modules');
    let linked = false;
    try {
      const targetReal = fs.realpathSync(srcNm);
      linked = fs.lstatSync(nm).isSymbolicLink() && fs.realpathSync(nm) === targetReal;
    } catch {
      /* missing or broken link */
    }
    if (!linked) {
      let st = null;
      try {
        st = fs.lstatSync(nm);
      } catch {
        /* missing */
      }
      if (st?.isSymbolicLink()) fs.unlinkSync(nm);
      else if (st) throw new Error(`${nm} is a real directory; remove it so dsh-bridge can link to ${source}`);
      fs.symlinkSync(srcNm, nm, process.platform === 'win32' ? 'junction' : 'dir');
    }
  }

  let bundles = (srcPkg.dsh?.profile?.bundles || []).filter((b) => b !== '@deepseek-ai/dsh-headless');
  if (mode === 'headless') {
    const i = bundles.indexOf('@deepseek-ai/dsh-web-app');
    if (i >= 0) bundles[i] = '@deepseek-ai/dsh-headless';
    else bundles.splice(1, 0, '@deepseek-ai/dsh-headless');
  } else {
    bundles = bundles.filter((b) => b !== '@deepseek-ai/dsh-web-app');
  }

  const pkg = {
    name: `dsh-profile-${target}`,
    private: true,
    dependencies: srcPkg.dependencies || {},
    dsh: { profile: { bundles } },
  };
  writeIfChanged(path.join(dst, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  const patch = readText(path.join(src, 'cordis.patch.yml')) || '';
  writeIfChanged(path.join(dst, 'cordis.patch.yml'), patch + buildAgyPatchTail({ enableChromeMcp }));
  return { profile: target, source, bundles };
}

// ---------- Omni Memory direct access (dsh-omni-memory) ----------

const omniCache = new Map();
function loadOmniModules(omniPluginDir) {
  if (!omniPluginDir) {
    throw new Error(
      'dsh-omni-memory plugin was not found in this DSH installation. Install dsh-omni-memory or set DSH_OMNI_MEMORY_DIR.',
    );
  }
  if (!omniCache.has(omniPluginDir)) {
    const u = (rel) => import(pathToFileURL(path.join(omniPluginDir, rel)).href);
    omniCache.set(
      omniPluginDir,
      Promise.all([u('lib/store.js'), u('lib/recall.js'), u('lib/persona.js'), u('lib/archive.js')]).then(
        ([storeMod, recallMod, personaMod, archiveMod]) => ({
          ...storeMod,
          ...recallMod,
          ...personaMod,
          ...archiveMod,
        }),
      ),
    );
  }
  return omniCache.get(omniPluginDir);
}

async function withOmni(loc, fn) {
  const mods = await loadOmniModules(loc.omniPluginDir);
  const store = new mods.OmniStore(loc.omniDbPath);
  try {
    const engine = fs.existsSync(loc.omniArchiveDir) ? mods.createArchiveEngine(loc.omniArchiveDir) : null;
    return await fn({ mods, store, engine });
  } finally {
    store.close();
  }
}

async function toolMemory(loc, args) {
  const action = String(args.action || 'snapshot');
  const cwd = args.cwd ? path.resolve(String(args.cwd)) : loc.defaultWorkspace;
  return withOmni(loc, async ({ mods, store, engine }) => {
    switch (action) {
      case 'stats':
        return JSON.stringify(
          {
            dbPath: loc.omniDbPath,
            ...store.stats(),
            archiveFolders: engine ? engine.list().length : 0,
            archiveDir: loc.omniArchiveDir,
          },
          null,
          2,
        );
      case 'snapshot': {
        const persona = store.getPersona(cwd) || store.getPersona('');
        const snapText = mods.buildSnapshot(store, {
          workspace: cwd,
          persona,
          query: String(args.query || ''),
          budgetChars: Number(args.budget_chars || 3600),
        });
        return [`workspace: ${cwd}`, '', snapText || '(empty snapshot)'].join('\n');
      }
      case 'search': {
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 30);
        const scope = args.scope || 'all';
        const q = String(args.query || '');
        const out = { query: q, workspace: cwd, scope };
        if (scope === 'all' || scope === 'memory') {
          out.memories = store
            .recallMemories(q, {
              workspace: cwd,
              layers: args.layer ? [args.layer] : undefined,
              limit,
              touch: false,
            })
            .map(({ item, score }) => ({
              id: item.id,
              layer: item.layer,
              workspace: item.workspace || '(global)',
              title: item.title,
              content: clip(item.content, 800),
              importance: item.importance,
              trust: item.trust,
              updated_at: new Date(item.updated_at).toISOString(),
              score: Number(score.toFixed(3)),
            }));
        }
        if (scope === 'all' || scope === 'document') {
          out.documents = store.searchDocuments(q, { workspace: cwd, limit }).map((d) => ({
            id: d.id,
            title: d.title,
            description: d.description,
            tags: d.tags,
            updated_at: new Date(d.updated_at).toISOString(),
            score: Number((d.score || 0).toFixed(3)),
          }));
        }
        if ((scope === 'all' || scope === 'archive') && engine) {
          const terms = q.toLowerCase();
          out.archives = engine
            .list()
            .filter((f) => !terms || `${f.title} ${(f.keywords || []).join(' ')}`.toLowerCase().includes(terms))
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, limit)
            .map((f) => ({
              id: f.id,
              title: f.title,
              keywords: f.keywords,
              alpha: f.alpha,
              beta: f.beta,
              tokens: f.stats?.tokens,
              createdAt: new Date(f.createdAt).toISOString(),
            }));
        }
        return JSON.stringify(out, null, 2);
      }
      case 'recall': {
        const q = String(args.query || '');
        if (!q) throw new Error('query is required for action="recall"');
        const res = mods.recallForTurn(store, {
          query: q,
          workspace: cwd,
          topK: Math.min(Math.max(Number(args.limit) || 5, 1), 12),
          budgetTokens: Number(args.budget_tokens || 1600),
          injectedIds: [],
          engine,
          archiveEnabled: Boolean(engine),
          sessionId: '',
        });
        return JSON.stringify(
          { hits: res.memoryItems.length, archives: res.archiveAdditions.length, ids: res.ids, text: res.text },
          null,
          2,
        );
      }
      case 'write': {
        if (!args.content) throw new Error('content is required for action="write"');
        const layer = mods.LAYERS.includes(args.layer) ? args.layer : 'fact';
        const global = args.scope ? args.scope === 'global' : ['soul', 'user', 'rule'].includes(layer);
        const r = store.writeMemory({
          layer,
          content: String(args.content),
          title: args.title ? String(args.title) : undefined,
          keywords: Array.isArray(args.keywords) ? args.keywords : undefined,
          importance: args.importance,
          trust: args.trust,
          workspace: global ? '' : cwd,
          project: args.project || (global ? null : path.basename(cwd)),
          source: 'antigravity',
          sourceSession: null,
        });
        return JSON.stringify({ ...r, layer, scope: global ? 'global' : 'workspace' }, null, 2);
      }
      case 'update': {
        if (!args.id) throw new Error('id is required for action="update"');
        return JSON.stringify(
          store.updateMemory(String(args.id), {
            content: args.content,
            title: args.title,
            keywords: args.keywords,
            importance: args.importance,
            trust: args.trust,
            status: args.status,
          }),
          null,
          2,
        );
      }
      case 'forget': {
        if (!args.id) throw new Error('id is required for action="forget"');
        return JSON.stringify({ id: args.id, deleted: store.deleteMemory(String(args.id)) }, null, 2);
      }
      case 'doc_read': {
        if (!args.id) throw new Error('id is required for action="doc_read"');
        const doc = store.getDocument(String(args.id));
        if (!doc) throw new Error(`document not found: ${args.id}`);
        return JSON.stringify(doc, null, 2);
      }
      case 'doc_write': {
        if (args.id) {
          return JSON.stringify(
            store.updateDocument(String(args.id), {
              title: args.title,
              body: args.content ?? args.body,
              description: args.description,
              tags: args.tags,
            }),
            null,
            2,
          );
        }
        if (!args.title || !(args.content ?? args.body)) {
          throw new Error('title and content are required when creating a document');
        }
        return JSON.stringify(
          store.createDocument({
            title: String(args.title),
            body: String(args.content ?? args.body),
            description: args.description,
            tags: args.tags,
            workspace: args.scope === 'global' ? '' : cwd,
            source: 'antigravity',
          }),
          null,
          2,
        );
      }
      case 'doc_delete': {
        if (!args.id) throw new Error('id is required for action="doc_delete"');
        return JSON.stringify({ id: args.id, deleted: store.deleteDocument(String(args.id)) }, null, 2);
      }
      case 'archive_read': {
        if (!engine) throw new Error('archive engine unavailable');
        if (!args.id) throw new Error('id is required for action="archive_read"');
        const folder = engine.readFolder(String(args.id));
        if (!folder) throw new Error(`archive folder not found: ${args.id}`);
        return JSON.stringify(folder, null, 2);
      }
      case 'persona': {
        const persona = store.getPersona(cwd) || store.getPersona('');
        if (!persona) return JSON.stringify({ persona: null });
        const { vector, ...rest } = persona;
        return JSON.stringify({ ...rest, line: mods.personaLine(persona) }, null, 2);
      }
      case 'skills':
        return JSON.stringify(
          {
            skills: store.listSkills({ status: 'all', limit: 100 }),
            suggestions: store.listSkillSuggestions({ limit: 50 }),
            reviews: store.listSkillReviews({ limit: 15 }),
          },
          null,
          2,
        );
      default:
        throw new Error(`unknown dsh_memory action: ${action}`);
    }
  });
}

// ---------- DSH rules, workspaces, and skills (dsh_context) ----------

function listWorkspaces(dshHome) {
  const ws = readJsonSafe(path.join(dshHome, 'storages', 'workspace.json'));
  const map = ws?.tables?.workspaces || {};
  return Object.entries(map).map(([id, w]) => ({
    id,
    title: w.title,
    path: w.path,
    sessions: Array.isArray(w.sessionIds) ? w.sessionIds.length : 0,
    updatedAt: w.updatedAt,
  }));
}

function scanSkillRoots(loc, cwd) {
  const roots = [];
  if (cwd) {
    roots.push({ source: 'workspace-.dsh', dir: path.join(cwd, '.dsh', 'skills') });
    roots.push({ source: 'workspace-.agents', dir: path.join(cwd, '.agents', 'skills') });
  }
  if (fs.existsSync(loc.dshHome)) {
    for (const d of fs.readdirSync(loc.dshHome, { withFileTypes: true })) {
      if (d.isDirectory() && (d.name === 'skills' || d.name.startsWith('skills-')) && d.name !== 'skills-src') {
        roots.push({ source: `dsh-home/${d.name}`, dir: path.join(loc.dshHome, d.name) });
      }
    }
  }
  roots.push({ source: 'user-.agents', dir: path.join(os.homedir(), '.agents', 'skills') });
  if (loc.baseDir) {
    roots.push({ source: 'portable/skills', dir: path.join(loc.baseDir, 'skills') });
  }
  const webNm = path.join(loc.profilesDir, 'web', 'node_modules');
  if (fs.existsSync(webNm)) {
    try {
      for (const ent of fs.readdirSync(webNm, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const skillSub = path.join(webNm, ent.name, 'skills');
        if (fs.existsSync(skillSub)) roots.push({ source: `plugin/${ent.name}`, dir: skillSub });
      }
    } catch {
      /* ignore */
    }
  }

  const found = [];
  const seen = new Set();
  for (const r of roots) {
    if (!fs.existsSync(r.dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(r.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const skillMd = path.join(r.dir, ent.name, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;
      const raw = readText(skillMd) || '';
      const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      let name = ent.name;
      let description = '';
      if (fm) {
        const nm = fm[1].match(/^name:\s*(.+)$/m);
        const dm = fm[1].match(/^description:\s*(.+)$/m);
        if (nm) name = nm[1].trim().replace(/^['"]|['"]$/g, '');
        if (dm) description = dm[1].trim().replace(/^['"]|['"]$/g, '');
      }
      const key = `${r.source}:${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ name, dirName: ent.name, source: r.source, description: clip(description, 220), path: skillMd });
    }
  }
  return found;
}

function toolContext(loc, args) {
  const action = String(args.action || 'overview');
  const cwd = args.cwd ? path.resolve(String(args.cwd)) : loc.defaultWorkspace;
  const promptInjectPath = path.join(loc.dshHome, 'prompt-inject.md');
  const userRulesPath = path.join(loc.dshHome, 'rules', 'user-rules.md');

  if (action === 'overview') {
    const skills = scanSkillRoots(loc, cwd);
    return JSON.stringify(
      {
        cwd,
        dshHome: loc.dshHome,
        promptInject: fs.existsSync(promptInjectPath)
          ? { path: promptInjectPath, chars: (readText(promptInjectPath) || '').length }
          : null,
        userRules: fs.existsSync(userRulesPath)
          ? { path: userRulesPath, chars: (readText(userRulesPath) || '').length }
          : null,
        workspaces: listWorkspaces(loc.dshHome),
        skillCount: skills.length,
        skills: skills.map(({ name, source, description }) => ({ name, source, description })),
      },
      null,
      2,
    );
  }

  if (action === 'rules') {
    const sections = [];
    for (const [label, p] of [
      ['DSH prompt-inject.md ($DSH_HOME/prompt-inject.md)', promptInjectPath],
      ['DSH user-rules.md ($DSH_HOME/rules/user-rules.md)', userRulesPath],
      ['Workspace AGENTS.md', path.join(cwd, 'AGENTS.md')],
      ['Workspace .dsh/AGENTS.md', path.join(cwd, '.dsh', 'AGENTS.md')],
    ]) {
      const t = readText(p);
      if (t && t.trim()) sections.push(`# === ${label} ===\npath: ${p}\n\n${t}`);
    }
    return sections.length ? sections.join('\n\n') : '(no rule files found)';
  }

  if (action === 'skill') {
    const q = String(args.name || '').trim().toLowerCase();
    if (!q) throw new Error('name is required for action="skill"');
    const skills = scanSkillRoots(loc, cwd);
    const hit =
      skills.find((s) => s.name.toLowerCase() === q || s.dirName.toLowerCase() === q) ||
      skills.find((s) => s.name.toLowerCase().includes(q) || s.dirName.toLowerCase().includes(q));
    if (!hit) {
      throw new Error(
        `DSH skill "${args.name}" not found. Call dsh_context {action:"overview"} to list all ${skills.length} skills.`,
      );
    }
    const skillDir = path.dirname(hit.path);
    const extraFiles = [];
    const walk = (d, depth = 0) => {
      if (depth > 2) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const fp = path.join(d, e.name);
        if (e.isDirectory()) walk(fp, depth + 1);
        else if (fp !== hit.path) extraFiles.push(fp);
      }
    };
    walk(skillDir);
    return [
      `skill: ${hit.name} (${hit.source})`,
      `path: ${hit.path}`,
      extraFiles.length ? `companion_files:\n${extraFiles.map((f) => `  - ${f}`).join('\n')}` : null,
      '',
      readText(hit.path) || '',
    ]
      .filter((x) => x !== null)
      .join('\n');
  }

  throw new Error(`unknown dsh_context action: ${action}`);
}

// ---------- plugins & MCP inventory ----------

function configuredMcpServers(profilesDir, profile = 'web') {
  const patch = readText(path.join(profilesDir, profile, 'cordis.patch.yml')) || '';
  const out = [];
  const re =
    /-\s+id:\s+(mcp-[A-Za-z0-9_-]+)\r?\n\s+name:\s*['"]?@deepseek-ai\/dsh-mcp-client['"]?[\s\S]{0,180}?serverName:\s*([^\r\n#]+)/g;
  let m;
  while ((m = re.exec(patch))) {
    out.push({ id: m[1].trim(), serverName: m[2].trim().replace(/^['"]|['"]$/g, '') });
  }
  return out;
}

function defaultModelRoute(profilesDir, profile = 'web') {
  const patch = readText(path.join(profilesDir, profile, 'cordis.patch.yml')) || '';
  const m = patch.match(
    /-\s*id:\s*agent-default-model[\s\S]{0,220}?provider:\s*([^\r\n#]+)\r?\n\s*model:\s*([^\r\n#]+)/,
  );
  return m
    ? { provider: m[1].trim().replace(/^['"]|['"]$/g, ''), model: m[2].trim().replace(/^['"]|['"]$/g, '') }
    : null;
}

function installedPlugins(loc, profile = 'web') {
  const dir = path.join(loc.profilesDir, profile);
  const pkg = readJsonSafe(path.join(dir, 'package.json'));
  if (!pkg) throw new Error(`DSH profile not found: ${dir}`);
  const bundles = new Set(pkg.dsh?.profile?.bundles || []);
  const plugins = Object.entries(pkg.dependencies || {}).map(([name, spec]) => {
    const meta = readJsonSafe(path.join(dir, 'node_modules', ...name.split('/'), 'package.json')) || {};
    return {
      name,
      version: meta.version ?? null,
      bundle: bundles.has(name),
      ui: Boolean(meta.dsh?.client),
      description: clip(meta.description || '', 200),
      source: /^(file|link):/.test(String(spec)) ? 'local' : 'registry',
    };
  });
  return {
    profile,
    defaultModel: defaultModelRoute(loc.profilesDir, profile),
    mcpServers: configuredMcpServers(loc.profilesDir, profile),
    plugins,
  };
}

// ---------- persistent DSH Cordis Host worker ----------

const workerState = { child: null, enableChromeMcp: false, dshHome: null, seq: 0, pending: new Map(), stderrTail: '' };

function stopHostWorker() {
  const { child, pending } = workerState;
  workerState.child = null;
  for (const [, p] of pending) p.reject(new Error('DSH host worker stopped'));
  pending.clear();
  if (child) {
    try {
      if (child.connected) child.send({ op: 'shutdown' });
      setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, 1500).unref?.();
    } catch {
      /* ignore */
    }
  }
}

function ensureHostWorker(loc, { enableChromeMcp = false, restart = false } = {}) {
  if (!loc.dshScopeDir) {
    throw new Error('DSH runtime (@deepseek-ai/dsh) not found. Configure base_dir via dsh_status or set DSH_BASE_DIR.');
  }
  if (
    restart ||
    (workerState.child &&
      (workerState.enableChromeMcp !== Boolean(enableChromeMcp) || workerState.dshHome !== loc.dshHome))
  ) {
    stopHostWorker();
  }
  if (workerState.child && workerState.child.connected) return workerState.child;

  const sourceProfile = fs.existsSync(path.join(loc.profilesDir, 'web', 'package.json')) ? 'web' : 'headless';
  syncMirrorProfile(loc.profilesDir, {
    target: 'agy-host',
    mode: 'host',
    source: sourceProfile,
    enableChromeMcp: Boolean(enableChromeMcp),
  });

  const workerScript = path.join(__dirname, 'dsh-host-worker.mjs');
  const child = fork(workerScript, [], {
    execPath: loc.nodePath,
    cwd: loc.defaultWorkspace,
    env: buildEnv(loc, { DSH_HOST_PROFILE: 'agy-host' }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  workerState.child = child;
  workerState.enableChromeMcp = Boolean(enableChromeMcp);
  workerState.dshHome = loc.dshHome;
  workerState.stderrTail = '';

  child.stderr?.on('data', (b) => {
    workerState.stderrTail = (workerState.stderrTail + b.toString('utf8')).slice(-16000);
  });
  child.on('message', (msg) => {
    const p = workerState.pending.get(msg?.id);
    if (!p) return;
    workerState.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error || 'worker call failed'));
  });
  child.on('exit', (code) => {
    const err = new Error(`DSH host worker exited (code ${code}). stderr:\n${workerState.stderrTail.slice(-1500)}`);
    for (const [, p] of workerState.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    workerState.pending.clear();
    if (workerState.child === child) workerState.child = null;
  });
  return child;
}

function callHostWorker(loc, payload, { enableChromeMcp = false, restart = false, timeoutMs = 150000 } = {}) {
  const child = ensureHostWorker(loc, { enableChromeMcp, restart });
  const id = ++workerState.seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      workerState.pending.delete(id);
      reject(new Error(`DSH host worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    workerState.pending.set(id, { resolve, reject, timer });
    child.send({ ...payload, id });
  });
}

// ---------- session reading & searching ----------

function latestSessionLogFile(sp) {
  try {
    const files = fs.readdirSync(sp).filter((f) => /^session\.v\d+\.jsonl(\.zstd)?$/.test(f));
    files.sort().reverse();
    return files.length ? path.join(sp, files[0]) : null;
  } catch {
    return null;
  }
}

function findSessionFile(dshHome, sessionId) {
  const root = path.join(dshHome, 'sessions');
  if (!fs.existsSync(root)) throw new Error(`sessions directory not found: ${root}`);
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const f = latestSessionLogFile(path.join(root, d.name, sessionId));
    if (f) return f;
  }
  throw new Error(`session not found: ${sessionId}`);
}

function readSessionEvents(file) {
  let buf = fs.readFileSync(file);
  if (file.endsWith('.zstd')) buf = zlib.zstdDecompressSync(buf);
  const out = [];
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* ignore partial line */
    }
  }
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

function toolListSessions(loc, args) {
  const root = path.join(loc.dshHome, 'sessions');
  if (!fs.existsSync(root)) return '[]';
  const limit = Math.max(1, Math.min(Number(args.limit || 20), 100));
  const query = args.query ? String(args.query).toLowerCase() : '';
  let dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (args.cwd) {
    const want = encodeProjectKey(String(args.cwd)).toLowerCase();
    dirs = dirs.filter((d) => d.name.toLowerCase() === want);
  }
  const rows = [];
  for (const d of dirs) {
    const dirPath = path.join(root, d.name);
    let entries = [];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of entries) {
      if (!s.isDirectory() || !s.name.startsWith('session-')) continue;
      const logFile = latestSessionLogFile(path.join(dirPath, s.name));
      if (!logFile) continue;
      let st;
      try {
        st = fs.statSync(logFile);
      } catch {
        continue;
      }
      rows.push({
        sessionId: s.name,
        cwd: decodeSessionDir(d.name),
        updated: new Date(st.mtimeMs).toISOString(),
        mtimeMs: st.mtimeMs,
        sizeKB: Math.round(st.size / 1024),
        logFile,
      });
    }
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const results = [];
  const scanCap = query ? Math.min(rows.length, 120) : Math.min(rows.length, limit);
  for (let i = 0; i < scanCap && results.length < limit; i++) {
    const r = rows[i];
    let title = null;
    let cwd = r.cwd;
    let snippet = undefined;
    if (r.sizeKB < 25600) {
      try {
        const events = readSessionEvents(r.logFile);
        const head = events.find((e) => e.type === 'session');
        if (head?.cwd) cwd = head.cwd;
        title = [...events].reverse().find((e) => e.type === 'session/title')?.data?.title ?? null;
        if (query) {
          let hit = title && title.toLowerCase().includes(query) ? `title: ${title}` : null;
          if (!hit) {
            for (const e of events) {
              if (e.type === 'user/message' && (!e.data?.source?.kind || e.data.source.kind === 'user')) {
                const t = textOf(e.data?.content);
                const idx = t.toLowerCase().indexOf(query);
                if (idx >= 0) {
                  hit = `user: ${t.slice(Math.max(0, idx - 40), idx + 120).replace(/\s+/g, ' ')}`;
                  break;
                }
              } else if (e.type === 'assistant/message') {
                const t = textOf(e.data?.message?.content);
                const idx = t.toLowerCase().indexOf(query);
                if (idx >= 0) {
                  hit = `assistant: ${t.slice(Math.max(0, idx - 40), idx + 120).replace(/\s+/g, ' ')}`;
                  break;
                }
              }
            }
          }
          if (!hit) continue;
          snippet = hit;
        }
      } catch {
        if (query) continue;
      }
    } else if (query) {
      continue;
    }
    results.push({
      sessionId: r.sessionId,
      title,
      cwd,
      updated: r.updated,
      sizeKB: r.sizeKB,
      ...(snippet ? { snippet } : {}),
    });
  }
  return JSON.stringify(results, null, 2);
}

function toolReadSession(loc, args) {
  const sessionId = String(args.session_id || '');
  if (!sessionId) throw new Error('session_id is required');
  const file = findSessionFile(loc.dshHome, sessionId);
  const events = readSessionEvents(file);
  const head = events.find((e) => e.type === 'session') || {};
  const title = [...events].reverse().find((e) => e.type === 'session/title')?.data?.title ?? null;
  const modelSel = [...events].reverse().find((e) => e.type === 'model/selection')?.data ?? null;
  const includeTools = Boolean(args.include_tools);
  const maxChars = Number(args.max_chars_per_message || 2000);
  const items = [];
  for (const e of events) {
    if (e.type === 'user/message' && (!e.data?.source?.kind || e.data.source.kind === 'user')) {
      items.push(`## 👤 user\n${clip(textOf(e.data?.content), maxChars)}`);
    } else if (e.type === 'assistant/message') {
      const t = textOf(e.data?.message?.content);
      if (t) items.push(`## 🤖 assistant\n${clip(t, maxChars)}`);
    } else if (includeTools && e.type === 'tool/call') {
      items.push(`→ tool ${e.data?.name} ${clip(e.data?.arguments ?? '', 300)}`);
    } else if (includeTools && e.type === 'tool/result' && e.surfaceOp === 'append') {
      items.push(`← ${clip(textOf(e.data?.message?.content), 400)}`);
    }
  }
  const lastN = Number(args.last_n || 40);
  const shown = items.slice(-lastN);
  return [
    `session: ${head.id || sessionId}`,
    `title: ${title ?? '(none)'}`,
    `cwd: ${head.cwd ?? '?'}`,
    `preset: ${head.agentPreset ?? '?'}`,
    modelSel ? `model: ${modelSel.provider}/${modelSel.model}` : null,
    `created: ${head.createdAt ? new Date(head.createdAt).toISOString() : '?'}`,
    `file: ${file}`,
    `entries: showing ${shown.length} of ${items.length}`,
    '',
    shown.join('\n\n'),
  ]
    .filter((x) => x !== null)
    .join('\n');
}

// ---------- status & autonomous dsh_run ----------

async function toolStatus(args = {}) {
  let savedConfig = null;
  if (args.set_base_dir || args.set_dsh_home || args.set_node_path) {
    const updates = {};
    if (args.set_base_dir) updates.baseDir = path.resolve(String(args.set_base_dir));
    if (args.set_dsh_home) updates.dshHome = path.resolve(String(args.set_dsh_home));
    if (args.set_node_path) updates.nodePath = path.resolve(String(args.set_node_path));
    savedConfig = saveUserDshConfig(PLUGIN_DATA_DIR, updates).configPath;
  }

  const loc = currentLocation();
  const cfg = loc.launcherCfg || {};
  const host = cfg.dsh_host || '127.0.0.1';
  const port = Number(cfg.dsh_port || 3080);
  const dshPkg = loc.dshScopeDir ? readJsonSafe(path.join(loc.dshScopeDir, 'dsh', 'package.json')) : null;
  const webUp = await probePort(host === '0.0.0.0' ? '127.0.0.1' : host, port);
  let memoryStats = null;
  if (loc.omniPluginDir && fs.existsSync(loc.omniDbPath)) {
    try {
      memoryStats = await withOmni(loc, ({ store, engine }) => ({
        ...store.stats(),
        archiveFolders: engine ? engine.list().length : 0,
      }));
    } catch (e) {
      memoryStats = { error: e.message };
    }
  }

  const info = {
    ...(savedConfig ? { savedConfig } : {}),
    installMode: loc.mode,
    baseDir: loc.baseDir,
    dshHome: loc.dshHome,
    binExists: Boolean(loc.binPath && fs.existsSync(loc.binPath)),
    binPath: loc.binPath,
    node: loc.nodePath,
    bridgeNodeVersion: process.version,
    dshVersion: dshPkg?.version ?? null,
    defaultModel: defaultModelRoute(loc.profilesDir, 'web'),
    web: {
      url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/`,
      listening: webUp,
      requireAuth: cfg.dsh_require_auth ?? null,
      authUrl: webUp ? latestAuthUrl(loc) : null,
    },
    hostToolWorker: {
      running: Boolean(workerState.child && workerState.child.connected),
      enableChromeMcp: workerState.enableChromeMcp,
    },
    omniMemory: memoryStats,
    workspaces: listWorkspaces(loc.dshHome),
  };
  return JSON.stringify(info, null, 2);
}

function toolRun(loc, args) {
  const task = String(args.task ?? '').trim() ? String(args.task) : '';
  if (!task) throw new Error('task is required');
  if (!loc.binPath || !fs.existsSync(loc.binPath)) {
    throw new Error('dsh CLI bin.js not found. Pass set_base_dir to dsh_status or set DSH_BASE_DIR / DSH_BIN.');
  }
  const cwd = args.cwd ? path.resolve(String(args.cwd)) : loc.defaultWorkspace;
  if (!fs.existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);

  const hasWebProfile = fs.existsSync(path.join(loc.profilesDir, 'web', 'package.json'));
  const profile = String(args.profile || (hasWebProfile ? 'agy' : 'headless'));
  let syncInfo = null;
  if (profile === 'agy' && hasWebProfile) {
    syncInfo = syncMirrorProfile(loc.profilesDir, {
      target: 'agy',
      mode: 'headless',
      source: 'web',
      enableChromeMcp: Boolean(args.enable_chrome_mcp),
    });
  }

  const argv = [loc.binPath, '--profile', profile];
  let tempPatch = null;
  if (args.model || args.provider) {
    const def = defaultModelRoute(loc.profilesDir, 'web') || { provider: 'deepseek', model: 'deepseek-chat' };
    const provider = String(args.provider || def.provider);
    const model = String(args.model || def.model);
    const tmpDir = loc.launcherCfg?.tmp_dir || (loc.runtimeDir ? path.join(loc.runtimeDir, 'tmp') : os.tmpdir());
    fs.mkdirSync(tmpDir, { recursive: true });
    tempPatch = path.join(tmpDir, `agy-model-${process.pid}-${Date.now()}.yml`);
    fs.writeFileSync(
      tempPatch,
      `- id: agent-default-model\n  config:\n    provider: ${JSON.stringify(provider)}\n    model: ${JSON.stringify(model)}\n`,
    );
    argv.push('--patch', tempPatch);
  }
  argv.push('--json');
  if (args.session_id) argv.push('--session-id', String(args.session_id));
  if (args.permission_mode) argv.push('--permission-mode', String(args.permission_mode));
  if (args.approval_policy) argv.push('--approval-policy', String(args.approval_policy));
  for (const d of Array.isArray(args.add_dirs) ? args.add_dirs : []) argv.push('--add-dir', String(d));
  argv.push('-');

  const timeoutSec = Number(args.timeout_sec || DEFAULT_TIMEOUT);
  const verbose = Boolean(args.include_trace);

  return new Promise((resolve) => {
    const child = spawn(loc.nodePath, argv, {
      cwd,
      env: buildEnv(loc),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let sessionId = null;
    let final = null;
    let errorEvent = null;
    const trace = [];
    const tools = [];
    let stderr = '';
    let timedOut = false;
    let finalKillTimer = null;

    const cleanup = () => {
      if (finalKillTimer) clearTimeout(finalKillTimer);
      if (tempPatch) {
        try {
          fs.unlinkSync(tempPatch);
        } catch {
          /* ignore */
        }
      }
    };

    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      switch (ev.type) {
        case 'session':
          sessionId = ev.sessionId;
          break;
        case 'final':
          final = ev;
          sessionId = ev.sessionId || sessionId;
          if (!finalKillTimer) {
            finalKillTimer = setTimeout(() => {
              try {
                child.kill();
              } catch {
                /* ignore */
              }
            }, 1500);
          }
          break;
        case 'error':
          errorEvent = ev;
          break;
        case 'tool_call':
          tools.push(ev.tool);
          if (verbose) trace.push(`→ ${ev.tool} ${clip(ev.input, 400)}`);
          break;
        case 'tool_result':
          if (verbose) trace.push(`← ${ev.status} ${clip(ev.result, 600)}`);
          break;
        case 'text':
          if (verbose) trace.push(`💬 ${clip(ev.text, 800)}`);
          break;
        default:
          break;
      }
    });
    child.stderr.on('data', (b) => {
      stderr += b.toString('utf8');
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutSec * 1000);

    child.on('error', (e) => {
      clearTimeout(timer);
      cleanup();
      resolve({ isError: true, text: `failed to start dsh: ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanup();
      const reasonKind = final?.reason?.kind ?? null;
      const ok = !timedOut && reasonKind === 'completed' && (code === 0 || code === null);
      const diag = stderr
        .split(/\r?\n/)
        .filter((l) => l.startsWith('dsh:') && !l.startsWith('dsh: reasoning') && !/patch: entry ".*" not found/.test(l))
        .slice(-20)
        .join('\n');
      const toolCounts = tools.reduce((m, t) => ((m[t] = (m[t] || 0) + 1), m), {});
      const lines = [
        `status: ${timedOut ? `timeout after ${timeoutSec}s` : ok ? 'completed' : 'not completed'}`,
        `exit_code: ${code}`,
        `profile: ${profile}${syncInfo ? ` (synced from ${syncInfo.source}, ${syncInfo.bundles.length} bundles)` : ''}`,
        `session_id: ${sessionId ?? '(unknown)'}`,
        `cwd: ${cwd}`,
        `reason: ${final ? JSON.stringify(final.reason) : 'null'}`,
        `tools_used: ${Object.keys(toolCounts).length ? JSON.stringify(toolCounts) : 'none'}`,
      ];
      if (errorEvent) lines.push(`error_event: ${clip(errorEvent, 2000)}`);
      if (diag) lines.push(`stderr_diagnostics:\n${diag}`);
      if (verbose && trace.length) lines.push(`trace:\n${trace.slice(-80).join('\n')}`);
      lines.push('', '----- DSH answer -----', final?.text ?? '(no final answer)');
      resolve({ isError: !ok, text: lines.join('\n') });
    });

    child.stdin.end(task);
  });
}

// ---------- MCP tool declarations ----------

export const TOOLS = [
  {
    name: 'dsh_status',
    description:
      'Report the local DeepSeek Harness (DSH) state (version, paths, Web UI reachability & auth URL, default model route, Omni Memory stats, registered workspaces, host worker state), or persist custom install paths.',
    inputSchema: {
      type: 'object',
      properties: {
        set_base_dir: { type: 'string', description: 'Optional: save custom DSH green-portable root directory to PLUGIN_DATA/config.json.' },
        set_dsh_home: { type: 'string', description: 'Optional: save custom DSH_HOME directory to PLUGIN_DATA/config.json.' },
        set_node_path: { type: 'string', description: 'Optional: save custom Node >= 24.9 executable path.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_memory',
    description:
      'Directly read, search, recall, or write DSH Omni Memory (omni.db layered memories, knowledge documents, context archives, and persona) in milliseconds without starting an LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'snapshot',
            'search',
            'recall',
            'write',
            'update',
            'forget',
            'doc_read',
            'doc_write',
            'doc_delete',
            'archive_read',
            'persona',
            'skills',
            'stats',
          ],
          description:
            'snapshot = first-turn memory + persona + rules for cwd; search = BM25+vector hybrid search across memories/documents/archives; recall = turn recall block; write/update/forget = manage memories; doc_read/doc_write/doc_delete = knowledge documents; archive_read = read an archived conversation chunk; persona = persona state; skills = omni skill library & suggestions; stats = counts.',
        },
        cwd: { type: 'string', description: 'Workspace path (defaults to DSH default workspace or process cwd).' },
        query: { type: 'string', description: 'Keywords for search, recall, or snapshot relevance.' },
        scope: {
          type: 'string',
          enum: ['all', 'memory', 'document', 'archive', 'global', 'workspace'],
          description: 'For search: all|memory|document|archive. For write/doc_write: global|workspace.',
        },
        layer: {
          type: 'string',
          enum: ['soul', 'user', 'project', 'fact', 'lesson', 'topic', 'rule', 'episode'],
          description: 'Memory layer filter (search) or target layer (write, default fact).',
        },
        id: { type: 'string', description: 'Target id for update, forget, doc_read, doc_write (update), doc_delete, archive_read.' },
        title: { type: 'string', description: 'Short title for write/update/doc_write.' },
        content: { type: 'string', description: 'Body text for write/update/doc_write.' },
        description: { type: 'string', description: 'Document summary for doc_write.' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Keywords for write/update.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Document tags for doc_write.' },
        importance: { type: 'number', description: '0..1 importance for write/update.' },
        trust: { type: 'number', description: '-10..10 beta trust score for write/update (>=7 verified).' },
        status: { type: 'string', enum: ['active', 'archived', 'superseded'], description: 'Memory status for update.' },
        limit: { type: 'number', description: 'Max results (default 10).' },
        budget_chars: { type: 'number', description: 'Max chars for snapshot (default 3600).' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_context',
    description:
      'Read DSH rules (prompt-inject.md, user-rules.md), registered workspaces, and all DSH skills (SKILL.md files across $DSH_HOME/skills* and <cwd>/.dsh/skills) so Antigravity can follow them directly.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['overview', 'rules', 'skill'],
          description:
            'overview = workspaces + rule sizes + full skill catalog; rules = full text of DSH rules & prompt-inject; skill = full SKILL.md & companion file paths for one skill.',
        },
        name: { type: 'string', description: 'Skill name when action="skill".' },
        cwd: { type: 'string', description: 'Workspace directory for project-scoped .dsh/skills and AGENTS.md.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_list_tools',
    description:
      'Boot (if needed) the live DSH Cordis Host ("agy-host", mounting all DSH web plugins + MCP clients) and list callable DSH plugin and MCP tools.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: 'Case-insensitive substring filter on tool name or description.' },
        include_schema: { type: 'boolean', description: 'Include full JSON input parameter schemas (default false).' },
        enable_chrome_mcp: { type: 'boolean', description: 'Also mount DSH chrome-devtools MCP (default false to prevent browser popups).' },
        restart: { type: 'boolean', description: 'Restart the persistent DSH host worker to reload edited DSH plugins.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_call_tool',
    description:
      'Directly execute any DSH Cordis plugin tool or DSH-mounted MCP tool inside the persistent DSH Host, or call an internal plugin /__dsh/* HTTP route.',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Exact DSH tool name from dsh_list_tools (omit only when using http_path).' },
        args: { type: 'object', description: 'JSON object of arguments passed to the DSH tool.' },
        cwd: { type: 'string', description: 'Working directory / session workspace for the call.' },
        timeout_ms: { type: 'number', description: 'Timeout in milliseconds (default 120000).' },
        enable_chrome_mcp: { type: 'boolean', description: 'Mount DSH chrome-devtools MCP if needed (default false).' },
        http_path: { type: 'string', description: 'Optional: call an internal DSH plugin HTTP route on agy-host (e.g. "/__dsh/omni/status").' },
        http_method: { type: 'string', description: 'HTTP method when using http_path (default GET).' },
        http_body: { description: 'Optional JSON/string body when using http_path with POST.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_list_sessions',
    description:
      'List or search persisted DSH sessions (newest first) with their title, working directory, and optional keyword match snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Only sessions created in this absolute directory.' },
        query: { type: 'string', description: 'Optional case-insensitive keyword to search session titles and user/assistant messages.' },
        limit: { type: 'number', description: 'Max rows (default 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_read_session',
    description:
      'Read the conversation of a persisted DSH session (user/assistant messages, model used, optionally tool calls) directly from DSH_HOME.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'session-<uuid>' },
        last_n: { type: 'number', description: 'Show only the last N entries (default 40).' },
        include_tools: { type: 'boolean', description: 'Include tool calls/results (default false).' },
        max_chars_per_message: { type: 'number', description: 'Clip each entry (default 2000).' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_list_plugins',
    description:
      'List all plugins and MCP servers installed in a DSH profile (default "web"), plus the profile default model.',
    inputSchema: {
      type: 'object',
      properties: { profile: { type: 'string', description: 'Profile name (default "web").' } },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_run',
    description:
      'Delegate a full multi-step task to the DSH autonomous agent (`dsh --profile agy --json`, with all web plugins, memory, and credentials) and wait for its final answer.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Self-contained prompt/task for the DSH agent.' },
        cwd: { type: 'string', description: 'Absolute working directory. Resumed sessions must use their original cwd.' },
        provider: { type: 'string', description: 'Optional model provider override.' },
        model: { type: 'string', description: 'Optional model id override.' },
        profile: { type: 'string', description: 'DSH profile ("agy" default = all web plugins + credentials; "headless" = bare).' },
        session_id: { type: 'string', description: 'Resume an existing DSH session-<uuid>.' },
        permission_mode: { type: 'string', description: 'Permission preset, e.g. "danger-full-access", "workspace-write", "read-only".' },
        approval_policy: { type: 'string', enum: ['ask', 'never'], description: 'Approval policy ("never" for unattended runs).' },
        add_dirs: { type: 'array', items: { type: 'string' }, description: 'Extra writable absolute directories.' },
        enable_chrome_mcp: { type: 'boolean', description: 'Enable chrome-devtools MCP for this run (default false).' },
        timeout_sec: { type: 'number', description: 'Timeout seconds (default 1800).' },
        include_trace: { type: 'boolean', description: 'Include condensed tool-call/text trace.' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
];

// ---------- MCP stdio JSON-RPC ----------

async function dispatchTool(name, args) {
  if (name === 'dsh_status') return { text: await toolStatus(args) };
  const loc = currentLocation();
  switch (name) {
    case 'dsh_memory':
      return { text: await toolMemory(loc, args) };
    case 'dsh_context':
      return { text: toolContext(loc, args) };
    case 'dsh_list_tools': {
      const res = await callHostWorker(
        loc,
        { op: 'list', filter: args.filter, include_schema: args.include_schema },
        { enableChromeMcp: args.enable_chrome_mcp, restart: args.restart },
      );
      return { text: JSON.stringify(res, null, 2) };
    }
    case 'dsh_call_tool': {
      if (args.http_path) {
        const res = await callHostWorker(
          loc,
          { op: 'http', path: args.http_path, method: args.http_method || 'GET', body: args.http_body },
          { enableChromeMcp: args.enable_chrome_mcp, timeoutMs: Number(args.timeout_ms || 120000) + 15000 },
        );
        return { text: `HTTP ${res.status}\n${res.body}` };
      }
      if (!args.tool) throw new Error('tool (or http_path) is required');
      const res = await callHostWorker(
        loc,
        {
          op: 'call',
          tool: args.tool,
          args: args.args || {},
          cwd: args.cwd || loc.defaultWorkspace,
          timeout_ms: args.timeout_ms,
        },
        { enableChromeMcp: args.enable_chrome_mcp, timeoutMs: Number(args.timeout_ms || 120000) + 20000 },
      );
      return { text: res.text };
    }
    case 'dsh_list_sessions':
      return { text: toolListSessions(loc, args) };
    case 'dsh_read_session':
      return { text: toolReadSession(loc, args) };
    case 'dsh_list_plugins':
      return { text: JSON.stringify(installedPlugins(loc, args.profile || 'web'), null, 2) };
    case 'dsh_run':
      return await toolRun(loc, args);
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

export function startMcpStdioServer() {
  // If system Node is < 22.13 (no node:sqlite / zstd) and DSH ships a newer portable Node,
  // transparently proxy stdio to DSH's bundled Node once.
  if (!process.env.DSH_BRIDGE_REEXEC && compareSemver(process.versions.node, '22.13.0') < 0) {
    const loc = currentLocation();
    if (loc.nodePath && loc.nodePath !== process.execPath) {
      const child = spawn(loc.nodePath, process.argv.slice(1), {
        env: { ...process.env, DSH_BRIDGE_REEXEC: '1' },
        stdio: 'inherit',
        windowsHide: true,
      });
      child.on('exit', (code) => process.exit(code ?? 0));
      return;
    }
  }

  const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);

  async function handle(msg) {
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    try {
      switch (method) {
        case 'initialize':
          return (
            isRequest &&
            send({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: params?.protocolVersion || '2025-06-18',
                capabilities: { tools: { listChanged: false } },
                serverInfo: SERVER_INFO,
              },
            })
          );
        case 'ping':
          return isRequest && send({ jsonrpc: '2.0', id, result: {} });
        case 'tools/list':
          return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        case 'tools/call': {
          const res = await dispatchTool(params?.name, params?.arguments || {});
          return send({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: String(res.text ?? '') }], isError: Boolean(res.isError) },
          });
        }
        default:
          if (isRequest) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
          return;
      }
    } catch (e) {
      if (method === 'tools/call') {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `error: ${e.message}` }], isError: true } });
      } else if (isRequest) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } });
      }
    }
  }

  const input = readline.createInterface({ input: process.stdin });
  input.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    void handle(msg);
  });
  input.on('close', () => {
    stopHostWorker();
    process.exit(0);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  startMcpStdioServer();
}
