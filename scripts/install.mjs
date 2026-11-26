#!/usr/bin/env node
// install.mjs: Cross-platform installer/updater for the `dsh` Antigravity plugin.
// Copies the plugin bundle files into ~/.gemini/config/plugins/dsh (or --target <dir>).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
let targetDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dsh');
let uninstall = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target' && args[i + 1]) {
    targetDir = path.resolve(args[++i]);
  } else if (args[i].startsWith('--target=')) {
    targetDir = path.resolve(args[i].slice('--target='.length));
  } else if (args[i] === '--uninstall') {
    uninstall = true;
  }
}

if (uninstall) {
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
    console.log(`Removed plugin directory: ${targetDir}`);
  } else {
    console.log(`Plugin directory not present: ${targetDir}`);
  }
  process.exit(0);
}

const ITEMS = ['plugin.json', 'mcp_config.json', 'README.md', 'LICENSE', 'assets', 'rules', 'server', 'skills'];

fs.mkdirSync(targetDir, { recursive: true });
for (const item of ITEMS) {
  const src = path.join(repoRoot, item);
  if (!fs.existsSync(src)) continue;
  const dst = path.join(targetDir, item);
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}

console.log(`Installed DSH Antigravity plugin -> ${targetDir}`);
