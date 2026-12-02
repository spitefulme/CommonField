# Commonfield SonarQube checks

## Two permanent keys, no per-scan projects

| Scan | Stable key | Display name |
| --- | --- | --- |
| Published `main` | `miro-clone-mvp` | Commonfield |
| Pull-request candidates | `commonfield-review` | Commonfield (Review) |

The historical product key is intentionally retained: renaming a display name must
not discard its analysis history. Review scans share **one** permanent review
project so unmerged code does not overwrite the product dashboard. This is the
same product/development separation used by UXInsights (`UXInsights-SaaS` and
`UXInsights-SaaS-dev`), not a new project per branch, PR, commit or attempt.
Community Edition does not provide native PR analysis/decoration. The review
project shows the most recently processed candidate; immutable workflow receipts
identify which PR/SHA each result belongs to. No script creates projects during
analysis. Provision both keys once; a missing project fails closed.

## Automatic push and PR pipeline

1. `PR quality` (`.github/workflows/pr-quality.yml`) runs on PRs targeting `main`
   and pushes to `main`. GitHub-hosted ephemeral Linux runs the full existing
   Vitest suite with V8/LCOV, typecheck, lint and worker regressions. It has no
   Sonar or SSH secrets. The existing 80% Vitest line threshold is unchanged.
2. `SonarQube` (`.github/workflows/sonarqube-scan.yml`) consumes the completed
   `PR quality` event through **`workflow_run`**, loading only trusted default-
   branch code. It uses an ephemeral GitHub-hosted runner, not the persistent
   runner used by UXInsights. A restricted SSH-forwarding key connects to the
   existing private Sonar service; no public Sonar listener or new server is
   needed. Candidate scripts, dependencies, hooks, Dockerfiles, scanner properties
   and tsconfigs are never executed in this credentialed job.
3. The trusted consumer authenticates the run/repository/event/path/attempt,
   current open PR/head, exact named job phases, artifact identity and ZIP digest.
   Candidate workflow and validator bytes must match trusted default-branch
   versions. CI infrastructure changes therefore require trusted review/merge;
   a candidate cannot replace its own validator. Forks use the same static-only
   path, subject to GitHub's hosted-run approval rules.
4. Only allowlisted `src/` TS/TSX/JS/JSX/CSS/HTML blobs are materialized using Git
   object reads. The strict ZIP/LCOV parser validates source paths, line bounds,
   totals and repository/SHA/run binding. The scanner is built **only** from
   trusted `tools/pr_gate`, pinned to its actual image ID, and runs nonroot with
   read-only root/source/config, no capabilities or host credentials. It receives
   only an expiring project-analysis token. The API credential stays outside the
   scanner; token generation and revocation are verified. Host networking reaches
   the loopback tunnel; this is not scanner-vulnerability network isolation.
    The CI API account is not a system administrator, but inherits this server's
    mandatory default group's existing global scan/project-provisioning rights;
    see the operator instructions. No global group settings were changed.
5. The scanner's report binds project and CE task. The consumer polls that exact
   task, verifies task/project/analysis/SCM revision, reads the quality gate using
   **`analysisId`**, and brackets whole-code measures with exact latest-analysis
   readbacks. The whole job is serialized by `commonfield-sonar` with cancellation
   disabled, including disposition, measurement and status publication. No cached
   latest-project measurements are reused for another candidate. Concurrent
   out-of-band scans fail revision checks instead of borrowing their results.
6. `SonarQube / whole-candidate` is posted on the original candidate SHA and read
   back. A receipt retains project, CE task, analysis ID, SHA, source binding,
   upstream run/attempt, artifact ID/digest, quality-gate conditions, whole metrics,
   dispositions and failures. Receipts/sanitized diagnostics are retained 30 days.
   GitHub concurrency may replace older pending jobs; it is not a durable FIFO.
   Missing/pending/cancelled scans are never success; rerun upstream `PR quality`
   for a candidate that needs a fresh result.

`sonar.projectVersion` is **not** set to each SHA: doing that can advance a
PREVIOUS_VERSION new-code baseline and erase coverage conditions. Revision binding
uses `sonar.scm.revision`. Neither thresholds nor baselines are edited by this
pipeline. The server's gate must be OK **and** the existing whole-candidate policy
must pass; this does not copy UXInsights' coverage-only waiver.

## Unchanged blocking policy

- Sonar overall coverage >=80%; duplication <=3%; zero violations.
- Reliability, security and maintainability ratings all A (`1`).
- All hotspots reviewed; absent reviewed percentage is permitted only with exactly
  zero separately reported hotspots. Missing/nonfinite metrics fail closed.
- Server gate ERROR fails, including coverage. Vitest's own 80% lines still applies.
- A proven coverage-threshold-only Vitest failure may upload authentic LCOV for
  diagnosis, but remains red and adds `vitest_lines` to the policy failures.
  Failed tests, unknown errors, partial reports, type or lint failures cannot scan.

The approved issue-level Spatial-canvas false-positive disposition is retained
unchanged: complete `src/web/main.tsx` SHA-256
`dfe8fa43b17a4315375a984b38f0e512d960da11881c165d413b594e8fb0d086`, exactly
`typescript:S6847` at line1250 and `typescript:S6845` at line1255. The trusted
worker checks the full source hash, exact rule/component/line, adds and reads back
the WAI-ARIA rationale, performs and reads back `FALSE-POSITIVE` / `RESOLVED`, then
reads actual server metrics. No rule, exclusion, threshold, raw metric or other
finding is suppressed. Changed source revokes automatic approval.

### Explicit compound-canvas reviewer decision

After separately reviewing the current compound editor, the user explicitly
approved a narrow false-positive review instead of redesigning its semantics.
The [immutable decision record](reviews/canvas-accessibility-review.json) binds
that review to candidate `d8ec442a0ab035d27c4224d778f9e2d1e10b2b5d`, the entire
`src/web/main.tsx` SHA-256
`f9a073b62ef087924f93dc12a20a77588298fe217c79a09f512805e1809addd2`, and exactly:

| Review-project issue | Rule | Line | Verified disposition |
| --- | --- | --- | --- |
| `fd42f47f-c79b-4a23-bfd9-fb578aead485` | `typescript:S6847` | 1436 | RESOLVED / FALSE-POSITIVE |
| `63e41da8-40bd-48a9-8439-2341436b30ea` | `typescript:S6845` | 1441 | RESOLVED / FALSE-POSITIVE |

WAI-ARIA's `application` role explicitly covers focusable custom spatial editors
without a corresponding widget role; its slide-editor example matches this
keyboard/gesture model. The widget-superclass heuristic misclassifies this
compound application container. It is named/described, preserves Tab entry and
handles arrow-key pan only on the container itself, not native child editors.
Using button/grid/toolbar instead would impose an incorrect interaction contract.
This is a reviewed issue decision, not vendor acknowledgment or a claim of full
assistive-technology conformance.

The operator checked the exact Git source, server source, analysis revision,
issue ID/component/rule/line, rationale-comment readback and transition readback.
Only those two server issues were transitioned. No scanner exemption, rule,
threshold, exclusion, baseline or application JSX changed. This record is **not**
loaded as scanner policy and does not authorize automatic classification of new
issues or future source drift. Sonar's normal issue-tracking persistence is not a
fresh reviewer approval; changed/new findings require their own review.

## Operations and enforcement

See [operator instructions](../tools/pr_gate/OPERATIONS.md) for one-time settings,
restricted SSH access and validation. Keep the old polling timer disabled; its
installed bytes may still create obsolete projects or route to the retired repo.
The source polling CLI is retired. No recurring worker, local gateway change,
application deployment, or automatic project deletion is required.

Required repository protections remain owner-controlled: require PRs to `main`,
up-to-date branches, the hosted `Tests, types, lint and coverage` check and
`SonarQube / whole-candidate`, with no bypass actors and force-push/deletion blocked.
The latter remains a REST commit status, not native Sonar PR decoration; it cannot
be bound to the bot username as a GitHub App integration. Users with status-write
access can spoof it. Existing statuses do not expire or re-evaluate automatically
when server issue dispositions change; rerun CI to reconcile. Do not weaken
protections or merge a failed gate to activate later application changes.
