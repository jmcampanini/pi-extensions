# pi-extensions

Same Pi. Fresh slice.

Rebuilding my Pi experience, one deliberate extension at a time.


## Extensions

- **[codex-web-search](extensions/codex-web-search/README.md)** adds a `web_search` tool that fetches cited source data from the web with `codex exec`.
- **[model-allowlist](extensions/model-allowlist/README.md)** uses Pi's `enabledModels` list to limit the models exposed in Pi and T3.
- **[sandbox](extensions/sandbox/README.md)** runs the model's `bash` commands and its `read`, `write`, and `edit` tools in an operating system sandbox and reviews requests for more access through a pipeline of rules, a reviewing model, and a prompt to you.
- **[subagent](extensions/subagent/README.md)** delegates tasks to separate Pi sessions with background execution and optional worktree isolation, and turns itself off under T3 Code.
- **[t3-full-access](extensions/t3-full-access/README.md)** skips T3 Code's approval prompts for Pi tools.
