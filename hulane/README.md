# hulane V2 ZCode Plugin

Hulane 项目专用 AI 研发插件。

V2 bundles a local `hulane-control` MCP server. Slash commands orchestrate its
typed tools; plugin subagents remain capability-limited workers and cannot call
the control plane. GitHub Issue state is canonical, while local JSON and
Obsidian Markdown are recoverable caches/projections.

```text
Requirement → 本地开单（离线可用，零 gh 调用；planner 摘要/验收标准持久化）→ Flush 在线窗口（幂等预查→补建/复用 Issue→issue_created 回填→最终状态一次同步；含 spec delta 进 Gate A 审批包，仅 spec_sync_required 工单）→ Designer → Design Critic（截图评分回环，锚定 Awwwards/Webby/FWA 获奖品质，仅页面级工单）→ Human Approval → Isolated Worktree → Coder（PR 内完成 delta→主规格智能合并 + 决策史归档）→ Tester → Reviewer → PR → Merge
  → Tag Confirm（人工 Gate：打 tag 触发镜像构建，或按需批量发版前人工 skip）→ Actions Image → Spec Sync 校验（hulane_record_specs_synced，specs_commit_sha=merged_sha）→ Close Issue → Done
```

Commands: `/hulane_check`, `/hulane_init`, `/hulane_dev`, `/hulane_approve`, `/hulane_merge_approve`, `/hulane_tag_approve`, `/hulane_release`, `/hulane_status`, `/hulane_resume`, `/hulane_flush`.

Offline resilience (V3.9.x, REQ-11): `hulane_open_work_item` is local-first —
the REQ/BUG number is allocated from the store (max across all REQ and BUG
items + 1), the item starts `issue_pending: true` with a null `issue_number`,
and every GitHub write is compressed into one `hulane_flush` online window
(idempotent title precheck reuses an interrupted flush's Issue, the body is
rebuilt from the persisted planner summary/acceptance criteria, then the
`issue_created` self-loop backfills the binding and one sync ships the final
state label plus the full machine comment). While pending, syncs degrade to
`skipped: "issue_pending"` and `hulane_status` refresh reads local-only;
`pr_created`, merge, Issue close, and the Done invariant all require the Issue
to exist, and `issue_number`/`issue_pending` are writable only by the
`issue_created` event. Preflight groups GitHub-dependent checks under
`online_required` and reports `offline_open_ready` for the local hard items.
Push/PR/CI/merge/close keep their existing per-step guards — flush grants
nothing.

Prerequisites in ZCode terminal:

```bash
git --version
gh --version
gh auth status
git remote -v
```

Repository should have a usable Dockerfile. Primary Agent is Orchestrator; plugin subagents do not call each other. Obsidian is read-only.

`skip` is the default delivery outcome under the on-demand release cadence:
Planner persists `delivery_required: false` and `skip_allowed: true` unless the
user explicitly asks to release an image with the item. Releases are batched on
demand — `/hulane_release vX.Y.Z` ships every accumulated merge with no work
item: the command shows the merged-PR batch, `hulane_authorize_release` pins
the version and the origin/main HEAD SHA into a single-use release token pair
(tag creation + tag push), and Build Checker verifies the image (see
`docs/IMAGE_DELIVERY.md`).

Each Work Item runs in `.hulane/worktrees/<ID>`. Automatic implementation
rework is limited to three rounds. A state-aware hook requires a short-lived,
single-use authorization for `git push`, tag mutation, PR merge, and Issue close.

Execution discipline guard (V3.8.x, REQ-9): on top of the delivery guard, three
discipline checks run at the moment code is written, globally (they do not
depend on hulane-managed repository state). The detection surface is ported
from affaan-m/ECC (MIT), lightly rewritten.

- Bash PreToolUse (in-process in `hooks/guard.mjs`, discipline deny outranks
  allowlists and token authorizations): ① git hook-bypass interception for
  `commit/push/merge/cherry-pick/rebase/am` — `--no-verify` and its unambiguous
  `--no-v`… prefixes, commit's `-n` short flag via cluster analysis (`-an`
  denied, `-mn` not), `-c`/`--config-env` hook-redirect overrides
  (`core.hooksPath`, `include.path`, `includeIf.*.path`), persistent
  `git config <key> <value>` writes of those keys, and same-command-line
  `GIT_CONFIG_*` injection; ② staged-content hygiene on `git commit` and on
  the four `--continue` conclude forms (`git merge|cherry-pick|revert|rebase
  --continue`; plain forms without `--continue` never trigger; skipped for
  `--amend`) — reads the index (`git show :<path>`), flags secret shapes
  (placeholder-exempted), `debugger`, and `console.log` with file:line reasons.
  While a merge, cherry-pick, or revert is in progress and its state file
  parses as a commit (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, or `REVERT_HEAD^` —
  the revert side is the reverted commit's parent because the restored content
  lives there, not in `REVERT_HEAD`; an unparseable state file falls back to
  the whole-file scan), only lines absent from both `HEAD:<path>` and that
  other side are checked — lines carried in by the merged, picked, or
  reverted-in side (present on either side) are not flagged.
- Edit/Write PreToolUse (`hooks/discipline.mjs`): modifying an existing
  linter/formatter config file is denied — fix the code instead of weakening
  the check config. First-time creation is allowed; build/test configs
  (`tsconfig.json`, `jest.config.js`, `vite.config.ts`, `pyproject.toml`, …)
  are never in scope.

Escape hatch: set `HULANE_DISCIPLINE_DISABLE` (comma-separated subset of
`git-bypass,config-protection,commit-quality`) in the hook process
environment — the session-level environment, never the inspected command
text (an inline assignment cannot disable the guard). Discipline failures
fail closed (deny).

Known v2 gaps (documented acceptance): the lightweight rewrite does not port
ECC's full shell semantic parser, so heredoc-, pipeline-, sed-generated, and
`env -S` propagated bypass shapes are out of scope; wrapper flags before git
(`env -i git commit --no-verify`, `env -u FOO git push --no-verify`) and
nested shells (`sh -c "git commit --no-verify"`) are verified false negatives
— the head-of-segment walk stops at the wrapper's own flag tokens and never
reaches git; `--amend` may smuggle newly staged content past the hygiene scan;
Bash-side redirections that overwrite a protected lint config
(`echo x > .eslintrc.js`) are not caught in v1. The conclude-mode relaxation
(BUG-21 + BUG-24) keys on the in-progress state files (`MERGE_HEAD`,
`CHERRY_PICK_HEAD`, `REVERT_HEAD^`), so these residuals stay: a squash merge
and a rebase stopped on a pick conflict carry none of those state files and
still get the whole-file scan — a cherry-pick or revert stopped on a conflict
is covered once concluded via `--continue`; an octopus
merge exempts only the first `MERGE_HEAD` parent; a hand-forged
`.git/MERGE_HEAD` / `CHERRY_PICK_HEAD` / `REVERT_HEAD` naming a real commit
that holds the offending lines earns the
exemption (same tier as the `--amend` gap — it takes construction); a
well-formed 40-hex id of a nonexistent object counts as a merge in progress,
but `git commit` itself then fails, so nothing lands.
The extension list intentionally excludes `.mjs` (BUG-23, ruled on data,
2026-12-03): sweeping this repository's 46 existing `.mjs` files with the line
rules flags 53 hits on 4 files at the baseline snapshot (56 once this
repository's own BUG-23 regression fixtures land — still 100% fixture
literals, zero real residue) — every one is the guard's own rule text
(`discipline.mjs`), its own test fixtures (`discipline`/`quota-resume`/`specs`
test literals must carry real violation shapes verbatim), while the other 42
files hold zero real debug residue; all CLI entries print through
`process.stdout/stderr.write`, so the "legitimate CLI `console.log`" concern
never materialized. Under the non-merge whole-file-scan semantics each hit is a
permanent false-block point for that file, and `test/specs.test.mjs` — the most
frequently touched file within the guard's scannable extension face (13 commits
of spec bookkeeping; repo-wide leaders such as `README.md` and `marketplace.json`
are `.md`/`.json` and never in the scan face) —
would turn every bookkeeping commit into a stop-and-wait (the exact REQ-3
failure mode). Re-inclusion therefore first needs new exemption semantics
(test-file / fixture-aware scoping, option B in the Gate A package), which
stays out of scope until a dedicated item lands it.
See `openspec/changes/archive/REQ-9/decisions.md`,
`openspec/changes/archive/BUG-21/decisions.md` (⑧),
`openspec/changes/archive/BUG-23/decisions.md`, and
`openspec/changes/archive/BUG-24/decisions.md`.

Native capability specs (V3.6.0): behavior baselines live at
`openspec/specs/<capability>/spec.md`; the Planner drafts an
ADDED/MODIFIED/REMOVED/RENAMED delta into the Gate A package, Coder merges the
delta into the main specs inside the implementation PR (decision history
archived at `openspec/changes/archive/<ID>/`), and after merge
`hulane_record_specs_synced` validates the capability main specs touched by the
delta inside the merged tree (falling back to the full specs tree when the
delta carries no specs/ snapshots) before any Issue close.
`spec_sync_required` defaults to true for standard items (explicit Planner
exemption for pure-infra/docs), is always false for small ones, and legacy
items are grandfathered — the state machine and the guard both reject closing
an unsynced required item.

GLM quota resume (BigModel coding plan only, REQ-17): when a BigModel coding plan
GLM session runs out of its 5-hour quota, the turn dies on the first error and
nothing restarts it. `hulane_quota_resume` (mode `before_dispatch`) checks the
quota before every post-Gate-A subagent dispatch. Low quota pauses the dispatch
and arms one background timer that sleeps until the reset time plus a 2-minute
grace; sufficient quota writes an in-flight checkpoint and returns the same timer
command. The timer's exit text carries the resume instruction, the orchestrator
calls `on_wake`, and the quota is re-checked before the item resumes without
asking the user. The timer is a pure alarm (BUG-19): arming it and bookkeeping
are never denied or delayed for a missing timer credential. Once the Work Item
reaches a terminal state (`done` or `abandoned`), `hulane_transition` closes the
checkpoint (state `closed`) right after the event lands, and a running timer
notices the closed checkpoint within one loop tick and exits early without
printing the wake output — a finished item no longer buys a useless session
wake-up at the next quota reset (BUG-25). Human gates are
unchanged and `/hulane_resume` stays the manual fallback. The key is read from `~/.zcode/v2/config.json`
(`builtin:bigmodel-coding-plan`), announced as the first result field, and never
written to the audit trail, checkpoints, hook output, or errors. Any other session
model gets `enabled=false` and the normal flow. The `UserPromptSubmit` and
`SessionStart` hooks only read checkpoints under `<control dir>/quota-resume/`
and hint by checkpoint state (BUG-20): with the timer process alive they only
announce the state, never a resume instruction — "taken over by the timer" for a
quota-paused item, "dispatch in flight, the timer is only an alarm" for a running
dispatch — with times in Beijing time; once a timer is gone they inject the
resume hint — the fallback after the app quits; with `enabled=false` they stay
silent, like the tool. Requires the ZCode App to stay open: no Cron and no
external process. See `openspec/changes/archive/REQ-17/decisions.md`.

Quota-resume side files never touch `state.json`; all of them live under
`<control dir>/quota-resume/`:

- `config.json` (optional; a missing file or field falls back to the default):
  `enabled` (default `true`) switches the tool and the hooks off together,
  `threshold_pct` (default 10) is the remaining-percentage pause threshold, and
  `grace_minutes` (default 2, range 0–120) delays the timer past the reset time.
  A `watchdog` sub-object (REQ-29) tunes the waiting-state watchdog; a missing or
  malformed sub-object falls back key by key to:
  `watchdog.enabled` (default `true`), `dispatch_ttl_minutes` (default 45,
  range 1–1440), `ci_ttl_minutes` (default 120, range 1–20160),
  `ci_poll_seconds` (default 60, minimum 30, range 30–600),
  `max_runtime_minutes` (default 240, range 0.01–20160 — decimals exist so tests
  can exercise the fallback with a tiny runtime), and
  `quota_overdue_margin_minutes` (default 5, range 0–1440, added on top of
  `grace_minutes` for the `timer_overdue` trigger).
- `checkpoints/<ID>.json` — one checkpoint per Work Item.
- `timers/<timer_id>.pid` — written by the timer command itself; read to tell
  whether a timer process is still alive.
- `watchdogs/<ID>.json` — one watchdog descriptor per Work Item (REQ-29):
  `{watchdog_id, pid, kind, armed_at, deadline_epoch_s, ci}`. The watchdog script
  writes its own pid on startup and re-reads the file every round — a `watchdog_id`
  that is not its own (a renewal re-armed with a fresh id) makes the old watchdog
  exit silently, so renewal never double-wakes.
- `audit.jsonl` — append-only audit (key read, quota check, timer armed,
  checkpoint written, terminal closure, watchdog armed/fired/exit); never
  contains the key.

`degraded` is null or exactly one of: `key_missing` (no usable coding-plan key —
a value shorter than 8 characters counts as missing), `api_unavailable` (quota
API timeout, non-200, or invalid JSON), `next_reset_unknown` (no 5-hour reset
time in the response), `internal_error` (the tool failed on its own files; the
pipeline continues), `timer_command_rejected` (the timer command would be denied
by the PreToolUse guard — for example the control directory path contains both a
`git` and a `tag` segment — so no command is returned and no timer is started).
`timer_rejected` (always present, default `false`) is `true` whenever the timer
command was denied that way. When the quota API is degraded at the same time,
`degraded` reports the API-side reason (`key_missing` or `api_unavailable`)
instead of `timer_command_rejected`, because that is the more fundamental
problem; `timer_rejected` still carries the rejected command.

Waiting-state watchdog (REQ-29): after the orchestrator ends its turn into a
passive wait, three wake sources keep the pipeline alive — the quota timer, a
background `gh run watch` CI watch, and a dispatch completion notice. Any of
them dying or hanging used to leave the wait silent forever (the resume hooks
only fire when the user speaks again). Before ending such a turn the orchestrator
calls `hulane_watchdog`:

- `kind="quota_pause"` (requires a paused, not-yet-resumed checkpoint) covers a
  dead quota timer (`timer_dead` — the timer's PID no longer exists) and the
  timer-less degraded path (`timer_overdue` — now is past `next_reset` +
  `grace_minutes` + `quota_overdue_margin_minutes`, no timer required; before
  that point nothing fires, so no wake-up loop).
- `kind="dispatch"` (requires an armed checkpoint with `dispatch.in_flight`)
  fires `dispatch_ttl` when the dispatch exceeds `dispatch_ttl_minutes` past
  `dispatch.started_at`; `dispatch_done` accounting or a quota pause resolving
  the wait makes the watchdog exit silently, and a stale `in_flight` marker left
  on a paused checkpoint never fires.
- `kind="ci"` (requires the item in `pr_checking`/`building` plus `ci_run_id`)
  probes `gh run view <id> --json status,conclusion` with a single 20-second
  timeout every poll interval (`ci_poll_seconds`): a completed run fires
  `ci_concluded` with its conclusion, repeated gh failures only count (never
  fire), and the `ci_ttl_minutes` deadline fires `ci_ttl`. The naked
  `gh run watch` stays the primary channel — the watchdog only detects the
  conclusion and provides TTL fallbacks.

Every kind is additionally bounded by `max_runtime_minutes`
(`watchdog_max_runtime`). `arm` returns one single-call node background command
(pre-checked by both the privilege and the discipline guard; a rejection returns
`none` + `degraded=watchdog_command_rejected` with no command); a live same-kind
watchdog whose deadline has not passed returns `reuse` with no new command;
`extend=true` re-arms with a fresh deadline and fresh id — the superseded
watchdog notices the descriptor's new `watchdog_id` on its next round and exits
silently, so renewal never double-wakes. Resolution (checkpoint left the
waiting state, terminal item, CI wait left) also exits silently with no marker.
A trigger prints one `HULANE_WATCHDOG reason=<reason> item=… step=…` line
carrying the wake instruction — the orchestrator always re-verifies the facts
first (`gh run list` for CI, worktree inspection for `dispatch_ttl`) and never
flows a transition from the marker alone; `timer_dead`/`timer_overdue` go
straight to `hulane_quota_resume(mode=on_wake)` without asking the user.
Audits are `watchdog_armed` / `watchdog_fired` / `watchdog_exit`, key-free.
Capability boundary: the watchdog only detects and wakes — it never re-dispatches
subagents, never replaces guard or state-machine decisions, never reads keys or
calls the quota API, and never rewrites `state.json` or checkpoints. A watchdog
dying together with its watched wait (whole-machine restart) is covered by the
existing SessionStart/UserPromptSubmit hint layer. The `HULANE_WATCHDOG_GH_BIN`
environment variable swaps the gh binary used by the CI probe — test injection
only, never used in production flows.

Image delivery is complete only after the Actions artifact and GitHub Release
metadata agree with the merged SHA and an independent GHCR digest lookup. The
tag-only workflow generates SBOM and provenance attestations. See
`docs/IMAGE_DELIVERY.md`.
