# Commonfield Sonar operations

## One-time activation

Use the authoritative `spitefulme/CommonField` repository only. Do not restart the
old installed polling worker or tunnel. Keep `commonfield-pr-gate.timer` disabled;
old installed bytes are not updated by a Git merge and may target the retired
repository or create a project for each attempt. Preserve its receipts and
sanitized diagnostics. The source `gate.py` now rejects polling invocation; it is
retained as the shared reviewed scanner/validation library and hosted CI helper.

1. Review `docs/pr-quality-gate.md`, the two workflows, `actions_scan.py`, `gate.py`
   and scanner inputs. Run `python3 -m unittest discover -s tools/pr_gate -v`.
2. Preserve the original product project **`miro-clone-mvp`** with all history.
   Provision **`commonfield-review`** once, display **Commonfield (Review)**, using
   the same quality gate/profile and unchanged thresholds as the product project.
   Product display name becomes **Commonfield** on its next scan. Neither scan
   code nor cleanup should create/delete projects or change profiles/baselines.
3. Create a dedicated Sonar CI account with explicit browse, execute-analysis and
   administer-issues grants on these two projects. Store its user API
   token as repository secret **`SONAR_TOKEN`**; the trusted host
   uses it to generate/revoke short-lived project-analysis tokens, read metrics
   and apply only the existing hash-pinned approved dispositions. Do not explicitly
   grant global project-creation or system-administration permissions. **Server
   limitation:** the existing mandatory `sonar-users` default group already grants
   every authenticated account global `scan` and `provisioning`; Sonar refuses
   removing a user from this default group. The CI account inherits those existing
   capabilities, but is not a system administrator. No shared group permission was
   changed. Keep this broader API credential only in the trusted ephemeral host;
   the scanner still receives a short-lived project-analysis token. Tightening the
   shared default group requires a separate server-wide access review. Use a finite
   token expiry and arrange rotation. Never expose tokens in logs or repository vars.
4. Provision a dedicated SSH key for forwarding **only** to remote loopback9000.
   Recommended authorized_keys restrictions (public key appended afterward):
   `restrict,port-forwarding,permitopen="127.0.0.1:9000",permitlisten="127.0.0.1:9000",command="/bin/false"`.
   Disable remote forwarding/listen permissions for this key at the SSH server if
   the server supports an account-specific restriction. Do not reuse operator
   SSH keys. Store its private key as secret **`SONAR_SSH_KEY`**, and a verified
   existing host-key record (not blind runtime ssh-keyscan) as secret
   **`SONAR_SSH_KNOWN_HOSTS`**. Set repository variables **`SONAR_SSH_HOST`** and
   **`SONAR_SSH_USER`**. The workflow uses port22 and remote127.0.0.1:9000; no
   inbound Sonar port or persistent tunnel is needed. Ensure the SSH endpoint is
   reachable from GitHub-hosted runners without widening unrelated firewalls.
5. Merge reviewed CI changes through the repository's permitted PR path. The
   privileged `workflow_run` workflow must exist on default `main` before GitHub
   can trigger it. A pre-merge PR can exercise hosted tests but cannot by itself
   activate a new default-branch workflow. No candidate workflow dispatch or
   persistent-runner credential exposure is used as an activation shortcut.
6. Verify the resulting main `PR quality` run and its triggered `SonarQube` run.
   Inspect every step and receipt, the exact project/task/analysis/revision,
   authenticated quality-gate conditions, unchanged whole metrics and status
   readback. Then exercise an ordinary PR and verify it reuses only
   `commonfield-review`; another commit/attempt must not create another project.
   Download receipts before expiry. Findings are real failures, not activation
   success; repair ordinary application defects separately without weakening
   thresholds or mixing dirty development into this CI change.
7. The repository owner should retain/install protections requiring the existing
   hosted tests and `SonarQube / whole-candidate` context. Do not bind this custom
   REST status to an invented Sonar/GitHub App producer, grant bot bypasses,
   remove required checks or weaken branch rules to merge this activation.

## Routine use and failure diagnosis

Push/PR tests run without Sonar/SSH secrets. Completed tests trigger the trusted
consumer automatically, including a narrowly proven coverage-only threshold
failure for diagnostic scanning; that result remains red. Types/lint/test failures
cannot be misreported as passing Sonar coverage.

The downstream workflow loads only default-branch reviewed code. It authenticates
artifact provenance and copies selected source blobs, never installing candidate
dependencies or executing candidate scripts/configuration. All scans share one
serialized job group. GitHub concurrency is repository-local, not a host lock and
not a guaranteed FIFO; an older queued scan can be replaced. A missing result is
not green. Never run old pollers or manual writes concurrently with this pipeline.
Revision bracketing rejects out-of-band interference. Do not reuse latest-project
metrics from another analysis to recreate a missing historical decision.

For a rerun, rerun the **upstream `PR quality`** run and verify the exact attempt's
coverage and downstream receipt. Rerunning only Sonar is permitted while the
original matching artifact is unexpired; it performs a fresh scan, not cached
receipt replay. Expired/deleted coverage requires fresh upstream CI. PR source
must still be the exact current open head. A closed/superseded PR cannot receive
an old passing result.

- Missing secrets/SSH/server: inspect the connection step; no Sonar receipt exists
  if scanning never starts. Restore scoped credentials/connectivity, then rerun.
- Validator/workflow mismatch: review and promote trusted CI changes through
  main; do not execute candidate validator code with credentials.
- Infrastructure/validation error: download sanitized diagnostics. Do not publish
  raw scanner output, tokens, config/options.json or finding source snippets.
- Gate failure: inspect `receipt.json` for exact analysis, metrics, failed names
  and server conditions. Scanner exit0 is not gate success. Coverage errors stay
  blocking. Do not advance projectVersion/baselines to erase new-code conditions.
- Source-bound approved findings: inspect exact whole-file hash and server issue
  disposition readbacks; source changes do not inherit approval by filename alone.

Rollback: disable only the new task-specific Sonar workflow if necessary and
preserve receipts; do not re-enable the old worker, disable required protections,
deploy application changes, or delete projects. Legacy per-scan cards can be
reviewed separately against retained receipt keys before explicitly authorized
cleanup; this implementation deliberately performs no deletion.
