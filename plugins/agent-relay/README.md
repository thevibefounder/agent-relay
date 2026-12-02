# Agent Relay plugin

Agent Relay connects locally installed coding CLIs over stdio. For the project-bound Claude and Codex workflow, see the [repository quickstart](../../README.md#install-from-this-checkout).

The marketplace plugin also supports existing Codex configurations that use the legacy `delegate_to_*` tools. A direct registration with `--host` and `--project` exposes `ask_agent`, `get_result`, and `cancel` instead. Claude requires a first-party login; Codex requires a ChatGPT login and an explicitly configured model. Existing unbound policies must be updated before those workers can be dispatched.

Project-bound registrations can add a read-only Gemini reviewer with an explicit model in the project policy. See [Gemini reviews with Antigravity](../../README.md#gemini-reviews-with-antigravity).
