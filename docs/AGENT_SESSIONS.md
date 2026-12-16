# Agent sessions

## 2026-11-19 — Codex — Public 0.3.0 release

- Prepared a clean source snapshot of AgentRelay 0.3.0 for public distribution.
- Included project-bound jobs, bundled local stdio router, setup instructions and third-party notices.
- Private repository history, local policies, authentication, provider receipts and internal review notes are excluded.
- Verified the full source/bundle test suite outside the sandbox, including process ancestry, jobs, permissions, continuation and writer locks. Package validation and a clean bundle rebuild passed; locked dependency audit reported zero vulnerabilities. Public-download verification is performed after publishing the tagged artifact.

## 2026-11-19 — Codex — Install guide correction

- The anonymous fresh-install test exposed Claude CLI option parsing: its variadic `-e` flag consumed the following server name. Moved the name before `-e` in both install examples.
- Preserved the original v0.3.0 tag and source ZIP. Supplied a separately named corrected guide on the release page; router behavior is unchanged.
- Final public-download verification passed on macOS / Node v24.22.1. Anonymous ZIP and guide download, checksum, fresh setup, isolated Claude and Codex registrations, bundled MCP discovery, and a real read-only Claude-on-Bedrock review all succeeded. The reviewer read the fresh fixture, identified its arithmetic bug, completed a bound session without permission denials and left files unchanged. No consumer npm dependencies or bundled provider credentials were used. The end-to-end request used a direct MCP test client; an initiating interactive Codex turn was not part of this fresh-download check.

## 2026-11-19 — Codex — One-command workshop setup

- Added a one-command macOS installer for the existing v0.3.0 release. It checks prerequisites, verifies the pinned ZIP checksum, creates a read-only practice project, checks both stdio router connections, and registers Claude/Codex with a shared policy and explicit CLI paths. Provider logins/settings are retained; setup makes no model calls.
- Replaced the workshop instructions with the single command and optional existing-project/edit arguments. The original v0.3.0 tag and ZIP remain unchanged.
- Verified real CLI registration in isolated profiles with spaces in paths, idempotent reruns, connection/policy collision preservation, missing-CLI handling, home-root rejection and explicit edit opt-in. Full source/bundle tests, shell syntax and reproducible package validation passed.
- Final public-asset test passed: the exact anonymous curl-to-bash command created both isolated CLI registrations; a real Claude Opus 5.5 review through Bedrock then read the installed project, found its intentional bug, returned a bound completion with no permission denials and left files unchanged. The request used a direct MCP test client. Sent the verified command/download path to the workshop slide owner.

## 2026-11-19 — Codex — Automatic prerequisites and sign-in handoff

- Extended the same workshop command to install a user-local Node 24 LTS runtime when needed, plus missing Claude Code and Codex through their official installers. Node downloads are SHA-256 verified. Setup appends a small shell environment hook and preserves existing working CLI/provider choices. No administrator password or Homebrew is needed.
- Added official sign-in handoff through the controlling terminal, including when installation is piped into Bash. Existing Claude authentication, custom Codex providers, explicit launchers and API credentials skip the standard login flow. Automated installs may pass `--no-login`.
- Tested from an isolated macOS home and PATH with all three tools absent: Node v24.22.3, Claude Code 2.1.329 and Codex 0.170.0 installed and both Relay registrations/discovery passed. The freshly installed Node and Claude completed a real read-only Bedrock review with a bound result, no permission denials and unchanged fixture files.
- Verified the terminal handoff with mock sign-in commands, existing-provider skip, shell-content preservation and duplicate-hook prevention. Full source/bundle suites, package validation, shell syntax and credential/personal-path scans passed. Browser sign-in itself remains an attendee action; tests do not sign into new accounts.
- Final public-command test also passed from an anonymous download into a second fresh home with all three tools absent from PATH. It installed all prerequisites, registered both CLIs and completed a real Bedrock review using the newly installed runtime and Claude. In the noninteractive test, browser sign-in was correctly deferred for the attendee; no new accounts were authenticated. Notified the workshop slide owner that prerequisite installation is automatic.

## 2026-12-02 — Codex — Public runtime update

- Added project setup, explicit provider bindings, local app permissions, optional checkpoint recovery and updated stdio bundles. Documented policy migration and retained the pinned workshop installer. Adopted the MIT License.
- Both bundles rebuilt reproducibly. Package validation and installer syntax checks passed. Full source and bundle dispatch tests still require a top-level session because nested Relay dispatch is blocked.

## 2026-12-02 — Public edition engineer — Direct-account migration

- Clarified single-identity migration and project-bound job handling. Verified Claude and Codex binding updates independently against a multi-project policy and checked backup restoration. The focused regression and package validation passed.

## 2026-12-02 — public-engineer — Public fixture privacy

- Replaced the inherited project identifier in the configuration test with a synthetic fixture. Reviewed the current tree for private identifiers, personal paths and emails. The focused configuration and migration test passed.

## 2026-12-02 — public-engineer — v2 session migration

- Clarified when to start a fresh session after checking the original receipt for an older provider-session ID. Retained the guidance against replaying uncertain jobs.

## 2026-12-02 — Codex — Public release metadata and notices

- Added the original licenses for dependencies embedded in the bundled server and identified the source candidate as v0.4.0 while preserving the published v0.3.0 installer. The local source and bundled test suites and package validation passed.

## 2026-12-02 — Codex — Provider session binding

- Bound new provider-session records to the configured login route and model, held old unbound records for fresh sessions, and checked compatibility before allocating a continuation.

## 2026-12-02 — Codex — Public compatibility guidance

- Clarified direct-account requirements for older registrations, Claude model limits, and the two bundled distribution files.

## 2026-12-03 — Codex — v0.4.1 source release

- Corrected the MIT copyright holder to TheVibeFounder Ventures LLC and updated the source edition and receipt version to 0.4.1.

## 2026-12-13 — Codex Engineer and Docs Lead — v0.5.0 source candidate

- Added automatic input tracking for ephemeral project Codex reviews. The README's automatic tracking section explains optional dependencies, recovery, privacy and coverage. The orchestration guide covers the continuation change.
- Relative commands cannot establish a working directory. Restrict observation to exact successful absolute single-file reads, compare output against safely opened files and report partial coverage.
- Author verification passed on source and bundle, including restart, policy changes, opt-out and path rejection. A disposable live review detected a stylesheet-only change after restart with no second worker. Independent release checks follow the frozen commit.
- Author handoff 3/3. Tags: privacy, review, recovery, testing.

## 2026-12-13 — Claude — Codex binding check before input sampling

- `ask_agent` now rejects a Codex identity that has no ChatGPT login or model before it samples inputs, writes a start record or launches the CLI. Readable and missing inputs get the same policy error. A regression test covers both cases.

## 2026-12-14 — Codex — Quiet Claude project reviews

- AR-DEC-005, AR-PLAN-005, AR-SPRINT-005. Fresh Claude reviews skip transcript persistence. Ordinary verdicts remain recoverable by job ID. Set `ephemeral: false` when follow-up turns are needed.
- A CLI may return a session ID even for an unsaved review. Relay discards it before binding. App answers stay in memory and become inaccessible after revocation. Reconnecting returns only their status.
- Author verification covered the source and bundle, restart without StepLedger, grant revocation, unchanged edit and legacy behavior, and explicit opt-out. Independent checks and live proof follow the commit.
- Author handoff 2/3 pending independent verification. Tags: privacy, review, recovery, testing.

## 2026-12-14 — Codex — Agent Relay v0.6.0 source packaging

- AR-DEC-005, AR-PLAN-005 A1. Packaging follows the reviewed quiet Claude changes in PR #4, tree `f878623846e2a5522b9c1a8b1bc000711ef879c6`. No runtime behavior or workshop installer changes in this packaging step.
- The preceding review passed independent Claude review, Codex QA and coordinator readback. An ordinary verdict survived restart without a second launch. Private app reviews return status only after restart and omit elapsed time.
- Release checks compare the generated router against the previous tree with only its version changed. Tags: release, privacy, recovery.

## 2026-12-15 — Codex Engineer and Docs Lead — Shared read-only registrations

- AR-DEC-006, AR-PLAN-006 r4, AR-SPRINT-006. The Coordinator granted the macOS opt-in on the v0.6.0 base. The locked generated output is `router/dist/server.mjs`. The CLI bundle mentioned in the planning notes is a comparison target only and must remain identical.
- See the README section on sharing a read-only project for installation, boundaries, recovery and rollback. The Python launcher pins the registration and owns broker startup. The compiled adapter carries stdio. The shared server separates MCP sessions and drains accepted jobs after disconnect.
- The first experiment allowed cancellation by another client with a job ID. Keep job maps per channel, and use only the authorized durable store after reconnect. In native admission, pass a numeric socket descriptor to the peer checker. Passing a stream object to synchronous spawn failed on Node 22.
- Release QA for 0.7.0 found that the broker created its socket as 0700 under umask 077 and changed it to 0600 only in the listen callback. During that gap, a cold bridge could reject the socket. If the broker crashed in the gap, the launcher would refuse to clear the leftover socket. The broker now binds under umask 0177 and restores the previous umask in `finally`. It serves only if the new socket is already owned by the user with mode 0600. Bridge, lease and stale-cleanup checks are unchanged.
- Author handoff 2/3. Synthetic acceptance covers simultaneous startup, scoped cancellation and recovery. Independent review, QA, coordinator readback and the single-registration pilot follow the frozen commit. Tags: isolation, privacy, recovery, tests, documentation.
- Repair round 1 (AR006C proposal, AR006E apply). Shared mode is decided before stock selection. A malformed or duplicate --shared flag, or a stray RELAY_SCOPE or RELAY_LEASE, fails closed and never falls back to stock. Shared policy must be canonical. Its exact hashed bytes are authoritative, and both the schema parse and the loaded config must equal the raw JSON. Defaults, normalization, non-canonical roots and StepLedger paths are rejected. Each admission revalidates the pinned policy after the peer check and before the ACK. A job that is not ephemeral and has no StepLedger stays with its originating channel (jobs.mjs:30). Tests cover a real direct bridge control handshake followed by stale-policy denial, near-miss shared flags, and three provider launches in total. Tags: isolation, policy, recovery, tests.

- AR006D (Claude, read-only, head 360b7ba): proposed a shared StepLedger CLI getter guarded by verifyRegistration, a 4s admission deadline checked before ACK with SIGKILL-bounded peer checks, and a test that established clients share the broker PID.

## 2026-12-16 — Codex Engineer and Docs Lead — Shared Claude worker tracking

- AR-DEC-008, AR-PLAN-008 and AR-SPR-008. Local compatibility build on d9b0607 incorporates the 2a72997 worker binding for opted-in Claude reviews. The bridge and worker have different PIDs. Only the worker registers with StepLedger.
- Shared registration pins the option, checks both executables for each bind attempt and verifies the policy again before authorizing prompt delivery. The README covers handoff and rollback. The CLI rebuild is in scope only as deterministic output identical to the extension CLI.
- A disposable crash test with the real ledger and a synthetic worker returned the same unknown outcome to two readers with one dispatch. Author handoff 2/3 pending frozen review and QA. Tags: recovery, privacy, testing.

## 2026-12-16 — Claude repair and Codex verification — Socket creation

- AR009C proposed the socket repair after independent release QA. AR009E applied the complete source and regression hunks at 9068934. The broker must create the socket with mode 0600 before a client can observe it. A failed start must leave a socket that the existing exclusive lease holder can safely recover. No change to the bridge, launcher or live registrations.

## 2026-12-16 — Claude repair and Codex verification — Private review recovery

- AR010C proposed status-only storage and recovery for every review carrying an app fact. AR010E applied the repair at 30e0efe. Two disposable clients reproduced the earlier full-answer recovery with StepLedger and a non-ephemeral Claude review. The regression checks the original answer, a minimized new receipt, an unchanged simulated older receipt and a refused continuation.

## 2026-12-16 — Claude repair and Codex verification — Idle handoff

- A disposable launcher paused between lease selection and connection lost its broker when the last client exited. AR011C proposed guarding that interval and AR011E applied the repair at 063e6c9. The regression holds an arriving client across the idle deadline, checks the original broker accepts it, then checks retirement, restart and recovery.
