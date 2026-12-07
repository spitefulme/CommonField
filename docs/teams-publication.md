# Teams Unit 2 source publication

This review branch publishes the full deployed Teams source, not only the final mobile editing fix. It is a pull request, not a merge or a new deployment. Physical iPhone/Brave owner acceptance is still pending. Unit 3, workshops and public self-service remain paused/excluded.

## Source boundary

The accepted source inventory contains 201 files; its SHA-256 is `45ee4b2fb213b4cdceb3e37b671cd7ec111813e5077fa6b6473949e9cf503cc8`. The machine-readable [publication inventory](teams-publication.json) records each deployed file's expected hash, public hash, inclusion or omission and reason. All application files under `src/`, all 24 migrations and the dependency lockfile are unchanged from that accepted source. Existing public licensing, CI and trusted scanner tooling are retained from the current public main branch rather than importing unpublished local ancestry.

Public-only adjustments:

- Preserve the public AGPL package metadata, LICENSE/NOTICE build-context inclusion and runtime-image notices; the older deployed packaging predates those public notices.
- Refresh the README and testing documentation to describe this publication and its remaining acceptance boundary; retain the current public PR-quality documentation instead of replacing it with stale deployed documentation.
- Replace the optional private mobile timing observer with a memory-only observer and add focused coverage. Application/test assertions and five-second mobile test-body limits are not relaxed.
- Omit the Unit 2 native registration policy, its PostgreSQL driver/config, its registration-policy unit tests, and its registered browser spec/config. Those files embed closed native authority or depend on it. Generic Unit 1 disposable integration helpers and portable Unit 2 geometry/session/transport/canvas tests remain. This is not a newly certified portable Unit 2 PostgreSQL/browser harness.
- Ignore private runtime state, dependency symlinks, review trees, test output and private-key files.

Private native grants, protected approval records/questions, audit archives, raw proof, PDFs, snapshots/backups, credentials, cookies and user board data are not part of this publication. The public inventory contains hashes and relative filenames only, not private paths or raw proof.

## Verification and limitations

Fresh public-tree checks: TypeScript no-emit check, ESLint, backend compilation, Vite production build and text-layout asset generation passed using the existing pinned dependency installation. Focused mobile/web tests passed (31), Teams canvas and operator/setup/licence tests passed (17), and deployment-contract tests passed (13). The separate full local ordinary-suite attempt exceeded its 650-second process budget; the full suite is also selected by CI and is not claimed green here. The initial combined local run exceeded its process budget after passing the web/canvas modules; isolated reruns established the results above. The new memory-only observer regression passed separately (1); Compose configuration validation also passed. No test timeout or assertion was increased.

The Vite build emitted its existing browser-externalized `module` warning for HarfBuzz; compilation completed. Fresh Docker installation, PostgreSQL/browser integration and physical-device acceptance were not rerun for this publication. Prior native qualification belongs to the historical accepted runtime, not these modified public documentation/test/packaging bytes.

Gitleaks 8.30.1 scans the complete exported Git index and commit diff, with an exact allowlist for two already-public Sonar issue UUIDs in the historical public accessibility review. They are issue identifiers, not authentication keys; no credential-pattern rule is disabled. A supplemental bounded path/private-account/DSN/key/literal scan reviews synthetic test fixtures separately. No real installation credentials or connection DSNs are required by the source tree.

The existing hosted PR-quality and trusted Sonar workflows are unchanged. They validate source/coverage and do not deploy the app or publish runtime images/packages. This branch has no active checkout hooks. Repository webhook administration is not visible to the publication token; no webhook or automation configuration was changed. Hosted results must be read against the actual PR head; local checks do not imply passing hosted quality or coverage gates.
