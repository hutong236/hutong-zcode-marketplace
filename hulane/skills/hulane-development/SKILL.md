---
name: hulane-development
description: 用于 Hulane 项目的功能、缺陷、重构、GitHub Issue、Pull Request、测试、评审、GitHub Actions 与 Docker 镜像交付任务。ZCode 主 Agent 担任编排者，插件子代理分别负责规划、页面设计、设计评估、编码、测试、评审与构建核验。
when_to_use: 只要用户要求创建、批准、恢复、实现、测试、评审 Hulane 需求或缺陷，或查询其交付状态时使用。
metadata:
  author: Hulane Project
  version: 3.18.0
---

# Hulane Development Skill

The active ZCode Primary Agent is the Orchestrator. Dispatch plugin subagents: `hulane-planner`, `hulane-designer`, `hulane-design-critic`, `hulane-coder`, `hulane-tester`, `hulane-reviewer`, `hulane-build-checker`. A subagent must never be asked to spawn another subagent.

## Human gates

1. New work does not stop for requirement approval by default: after intake the orchestrator applies `approve_requirement` in the same turn with actor "orchestrator", `approval_source` "auto_intake", and evidence quoting the user's original request wording; when the user's request text contains explicit approval wording (「直接做」/「预授权」), use actor `human:<identity>` with `approval_source` "pre_authorized" and evidence quoting the approval words plus the date. Either same-turn channel requires the approval package (requirement, plan, page design with score history, spec delta full text or summary plus repository path) to be posted first as one GitHub Issue comment for the audit trail — same-turn approval never waives that comment. Only the whitelist keeps the STOP and waits for `/hulane_approve`: (1) risk_level=high (state-machine enforced); (2) the Planner reported requirement ambiguity or unresolved scope_questions; (3) the user explicitly said to pause (「等我确认」 and the like). `spec_sync_required=true` is no longer a stop reason.
2. High-risk PR merge requires explicit human approval.
3. Tag/image delivery after merge requires explicit human confirmation (`waiting_tag_confirm` + `/hulane_tag_approve`); never create or push a git tag without it — not every change ships an image. The stop exists only for tag delivery: an item whose persisted policy is `delivery_required: false` and `skip_allowed: true` closes itself via the `policy_skip` transition right after merge, because Gate A already approved that policy.
4. Scope changes and irrecoverable blockers require human input.
5. No human confirmation is required between Coder -> Tester/Reviewer; Tester and Reviewer are dispatched in parallel. On the copy-level fast lane (lifecycle step 3) a single merged-validator dispatch covers both roles; the standard loop keeps both.
6. Abandoning a Work Item requires an explicit human instruction (`/hulane_abandon` is the confirmation channel). The `abandon` event is state-machine human-gated — its actor must be `human:<identity>` (an orchestrator actor is rejected), its evidence must state the reason, and it reaches the terminal `abandoned` state from any non-terminal state without any delivery evidence; see lifecycle steps 16/17 for the close-out flow.

## Truth precedence

GitHub Issue machine state comment plus actual Issue/PR/Actions facts > Git branch/commit state > `.hulane/state.json` cache > local Markdown projection > inference. Persist each transition through the bundled state runtime and sync the same Issue comment; never hand-edit canonical state.

## V2 control plane

Use the bundled `hulane-control` MCP tools for preflight, initialization, local-first Work Item creation, transitions, validation, GitHub hydrate/sync/flush, isolated worktree creation, PR-check verification, privileged-action authorization, delivery verification, and specs-synced evidence recording. Slash commands are orchestration prompts; they never hand-edit state or use the compatibility CLI for mutations. On resume/status request GitHub refresh before trusting cache — except `issue_pending` items, where the local state is the only truth until flush. State comments use `cmdb-dev-state:v2` and labels use `hulane:<state>`.

The state CLI remains a diagnostic/compatibility surface only. MCP validates inputs and lifecycle invariants server-side. Plugin subagents have exhaustive tool lists without MCP tools and must never be given control-plane access.

## Native capability specs

Behavioral specs live in the business repository as OpenSpec-compatible capability specs at `openspec/specs/<capability>/spec.md` (one H1 `<capability> Specification`, `## Purpose`, `## Requirements`, each `### Requirement:` a SHALL statement with at least one `#### Scenario:` WHEN/THEN list). Planning produces a delta (`## ADDED|MODIFIED|REMOVED|RENAMED Requirements` groups) that enters the Gate A approval package in full (summary plus repository path when too long). Coder ships the decision history at `openspec/changes/archive/<ID>/` and completes the delta-to-main-spec smart merge inside the implementation PR (ADDED appends, MODIFIED keeps untouched existing scenarios, REMOVED deletes the block, RENAMED renames; only touched capabilities are rewritten). After merge the Primary Agent validates the `merged_sha` tree's spec structure through `hulane_record_specs_synced(specs_commit_sha=merged_sha)` before any Issue close. This is enforced twice — the state machine rejects `issue_closed`/Done and the PreToolUse guard rejects `gh issue close` while `spec_sync_required` is true and `specs_synced` is not recorded — it is not prompt discipline. `spec_sync_required` defaults to true for standard items and is always false for small ones; a pure-infrastructure or pure-documentation standard item may be exempted only explicitly by the Planner with the reason recorded in the work item. Acceptance criteria for spec-carrying items are exported from the delta scenarios, and the same scenarios drive Tester coverage and Reviewer behavior comparison. Legacy items created before the spec layer are grandfathered (`spec_sync_required: false`) and never blocked.

## Isolation and authority

After Gate A, create exactly one worktree with the state runtime `worktree` command and record both `branch` and `worktree_path`. Planner remains read-only; Coder, Tester and Reviewer must operate only in that path. Never dispatch two writers to one worktree. Automatic `tests_failed`, `changes_requested`, or `checks_failed` rework is limited to three rounds — `checks_failed` retreats to `doing` from exactly three legal source states (pr_checking, waiting_human_merge, merging); the next failure blocks for human intervention.

The PreToolUse guard protects push, tag mutation, PR merge and Issue close. Push and tag mutation require a one-use token: immediately before the command, the Primary Agent calls `hulane_authorize` for the exact Work Item and action, then supplies `HULANE_AUTH_TOKEN=<token>` to that one command. PR merge and Issue close are state-verified instead — no token call — because an item can only sit in `merging`/`waiting_close` after every check has passed; the guard itself re-validates the state, the exact PR/Issue number, and (for merges) the pinned head SHA. Never reuse or expose tokens, batch protected operations, or ask a subagent to issue authorization. The accepted shape is exact for every protected command — one Bash call whose working directory is set directly on the tool to the managed repository (never via `cd`, `git -C`, or a subshell) running exactly one operation:

    HULANE_AUTH_TOKEN=<token> git push origin HEAD
    HULANE_AUTH_TOKEN=<token> git tag -a v2.2.33 -m "Release v2.2.33" <merged-sha>
    gh pr merge 122 --squash --match-head-commit <persisted-pr-head-sha>
    gh issue close 122 --repo <owner/repo> --comment "Done"
    gh issue close 122 --repo <owner/repo> --reason "not planned" --comment "Abandoned"

A guard rejection — cwd indirection, more than one operation in the call, a token issued for a different action, a reused/expired token, or failed state verification — is fixed only by retrying the single corrected command (for push/tag, after re-issuing `hulane_authorize`); never widen the command, chain a repair, or reuse an old token.

## Work Item identity

Work Items are created local-first with zero gh calls: `hulane_open_work_item` allocates the ID locally (max numeric part across ALL stored REQ and BUG items, +1; prefix from the type — so REQ-9 + BUG-8 in store yield REQ-10 for the next feature and BUG-11 for the next bug), persists `issue_pending: true`, `issue_number: null`, `github_issue_url: null`, and stores `planner_summary` plus `acceptance_criteria` inside the work item so the Issue body can be rebuilt verbatim later. The local ID number and the eventual GitHub Issue number are decoupled: flush backfills the real Issue number through the `issue_created` self-loop (only that event may write `issue_number`/`issue_pending`).

### Flush window (issue_pending → bound Issue)

Whenever GitHub becomes reachable — any point after open, and it MUST happen before `pr_created`, merge, and `issue_closed` (all three reject a pending item) — run `hulane_flush(id, actor="orchestrator", evidence=...)` once. It is one serial online window: idempotent `<ID> ` title-prefix precheck (an interrupted flush's already-created Issue is reused, never duplicated), Issue creation with the body rebuilt from the persisted planner summary/acceptance criteria/delivery policy, title settled to `<ID> <title>`, the `issue_created` event applied, then a single sync with the final `hulane:<status>` label plus the full machine comment (history rides inside the comment; no historical label replay). While an item is pending, every sync degrades to `skipped: "issue_pending"` and `hulane_status(refresh_from_github=true)` reads local-only — remote-truth-wins defers to the pending item. Two post-flush pitfalls: a business branch push still requires a fresh `hulane_authorize(git-push)` token (flush grants nothing), and the guard's push allowlist matches only explicit remote URL targets — pushing via the `origin` alias never hits the exemption.

## New request lifecycle

1. Inspect repository and classify request.
2. If it is not development work, do not create an Issue.
3. Classify the intake size. A small change (single-domain — pure frontend/UI, pure backend, or docs — expected to touch few files, no schema/API/auth/data-path change, risk low) may skip the `hulane-planner` dispatch: write the planner summary, risk, delivery policy, and acceptance criteria inline and pass `size: "small"` to `hulane_open_work_item` (spec sync is always false for small items). A small item may additionally qualify for the copy-level fast lane: when the change is pure copy/text/comment/style with zero logic delta (no control-flow, function-signature, state, data, permission, or build-config change), the expected diff is at most 10 changed lines, and no touched file sits under the process-critical paths `hulane/mcp/`, `hulane/hooks/`, `hulane/schemas/`, `hulane/agents/`, `hulane/skills/`, `hulane/commands/`, `openspec/`, or `.github/workflows/`, the orchestrator may skip the Coder dispatch and implement the change itself in the isolated worktree. The Gate A approval package must declare the fast-lane intent, and the implementation evidence must read `orchestrator=self-implemented (copy-level fast lane)` with the diff summary — the audit trail stays honest. Ballooning circuit-breaker: the moment implementation reveals a logic touch, more than 10 changed lines, or a process-critical file, stop immediately and dispatch `hulane-coder` with full discipline (patching `size` to standard first when warranted). Anything else dispatches `hulane-planner` read-only and uses `size: "standard"`: the Planner reads the touched capabilities' main specs at `openspec/specs/<capability>/spec.md` (a capability that owns this behavior but has no spec goes to scope_questions) and returns `spec_sync_required` (default true; explicit false only with the exemption reason for pure-infrastructure/pure-docs items), `affected_capabilities`, and `spec_delta_draft`, and exports the acceptance criteria from the delta scenarios. If small-scope work balloons during Coder, patch `size` back to `standard` and continue with full discipline — `spec_sync_required` stays false for this item because its write channel closes at Gate A (only `approve_requirement` may set it); instead record `spec debt (pending)` in the projection's 规格关联 section and let the next standard item touching that capability absorb the debt. For frontend/UI or backend Go items, ground the plan and its acceptance criteria in the repository's own guidelines documents (for example `docs/frontend-ui-guidelines.md`, `docs/backend-guidelines.md`) — for frontend: page archetype, design-token-only colors, light/dark theme parity, and the accessibility baseline; for backend: layering boundaries, error wrapping and sentinel mapping, envelope and pagination, migration idempotency, and Swagger sync — whether the plan is written inline (small) or returned by `hulane-planner`.
4. Call `hulane_open_work_item`; it creates the Work Item locally with zero gh calls (offline-capable), derives the REQ/BUG ID from the local counter, persists machine state with `issue_pending: true`, and writes the projection (its GitHub section shows 「Issue 待补建（flush）」). Pass the Planner's `spec_sync_required` decision so the persisted spec policy is the one Gate A approves. When GitHub is reachable in this turn, run `hulane_flush` right after opening to bind the Issue early; otherwise continue offline and flush at the next online window — every subsequent transition syncs as `skipped: "issue_pending"` instead of blocking.
5. Verify the returned waiting_approval state. For spec_sync_required items, post the delta full text as one GitHub Issue comment (or a summary plus the repository path when it is too long) so Gate A reviews requirement, plan, page design and spec delta as one package. Same-turn auto-approval never waives this comment: post it before (or within) the same turn the `approve_requirement` event is applied, as its audit trail. When the item was opened offline, this comment obligation defers to the flush window: post it right after `hulane_flush` succeeds, and in every case before `issue_closed`.
6. When the Planner returned `page_design_needed: true`, run the page-design loop before Gate A. (a) Generate a seed string (`openssl rand -hex 8`) and gather any taste/inspiration references the human gave; dispatch `hulane-designer` (it runs on its own pinned model) with the work item ID, requirement text, Planner summary, design_targets, the seed string and those references; it stays read-only on business code and may only write a prototype under `.hulane/designs/<ID>.html` (git-excluded). If the designer dispatch fails because its pinned model is unavailable, tell the user once and re-dispatch the same design brief through the general-purpose agent on the session model, recording `designer_model: session-fallback` in the projection note. (b) When a prototype exists and the session has browser/screenshot capability, render `.hulane/designs/<ID>.html` to PNG under `.hulane/designs/` (desktop viewport plus dark theme where applicable) and dispatch `hulane-design-critic` (session model, fresh context) with only the screenshot paths and one short paragraph of design intent — never code or history. Score below 9/10: re-dispatch `hulane-designer` with the critic's `revision_directive`, re-screenshot, re-critique; at most 3 rounds. When the session has no rendering capability, record `design_critic: skipped-no-renderer` and continue with the single-pass design. (c) Post the final design_spec together with the critic score history as one GitHub Issue comment so Gate A reviews requirement, plan and page design together, and mirror it into the projection's 页面设计 section. Design changes requested after Gate A approval are a scope decision: confirm with the human and record the revision.
7. Persist Planner delivery policy with an on-demand release cadence: the default is `delivery_required: false` and `skip_allowed: true`, so a merged change ships no image until the user explicitly asks to release. Use `delivery_required: true` and `skip_allowed: false` only when the user explicitly requests an image/release for this item.
8. Write/update local read-only Markdown projection.
9. Set `status: waiting_approval`, `human_approval: required` (`approval_source` starts as `issue_stop`; pre-V3.7.0 items are backfilled `issue_stop` by `normalizeWorkItem`, never blocked for missing the field).
10. Same-turn Gate A: apply `approve_requirement` in the same turn — by default with actor `orchestrator`, `patch.approval_source="auto_intake"`, and evidence quoting the user's original request wording this turn; when the request text contains explicit approval wording (「直接做」/「预授权」), use actor `human:<identity>`, `patch.approval_source="pre_authorized"`, and evidence quoting the exact approval words plus the date instead. Either channel leaves its `approval_source` trail in state and history, and continues straight into the worktree/Coder flow below without any stop. The approval package comment (step 5, including the spec delta full text) must already be posted — auto-approval never waives it. STOP and wait for `/hulane_approve` only for the whitelist: (1) risk_level=high — the state machine rejects an out-of-bounds same-turn approval outright; (2) the Planner reported requirement ambiguity or unresolved scope_questions; (3) the user explicitly said to pause (「等我确认」). `spec_sync_required=true` never keeps the STOP. Do not create a branch or edit business code while stopped.

## GLM quota pre-check and timer resume (BigModel coding plan only)

1. Before every subagent dispatch after Gate A (Coder; the Tester+Reviewer round is
   one dispatch; the merged validator; Build Checker) call
   hulane_quota_resume(mode="before_dispatch", id, step, session_model). Pass
   your own session model as providerId/modelId (for example
   account:bigmodel-individual-coding-plan/GLM-5.4). The timer argument is
   optional: pass the previously issued timer id only to correlate with its
   wake-up. Relay the first result field
   (the key-read notice) to the user. On "pause" do not dispatch: tell the user when
   the quota resets, arm `hulane_watchdog(id, kind="quota_pause")` (see "Hulane
   watchdog"), and end the turn. On "proceed" with timer_action "arm", start
   timer_command as ONE background Bash task from the main session — never from a
   subagent — before dispatching; if it does not start, do not dispatch. With
   timer_action "reuse" do not start the timer again: the one already running covers
   this dispatch. When "degraded" is not null, dispatch as usual and tell the user
   the degrade reason; with timer_action "none" start no timer. On enabled=false tell
   the user once and continue the normal flow.
2. When the dispatch returns, call hulane_quota_resume(mode="dispatch_done", id) —
   the timer argument is optional. Never cancel or kill the timer: a background
   task exit wakes the session, and a wake-up before the quota reset fails by design.
   Whenever a dispatch's completion notification will be awaited across a turn end,
   arm `hulane_watchdog(id, kind="dispatch")` in that same turn (see "Hulane
   watchdog"); once the completion notification arrives and dispatch_done settles
   the checkpoint, the watchdog resolves itself silently — clean it up when convenient.
3. When a background task output starting with HULANE_QUOTA_TIMER arrives, call
   hulane_quota_resume(mode="on_wake", id, timer, session_model) without asking the user.
   "noop" or "stale": end the turn in one line. "pause": arm the returned command when
   there is one, tell the user, end the turn. "resume": run exactly the /hulane_resume procedure; when "redispatch"
   names a step, call before_dispatch for it and tell the agent its previous run was
   interrupted (inspect git status / git diff in the worktree first). "stop": report
   the human gate and stop.
4. Single-writer rule: when the wake-up arrives while this session is still waiting
   for the subagent of that step (its completion notification has not arrived yet),
   do not redispatch — neither through the "redispatch" hint nor through the step
   dispatch that /hulane_resume would trigger. End the turn in one line and continue
   with dispatch_done when the completion notification arrives. Redispatch only when
   that dispatch is certainly no longer running (the session failed on quota, the App
   was restarted, or the completion notification never comes), and inspect git status
   / git diff in the worktree first. The timer is a pure alarm: the next
   before_dispatch in the same quota window needs no credential — a live timer in
   that window is reused automatically.
5. Human gates are unchanged; /hulane_resume stays the manual fallback. When a hook
   says an item is already handled by a timer or is being resumed, never resume it by
   hand with /hulane_resume; take over by hand only once the timer is gone.

## Hulane watchdog (waiting-state wake-source watchdog)

The orchestrator's passive waits depend on wake sources (the quota timer, a background
CI watch, a dispatch completion notice). When a wake source dies or hangs, the wait
is silent forever — the resume hooks only fire when the user speaks again. Before
ending any turn that enters such a wait, arm the waiting-state watchdog with
`hulane_watchdog` (it never blocks the pipeline: a watchdog that cannot be armed or
that returns none simply degrades to the pre-existing wait).

### Arming matrix — before ending a turn into a passive wait

| The turn ends waiting for | Call in the same turn |
| --- | --- |
| quota pause (hulane_quota_resume decision "pause") | `hulane_watchdog(id, kind="quota_pause")` |
| a dispatched subagent to return | `hulane_watchdog(id, kind="dispatch")` |
| a background `gh run watch` CI watch (steps 9/13, or any re-armed watch) | `hulane_watchdog(id, kind="ci", ci_run_id=<run-id>)` — pass `ci_repository` when known |

- `watchdog_action "arm"`: start the returned `watchdog_command` as ONE background
  Bash task from the main session — never from a subagent — then end the turn. The
  command was already checked by both guards; `degraded=watchdog_command_rejected`
  means the command is not returned and no watchdog starts: continue waiting as
  before and tell the user once.
- `watchdog_action "reuse"`: a live same-kind watchdog already covers this wait —
  start nothing.
- `watchdog_action "none"`: preconditions not met or the watchdog is disabled —
  continue the normal flow; when the reason is not an expected resolution, tell the
  user once that the wait runs without watchdog coverage.

### Wake-up matrix — a background task output starting with HULANE_WATCHDOG

Always re-verify current facts first (checkpoint, `hulane_status`, `gh run list`):
a marker arriving after its wait already resolved, or a watchdog task exiting with
no marker, is "verify, then end the turn in one line" — no redispatch, no timer, no
transition. Every late notification from a still-hanging background watch gets the
same re-verification before any action.

| reason | Action after re-verification |
| --- | --- |
| timer_dead / timer_overdue | Do not ask the user: call `hulane_quota_resume(mode="on_wake", id, timer=<the checkpoint's current timer id, omitting timer when the marker shows timer=none>, session_model)` — same semantics as a HULANE_QUOTA_TIMER wake-up. Insufficient quota re-arms the timer; human gates still stop. |
| dispatch_ttl | Two pieces of evidence from the recorded worktree first: recent file changes (`find <worktree> -mmin -10`) plus `git status` / `git diff`. Fresh activity → do NOT redispatch: call `hulane_watchdog(id, kind="dispatch", extend=true)` to renew the watchdog and keep waiting — at most 2 automatic renewals per dispatch; past that stop auto-renewing and report to the user. Long-stalled → run the single-writer verification first, then redispatch and tell the agent the previous dispatch may not have died and the worktree may hold half-finished work. |
| ci_concluded / ci_ttl / watchdog_max_runtime | Re-verify the run with `gh run list` first, then continue the existing pr_checking/building path (hulane_verify_pr_checks / Build Checker dispatch / the checks_failed retreat) — never flow a transition from the marker alone. |

After a wait resolves, clean up its watchdog background task when convenient — a
leaked watchdog's worst outcome is one no-op wake-up.

### Capability boundary

The watchdog only detects and wakes: it never re-dispatches subagents and never
replaces a guard or state-machine decision (no token, no key, no quota API call, and
it never rewrites `state.json` or checkpoints). A watchdog dying together with the
watched wait (for example a whole-machine restart) is covered by the existing
SessionStart / UserPromptSubmit hint layer — no new layer is added for that.

## After explicit approval

1. Verify Issue remains open and reconcile remote/local state.
2. Comment approval on the Issue.
3. Create/reuse the Work Item's isolated worktree and branch from the current default branch. When an approved prototype exists at `.hulane/designs/<ID>.html`, copy it into the worktree at `docs/designs/<ID>.html` so it ships with the implementation PR.
4. Dispatch Coder with the recorded worktree path; for domain-guideline items (frontend/UI, backend Go) include the relevant guidelines document paths and the derived acceptance criteria in the Coder, Tester and Reviewer dispatch prompts, and when the item carries an approved design_spec include it and the prototype path in those same dispatch prompts. For spec_sync_required items include the approved delta (or its posted path), `affected_capabilities`, and the archive target `openspec/changes/archive/<ID>/` in the Coder dispatch, and the delta scenarios in the Tester and Reviewer dispatch prompts. For backend Go items, also instruct Coder to invoke the `modern-go-guidelines:use-modern-go` skill before writing or editing Go files; when that skill is not installed, tell the user once how to install the companion plugin (marketplace `goland-claude-marketplace`, plugin `modern-go-guidelines`), then dispatch with an explicit fallback note so Coder continues on the backend guidelines and baselines and records the absence in known_risks. On the copy-level fast lane the orchestrator self-implements in the recorded worktree instead of dispatching Coder, under the step-3 conditions and with the honest self-implementation evidence. Before dispatching, run the quota pre-check in "GLM quota pre-check and timer resume" (before_dispatch with a step name such as `coder#1`, then dispatch_done when the Coder returns).
5. Coder complete -> dispatch hulane-tester and hulane-reviewer in the same round. Reviewer is read-only, so parallel dispatch never violates the single-writer rule. On the copy-level fast lane dispatch one merged validator instead — `hulane-tester` with the review duties added to its brief: run the repository check suite and, in the same round, compare the diff against the approved requirements and acceptance criteria, returning one combined verdict with both facets explicit (checks result plus approve/changes_requested). This Tester+Reviewer round is one quota pre-check dispatch (before_dispatch with one step name such as `tester_reviewer#1`, then dispatch_done when the round returns); see "GLM quota pre-check and timer resume".
6. Tester failure caused by implementation or Reviewer changes_requested -> Coder, then re-dispatch both in parallel; the stale sibling result is discarded. On the copy-level fast lane the orchestrator applies the fix itself and re-dispatches the single merged validator; the stale result is discarded and the rework limit stays 3. Every rework dispatch repeats the quota pre-check (the Coder dispatch and the Tester+Reviewer round, each with its own before_dispatch and dispatch_done); see "GLM quota pre-check and timer resume".
7. Only when Tester passed AND Reviewer approved -> Primary Agent commits only related changes, calls `hulane_authorize(git-push)`, and performs one authorized push.
8. Create PR with `gh pr create`; body uses `Refs #<issue>`, never `Closes`/`Fixes`.
9. Call `hulane_verify_pr_checks`. It verifies the exact PR Head SHA and successful `Hulane PR Checks / verify`. Public repositories require GitHub-side enforcement. A private repository without paid branch protection records `control_plane_verified` instead; missing or non-successful checks always block. While the check run is still in progress, wait asynchronously exactly like a tag build: start one background `gh run watch <run-id> --exit-status --interval 30` Bash task — never a blocking call or repeated polling turns — tell the user the checks are running, arm the waiting-state watchdog in the same round (`hulane_watchdog(id, kind="ci", ci_run_id=<run-id>)`; see "Hulane watchdog"), and end the turn; the completion notification continues with `hulane_verify_pr_checks` and the merge gate. A later resume or `hulane_status` that finds the item `pr_checking` first runs one `gh run list` query for the PR branch: a concluded run goes straight to verification, a still-running one re-arms the background watch and calls `hulane_watchdog(id, kind="ci", ci_run_id=<run-id>)` in the same round (see "Hulane watchdog"). A red run surfacing after the merge gate follows the retreat rule instead of any block→resume workaround: while an item sits in `merging` or `waiting_human_merge` and a red run is found on the PR branch with the PR not actually merged yet, record `hulane_transition(checks_failed)` with evidence citing the red run URL — the item returns to `doing` for a Coder redispatch and consumes one rework round as usual. Flaky red runs prefer a rerun first: a rerun that turns green goes through the `hulane_verify_pr_checks` self-loop re-pin instead of the retreat. A high-risk item that retreats re-stops at Gate B (`waiting_human_merge`) after its next `checks_passed` — the old approval stays in history only. When the PR is already actually merged, a red run is never recorded as `checks_failed`: record `pr_merged` and let the build-stage failure path handle it.
10. Low/medium risk under either guard mode proceeds with one merge; high risk stops at `waiting_human_merge` for `/hulane_merge_approve`. Every merge command must include `--match-head-commit <persisted-pr-head-sha>` (state-verified, no token); human approval never bypasses checks.
11. After merge record `pr_merged` with the merged SHA, then split by delivery policy. When the persisted policy is `delivery_required: false` and `skip_allowed: true` (the default), immediately record `policy_skip` with orchestrator actor and evidence citing the Gate A approval record (Issue number, approval_source, delivery_reason), then pass the spec gate and close the exact Issue once (state-verified, no token), record `issue_closed`, and report Done — no human stop. Otherwise STOP at `waiting_tag_confirm` and ask whether to tag; under the on-demand cadence recommend accumulating and shipping via a later batched release with `/hulane_release` (the lightweight no-work-item path). A missing image workflow never authorizes an automatic skip.
12. Spec gate before any Issue close (all three post-merge paths — policy_skip, approve_skip, and approve_tag→image_verified): while the item sits at `waiting_close` with `spec_sync_required: true` and `specs_synced` unrecorded, call `hulane_record_specs_synced(id, actor=orchestrator, evidence=..., specs_commit_sha=<merged_sha>, spec_delta_dir=openspec/changes/archive/<ID>)`. That tool validates the `merged_sha` tree's `openspec/specs/` structure through Git objects (rejecting malformed specs) and records the self-loop event; `gh issue close` is guard-rejected until it succeeds. Exempt items (spec_sync_required false, small items, grandfathered legacy items) skip this step entirely.
13. Tag confirmed via `/hulane_tag_approve <ID> [vX.Y.Z]`: create an annotated tag on the merged SHA (name from the user, else next patch of the latest `v*` tag — state it), push the tag, then wait for the tag-triggered image build asynchronously: start one background `gh run watch <run-id> --exit-status --interval 30` Bash task — never a blocking call or repeated polling turns — tell the user the build is running, arm the waiting-state watchdog in the same round (`hulane_watchdog(id, kind="ci", ci_run_id=<run-id>)`; see "Hulane watchdog"), and end the turn; the session stays usable for other work items while it runs. When the item still sits at `waiting_human_merge` because the user issued this confirmation early, that single explicit human approval covers Gate B plus Gate C: after `hulane_verify_pr_checks` passes, record `approve_merge`, run exactly one merge with `--match-head-commit <persisted-pr-head-sha>` (state-verified, no token), record `pr_merged`, then continue the tag path in the same turn — checks are never bypassed. When the background task completes, check the run conclusion: success dispatches Build Checker; failure records block and leaves the Issue open. If the session ends before the notification arrives, any later resume or `hulane_status` that finds the item `building` first runs one `gh run list` query for the tag: a finished run goes straight to Build Checker, a still-running one re-arms the background watch and calls `hulane_watchdog(id, kind="ci", ci_run_id=<run-id>)` in the same round (see "Hulane watchdog"). Before dispatching Build Checker, run the quota pre-check (before_dispatch with a step name such as `build_checker#1`, then dispatch_done); see "GLM quota pre-check and timer resume".
14. Build Checker downloads both the Actions artifact and GitHub Release `delivery-metadata.json`, independently queries the matching GHCR version/remote manifest, verifies SBOM and provenance attestations, and compares tag commit to merged SHA. Logs alone never prove delivery. Primary Agent calls `hulane_verify_delivery` with both metadata objects and the registry digest.
15. Only when all evidence agrees: record image/tag/digest/SHA/run URL/Release URL and verified registry/SBOM/provenance status, pass the step-12 spec gate, close Issue, mark Done.
16. Skip confirmed via `/hulane_tag_approve <ID> skip`: allow only when `delivery_required: false` and `skip_allowed: true`; record the human confirmation and reason, set `build_status: skipped`, pass the step-12 spec gate, close Issue, mark Done without image evidence. This is the manual override for items already sitting at `waiting_tag_confirm` (for example a session resumed between merge and close); the normal path for skip-allowed items is the automated `policy_skip` in step 11. Abandon confirmed via `/hulane_abandon <ID> <reason>`: only on an explicit human instruction (never as a workaround for a failing build — that is `block`). Apply `hulane_transition(abandon, actor=human:<identity>, evidence=<reason quoting the user's wording>)`; the state machine rejects an orchestrator actor and requires no tester/reviewer/merge/image/spec-sync evidence — the item lands in the terminal `abandoned` state (next_action none) from any non-terminal state, `blocked` and `waiting_tag_confirm` included. An item already bound to an Issue then closes it with exactly one `gh issue close <n> --repo <owner/repo> --reason "not planned" --comment "<reason>"` (state-verified, no token; the guard accepts the `--reason "not planned"` form only from `abandoned` and rejects it from `waiting_close`) and records the `issue_closed` self-loop — it backfills `issue_state: closed` while the status stays `abandoned`, and the step-12 spec gate does not apply (abandonment has no merged tree to validate). An `issue_pending` item has no Issue to close: skip the close, never flush it for abandonment, and report that its `issue_closed` stays rejected until a flush ever binds an Issue.
17. Housekeeping after Done or abandoned: once an item reaches `issue_closed` (done) or `abandoned`, remove its worktree so `.hulane/worktrees/` never accumulates — from the managed repository run plain `git worktree remove <worktree_path>` (never `--force`; a dirty or locked worktree stays and gets reported). For a done item follow with `git branch -d <branch>` (lowercase `-d` refuses unmerged branches). For an abandoned item keep the branch by default so unmerged work stays salvageable; delete it only when the user explicitly asks to discard, with `git branch -D <branch>`. Keep the worktree whenever the item is blocked, the branch holds unmerged commits, or delivery evidence may still be needed; a periodic manual cleanup item is never the remedy.

## On-demand batched releases

Releases are explicit, batched events, not a per-merge ritual — this respects GitHub free-plan quotas (Actions minutes and GHCR storage) on private repositories. Skipped items accumulate on the default branch; a skip-allowed item closes itself via `policy_skip` right after merge, so no per-item confirmation stands between merge and Done. When the user asks to ship, run `/hulane_release vX.Y.Z` — no work item is created; the command shows the merged-PR batch, tags the origin default-branch HEAD (resolved via `git ls-remote --symref origin HEAD`; not always `main`) with a scoped one-use release token pair, and Build Checker verifies the image. To ship one item immediately instead, confirm the tag at that item's own Gate C.

## Done definition

Done requires approval, coder completed, tester passed, reviewer approved (on the copy-level fast lane this dual evidence may come from one merged-validator dispatch), successful PR workflow evidence, a verified GitHub or control-plane merge guard, PR merged, Issue closed, spec sync completed (recorded `specs_synced` with `specs_commit_sha = merged_sha`, or the item exempted/small/grandfathered), and exactly one of: a human-confirmed tag whose image build, GHCR digest, Release metadata, SBOM, and provenance are verified, or a skip with `build_status: skipped` that is either policy-applied (`policy_skip` under the Gate-A-approved persisted policy) or human-confirmed (`approve_skip`).

`abandoned` is a distinct terminal state, not a Done variant: it records a human-confirmed abandonment (step 16) and never satisfies this definition.

## GitHub communication

Use MCP for Work Item Issue creation, canonical state, projection, authorization, and delivery verification. Use `git` only for code/commit plus individually authorized push/tag operations; use read-only `gh` queries for PR/check/Actions facts. PR creation remains the Primary Agent's responsibility. Merge and Issue close are state-verified by the guard. Subagents never perform GitHub writes.

## Obsidian

Obsidian projections are read-only. ALL Obsidian projections MUST live under the target repository's `plan/` directory, never at the repository root: `plan/00_Dashboard/` (`首页.md` entry page, `研发控制台.md`, `研发看板.md`, `需求列表.md` — all pure Dataview views over frontmatter, never hand-written state), `plan/01_Requirements/`, `plan/02_Bugs/`. Machine state stays at `.hulane/state.json`. `plan/` may already contain human-maintained planning documents — never modify or delete them. Prefer keeping projections out of product-code commits by excluding only `/plan/00_Dashboard/`, `/plan/01_Requirements/`, `/plan/02_Bugs/`, and `/.hulane/` in `.git/info/exclude`; never exclude all of `plan/`.

Work item notes follow `templates/obsidian/work-item-template.md`: H1 is `<ID> <中文标题>`; fixed Chinese H2 skeleton 背景/目标/功能范围/非范围/验收标准/Planner 摘要/页面设计（仅 page_design_needed 工单）/规格关联（仅 spec_sync_required 工单）/GitHub/关联/Agent 执行记录; acceptance criteria are checkboxes and may only be checked with code, test, or Actions evidence (spec-carrying items export them from the delta scenarios); relations use `[[wikilinks]]` to other work items; no tags — classification comes from the `type` field plus directory. File names stay stable (`REQ-<issue-number>.md`, `BUG-<issue-number>.md`). Frontmatter is the single record: keep every field current (including spec_sync_required/specs_synced/specs_commit_sha/spec_delta_dir), refresh `updated` on each sync, and query it in views instead of duplicating status in page text. The 规格关联 section records the affected capabilities (wikilinks to the capability spec), the delta path under `openspec/changes/archive/<ID>/`, the recorded `specs_commit_sha`, and the sync status (pending / synced / exempt).
