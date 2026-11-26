# antigravity-plugin-dsh

[中文](./README.md) | English

A zero-dependency **Google Antigravity** plugin that bridges Antigravity to a local **DeepSeek Harness (DSH)** installation — supporting both **DSH Green-Portable** layouts (`<DSH_BASE_DIR>/runtime/dsh` + `runtime/dsh-home`) and **standard global installations** (`~/.dsh`).

Once enabled, Antigravity can read and write DSH Omni Memory and knowledge documents in milliseconds, load DSH rules and `SKILL.md` playbooks, execute any installed DSH Cordis plugin tool or DSH-mounted MCP tool directly, search `.jsonl.zstd` session transcripts, and delegate multi-step tasks to the DSH headless agent.

---

## Capabilities

| Area | MCP Tool(s) | What It Does |
| --- | --- | --- |
| **Discovery & Status** | `dsh_status` | Auto-locates portable or global DSH installs, checks Web UI reachability & auth URL, reports workspaces and Omni Memory counts, and persists custom install paths via `set_base_dir` / `set_dsh_home` |
| **Omni Memory & Docs** | `dsh_memory` | Direct `node:sqlite` access to `dsh-omni-memory` (`omni.db` + context archives): `snapshot`, hybrid BM25 + vector `search`, `recall`, `write`, `update`, `forget`, `doc_read`, `doc_write`, `doc_delete`, `archive_read`, `persona`, and `skills` |
| **Rules & Skills** | `dsh_context` | Reads `$DSH_HOME/prompt-inject.md`, `rules/user-rules.md`, registered workspaces, and all `SKILL.md` files across `$DSH_HOME/skills*`, `<cwd>/.dsh/skills`, and plugin skill folders |
| **Direct Plugin & MCP Calls** | `dsh_list_tools`, `dsh_call_tool` | Lazily boots a persistent `agy-host` Cordis worker mirroring `profiles/web` (with GUI-saved credentials restored and an ephemeral `127.0.0.1:0` `webServer` so there is zero port conflict with a running DSH Web instance) to list and invoke any DSH tool or `/__dsh/*` route |
| **Session History** | `dsh_list_sessions`, `dsh_read_session` | Lists, keyword-searches, and reads zstd-compressed `session.v4.jsonl.zstd` transcripts |
| **Plugin Inventory** | `dsh_list_plugins` | Lists installed DSH plugins, default model route, and configured MCP servers |
| **Agent Delegation** | `dsh_run` | Mirrors `profiles/web` into `profiles/agy` and runs `dsh --profile agy --json`, supporting per-call `provider`/`model` overrides and multi-turn `session_id` resumption |

---

## Installation

```bash
git clone https://github.com/pengxie137/antigravity-plugin-dsh.git
cd antigravity-plugin-dsh
node scripts/install.mjs
```

This installs the plugin bundle into `~/.gemini/config/plugins/dsh` (`%USERPROFILE%\.gemini\config\plugins\dsh` on Windows). To remove it:

```bash
node scripts/install.mjs --uninstall
```

---

## Testing & Privacy Audit

```bash
npm test
npm run audit:privacy
```

---

## License

[MIT](./LICENSE)
