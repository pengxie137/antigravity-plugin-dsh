// locate-dsh.mjs: zero-hardcoded-path cross-platform locator for both
// DSH Green-Portable installations (<base>/runtime/dsh + <base>/runtime/dsh-home)
// and standard global/npm @deepseek-ai/dsh installations (~/.dsh).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function parseSemverTuple(ver) {
  const m = String(ver || '')
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

export function compareSemver(a, b) {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  for (let i = 0; i < 3; i++) {
    if (ta[i] !== tb[i]) return ta[i] - tb[i];
  }
  return 0;
}

function portableBinAt(baseDir) {
  if (!baseDir) return null;
  const bin = path.join(baseDir, 'runtime', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  return fs.existsSync(bin) ? bin : null;
}

function findHighestPortableNode(runtimeDir) {
  const nodeRoot = path.join(runtimeDir, 'node');
  if (!fs.existsSync(nodeRoot)) return null;
  const exeName = process.platform === 'win32' ? 'node.exe' : path.join('bin', 'node');
  const candidates = [];
  try {
    for (const ent of fs.readdirSync(nodeRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const full = path.join(nodeRoot, ent.name, exeName);
      if (!fs.existsSync(full)) continue;
      const vm = ent.name.match(/v?(\d+\.\d+\.\d+)/);
      candidates.push({ path: full, ver: vm ? vm[1] : '0.0.0' });
    }
  } catch {
    return null;
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => compareSemver(b.ver, a.ver));
  return candidates[0];
}

function walkAncestorsForPortableBase(startDir) {
  let cur = path.resolve(startDir || process.cwd());
  for (let i = 0; i < 8; i++) {
    if (portableBinAt(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function probePortableCandidates() {
  const roots = [];
  const home = os.homedir();
  for (const sub of ['deepseek', 'DSH', 'dsh']) {
    roots.push(path.join(home, sub));
  }
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKL') {
      roots.push(`${letter}:\\deepseek`, `${letter}:\\DSH`);
    }
  } else {
    roots.push('/opt/deepseek', '/opt/dsh');
  }
  for (const dir of roots) {
    try {
      if (portableBinAt(dir)) return dir;
    } catch {
      /* ignore inaccessible drives */
    }
  }
  return null;
}

function probeGlobalDshBin() {
  if (process.env.DSH_BIN && fs.existsSync(process.env.DSH_BIN)) {
    return path.resolve(process.env.DSH_BIN);
  }
  // Try global npm root -> @deepseek-ai/dsh/lib/bin.js
  const cmds = process.platform === 'win32' ? ['npm.cmd', 'pnpm.cmd'] : ['npm', 'pnpm'];
  for (const cmd of cmds) {
    try {
      const root = execFileSync(cmd, ['root', '-g'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2500,
        windowsHide: true,
      }).trim();
      if (root) {
        const bin = path.join(root, '@deepseek-ai', 'dsh', 'lib', 'bin.js');
        if (fs.existsSync(bin)) return bin;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

function locateOmniPluginDir({ baseDir, dshHome }) {
  const candidates = [];
  if (process.env.DSH_OMNI_MEMORY_DIR) candidates.push(process.env.DSH_OMNI_MEMORY_DIR);
  if (baseDir) candidates.push(path.join(baseDir, 'plugins', 'dsh-omni-memory'));
  if (dshHome) {
    candidates.push(path.join(dshHome, 'plugins', 'dsh-omni-memory'));
    candidates.push(path.join(dshHome, 'profiles', 'web', 'node_modules', 'dsh-omni-memory'));
    candidates.push(path.join(dshHome, 'profiles', 'headless', 'node_modules', 'dsh-omni-memory'));
  }
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'lib', 'store.js'))) return path.resolve(c);
  }
  return null;
}

export function resolvePluginDataDir(argv = process.argv, env = process.env) {
  for (const arg of argv) {
    if (arg.startsWith('--plugin-data=')) {
      const val = arg.slice('--plugin-data='.length).trim();
      if (val && !val.includes('${')) return path.resolve(val);
    }
  }
  if (env.PLUGIN_DATA && !env.PLUGIN_DATA.includes('${')) return path.resolve(env.PLUGIN_DATA);
  return null;
}

export function saveUserDshConfig(pluginDataDir, updates) {
  if (!pluginDataDir) throw new Error('PLUGIN_DATA directory is not set; pass DSH_BASE_DIR / DSH_HOME via environment instead.');
  fs.mkdirSync(pluginDataDir, { recursive: true });
  const cfgPath = path.join(pluginDataDir, 'config.json');
  const existing = readJsonSafe(cfgPath) || {};
  const merged = { ...existing, ...updates, updatedAt: new Date().toISOString() };
  fs.writeFileSync(cfgPath, `${JSON.stringify(merged, null, 2)}\n`);
  return { configPath: cfgPath, config: merged };
}

export function locateDsh({ cwd = process.cwd(), pluginRoot, pluginDataDir, env = process.env } = {}) {
  const localCfg =
    (pluginDataDir && readJsonSafe(path.join(pluginDataDir, 'config.json'))) ||
    (pluginRoot && readJsonSafe(path.join(pluginRoot, 'dsh.local.json'))) ||
    {};
  const cachedCfg = (pluginDataDir && readJsonSafe(path.join(pluginDataDir, 'detected.json'))) || {};

  // 1. Resolve portable baseDir if present
  const explicitBase = env.DSH_BASE_DIR || localCfg.baseDir || null;
  let baseDir = null;
  if (explicitBase && fs.existsSync(explicitBase)) {
    baseDir = path.resolve(explicitBase);
  } else {
    baseDir =
      walkAncestorsForPortableBase(cwd) ||
      (cachedCfg.baseDir && portableBinAt(cachedCfg.baseDir) ? cachedCfg.baseDir : null) ||
      probePortableCandidates();
  }

  const runtimeDir = baseDir && fs.existsSync(path.join(baseDir, 'runtime')) ? path.join(baseDir, 'runtime') : null;
  const portableBin = baseDir ? portableBinAt(baseDir) : null;
  const binPath = env.DSH_BIN || localCfg.binPath || portableBin || probeGlobalDshBin();
  const dshScopeDir = binPath ? path.resolve(path.dirname(binPath), '..', '..') : null;

  // 2. Resolve DSH_HOME
  let dshHome = env.DSH_HOME || localCfg.dshHome || null;
  if (!dshHome) {
    if (runtimeDir && fs.existsSync(path.join(runtimeDir, 'dsh-home'))) {
      dshHome = path.join(runtimeDir, 'dsh-home');
    } else if (cachedCfg.dshHome && fs.existsSync(cachedCfg.dshHome)) {
      dshHome = cachedCfg.dshHome;
    } else {
      dshHome = path.join(os.homedir(), '.dsh');
    }
  }
  dshHome = path.resolve(dshHome);

  // 3. Resolve best Node executable (prefer DSH's bundled Node >= 24.9 when newer than current process)
  let nodePath = env.DSH_NODE || localCfg.nodePath || null;
  if (!nodePath && runtimeDir) {
    const bundled = findHighestPortableNode(runtimeDir);
    if (bundled && compareSemver(bundled.ver, process.versions.node) >= 0) {
      nodePath = bundled.path;
    } else if (bundled && compareSemver(process.versions.node, '24.9.0') < 0) {
      nodePath = bundled.path;
    }
  }
  if (!nodePath) nodePath = process.execPath;

  const launcherCfg = baseDir ? readJsonSafe(path.join(baseDir, 'config.json')) || {} : {};
  const defaultWorkspace =
    (launcherCfg.default_workspace && fs.existsSync(launcherCfg.default_workspace) && launcherCfg.default_workspace) ||
    (baseDir && fs.existsSync(path.join(baseDir, 'workspace')) && path.join(baseDir, 'workspace')) ||
    cwd;

  const omniPluginDir = locateOmniPluginDir({ baseDir, dshHome });

  // Persist auto-detected portable root in PLUGIN_DATA so sessions outside <base>/workspace still find it
  if (pluginDataDir && (baseDir || binPath)) {
    try {
      fs.mkdirSync(pluginDataDir, { recursive: true });
      const cacheFile = path.join(pluginDataDir, 'detected.json');
      const next = JSON.stringify({ baseDir, dshHome, binPath }, null, 2);
      const prev = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf8') : '';
      if (prev !== next) fs.writeFileSync(cacheFile, next);
    } catch {
      /* ignore read-only pluginDataDir */
    }
  }

  return {
    mode: runtimeDir ? 'green-portable' : 'standard',
    baseDir,
    runtimeDir,
    dshHome,
    profilesDir: path.join(dshHome, 'profiles'),
    binPath,
    dshScopeDir,
    nodePath,
    launcherCfg,
    defaultWorkspace,
    omniPluginDir,
    omniDbPath: path.join(dshHome, 'memory', 'omni', 'omni.db'),
    omniArchiveDir: path.join(dshHome, 'memory', 'omni', 'archive'),
  };
}
