# Agent Relay

Ask another coding agent for help without leaving your current one. Agent Relay is a local Codex plugin that delegates to installed coding-agent CLIs and returns structured completion receipts.

Claude and Codex can ask each other to review or edit one connected project. The agent you started with owns the task and receives the result.

## Quick start for the published v0.3.0 workshop

On a Mac, open Terminal and paste this **one command**:

```sh
curl -fsSL https://github.com/thevibefounder/agent-relay/releases/download/v0.3.0/install.sh | bash
```

The Mac installer adds Node.js 24 LTS, Claude Code and Codex if they are missing,
then opens their official sign-in flows when needed. No Homebrew or administrator
password is required. Existing working tools and provider settings are reused.
Sign in with your own accounts; Relay does not supply model access or credits.

The installer downloads and checksum-verifies v0.3.0, creates
`~/AgentRelay-Workshop`, and connects both CLIs to that practice project in
read-only mode. It prints the folder, immediate launch command and first prompt. Existing CLI
sessions need a restart; new Terminal windows pick up the installed tools. Each CLI
keeps its existing login, model and provider settings. Bedrock and Grok are
optional. No model calls or npm installs happen during setup. Sign-in stays with the official CLIs.

For an existing project, use:

```sh
curl -fsSL https://github.com/thevibefounder/agent-relay/releases/download/v0.3.0/install.sh | bash -s -- --project "/absolute/path/to/project" --name agent-relay-project
```

Add `--allow-edits` only if you want to explicitly request coding tasks in that
project. For a Codex provider launcher, add `--codex /absolute/path/to/launcher`.
Existing connections and differing policies are preserved; use a different
`--name` when connecting a different project. Rerunning the same install reuses
matching files and connections.

[Download the ZIP](https://github.com/thevibefounder/agent-relay/releases/tag/v0.3.0)
or read [setup details](docs/WORKSHOP.md). The one-command installer handles both
registrations, including the Claude command correction; no separate corrected
guide is needed.

## Install from this checkout

The installer above downloads the pinned workshop release. This checkout contains the v0.7.0 source edition. Use the bundled commands below for the features in this checkout. Keep the checkout at a stable path and use a distinct registration name and policy when testing alongside the workshop.

From this checkout, run the project setup wizard with Node.js 20 or newer.

```sh
node plugins/agent-relay/router/dist/relay.mjs init
```

Choose an exact project folder, its coordinator, a reviewer and an optional delegated writer. The wizard lists installed worker CLIs. For a Codex chat that owns the code and sends reviews to your signed-in Claude account, the noninteractive equivalent is

```sh
node plugins/agent-relay/router/dist/relay.mjs init --project sample \
  --root /absolute/path/to/project --coordinator codex --reviewer claude --writer none
```

Setup saves a private per-project policy and prints the stdio registration for the chosen host. Use its command, arguments and environment together. For example, from this checkout, a Codex registration for the command above is

```sh
codex mcp add agent-relay-sample --env "AGENT_RELAY_CONFIG=$HOME/.agent-relay/projects/sample/config.json" \
  -- node "$PWD/plugins/agent-relay/router/dist/server.mjs" --host codex --project sample
```

Open a new host session after registration. Each job submitted to a wizard project includes the caller’s canonical checkout path in `expected_project_root`. Relay verifies it against the saved project before launching a worker. Re-running setup displays the saved policy. Claude uses its first-party login, checked at setup and again before each launch. Codex requires a signed-in ChatGPT account and an explicitly selected GPT model via `--codex-model`. Other provider routes need separate qualification. A Gemini MCP host can also serve as coordinator using the emitted stdio registration.

An existing `AGENT_RELAY_PROJECT` or `--project=ID` registration remains project-pinned. With a host registration it exposes the project-bound job tools, not the older `delegate_to_*` tools; reconnect and update callers to `ask_agent` and `get_result`. Conflicting, malformed or duplicate pins fail closed. A target-style registration with a project pin is rejected; migrate it to `--host HOST --project ID` rather than dropping the pin.

## Share a read-only project across Codex sessions on macOS

This optional mode runs one Node broker per exact registration. Each Codex connection still speaks stdio to its own small native adapter. The adapters use a private Unix domain socket under an owner-only directory. There is no TCP service. Keep the ordinary registration for editing, other hosts, and platforms without the required macOS APIs.

### Prepare a registration

Use a stable private installation with Node 22, the Apple command line tools and Python 3.9 or newer. The v2 policy must have one project coordinated by Codex, only read-only Claude or Grok agents, and explicit absolute trusted executable paths in `cli_paths`. Claude requires its direct login binding. Use a canonical, operator-owned policy file with mode 0600 in a directory with mode 0700. Keep executables outside project write access. Use a fresh install directory for a new build. Do not overwrite a running installation.

From the installation root in zsh, set the actual absolute paths. The parent is the Codex executable directly spawning MCP commands. For the desktop this can differ from the application launcher. The Node executable and parent must match the ones used to compute the pin.

```zsh
router="$PWD/plugins/agent-relay/router"
policy=/absolute/path/to/policy/config.json
parent=/absolute/path/to/codex
node_bin=/absolute/path/to/node
/usr/bin/cc -O2 -Wall -Werror "$router/shared/bridge.c" -o "$router/shared/bridge"
chmod 700 "$router/shared/bridge"
options=(-I -B "$router/shared/launch.py" --node "$node_bin" --parent "$parent" --host codex --project sample)
# Append --with-grok to options before computing the pin for a Grok policy.
pin=$(AGENT_RELAY_CONFIG="$policy" /usr/bin/python3 "${options[@]}" --print-pin)
```

After checking the generated SHA-256, back up the exact registration privately. Switch only an idle registration. Set its command to `/usr/bin/python3` and its argument array to the individual entries of `options` followed by `--pin` and the digest. Preserve the policy environment variable. Keep HOME and any STEPLEDGER_HOME consistent. Use an explicit startup timeout of at least 20 seconds. Verify project discovery and recovery by original job ID and exact root before sending work. A failed check prevents dispatch. Recheck the trusted inputs after an upgrade and rotate the pin deliberately. Never derive it on every connection. A pin binds local paths and bytes, including the provider executables. It cannot establish the account holder or pin a provider's dependencies.

### Operation and rollback

The broker admits at most 32 independent connections, including channels still draining. Each has its own request IDs, job table and cancellation rights. Closing a client stops that client's access. Admitted work can finish even after the last disconnect. Keep the job ID. A different connection can read only the existing durable receipt under the usual recovery rules. While an outcome is unknown, never resubmit automatically. Connection-only receipts and private app answers remain unavailable after disconnect. For a stored review with `app_fact`, recovery returns status only, even when `ephemeral` was set to `false`. Relay also withholds answers in older receipts marked as fact-bearing. It does not erase previously stored files or provider history. Once all channels and their jobs finish, the broker checks for retirement after 15 idle seconds. A launcher connecting at that boundary holds a shared admission lock. Retirement needs the exclusive lock, so it waits for the next idle check. No request is replayed.

The launcher checks ancestry and rejects nested delegation. The bridge and broker check peer identity, and the broker verifies the live bridge and parent paths. This requires macOS peer PID support, process inspection and Node's numeric socket descriptor. The trust boundary is the local operator account. Protect it and the installation against modification. A broker crash can affect every session attached to that registration. Recovery still depends on the durable store.

For rollback, stop sending new jobs, confirm all accepted work has settled, and restore the saved stdio command and arguments for that registration. Allow existing clients to drain. Avoid a global host reload during other work. Keep the old release, policy, receipts and ledger intact. No automatic fallback or retry occurs.

## Local app permissions

A connection grants one project access to one named field in a **local JSON export**. For example, an app might export `{"export-format":"csv"}` to a private file outside the checkout and policy directory. The operator names the allowed values and separately authorizes any worker that may receive one. A fresh project starts with zero connections.

```sh
relay() { node /absolute/path/to/plugins/agent-relay/router/dist/relay.mjs "$@"; }
relay connections connect decisions --project sample --file /private/path/decisions.json --fact export-format --values csv,json
relay connections check decisions --project sample
relay connections share decisions --project sample --to claude
relay connections list --project sample
relay connections unshare decisions --project sample --to claude
relay connections revoke decisions --project sample
relay connections history --all
```

Use `list --all` or `history --all` to inspect standard per-project policies. Select a custom policy using `--project ID --config PATH`. A successful `check` records the time the local export was verified. A grant or verification is separate from the app’s own login. The operator can inspect a value locally with `read APP --project ID`.

The coordinator can attach `"app_fact":{"app":"decisions","fact":"export-format"}` to a new review. Relay checks the project, worker and current grant before composing the prompt. Only the approved value and its labels are attached. Fact-bearing jobs require fresh conversations. Revocation blocks new handoffs. Previously delivered information remains subject to the provider’s retention policy. Audit history records permission changes and authorized accesses without copying the returned value or file contents. An authorized handoff records that Relay released a value for dispatch, even if the provider subsequently fails.

Local stdio, permission checks, setup, status polling and audit storage use zero model tokens. A remote worker uses its own provider account for its prompts, any files its tools read, and responses. A host model can also spend tokens deciding which tool to call. The registry governs Relay’s explicit handoffs. Other apps and local processes run under their own OS and CLI permissions. Keep private source documents outside folders readable by a worker when local-only handling is required.

## Two-way Claude and Codex setup

Install Node.js 20+ and sign in to the Claude Code and Codex CLIs. Connect one
repository with the setup script from this checkout. Use a fresh local policy
file if you already have an Agent Relay setup.

```sh
node plugins/agent-relay/scripts/configure.mjs \
  --workspace /absolute/path/to/project --allow-edits \
  --claude-login --codex-model gpt-6.2-astra
```

Choose the approved GPT slug for the signed-in ChatGPT account. Existing v2 policies remain readable but Claude and Codex dispatch fails closed until their identities explicitly bind `claude.ai` or `chatgpt` plus the Codex model. Child providers receive a limited platform and locale environment, not arbitrary inherited variables. This does not prove a provider cannot read credentials available through its operating-system permissions.

### Update an existing v2 policy

Pause that policy's Relay hosts and workers first. Set the actual policy path locally and make a private, non-overwriting backup:

```sh
relay_policy=/absolute/path/to/config.json
relay_backup_dir=$(mktemp -d "${TMPDIR:-/tmp}/relay-policy-backup.XXXXXXXX")
chmod 700 "$relay_backup_dir"
cp -p "$relay_policy" "$relay_backup_dir/config.json"
test -r "$relay_backup_dir/config.json"
```

Keep that backup in private persistent storage before relying on it beyond the current session; temporary directories may be cleared. In a local editor, locate the exact project ID and agent ID. For a Claude identity, add `"auth_method": "claude.ai"`. For a Codex identity, add `"auth_method": "chatgpt"` and its approved GPT model, for example `"model": "gpt-6.2-astra"`. When updating one identity, preserve every other policy setting and identity, including other agents in the same project and identically named agents in other projects. Do not use `--force` as an in-place migration: it replaces the supplied policy.

Run `diff -u "$relay_backup_dir/config.json" "$relay_policy"` locally and verify the only changes are those fields on the intended identities. Check the selected CLIs' login status locally without sharing credentials, then reconnect the project registration and check the project, identity and model in `list_available_agents`. Run a bounded read-only check with the intended provider and verify the resulting account and model before enabling edits. If validation or the check fails, keep the hosts paused and restore with `cp -p "$relay_backup_dir/config.json" "$relay_policy"`.

New session bindings record the configured login route and model where known; legacy bindings that do not contain them cannot be continued. Inspect the original receipt and start a fresh session when appropriate. These fields do not identify the signed-in person. Claude model selection is not pinned by the policy. Do not replay an uncertain job during migration.

Omit `--allow-edits` for a review-only project. Add the bundled server to each
CLI using its absolute path. The last argument selects the configured project.

```sh
claude mcp add --scope local agent-relay -- node /absolute/path/to/server.mjs --host claude --project workspace
codex mcp add agent-relay -- node /absolute/path/to/server.mjs --host codex --project workspace
```

Run the Claude registration from the connected project. If using a separate
policy, pass `AGENT_RELAY_CONFIG=/absolute/path/to/policy.json` as an MCP server
environment variable. Restart the CLI after registration. Then ask either
agent: **“Ask the other agent to review this diff”** or **“Ask the other agent
to fix this test and report what changed.”**

Relay checks the direct account route before starting Claude or Codex. The
policy records the Codex model explicitly; the Codex worker ignores user config
and rules. Use `--codex /absolute/path/to/codex` only to select the intended CLI.
Relay policy contains paths, permissions and the selected model, not credentials.

## How a handoff works

- `ask_agent` takes an agent, a task and `review` or `edit` mode. Relay supplies
  the configured project folder and the same short scope instruction each time.
- The call returns a job ID immediately. `get_result` can wait up to 30 seconds
  per call, while the job can run for up to 30 minutes. Receipts include elapsed time and the last observed worker activity. A quiet CLI can still be working. In ordinary stdio mode, keep the initiating CLI
  connected until the job finishes. Ephemeral reviews and projects with StepLedger enabled save receipts locally. Other receipts live in the connection.
- Use `continue_from` only with a completed job reporting `can_continue: true` to resume the same agent in the
  same mode. The initiating agent reads results and decides who goes next.
- Relay permits one delegated writer per checkout. Edit results include Git
  status and diff stats before and after the job, plus the agent's answer.
  Cancellation and failure can leave edits in place. Inspect the checkout
  before starting another job. For interrupted writers, follow the recovery procedure below before releasing a claim.

Review mode uses each CLI's read-only tools. Edit mode uses Codex workspace
write or Claude's accept-edits mode with its sandbox. Shell commands that
require approval can be denied in headless sessions. The project is a working
directory and write scope, and read access still depends on the CLI.
Run provider code only in projects you trust. The CLI's provider handles
model requests and billing.

Existing registrations without `--project` still expose the legacy
`delegate_to_*` tools with their original time limits. Claude and Codex
delegation now requires the direct-account bindings described above. Existing
v0.3.0 policies must be updated before those workers can run; Claude
configurations using Bedrock or another provider are not supported by this
direct-account route. Version 1 policies still require `--migrate-v1`.

## Quiet reviews and restart recovery

Fresh project reviews sent through `ask_agent` use Claude Code’s `--no-session-persistence` or Codex’s `--ephemeral` by default. You can keep working in your main chat. Relay asks the CLI to skip saving a conversation, so there is no new review transcript for another app to import. This does not remove old chats or control provider-side retention. A CLI that rejects the option fails the job. Relay never retries it with session saving enabled.

For example, from a Codex host call `ask_agent` with

```json
{
  "agent": "claude",
  "mode": "review",
  "task": "Review the login form for accessibility issues.",
  "expected_project_root": "/absolute/path/to/project"
}
```

Save the returned job ID and keep Relay connected until completion. After a restart, use the same host and project registration and call `get_result` with that `job_id` and the exact `expected_project_root`. Relay checks the current binding and reads the original verdict from private local storage, even without StepLedger. It does not run the review again. An ephemeral review has no resumable session and returns `can_continue: false`.

- To keep a conversation for follow-ups, set `"ephemeral": false` when you start the review. A saved transcript can appear in other apps that import sessions. Edits, continuations and legacy `delegate_to_*` tools retain their existing behavior.
- An ephemeral Claude review with `app_fact` can quote the approved value. Read its answer on the original connection while the grant is still active. Unsharing or revoking blocks access, even after a new grant. After restart only the job status is available, including with StepLedger.
- File tracking and the optional `inputs` parameter apply only to Codex. Keep Relay’s private receipts outside version control and cloud sync. Ordinary verdicts may quote files the worker read.

## Automatic review input tracking

Use a project registration with a Codex worker, a CLI supporting `--ephemeral`, and your existing ChatGPT sign-in. For example, call `ask_agent` with

```json
{
  "agent": "codex",
  "mode": "review",
  "expected_project_root": "/absolute/path/to/project",
  "task": "Check the contrast of the Save button."
}
```

Poll `get_result` with the returned `job_id` and the same `expected_project_root`. You can repeat this after restarting Relay with the same policy and host, even without StepLedger. The original answer stays fixed. The `freshness` field compares the tracked files with their current contents, without launching another worker. For example, an edit to the stylesheet might yield

```json
{
  "status": "changed",
  "coverage": "partial",
  "entries": [
    {"path":"styles.css","label":"file review","source":"observed","now":"changed","next_check":"Re-review 'file review' (styles.css)"}
  ]
}
```

**Coverage is always partial.** Relay asks Codex to read small, non-sensitive text files it already needs with one `/bin/cat "/absolute/path"` command per file. Relay recognizes successful completed command events in the exact `/bin/zsh -lc` or `/bin/bash -lc` wrapper, with a single double-quoted or unquoted absolute operand. It compares the returned text with the file at review completion. A match shows matching bytes at those points. It cannot prove comprehension or detect every intervening change. Searches, scripts, relative paths, compound commands, other shells and paths containing spaces or characters outside ASCII letters, digits, dot, slash, underscore and hyphen are outside automatic coverage. Relay skips hidden files, unsafe paths, leading-dash components and common credential names. Filename filters cannot identify every secret.

For additional dependencies, include an optional `inputs` array like `[{"path":"ui/styles.css","label":"button contrast"}]`. Declared files are sampled before dispatch and at completion. An entry's source is `observed`, `declared` or `both`. Use canonical project-relative paths up to 256 UTF-8 bytes and nonempty labels up to 80 characters. Avoid sensitive names and labels. App-fact reviews, calls without the expected root and resumable jobs do not track inputs. Only fresh, ephemeral project Codex reviews with the exact root and no app fact accept declarations.

| Status | Meaning |
| --- | --- |
| `uncertain` | Samples disagreed during the review, output was incomplete or evidence could not be verified. Recheck even after restoring a file. |
| `unavailable` | A tracked file cannot be sampled now. |
| `changed` | A tracked file differs from the review sample. |
| `unchanged` | Only the listed sample comparisons matched. Other dependencies may have changed. |
| `untracked` | No usable inputs were recorded. |

The first applicable status in the table wins. The POSIX reader requires `/usr/bin/python3` with descriptor-relative file operations. It rejects symlinks, hardlinks and special files. It processes up to 16 files, 1 MiB each and 4 MiB per batch, with declarations taking priority. A batch can block Relay for up to five seconds. Inaccessible automatic inputs are omitted at completion. Unsupported hosts can still review with untracked coverage. Invalid or unavailable declarations stop dispatch.

**Local storage and privacy.** Ephemeral describes the worker session. Relay keeps private start and result records in a `jobs-<scope hash>` directory beside its policy. They include the answer, project identity, tracked paths, labels, per-job key and keyed fingerprints. Keep this directory outside version control and cloud sync. Tracking stores no raw command output and sends no file list or fingerprints to StepLedger. A provider can still receive anything its worker reads. Its answer may quote source. Keep secrets outside worker-accessible folders. Access is checked against the current binding on every ephemeral result read. A missing terminal receipt means the outcome is unknown. Retrieving a job never resubmits it.

## Local StepLedger checkpoints

To opt in, initialize StepLedger for the exact project with `stepledger --project /absolute/project --json init`. Add `"stepledger_cli": "/absolute/trusted/install/bin/stepledger"` to that project in the private v2 Relay policy. Use an installation outside every connected checkout. An existing database from StepLedger schema v1 requires the operator to run its explicit migration before enabling the hook. Configure the same absolute `STEPLEDGER_HOME` for both processes if using a custom store.

Project-bound `ask_agent` jobs use the Relay job ID as the ledger run ID. Relay confirms the run and its started event before launching the worker. It records one terminal event when the worker returns, using the worker, mode and status. Task text, app facts, model replies, stderr and credentials are excluded. Use `stepledger --project /absolute/project --json resume --run JOB_ID` after reopening a project. A started event alone leaves the worker outcome unknown. If the CLI saves that event but Relay cannot confirm its reply after retrying, Relay leaves the run open and stops before dispatch.

The receipt's `checkpoint` field reports whether the write was confirmed. Relay makes one same-ID retry on exit 75 or a lost or malformed success response. Other nonzero exits surface immediately. If a terminal write remains unconfirmed, Relay reports the job as `unknown` and does not permit continuation. The receipt may contain the worker's bounded output and the ledger command and identical JSON input; an unexpected checkpoint exception can leave those recovery details unavailable. Inspect the original worker and ledger before reconciling any effects, and only replay the same write when its exact input and safety are established. Starting a new Relay job would dispatch work again.

For jobs started with recovery enabled, a new client on the same host role and project registration can call `get_result` with the original `job_id` and exact `expected_project_root`. Any number of clients can read that receipt. Relay stores the bounded worker reply, diagnostics and any resumable session ID in operator-private files beside the policy under `jobs-<scope hash>/`. The StepLedger database contains only lifecycle metadata. A worker may quote task text in its reply.

For an edit job, Relay persists its terminal receipt before releasing the checkout claim and records the release separately. An unconfirmed receipt save leaves the claim held; a recovered edit result is reported as unknown until its release record is confirmed. An interrupted host can leave a claim behind. Reconcile the original job and worker under a verified maintenance freeze before an operator removes an abandoned claim; do not infer safety from a PID alone.

If Relay has a start record and cannot confirm the outcome, the new client sees `unknown`. The original worker might still be running. Check its records before taking further action. Reading a receipt never restarts work. After a completed, session-bound job with `can_continue: true`, one explicit `continue_from` request may claim the next turn. Competing clients can inspect the winning job by its ID. Claims survive restarts and have no automatic expiry. Each later follow-up uses the most recent completed job ID. Starting without `continue_from` creates a separate job. Receipts from before recovery was enabled are available only through their original connection.

### Track the Claude worker in StepLedger

For a read-only macOS project with a direct Claude agent and a private StepLedger CLI supporting `bind-worker` (tested with 0.3.0), add `--bind-claude-worker` to the launcher options **before** computing the pin. Keep it in the installed argument list. For a standalone server, append it to the existing `--host codex --project ID` registration. The option applies to Claude reviews and their follow-ups. It leaves edit jobs and other providers unchanged.

Relay saves the started event and checks the login first. A separate worker process then registers its own identity against that exact event before receiving the prompt and replacing itself with Claude. The worker keeps its PID. An ambiguous registration can be retried once by the same process. Refusal prevents dispatch. The binding handshake has a 70-second startup limit. Other providers retain the 30-second startup limit where applicable.

Run `stepledger --project /absolute/project handoff --run JOB_ID` to check the worker. A live observation includes startup. If the worker disappears, inspect the original receipt before considering further work. Neither observation establishes completion. Retrieving a result never starts a replacement worker.

Keep the runtime and CLI dependencies in trusted, private, versioned directories. Shared mode checks executable paths and digests on each bind attempt and again before executing Claude. These checks cannot prevent a same-user replacement between checking and opening a file or verify every imported dependency. Changing runtime files or the flag requires a new pin. Roll back an idle registration by restoring its previous command with the binding flag and keeping its policy and ledger intact.

### Recover an occupied continuation claim

1. Save the winning child job ID from the “Continuation already claimed” message. In a fresh client on the same Relay registration, call `get_result` with that ID and the exact project root. Use `stepledger --project /absolute/project --json history --run CHILD_ID` to inspect the checkpoint history. Both reads are safe to repeat.
2. If the child completed and its receipt has `can_continue: true`, use **the child’s ID** for the next authorized turn. If the original client is still connected, it can also report live progress.
3. If the outcome is unknown, inspect the original worker’s session and any project changes or other effects. A missing process or a lone started checkpoint leaves the outcome uncertain. Keep the claim and writer lock intact while the worker or its effects are unaccounted for. A failed or cancelled worker may also have made changes.
4. If evidence establishes that dispatch never began, or the operator has reconciled the earlier work and identified a safe remaining task, issue that task as a new job with a fresh ID. Record the previous child ID and the evidence in the local handoff. While uncertainty remains, leave the step open and continue independent work. Relay has no automatic claim release or replay.

## Gemini reviews with Antigravity

Install Google's Antigravity CLI (`agy`), sign in, and run `agy models` to see
the models available to your account. Choose a `gemini-...` slug from that
output. See Google's [installation guide](https://antigravity.google/docs/cli/install/)
and [headless CLI reference](https://antigravity.google/docs/cli/headless/).

For a new project policy, add these options to the workspace setup command.
Use `--antigravity /absolute/path/to/agy` if the executable is outside
`PATH` and the standard per-user installation directory.

```sh
node plugins/agent-relay/scripts/configure.mjs --workspace /absolute/path/to/project \
  --claude-login --codex-model gpt-6.2-astra \
  --with-antigravity --antigravity-model "$GEMINI_MODEL_SLUG"
```

For an existing v2 policy, preserve its projects, CLI paths and permissions.
Add the following identity only to the project's `agents` array, replacing
the example model with a slug from your account. Reconnect the project-bound
server and check the model and write permission under `list_available_agents`.

```json
{"id":"antigravity","target":"antigravity","role":"reviewer","can_write":false,"model":"gemini-3.1-pro-high"}
```

Ask the initiating agent to **have Gemini review this diff**. It calls
`ask_agent` with `agent: "antigravity"`, a review question in `task`, and the
selected patch or excerpts in `review_context` (up to 100,000 characters).
Relay sends that material to your Google provider through local stdio. It starts
the CLI in a private temporary workspace with a dedicated reviewer and strict
tool permissions. Relay supplies the submitted text without attaching the checkout. Antigravity
handles account authentication and conversation storage. Use `get_result` for the response and `continue_from`
for follow-up questions. Antigravity supports review mode only.

## Optional workflows

The optional [`connect-app` workflow](integrations/grok/connect-app/SKILL.md) connects app projects to a Grok manager using Relay identities. Keep it in this repository so Grok can read it; it is not installed by the default Codex plugin and does not create a bot or grant computer access.

To add Grok to the project tools, include `--with-grok` when creating the policy and starting the server. Grok can also use those tools with `--host grok`. Additional provider CLIs and identities are optional. A manager's bot creation, registry, approval workflow and terminal UI sit above Relay; they are not part of its core setup. The separate legacy visible bridge has its own asynchronous task IDs and tmux contract. Do not pass those IDs to Relay or silently fall back between the two transports.

## Develop and verify

```bash
cd plugins/agent-relay/router
npm ci
npm test
cd ../../..
node plugins/agent-relay/scripts/validate-package.mjs
```

`npm test` includes a build and hermetic source/bundle tests; it makes no paid model calls. The distributable `router/dist/server.mjs` and `router/dist/relay.mjs` are committed and need no consumer npm dependencies.

Opt-in legacy delegation test (saves a Claude session and may use paid provider capacity):

```bash
cd plugins/agent-relay/router
npm run live-test -- --claude /absolute/path/to/claude --output /private/path/proof.json
```

It uses a disposable Git project and temporary policy to verify a real read, session continuation, wrong-project rejection and write refusal through `--host codex`. It does not require Grok, tmux or a bot and does not replace user policy. The disposable project/policy are removed; Claude retains its session history in its normal local storage.

## License

Agent Relay is licensed under the [MIT License](LICENSE). Bundled dependencies retain the licenses listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
