# DSH (DeepSeek Harness) Integration

When a local DeepSeek Harness (DSH) installation is available, use the `dsh_dsh-bridge` MCP server to share data, tools, and tasks seamlessly:

- **Memory & Knowledge (`dsh_memory`)**: Call `snapshot`, `search`, `recall`, `doc_read`, or `write` for millisecond access to DSH Omni Memory (`omni.db` layered memories, knowledge documents, context archives, and persona) without starting an LLM.
- **Rules, Workspaces & Skills (`dsh_context`)**: Call `overview`, `rules`, or `skill` to inspect DSH rules (`prompt-inject.md`, `user-rules.md`), registered workspaces, and DSH `SKILL.md` playbooks.
- **Session History (`dsh_list_sessions`, `dsh_read_session`)**: Search or read persisted `.jsonl.zstd` DSH session logs before resuming or continuing prior work.
- **Direct DSH Plugin & MCP Tool Execution (`dsh_list_tools`, `dsh_call_tool`)**: Discover and execute any Cordis plugin tool or DSH-mounted MCP tool directly inside the persistent `agy-host` worker.
- **Autonomous Agent Delegation (`dsh_run`)**: Read the `dsh-delegate` skill and call `dsh_run` when delegating a full multi-step task or resuming a DSH session.
