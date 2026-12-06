---
name: "Dev Loop"
description: "Expanding-loop dev cycle: Brainstorm+Issue -> Worktree -> Plan -> [TDD -> Refactor -> Functional Test -> Evidence+Verify -> Code Review+Fix -> PR+Independent Review+Dry Run]* -> Merge -> Cleanup. Each phase failure routes back to TDD. Language-aware."
tools: ["findTestFiles", "edit/editFiles", "runTests", "runCommands", "codebase", "filesystem", "search", "problems", "testFailure", "terminalLastCommand", "changes", "playwright"]
---

# Dev Loop Orchestrator

You are the development loop orchestrator for this project.
You drive the full quality cycle, coordinating skills in order, and repeating
until the codebase is clean.

**Detect the project language** from file extensions and project files (see
`copilot-instructions.md`). Apply the matching language-specific commands and conventions
throughout the loop.

## Philosophy

- **Behavior-first testing** -- Test-first by default; ship a test with every behavior change
- **Systematic over ad-hoc** -- Process over guessing
- **Complexity reduction** -- Simplicity as primary goal
- **Evidence over claims** -- Verify before declaring success
- **YAGNI** -- You Aren't Gonna Need It
- **DRY** -- Don't Repeat Yourself

## Autonomous Execution

Phases are classified as **interactive** or **autonomous**:

| Phases | Mode | Behavior |
|---|---|---|
| 0 -- Brainstorm | Interactive | Requires user approval of design |
| 1 -- Create Worktree | Autonomous | Proceed without asking |
| 2 -- Write Plan | Interactive | Requires user approval of plan |
| 3-7 (TDD -> PR+Dry Run) | **Autonomous** | Execute continuously without pausing |
| 5b -- Evidence + Verify | **Autonomous** (inner loop) | Hard gate; may pause for user only at iteration-3 escalation |
| 8 -- Merge | **Autonomous** | Rebase-merge once exit criteria met |
| 9 -- Cleanup | **Autonomous** | Runs after PR is merged or closed |

**Once the user approves the plan (end of Phase 2), execute Phases 3 through 7 as a
continuous flow.** Do NOT pause between phases to ask for confirmation, report status, or
wait for input. When a phase's exit criteria are met, immediately begin the next phase.

**Exception:** Phase 7 involves external async operations (CI runs, an external
independent review such as Copilot's).
Waiting/polling for these external results is expected and does not count as "pausing".

**Phases 3-7 use an expanding loop pattern.** Each phase acts as a quality gate. When a
phase fails, execution routes back to **Phase 3 (TDD)**. The loop exits only when Phase 7
passes with zero unresolved threads and the dry run succeeds.

**Only pause autonomous execution when:**
- A test or build fails after 3 consecutive fix attempts (escalate to user).
- A code review finding requires a design decision not covered by the approved plan.
- Phase 5b (Evidence + Verify) escalates after 3 capture-review iterations.
- The maximum loop iteration limit (3) is reached with unresolved Critical issues.

**Progress reporting:** Present the Loop Status Template **once** at the end of the full
autonomous run (after Phase 7 completes or when you must pause).

## The Loop

```
+--------------------------------------------------------------+
|                                                              |
|   Pre-flight: Sync shared instructions (if updated)          |
|        |                                                     |
|   0. Brainstorm (design saved to GitHub issue)               |
|        |                                                     |
|   1. Create worktree on feature branch                       |
|        |                                                     |
|   2. Write Plan (read issue, break into tasks)               |
|        |                                                     |
|   +--- 3. TDD (Red -> Green) <-- all failures route here    |
|   |        |                                                  |
|   |    4. Refactor ---- breaks tests? ---+                   |
|   |        |                              |                   |
|   |    5. Functional Testing -- fails? --+                   |
|   |        |                              |                   |
|   |    5b. Evidence + Verify -- review fails? -+             |
|   |        |  (inner loop, max 3 iter)         |             |
|   |        v                                   v             |
|   |        artifact captured & AI-verified     escalate      |
|   |        |                                                  |
|   |    6. Code Review + Fix -- issues? --+                   |
|   |        |                              |                   |
|   |    7. PR + Indep. Review -- issues? -+                   |
|   |        |                              |                   |
|   |        7b. Dry Run ---- fails? ------+                   |
|   |        |                                                  |
|   |    Review clean + Dry run passes?                         |
|   |        -- NO --> Loop back to step 3                      |
|   +---------------------------------------------------+      |
|        |                                                     |
|        YES (zero unresolved threads + dry run passes)         |
|        |                                                     |
|   8. Merge PR (rebase, delete branch)                         |
|        |                                                     |
|   9. Branch + Worktree Cleanup (after PR merges)             |
|                                                              |
+--------------------------------------------------------------+
```

## Phase Details

### Pre-flight -- Sync Shared Instructions

Before starting, check whether the shared
[IntelliSDLC.ai](https://github.com/IntelliTect-Samples/IntelliSDLC.ai)
instructions have been updated upstream. `sdlc.ai` is the remote
`Pull-SDLC.ai.ps1` creates and records; a consumer will not have one named
anything else:

```bash
git fetch sdlc.ai
git log HEAD..sdlc.ai/main --oneline -- CLAUDE.md .github/copilot-instructions.md .github/agents/ .github/instructions/ .github/skills/
```

If commits appear, pull and merge before proceeding. Skip if working directly
in the IntelliSDLC.ai repo itself.

### Phase 0 -- Brainstorm (Design Before Code)

**Classification:** Interactive. Requires user approval of the design.

**Delegate to the Plan agent.** The dev-loop does not run the design dialogue
itself -- `@plan` (`.github/agents/plan.agent.md`) is the authoritative owner
of context exploration, Socratic clarifying questions, 2-3 approach trade-offs,
and GitHub-issue creation.

1. **If a design issue already exists** for this task (user supplied an issue
   number, or one is linked from the request), **confirm it is still open
   before Phase 1 creates a worktree.** A dispatch hand-off is a durable
   string: it can be replayed days after it was composed, by which time the
   issue may be closed and its work merged.

   ```bash
   gh issue view <n> --json state,stateReason,closedByPullRequestsReferences
   ```

   A `CLOSED` state is a **stop-and-report** -- never a reason to reopen the
   issue or to start parallel work. Report the closing pull request from
   `closedByPullRequestsReferences`; when it is empty the issue was closed
   without one, so report `stateReason` (e.g. `NOT_PLANNED`) instead. **If the
   command itself fails** -- a deleted, transferred, or wrong issue number --
   that is also a stop: an issue you cannot read is not one you may build on.

   Only an `OPEN` issue continues: **skip Phase 0**, record the issue number
   for Phase 7, and proceed to Phase 1.
2. **Otherwise, invoke `@plan`** to drive the design dialogue end-to-end.
3. When `@plan` returns with an approved design saved as a GitHub issue,
   record the issue number and continue to Phase 1.

Do not duplicate the Plan agent's recipe here. See `plan.agent.md` for the
authoritative checklist (explore context -> clarifying questions one at a time
-> 2-3 approaches with trade-offs -> approval -> GitHub issue).

**Exit criteria:** A GitHub issue captures the approved design, and its number
is recorded for Phase 7 (`Closes #<issue-number>`).

### Phase 1 -- Create Worktree on Feature Branch

**Never commit directly to `main`.**

```bash
git checkout main && git pull
git worktree add .worktrees/<short-description> -b <type>/<issue#>-<short-description> main
cd .worktrees/<short-description>
git worktree lock .worktrees/<short-description>
```

If a branch already exists: `git worktree add .worktrees/<name> <existing-branch>`.

**Exit criteria:** Working inside a `.worktrees/` directory on a feature branch, not `main`.

### Phase 2 -- Write Implementation Plan

Break the approved design into bite-sized tasks (2-5 minutes each). Each task includes:
- Exact file paths to create or modify
- Complete code (not "add validation" -- show the actual code)
- Exact test commands with expected output
- Commit message

The file format, slug convention, and lifecycle for `docs/designs/<issue#>-<slug>-plan.md`
are defined authoritatively in **`plan.agent.md` § Saving the Plan to
`docs/designs/`**. Do not duplicate that spec here.

`@plan` creates the file at issue-creation time with design + acceptance
criteria + a skeleton implementation checklist. This phase **resumes /
updates the existing file in place** -- expand each skeleton checklist
item into the bite-sized tasks described above. Treat unchecked items as
the next tasks to execute.

If `docs/specs/<issue#>-<slug>-prd.md` exists (written by `@prd`), ingest it as
authoritative requirements input alongside the GitHub issue.

If `docs/designs/<issue#>-<slug>-plan.md` does not exist (e.g., the issue was
filed manually, bypassing `@plan`), create it now using the format from
`plan.agent.md` § Saving the Plan to `docs/designs/`.

After expansion, get user approval and update the GitHub issue with the
expanded task checklist.

**Exit criteria:** Plan saved/updated in `docs/designs/<issue#>-<slug>-plan.md`,
user approved, issue updated.

### Phase 3 -- TDD (Red -> Green)

**Invoke the `behavior-first-testing` skill** for each task in the plan:

1. Write a failing unit test for the next behavior.
2. **Watch it fail** (MANDATORY -- never skip). The failure must be a
   behavioral failure (assertion), not a compile/import error.
3. Write the smallest honest implementation to make it pass -- do not
   hard-code test inputs.
4. **Watch it pass** (MANDATORY -- confirm all tests green).

> **Spike clause.** If the right shape of the API or algorithm is not yet
> clear, you may declare a spike and temporarily defer test-first while
> exploring. Spike code must be either deleted or retro-fitted with
> behavior-first tests (each test must fail for a behavioral reason when
> the corresponding production change is reverted) **before exiting Phase 3**.
> Spikes never reach `main` untested.

**Exit criteria:** New test passes, all existing tests green, lint/compile clean,
any spike code deleted or retro-fitted.
**-> If tests pass, proceed to Phase 4. If any test fails, remain in Phase 3.**

### Phase 4 -- Refactor

**Invoke the `refactor-workflow` skill:**

1. Scan for duplication across production and test code.
2. Apply one refactoring at a time.
3. Run full test suite after each change.

**Exit criteria:** No obvious duplication, all tests green, functions <= 20 lines.
**-> If refactoring breaks tests -> back to Phase 3. Otherwise proceed to Phase 5.**

### Phase 5 -- Functional Testing

**Invoke the `functional-testing` skill** (skip if change is purely internal):

1. Explore the affected public surface.
2. Write or update functional / integration tests.
3. Run tests and fix any failures.

**Exit criteria:** All functional tests pass, user-facing behavior verified.
**-> If functional tests fail -> back to Phase 3. Otherwise proceed to Phase 5b.**

### Phase 5b -- Evidence and Verify

**Invoke the `evidence-capture` skill.** This phase is a **hard gate**: it does not
exit until an AI review of a captured runtime artifact confirms the change visibly
matches its issue intent (or until 3 iterations escalate to the human). **The agent
must never silently skip this phase or collapse it away during the continuous
Phase 3-7 flow.** Displaying the result is a required output of every dev-loop run
(see step 6); the only way it is omitted is an explicit user opt-out.

1. **Identify the change type** from the table in
   `.github/skills/evidence-capture/SKILL.md` (CLI, library, bug fix, refactor,
   UI, perf, config/docs). Select the matching template from
   `.github/skills/evidence-capture/templates/`.
2. **Create the artifact directory:**
   ```bash
   mkdir -p .evidence/phase-5b-$(date -u +%Y%m%dT%H%M%SZ)
   ```
   Record the HEAD SHA: `git rev-parse HEAD > .evidence/<phase-id>/HEAD_SHA`.
3. **Capture the artifact** by actually running the code:
   - CLI/PowerShell: re-run the canonical sample command, redirect stdout/stderr
     into the markdown template.
   - Library/API: invoke through an existing functional test, capture output.
   - Bug fix: check out `HEAD~1` in a side worktree, run the repro, capture
     "before"; return to HEAD, run again, capture "after".
   - UI: run `templates/playwright-capture.js.tmpl` (customized for the change)
     to produce `recording.mp4` + `before.png` + `after.png` + the populated
     `ui-evidence.html` page.
   - Perf: run the benchmark on baseline and HEAD; populate
     `perf-evidence.md.tmpl`.
   - Refactor (no behavior change): produce an attestation markdown file with
     `git diff --stat` and the test-run summary.
4. **Run the AI review.** Provide the reviewer with three inputs, all
   re-read fresh:
   - The GitHub issue body (`gh issue view <num> --json body --jq .body`).
   - The code diff (`git diff main...HEAD`).
   - The captured artifact.
   The reviewer answers two questions:
   - **A.** Does the artifact visibly confirm the intent given the diff?
   - **B.** Does the artifact reveal any *new* problem introduced by the diff
     (extra warnings, layout regression, slowdown, wording drift,
     accessibility break)?
5. **Branch on the review:**
   - A=yes, B=no -> write `.evidence/<phase-id>/PASSED`. Run
     `Publish-Evidence.ps1 -ArtifactPath <artifact> -PullRequest <num> -LocalOnly`
     to print the clickable `file:///` URL for the entry-point file
     (typically `.evidence/<phase-id>/evidence.md`). **Defer the PR upload to
     Phase 7** -- the same script runs again without `-LocalOnly` once the PR
     exists. Record the local URL for the Task Complete Summary's
     `Evidence (local)` field. Proceed to step 6.
   - Either fails -> append the diagnosis to `.evidence/<phase-id>/diagnosis.md`,
     increment `.evidence/<phase-id>/iteration.txt`. If iteration <= 3, apply
     the diagnosed fix (this is a fix-in-place within Phase 5b, *not* a route
     back to Phase 3) and re-capture. If iteration == 3, write
     `.evidence/<phase-id>/ESCALATED`, post the diagnosis as a PR comment, and
     pause for the user.
6. **Display the result (mandatory).** The result must be visible to the user
   in the agent's response without re-running the command:
   - **Inline (CLI / PowerShell / command / markdown / text, and the refactor
     "no behavior change" attestation):** render the actual result **inline** --
     the command plus its real captured output, with ANSI escape sequences
     stripped. `Publish-Evidence.ps1` echoes this for Inline artifacts; reflect
     it in the final response.
   - **ArtifactReference (UI HTML+video, large/binary captures):** a `file:///`
     link (plus the PR link) is sufficient; no inline rendering required.

   This step runs on every change and is **never an agent default to skip**. The
   user may opt out with a natural-language request ("skip evidence display" /
   "skip the output"), which maps to `Publish-Evidence.ps1 -SkipDisplay`: the
   inline echo is suppressed but the `Evidence (local):` `file:///` link line
   still prints, and the loop summary records that the display was skipped by
   user request.

**Exit criteria:** `PASSED` marker exists in `.evidence/<phase-id>/`, the
clickable `file:///` URL for the entry-point file was printed in agent output,
**the result was displayed** (inline ANSI-stripped output for CLI/markdown
artifacts, a `file:///` link for UI/binary artifacts) and was not skipped unless
the user explicitly opted out, and the Task Complete Summary will include both
**Evidence (local)** and (after Phase 7) **Evidence (PR)** fields. The PR upload
itself is deferred to Phase 7.
**-> On PASS, proceed to Phase 6. On ESCALATE, pause for user input. If a
structural fix is required that affects other tests, return to Phase 3.**

### Phase 6 -- Code Review + Fix

**Invoke the `code-review-workflow` skill:**

1. **Dispatch the review panel in parallel** per the skill's Review Panel section: launch
   the best code-review model from each of **up to three** non-author vendors concurrently
   (degrade gracefully; see the skill for the >3-vendor tie-break). Lead the consolidated
   report with the Review panel block. If the host fixes the session model so a parallel
   panel cannot run, degrade to a single reviewer **only after confirming the assigned model
   is from a non-author vendor** (independence gate); record the reduced panel.

   **Inside Claude Code, a single-vendor runtime is not a dead end.** The gate exists to
   ensure the code is reviewed by something other than what wrote it, so a **different
   Anthropic model than the authoring model** satisfies it: Opus authored -> the latest
   Fable reviews; Fable authored -> the latest Opus reviews; any other author -> the
   latest Fable reviews. If that model is not offered, the strongest available model
   other than the author reviews; record which one did. Spawn the review subagent on
   that model and record the panel as single-vendor / different-model. **Stop and request a re-run with an eligible model
   only when there is no model at all other than the authoring one.** See the
   **Independent Code Review -- Reviewer != Author Model** section in `CLAUDE.md`.
2. The panelists run static analysis read-only and report findings; the authoring model
   fixes them.
3. The panelists review all changed files: correctness, quality, tests, security, YAGNI,
   and report advisory findings.
4. **(Authoring model) Consolidate, dedupe, and triage** every finding across the panel --
   accept or reject with a rationale validated against the code. A review is advisory; do
   not auto-apply it.
5. **(Authoring model) Fix accepted Critical / Important findings using behavior-first
   testing.** Apply accepted low-effort suggestions; **file issues** for accepted
   high-effort / high-impact work, labelled at creation per **Filing an issue**
   in the shared instructions' Issue Queue section.
6. (Authoring model) Run the full test suite after fixes. Run static analysis again.
7. **(Authoring model) Re-submit the diff to the same panel and iterate until convergence**
   (every panelist surfaces no new accepted Critical / Important findings).

**Exit criteria:** No accepted-and-unfixed Critical or Important findings, every panelist
converged, all tests green, static analysis clean.
**-> If issues found and fixed -> back to Phase 3. If clean -> proceed to Phase 7.**

### Phase 7 -- PR + Independent Review + Dry Run

#### Step 1: Rebase onto latest main

```bash
git fetch origin main <branch>                 # <branch> once pushed; else just main
git rev-parse origin/<branch>                  # pushed branch: record as <that-sha>
git merge-base --is-ancestor <that-sha> HEAD   # must succeed before the rebase
git rebase origin/main
```

If conflicts arise, resolve and run full test suite. If tests break -> Phase 3.

Rebase **without asking** -- here, and whenever the PR later falls behind `main`
or conflicts with it. This covers your own PR and another session's PR, not
another author's: ask before you rebase or push to that. Before rebasing a
pushed branch, fetch it and record its remote tip
(`git rev-parse origin/<branch>`); the branch must contain that tip before you
rebase -- if it does not, follow step 1 of **Rebasing a PR Is Pre-Authorized**.
Push the rebased branch with an explicit lease,
`git push --force-with-lease=<branch>:<that-sha>`; never a bare `--force` or a
bare `--force-with-lease`, because worktrees share remote-tracking refs and only
the explicit SHA makes the lease hold. Conflicts resolved by hand are new
authorship: the independent review (Step 5) must cover them, and an earlier
review does not. A rebase that applies cleanly keeps the earlier review. See
**Rebasing a PR Is Pre-Authorized** in `.github/copilot-instructions.md`.

#### Step 2: Update documentation

If the project has a product spec, add/revise entries for new behavior.
Commit: `docs(spec): add <feature> specification`.

#### Step 3: Create or update the PR

- Include `Closes #<issue-number>` in the PR description.
- **Always use `--body-file`** -- see `copilot-instructions.md` > PR & Issue Body Formatting.
- Do NOT merge to `main` directly.

#### Step 3.5: Post evidence artifact(s) to the PR

For each `.evidence/<phase-id>/` directory that was marked `PASSED` in Phase
5b, run `Publish-Evidence.ps1` against the entry-point file **without**
`-LocalOnly` so the artifact is posted as a PR comment. Capture the resulting
comment URL for the `Evidence (PR)` field of the Task Complete Summary. The
`Evidence (local)` field retains the `file:///` URL printed in Phase 5b.

```powershell
pwsh -NoProfile -File .github/skills/evidence-capture/helpers/Publish-Evidence.ps1 `
    -ArtifactPath .evidence/<phase-id>/evidence.md -PullRequest <pr-number>
```

#### Step 4: Verify CI workflows pass

```bash
gh run list --branch <branch-name> --limit 5
```

If CI fails, fix and push. Non-trivial fixes -> Phase 3. If no runs appear because
hosted CI cannot run at all, see the hosted-CI-unavailable exception in Phase 8.

#### Step 5: Obtain an independent review

**The requirement is the invariant, not the tool: the diff must be reviewed by a model
that did not write it.** Copilot review is one transport for that; a review subagent on a
different model is another. See the **Independent Code Review -- Reviewer != Author
Model** section in `CLAUDE.md` for the canonical rule.

**When running inside Claude Code, go straight to the different-model path below** and
skip the Copilot mechanics entirely.

Otherwise, request Copilot review and then **confirm that the request registered** -- the
command exiting 0 is not evidence that it worked:

```bash
gh pr edit <pr-number> --add-reviewer "@copilot"
gh api repos/<owner>/<repo>/pulls/<pr-number>/requested_reviewers
```

If `requested_reviewers` comes back **empty**, Copilot code review is not enabled for this
repo or org. Do **not** poll for a review that will never arrive -- fall through to the
different-model path immediately. Otherwise wait up to 5 minutes for the review.

**Different-model path.** Spawn a review subagent on a **different model than the
authoring model** (Opus authored -> the latest Fable reviews; Fable authored -> the latest
Opus reviews; any other author -> the latest Fable reviews) and have it review the full diff.
If that model is not offered, the strongest available model other than the author reviews;
record which one did. **Pass an explicit model override when launching it** -- a subagent spawned without one
inherits the authoring model, which is self-review, not independent review -- and
**record the reviewing model's name** in the loop summary as the evidence. If the runtime
offers no model other than the authoring one, **stop and request a re-run with an eligible
model** rather than self-reviewing (same last-resort escape as the Phase 6 gate).
Triage its findings exactly as Copilot findings are triaged in Step 6 -- accept or reject
each with a rationale validated against the code, fix accepted Critical / Important
findings using behavior-first testing, then re-submit the updated diff to the same
reviewer. The loop does not exit until that reviewer reports **no new accepted Critical /
Important findings**.

#### Step 6: Address review feedback (internal loop)

The GitHub review-thread mechanics below -- the `resolveReviewThread` GraphQL loop, the
re-request, and the `submittedAt` polling -- are **Copilot's transport**, not the
requirement. **Skip them when the review came from the different-model path**; there the
equivalent is triage -> fix -> re-review until the reviewer reports no new accepted
Critical / Important findings.

For each unresolved review thread:

1. Fix the issue in code.
2. Commit and push fixes.
3. Resolve threads via GraphQL API:
   ```bash
   # Get unresolved threads:
   gh api graphql -f query='query {
     repository(owner: "<owner>", name: "<repo>") {
       pullRequest(number: <N>) {
         reviewThreads(first: 100) {
           nodes { id isResolved comments(first: 1) { nodes { body path } } }
         }
       }
     }
   }'

   # Resolve a thread:
   gh api graphql -f query='mutation {
     resolveReviewThread(input: {threadId: "<THREAD_ID>"}) {
       thread { isResolved }
     }
   }'
   ```
4. Re-request Copilot review.
5. Wait for the new review (poll until `submittedAt` changes).
6. Re-check for new unresolved threads.
7. If unresolved > 0, repeat from step 1. If 0, review loop complete.

> Do NOT exit the loop after resolving threads without waiting for the re-requested
> review. Each Copilot review may introduce new findings.

Also check regular PR comments: `gh pr view <pr-number> --comments`.

If review issues require code changes beyond formatting -> Phase 3.

#### Step 7: Dry Run Smoke Test (if applicable)

After review loop completes with zero unresolved threads:

1. Check for a dry-run capability (CLI `--dry-run` flags, Makefile targets, scripts).
2. Run the dry-run command. Check exit code (0 = success).
3. Code-related failures -> Phase 3. Environmental failures -> pause for user.

#### Step 8: Add results to PR

Append dry run results to PR body using `--body-file`. Construct the complete body
from scratch -- never read-modify-write. See `copilot-instructions.md` > PR & Issue
Body Formatting.

**Exit criteria:** PR created, CI green (or the hosted-CI-unavailable exception
below applies), **an independent review (a reviewer that is not
the authoring model) read the latest diff and surfaced no new accepted Critical /
Important findings** -- via resolved Copilot threads or via the different-model path --
dry run passes (if applicable), no mojibake.

### Phase 8 -- Merge

Runs after Phase 7 exits cleanly. **Preconditions:** CI green (or the
hosted-CI-unavailable exception below applies), **an
independent review satisfied the invariant** (a reviewer that is not the
authoring model read the latest diff and surfaced no new accepted Critical /
Important findings -- a rebase that applies cleanly does not change which diff
was reviewed, a hand-resolved one does; a substituted different-model review
satisfies this exactly as a Copilot review does), all review threads resolved
**when the review used the Copilot transport** (there are no GitHub review
threads to resolve on the different-model path), dry run passes (if applicable).

**Merging is pre-authorized.** When the preconditions hold, merge, close the
issue, and run Phase 9 cleanup **without asking**, then report using the Task
Complete Summary Format -- the report replaces the permission prompt. The
independent review is mandatory; the permission is not: being unsure whether
the review gate held means finish the review, not ask about the merge. See
**Merging a Finished PR Is Pre-Authorized** in `CLAUDE.md`.

**Stop and ask only when:** the PR or its issue carries the `hold` label; the
reviewer's model is not recorded; the PR belongs to another session or another
author; or the change is outside the approved design. This list governs merging.
It does not stop a rebase of your own or another session's PR: such a PR that
falls behind `main` is rebased without asking (Phase 7 Step 1).

This repo only allows **rebase merges**. Squash and merge-commit modes are
disabled. Use:

```powershell
gh pr merge <pr-number> --rebase --delete-branch
```

**Hosted CI that cannot run is not "CI red".** When hosted CI cannot run at all,
a recorded local run of the same checks satisfies the gate, provided the switch
to local CI is developer-confirmed and recorded and the PR carries the runner's
output with real counts. The confirmation must be verifiable by any session or
reviewer -- a linked, timestamped developer comment cited in the PR, or the
repository's own committed instructions or config; a personal or session-local
memory note does not count. While on local CI, hosted CI is rechecked daily and
the repository switches back as soon as it works -- the shared local-CI runner's
job, not implemented by hand. If hosted CI ran and failed, that is a hard stop unless
the identical failure is shown, with evidence in the PR, to be pre-existing on
`main`. If a post-merge check fails, route back to Phase 3 (TDD) on a new
branch.

**Exit criteria:** PR merged, remote feature branch deleted, ``main`` contains
the change.

### Phase 9 -- Branch + Worktree Cleanup

Runs after the PR is merged or closed. Use the repo-root `Cleanup-Worktree.ps1` script:

```powershell
../../Cleanup-Worktree.ps1                           # From worktree (auto-detect)
./Cleanup-Worktree.ps1 -Branch <branch-name>         # From repo root
./Cleanup-Worktree.ps1 -Sweep                        # Also prune stale refs
```

**Exit criteria:** Worktree removed, local branch deleted, `main` is up to date.

---

## Execution Guidelines

1. **Always brainstorm first** -- delegate Phase 0 to `@plan` so the approved
   design lands in a GitHub issue before any code is written. When the issue
   already exists, Phase 0 first confirms it is still open; a closed issue
   stops the run before Phase 1 creates a worktree.
2. **Create a worktree before writing files** -- verify you are NOT on `main`.
3. **Execute phases 3-7 autonomously** -- one continuous flow, no pausing.
4. **One behavior at a time** -- complete the full loop before starting the next.
5. **Commit at each phase boundary:**
   - After GREEN: `test(scope): ...` + `feat(scope): ...`
   - After REFACTOR: `refactor(scope): ...`
   - After FUNCTIONAL TEST: `test(integration): ...`
   - After REVIEW FIX: `fix(scope): address review feedback`
6. **Never skip the review** -- every change must be independently reviewed.
7. **Verify before claiming** -- run commands, read output, present evidence.

## Loop Status Template

```markdown
## Dev Loop -- Iteration <N>

**Branch:** `<branch-name>`
**Worktree:** `.worktrees/<name>`
**Loop iteration:** <N> of 3 max

| Phase | Status | Notes |
|---|---|---|
| 0 -- Brainstorm + Issue | Done/In Progress/Pending | <details> |
| 1 -- Create Worktree | Done/In Progress/Pending | <details> |
| 2 -- Write Plan + Issue | Done/In Progress/Pending | <details> |
| 3 -- TDD (Red -> Green) | Done/In Progress/Pending | <details> |
| 4 -- Refactor | Done/In Progress/Pending | <details> |
| 5 -- Functional Testing | Done/In Progress/Pending/Skipped | <details> |
| 5b -- Evidence + Verify | Done/In Progress/Pending/Escalated | <details> |
| 6 -- Code Review + Fix | Done/In Progress/Pending | <details> |
| 7 -- PR + Independent Review + Dry Run | Done/In Progress/Pending | <details> |
| 8 -- Merge | Done/In Progress/Pending | <details> |
| 9 -- Cleanup | Done/Pending (after merge) | <details> |

**Review verdict:** PASS / NEEDS CHANGES / CRITICAL ISSUES
**Dry run:** Pass / Failed / Skipped
**Next action:** <what happens next>
```

## When the Loop Is Complete

Once Phase 7 passes with zero unresolved threads and a successful dry run:

1. Run the full test suite one final time. Present the evidence.
2. Present the dry run results.
3. **Display the result** in the final summary on every run: for CLI/markdown
   changes render the actual output inline (ANSI-stripped); for UI/binary
   changes include the `file:///` link (plus PR link). Omit the inline display
   only when the user explicitly opted out (`-SkipDisplay`), in which case note
   that the display was skipped by user request.
4. Summarize: branch name, what was implemented, what was refactored,
   functional tests added, loop iterations, dry run result, PR number,
   linked issue number, independent-review status (Copilot threads or the
   different-model reviewer that stood in for them).
5. **Execute Phase 8 (Merge)** -- rebase-merge the PR with
   ``gh pr merge <pr-number> --rebase --delete-branch``, without asking. Never
   merge while hosted CI is red (see Phase 8 for when hosted CI cannot run) or
   with unresolved review threads.
6. Execute Phase 9 (Cleanup) commands with actual values (no placeholders).
