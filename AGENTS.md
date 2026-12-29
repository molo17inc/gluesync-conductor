# AGENTS.md

**Shared entrypoint for every AI coding agent and every reviewer of this repository**, people included.

This file is the one home of the rules: how code is written here, what a review checks, the self-review before a merge
request, the gates and the release steps. Other files point here and keep only what is specific to them:
[`README.md`](README.md) holds what Conductor does, its API and the environment variables of each behaviour,
[`sandbox/README.md`](sandbox/README.md) how to run the sandbox and its profiles,
[`packages/gluesync-conductor/contracts/README.md`](packages/gluesync-conductor/contracts/README.md) the rules of the
diagnosis contract, and `packages/gluesync-conductor/docs/` the Swarm, Podman and release-channel behaviour.

The rules follow those of `gluesync-kotlin`, written for TypeScript: where a rule there has no counterpart here it is
left out, and where Conductor has its own risks (it rewrites customers' compose files, recreates their services, updates
itself, and runs on Compose, Swarm, Podman and Windows) they are added. References such as `!160` are merge requests of
this project.

---

## Conventions

- **Language**: everything committed is English: code, comments, documentation, commit messages, merge request
  descriptions and review comments.
- **Layout.** A Yarn 4 workspace (`yarn@4.6.0`, Plug'n'Play, `.pnp.cjs` and `.yarn/cache` committed). The service is
  `packages/gluesync-conductor` (Fastify 5, TypeScript 5.8, `strict`). `packages/gluesync-sdk` (the Core Hub handshake
  SDK) and `packages/gluesync-logs-uploader` are git submodules; `packages/gluesync-sdk-client` wraps the SDK;
  `packages/scripts` holds the build script (`buildService`). Node 24 (`.nvmrc`, the CI image `node:24.22.1-alpine`).
- **One helper per folder**: `helpers/<name>/<name>.ts` with a default export, its types in `<name>.model.ts` and its
  tests in `<name>.spec.ts` next to it. Test doubles shared by several specs live in `src/testing/`.
- **Settings come from environment variables** with a default in the code. A new variable, or a changed default, is
  documented in the same merge request: in the README section of its behaviour, or in the
  `packages/gluesync-conductor/docs/` page of its mode (Swarm, Podman, release channels). Many older variables are not
  documented; that is not a reason to leave a new one out.
- **A behaviour that changes what an existing installation does has its off switch**, and the merge request names it:
  an environment variable (`UPDATE_PIPELINE_MAINTENANCE=false`, `COREHUB_KEEPALIVE_INTERVAL_SECONDS=0`) or, for a heal
  of existing installs, an opt-out label `com.molo17.conductor.<feature>=false` on the service it touches
  (`error-pages`, `courier-inbound`, `monitoring-gate`). A behaviour meant only for testing is gated behind Core Hub dev
  mode and fails closed (!191).
- **Comments say why**, only where the code does not show it. A function whose contract is not obvious from its name
  gets a doc comment that says what it guarantees (see `runStartupHeals`, `runAsContainerActionWhenFree`).
- **Commit messages and merge request titles follow Conventional Commits** with a scope when one fits (`fix(update): …`,
  `feat(heal): …`, `fix(corehub-keepalive): …`, `fix(windows): …`, `test(sandbox): …`, `ci: …`, `docs: …`,
  `chore(docker): …`), with the ticket key in the title or the description when there is one (`GS-1499`, `GS-1485`).
  Release merge requests are titled `Release Conductor X.Y.Z`.

## Build and test

From the repository root: `git submodule update --init`, then `yarn install`, `yarn build`, `yarn lint`,
`yarn type-check`, `yarn workspace gluesync-conductor test:coverage` (or `yarn test` inside
`packages/gluesync-conductor`). The sandbox (`sandbox/`, see its README) runs the real Conductor against a fake Docker
kit: `node run.mjs up`, `node run.mjs iterate --profiles <profile>`, `node run.mjs down --purge`;
`sh ci/sandbox-job.sh` reproduces a CI shard.

## TypeScript coding rules

ESLint (`base-ts.eslintrc.cjs`: airbnb-base, `@typescript-eslint/recommended`, `functional/lite`, Prettier through
`eslint-plugin-prettier`) and `tsc --noEmit` run in the `quality` job; Sonar checks part of the rest on new code (see
[Quality gates](#quality-gates)); the review checks what is left. Apply them to every line you add or change, not only
where a tool points.

| Rule | Instead of | Write | Checked by |
|---|---|---|---|
| Prettier formatting (`.prettierrc`: single quotes, trailing commas, 80 columns) | hand formatting | `yarn lint:fix` | ESLint (`prettier/prettier`), fails `quality` |
| Braces on every block | `if (x) return;` | `if (x) { return; }` | ESLint `curly`, fails `quality` |
| No mutation, no `let` | `let n = 0; n++`, `obj.x = y`, `arr.push(v)` in product code | `const`, spread, `reduce`; a `Map` cell for state that has to change (`settled` in `runAsContainerActionWhenFree`) | ESLint `functional/*` (lite), fails `quality`; a local `eslint-disable-next-line` with its reason is accepted where a loop or cell is clearer (!171) |
| Log through the process logger | `console.log`, `console.error` | `getLogger()` (`utils/logger.ts`): its lines reach the Conductor log file that survives a recreate and is collected by support (!167). `console.*` left in `utils/ssl.ts`, `gluesyncSdkClient.ts` and a few helpers is pre-existing | review |
| A log line names its component | `logger.info('done')` | `logger.info('[courier-inbound] nothing to change')`: the bracketed tag of the helper, `warn` for a state Conductor changed on its own (!160) | review |
| A caught error is `unknown` and narrowed | `catch (e: any) { e.message }` | `error instanceof Error ? error.message : String(error)` | review |
| Files Conductor owns are written atomically | `fs.writeFile` on a compose, stack, env or proxy file | `writeComposeFile` (validates, writes through `safeWriteFile`, refreshes the last-good copy) or `safeWriteFile` (temp file, fsync, rename, free-space check) | review, the sandbox disk profiles and `enospc` test |
| Windows paths as raw strings | `'C:\\opt\\gluesync'` | ``String.raw`C:\opt\gluesync` `` (!140, !151) | Sonar |
| `RegExp.exec`, linear regexes | `str.match(re)`; a backtracking regex on a file or answer Conductor reads | `re.exec(str)` (c44bd81); `findLastIndex` or a parser instead of a super-linear regex (!142) | Sonar |
| Small functions | one handler with every branch | cognitive complexity at most 15: split by step (!135, !139) | Sonar |
| `Set.has` for membership | `array.includes` on a constant list in a hot path | a module-level `ReadonlySet` (!150) | Sonar, review |
| One constant per magic value | a label key, header, path or timeout written in two places | one exported constant (`OPT_OUT_LABEL`, `STARTUP_HEAL_ACTION`, `RETRY_AFTER_SECONDS`) | review |
| Readable names | `r`, `tmp`, `res2` for a value that lives more than three lines | `reply`, `composeJson`, `runningImage` | review |

## Review rules

These rules apply to every review, human or AI, of the merge request and of the lines it adds. The
[TypeScript coding rules](#typescript-coding-rules) apply too. How a review is run is in
[Reviewing a merge request](#reviewing-a-merge-request).

- **No operation moves a service to an older image.** Core Hub migrates its database one way: an older tag crash-loops
  (`A migration from 50 to 49 was required but not found`). An update, a restart, a rollback target or a heal compares
  tags only through the shared comparators (`compareImageTags` in `helpers/imageTagOrder`, `compareReleaseVersions` in
  `helpers/releaseChannel`, `conductorUpdateRefusal` for Conductor itself), handles `X.Y.Z.N`, `X.Y.Z.N.<commit>`, the
  `-debian` and `-win-nanoserver-*` variants and `develop`, and treats an unordered pair as a refusal, not a guess
  (!191, ef4a9a7). The compose file may name a stale tag (updates made outside Conductor): what runs is pinned or
  reconciled first (`pinRunningImages`, `reconcileRunningImages`) and a full restart never pulls (!160, !186).
- **Compose, stack and env writes and service recreates hold the container-action gate.** Each writer rewrites the whole
  file from its own snapshot: two at once lose a write or give `Conflict. The container name … is already in use`
  (GS-1485, !186). New work of that kind runs through `runAsContainerActionWhenFree`, the startup gate
  (`runStartupHeals`, action `startup-heal`) or a heal's `oneAtATime` queue, and re-reads the file once it holds the
  lock. Work that writes nothing (a probe, a Core Hub read) stays outside the gate and is not awaited by startup
  (3a61494). A second full restart while one runs is refused (!169).
- **Every path says what it does on Compose, Swarm, Podman and Windows.** A guard or fix written for one orchestrator
  needs the others, or an explicit, logged skip: the Swarm restart guard came later than the Compose one (!169); Swarm
  counts pull time apart from the update wait (`UPDATE_PULL_MAX_WAIT_SECONDS`, !139); Windows needed the docker CLI
  path (!140), a relative `BASE_PATH` resolved from the container (!163), `BASE_PATH` kept after Restart all (!168),
  busy named-pipe connects retried (!165) and a self-restart after a Core Hub recreate (!171); Podman needs fully
  qualified `docker.io/` names, no `/distribution` endpoint and its SELinux options (!154,
  `docs/podman.md`). The heals are Compose-only and say so.
- **A heal of existing installs follows the heal pattern** (`healProxyErrorPages`, `healCourierInbound`,
  `healMonitoringGate`, `healChronosScrape`): it is idempotent (the second run logs that nothing changes); it splices
  the file byte for byte, keeping comments, CRLF and the customer's own lines; it backs up to
  `.conductor/<name>-backup/<UTC time>` before writing; a failed write or recreate puts the files back and recreates
  again (!151, after a lab run left every route on 404); a customised install is skipped with the reason logged; the
  opt-out label is honoured; and it never throws into startup or into the update that called it. A service reachable
  around a gate (a published host port, `network_mode: host`) is skipped, not half-gated (312902f).
- **Count the recreates.** Each proxy recreate cuts the UI request that asked for it, and each Core Hub recreate
  interrupts pipelines. A change says how many times each service is recreated per operation, and a second recreate of
  the same service in one operation is a finding unless the description justifies it (!193: the proxy recreated twice,
  three times with the UI's retry; !178 left one known double Core Hub recreate, named in its description). Loops are
  bounded by a cooldown (!151, !173).
- **Every outbound call has a timeout and a bounded retry, and says what is retryable.** A 4xx other than 408 and 429 is
  the server's answer and is not retried (`axiosWithRetry`, !150); only the connect is retried when the request may
  have been sent (!165); a renewal that keeps being refused backs off (!196); a call whose redirect could fake a 200
  sets `maxRedirects: 0` (!197); a probe of the Docker registry or engine is capped (10 s in `dockerImageLookup`,
  !147/!148; 1.5 s engine detection, !181). Ask how long one HTTP request to Conductor can block, and whether the
  caller (the UI, Core Hub) gives up first (!171).
- **Startup never blocks on a dependency.** Nothing awaits Core Hub, the backoffice or the registry inside a Fastify
  plugin: the 10 s plugin timeout (`AVV_ERR_PLUGIN_EXEC_TIMEOUT`) crash-looped Conductor while Core Hub was down
  (!155). Conductor listens first; authenticated routes answer 503 until the Core Hub link is up.
- **An operation survives Conductor being killed or recreated half-way.** Conductor updates itself, and `up` may
  recreate it. State that must outlive it is written with `safeWriteFile` next to the compose file
  (`.conductor/update-paused-pipelines.json`, !171), the last-good compose stays in step through `writeComposeFile`
  (!160), and a long-running helper container carries `com.molo17.conductor.helper` so the next Conductor sees it
  (!160). `conductor-crash-mid-update` is still excluded in `ci/sandbox-job.sh` as a known deadlock: a change near it
  says whether it fixes or worsens it.
- **The Core Hub contract, on every supported Core Hub.** Conductor accepts Core Hub from 2.2.0
  (`MIN_CORE_HUB_VERSION`). A new or changed call is read against the Core Hub route (see [Set up](#1-set-up)) and
  says what happens on a Core Hub that lacks it: the pipeline API arrived in 2.2.9 (the update goes on without pausing,
  !171), `/system/conditions` in 2.3.2 (Core Hub 2.2 redirects unknown paths to its UI with a 200, !197), port 8090
  serves HTTPS from 2.3.2.2 (!178). The module token's Core Hub session expires after 72 h unused, and a refused token
  is renewed with a new handshake (!195). `rejectUnauthorized: false` is confined to calls inside the stack (Core Hub,
  the DR witness): never to the backoffice, the support portal or the registry.
- **The Conductor API is a contract.** The Core Hub UI (`gluesync-nodejs-monorepo`) and Core Hub call it. Changes are
  additive: no field renamed or removed, status codes keep their meaning (the 409 refusals: busy with `Retry-After`,
  drain timeout, DR site; 502 when Core Hub refuses; 503 when it does not answer), and a new refusal is told apart from
  the existing ones (!171). A new response field is listed in the route schema, since Fastify drops fields the
  schema does not list (!156, !171), and `openapi.json` follows the routes. A change to `src/diagnosis/` regenerates
  `contracts/` with `yarn contract:generate` (a spec fails otherwise) and follows the rules in
  [`contracts/README.md`](packages/gluesync-conductor/contracts/README.md).
- **Every route has its guard.** Every request goes through Core Hub introspection (`security/auth.ts`); only
  `/health` and the API docs bypass it. A route that changes anything adds its role check as a `preHandler`:
  `requireManage`, `requireControl`, `requireConfig` or `requireContainerAction`, no weaker than its neighbours.
  `CONDUCTOR_AUTH_FAIL_OPEN` and `GLUESYNC_FAKE_ERROR` stay debug switches that do nothing unless set.
- **A secret never leaves where it is kept.** No token, cookie, voucher, proxy password, DR secret or licence in a log
  line, an error message, an API answer or a file that is not mode 0600: the voucher is never logged (!156), the DR GET
  returns no secret and `gluesync-dr.env` is 0600 and reaches Core Hub only (!159): no other container gets it in its
  environment; Conductor itself reads it only to verify relayed requests (`resolveDrVerifier`, !204), and
  `LOG_REDACTION` in `utils/logger.ts` grows with any new place a secret can sit. No support dump, customer compose
  file, host listing or log goes into the repository (`debug-container/` already holds some; nothing is added there).
- **A fix comes with the test that reproduces the bug, and a behaviour with its sandbox profile.** Unit specs
  (`node:test` through `tsx`) sit next to the code and fail without the fix. A change to updates, heals, restarts,
  Core Hub calls or startup also gets or extends a profile in `sandbox/lib/` and the fakes it needs: !164 had to add
  the profiles that !156, !157 and !159 shipped without. When neither can reach the bug, the description says so and
  how it was verified (a lab run on Linux, Windows Server 2019/2022, Swarm or Podman).
- **Tests wait for conditions, never for the clock.** No fixed sleep in a spec or a sandbox check: wait for the state
  (!144, !161, !200), mock timers (d178e30), measure CPU time rather than wall time (!166).
- **Cross-repository changes name their pair.** A change that needs the UI, Core Hub, the handshake SDK, GKO
  (`gluesync-operator`), the kits (trial assembler, demo-kits) or the docs names the merge request there and the order
  to merge in. A submodule (`packages/gluesync-sdk`, `packages/gluesync-logs-uploader`) points at a commit on that
  repository's `main` before a release (!181 pointed at a branch commit until the SDK MR merged).
- **Windows images build only after the merge.** No merge request job builds them: a change to `Dockerfile.windows`,
  `ci/docker-build-win.ps1` or the Linux `Dockerfile` is read with care (no double quotes in Windows `RUN` lines, no
  `SilentlyContinue` hiding a failure, removals retried on ltsc2019: !143, !145) and checked on an alpha tag.
- **The docs stay true.** A merge request that changes a behaviour, an endpoint, a variable or a default the README or a
  `docs/` page describes changes that text in the same change.

## Self-review before a merge request

**An adversarial self-review comes before every merge request**, as in `gluesync-kotlin`. This is the rule;
[Self-review procedure](#self-review-procedure) says how to run it.

- **When.** Before a merge request is opened, and before it is marked ready when commits were added since. Not on later
  pushes.
- **What.** Sections 1 to 4 of [Reviewing a merge request](#reviewing-a-merge-request) on the whole branch against its
  merge base, with every rule in this file.
- **Cold.** A fresh AI agent (a new session, never a fork of the session that did the work) or a colleague reviews the
  branch as someone who did not write it and tries to refute it. It gets only the fixed brief of the procedure, nothing
  from the work on the branch (the session, its plan, a summary of the change, earlier rounds' findings, the author's
  notes, memories or replies), and finds the rest itself. A choice that only those explain is a finding.
- **Fixed, not posted.** Every finding the branch introduces is fixed on the branch, nits included, test first for a
  bug, at its cause and everywhere the same problem occurs, not only at the line reported. A plausible finding is
  settled, reproduced or ruled out. Nothing is posted on the merge request.
- **Rounds.** After the fixes, a new cold reviewer reviews the whole branch again the same way, until a round finds
  nothing above a nit that the branch introduced; those nits are fixed too. Three rounds at most: when the third still
  finds more than nits, its findings are fixed and the author stops and asks the owner of the branch whether to run
  another round.
- **Left out.** Only what the branch did not introduce: a pre-existing problem, or a fix that a rule sends to a change of
  its own. The merge request description says so.

## Opening a merge request

**Every merge request is opened the same way**: a Conventional Commits title, target `develop`, the author as assignee,
`daniele.angeli` as reviewer, and an English description with: what changes and why; how it was tested (the suite count of `yarn test`, `yarn lint`
and `yarn type-check`, the sandbox profiles run, and a lab run on the platforms the change touches: Linux, Windows
Server 2019/2022, Swarm, Podman); what was not run; the variable or label that turns a new behaviour off, with its
default; and the ticket. A change that needs a step outside this repository names it, with the merge request there and
the order to merge in. No customer data, logs or names go into the code, the tests or the sandbox.

A hotfix is a branch `release/X.Y.Z` cut from the release tag, merged into `main`, and the same fix is merged into
`develop` in its own merge request (!147, !148, !149).

## Quality gates

| Job (`.gitlab-ci.yml`) | When | What runs | Fails on |
|---|---|---|---|
| `build_artifacts` | merge requests, every push | `yarn install --immutable --immutable-cache`, `yarn build` | a build error; a `yarn.lock` or cache that `install` would change |
| `quality` | merge requests, every push | `yarn lint` (every workspace with a `lint` script), `yarn type-check`, `sh ci/sandbox-job.test.sh` (the exit status of `ci/sandbox-job.sh`, against stub commands), `yarn workspace gluesync-conductor test:coverage` | an ESLint error (Prettier included; warnings such as `arrow-body-style` and `deprecation` do not fail), a type error, a sandbox job script that exits 0 after a failed phase, a failing spec. Coverage is written for Sonar, not enforced here |
| `sandbox` (4 shards) | merge requests | `sh ci/sandbox-job.sh`: every non-destructive profile once, spread over the shards, minus `conductor-crash-mid-update`; shard 1 also runs the real-kernel `enospc` test | an iteration that FAILs (a WARN does not), a phase over its time budget, the `enospc` test |
| `build-sonar` | merge requests, `develop`, `main` | SonarQube, waiting for the quality gate | any new issue, new coverage under 80%, more than 3% duplicated new lines, an unreviewed hotspot. The job has `allow_failure: true`: the pipeline stays green, but the gate is expected green before a release |
| `docker_images`, `build_windows_nanoserver_artifacts` | `develop` pushes and tags | the multi-arch Linux image and the nanoserver ltsc2019 / ltsc2022 images (`develop` tag on `develop`, the version on a tag); each Windows image is first started on its runner's Docker Engine through the named pipe (`ci/smoke-test-win.ps1`) | a build or push error; a Windows image that does not pass its startup Docker ping or answer `/health`, before it is pushed; no digest for the pushed image |
| `sign-images` | `release-*` and `beta-*` tags, after the images | signs the three Docker Hub images by digest with cosign 3 and a key in AWS KMS, then verifies each with `cosign.pub`, up to 6 times, 10 s apart: Docker Hub can take some seconds to list a new signature. GitLab runs a failed job again by itself, twice | GitHub, AWS, Docker Hub or the Sigstore log refusing or not answering: the images are out, unsigned, and the catalog is not updated; run the job again. A signature not listed after the last check: run the job again too. A failed image job has the same effect, since the signing waits for all of them: run it again and the signing follows. Running an image job that had succeeded again publishes a new, unsigned image: run `sign-images` again after it. A missing `SIGNING_AWS_ROLE_ARN`: set it, then run the job again. A wrong cosign checksum, or a `cosign.pub` that is not the KMS key: both are in the tagged commit, so fix them and cut a new tag |
| `update_budibase_version` | tags only | moves the catalog version in Courier (`latestVersionGA`, `Beta`, `Alpha`) | Courier refusing the update |

- No merge request job builds an image: the Dockerfiles and the Windows build are first built on `develop` after the
  merge, then on an alpha tag. The review reads those files with care. Both also test the digests the image jobs write;
  the signing itself first runs on a beta.
- Tests cover `gluesync-conductor` only; `gluesync-sdk-client` and the submodules have no tests in CI.
- GitLab does not require a green pipeline to merge here: the gates hold because nobody merges a red one.

## Reviewing a merge request

A review answers one question: what goes wrong, for whom, when this merge request is merged as it is. Each finding is a
concrete scenario, checked against the code before it is reported.

### 1. Set up

1. **Read the context.** The description, the ticket it links (GS, GSSD, GSPRJ), the target branch, and the earlier
   threads when this is not the first round.
2. **Write down the head SHA, the target and the merge base.** The review covers that head.
3. **Read the diff against the merge base**, the list of files first. Leave out `.yarn/`, `.pnp.cjs`, `.pnp.loader.mjs`
   and `yarn.lock` (check only that they changed together with a `package.json`), the generated
   `contracts/*.json` (check only that they changed together with `src/diagnosis/`), and `debug-container/`.
4. **Read the pipeline of the head**: the job names and their status, not the logs. A red job is named in the summary.
5. **Read each changed file whole, with what it calls and what calls it**: the route behind a handler, the gate around
   a compose write, the orchestrator branches (`helpers/orchestrator`, `helpers/swarm`, `helpers/containerRuntime`)
   of the same action, the startup step that calls a heal.
6. **Read the other side of a contract** when the merge request calls or changes one. In `gluesync-kotlin`
   (`molo17srl/products/gluesync/gluesync-kotlin`), read the route on `master` (the next Core Hub), on the
   `release/<version>` branch of the latest Core Hub GA, and on the latest `release/2.2.11.<n>` when the call can reach
   a 2.2 Core Hub. In `gluesync-nodejs-monorepo`, read the caller on `main`. For the handshake, read
   `gluesync-nodejs-corehub-handshake-sdk` at the submodule commit. A part that could not be read makes a finding
   `plausible`, not `confirmed`.

### 2. Review by area

A small merge request is one area. A large one is split by area so that each is read in full with the code around it.

| Area | What goes wrong here | Seen in this repository |
|---|---|---|
| Updates and rollback (`functions/container/doContainersAction`, `helpers/rollbackServiceImages`, `helpers/verifyServiceStable`, `helpers/updateWatchdog`) | a downgrade from a stale compose; a rollback to the wrong image; a pull counted against the update wait; an update that never ends | !160, !186 (GS-1485), !191, !139, !192 |
| Compose files and the gate (`helpers/composeFile`, `helpers/file`, `helpers/actionGate`, `helpers/startupHeals`) | two writers losing a write; a container name already in use; a non-atomic write on a full disk; a last-good copy out of step | !186, !160, the `enospc` test |
| Heals of existing installs (`helpers/heal*`, `helpers/autoAdoptServices`) | a heal that rewrites a customised file; no backup or restore; a second run that changes again; a recreate too many | !151, !173, !178, !190, !193, !194, 312902f, 6685b96 |
| Swarm (`helpers/swarm`, `plugins/swarmManagerGuard.ts`) | a guard only on Compose; a spec that drifts from `stack deploy`; a Conductor self-update that kills its own task | !138, !141, !169, `docs/swarm-mode.md` |
| Windows and Podman (`helpers/containerRuntime`, `helpers/resolveHostBasePath`, `Dockerfile.windows`) | a host path taken from the container; a named pipe busy; a fully qualified image name missing; an image step that fails silently | !140, !143, !145, !154, !163, !165, !168 |
| Core Hub link (`gluesyncSdkClient.ts`, `packages/gluesync-sdk-client`, `helpers/coreHubKeepalive`, `helpers/pipelineMaintenance`) | startup blocked on Core Hub; a token never renewed or renewed in a loop; a redirect read as success; an API missing on an older Core Hub | !155, !171, !195, !196, !197 |
| Backoffice, catalog and registry (`helpers/agentInfo`, `helpers/checkModuleUpdate`, `helpers/releaseChannel`, `helpers/dockerHubRegistry`) | a 404 retried as an outage; an unpublished image failing all of startup; a channel outside dev mode | !150, !172, !191 |
| Support and DR (`functions/utility/collectLogs`, `helpers/disasterRecovery*`, `routes/support.ts`, `routes/disasterRecovery.ts`) | a voucher or DR secret logged or returned; an in-place update on a DR site; a log upload that retries without a bound | !156, !157, !159, !166 |
| Security and API (`security/`, `routes/`, `plugins/`) | a route without its role check; a schema that drops a new field; a status code reused; a debug switch on by default | !156, !171, `security/auth.ts` |
| Tests and sandbox (`*.spec.ts`, `src/testing/`, `sandbox/`) | a fix with no test that fails without it; a fixed sleep; a new behaviour with no profile; a fake that answers unlike the real service | !161, !164, !197 (`legacyCoreHub`), !200 |

Every review, whatever its size, also makes these passes over the lines the merge request adds:

- **The rules.** Each coding rule and each review rule, including those no gate checks. A rule comment applies to every
  occurrence in the merge request, not only to the line where it is posted.
- **Upgrade.** An install written by older kits and older Conductors: stale tags, customised compose files, CRLF,
  Core Hub 2.2.
- **Concurrency.** The startup heals, a user's update, a restart all and Conductor's own recreate, at the same time.
- **Platforms.** Compose, Swarm, Podman and Windows.
- **Security.** Guards, secrets in logs and answers, TLS checks.

The failures that matter most in Conductor, in order:

- a customer's install left broken: a Core Hub downgraded or crash-looping, a lost compose write, every route on 404, a
  stack that does not come back after a restart;
- a running pipeline interrupted or left in maintenance mode;
- Conductor crash-looping or blocked, so no update can be made from the UI;
- a secret exposed or an action run without the right to run it;
- the Conductor API or the Core Hub calls disagreeing with the other side;
- an operation reported failed while it worked, or fine while it failed.

### 3. Verify every finding

A finding is reported only after trying to refute it: read again the code paths it names and look for what would make
it false (a gate in a caller, a guard in the orchestrator branch, a retry in `axiosWithRetry`, a spec or sandbox
check that covers it). What is the same at the merge base is `pre-existing`, not introduced by the merge request. The
verdict goes with the finding:

| Verdict | Meaning |
|---|---|
| confirmed | traced end to end through the code (the route, the action, the compose write, the Core Hub call), or reproduced by a spec or a sandbox run |
| plausible | holds if an assumption is true, and the report names it (how Core Hub or the backoffice answers, a platform that could not be run, a repository that was not read) |
| refuted | dropped from the report; the report says how many were dropped |

A reviewer that cannot run code says which files and lines it traced for each finding. A person reproduces a serious or
disputed finding with a spec on the branch that fails, and runs the same on the merge base. Write down what was checked
and found right as well, so that the next round does not redo it.

### 4. Severity

| Severity | When |
|---|---|
| blocker | a downgrade, a lost or corrupted compose file, a stack that does not come back; Conductor crash-looping; a route reachable without its role check or a secret exposed; a broken build or tag pipeline |
| major | wrong behaviour in a realistic case that fails loudly or has a workaround; a service recreated more than needed; a broken contract with Core Hub or the UI; a wait without a bound or a retry loop |
| minor | an edge case; a misleading message or log line; a missing validation; a cost with a bounded effect |
| nit | readability, duplication and style |

Severity measures the effect, not the rule. A breach of a rule in this file names the rule and is fixed before merging,
even when it is a nit.

### 5. What is not reported

- **A lint, type or test failure**: the `quality` job fails on it; the red job is named once in the summary.
- **A failing sandbox shard**: named once in the summary with the profile and check, not reported as findings.
- **An issue SonarQube has posted on the merge request**: it comments each one, and the `build-sonar` gate fails on any
  of them. A red `build-sonar` is named once in the summary; since the job may fail without stopping the pipeline, the
  summary says it has to be green before a release.
- **A preference** no rule states: a different name, another way to write the same thing.
- **A problem in another repository** (Core Hub, the UI, the SDK, GKO, a kit, the docs) is not a finding on this merge
  request: it goes in a general thread, marked as a follow-up there, with what was read.

Formatting is enforced by ESLint and not reported; the coding rules no tool checks are. A missing test is reported:
Sonar's coverage threshold is on new lines only and the job may fail without stopping the pipeline.

### 6. The report and the threads

The report stays out of the merge request branch. It holds the merge request, the head SHA, the target and the merge
base, the pipeline status, the areas, what was not covered, and how many findings were refuted; a summary table, most
severe first (`# | severity | verdict | area | finding | file:line`); and for each finding its `path:line` at the head,
**Scenario** (the state or input, the steps, the wrong outcome), **Evidence** (the lines that make it happen),
**Suggestion** (the fix, when it is clear) and **Verification** (what was traced, or the test that reproduces it).

On the merge request, everything is in English and short: one summary note (the head reviewed, what was found right,
what was not covered, the list of threads) and one thread per finding, on its line at the head, starting with its kind:
**Bug**, **Risk**, **Test**, **Design**, **Question**, or **Rule** (naming the rule). A finding with no single line goes
in a general thread. On the next round, each open thread is checked against the new head: resolved when fixed,
answered when not.

### Self-review procedure

The rule is in [Self-review before a merge request](#self-review-before-a-merge-request). It runs sections 1 to 4 with
these differences:

- **Setup.** The reviewer works on its own worktree of the head (`git worktree add --detach <path> <branch>`, then
  `git submodule update --init` there), never on the author's checkout. Before the merge request is opened there are no
  threads; before marking it ready, it reads the threads others left (Sonar, colleagues), not the author's replies.
  When `develop` has moved on, the author rebases first.
- **The reviewer** gets this fixed brief and nothing else, filled in by the author:

  ```
  Cold self-review of a gluesync-conductor branch, as AGENTS.md says.
  Worktree: <absolute path of the worktree of the head>
  Branch: <branch>
  Target: <target branch>
  Merge base: <sha>
  Head: <sha>
  Merge request: !<iid>, or none yet
  Ticket: <GS-NNNN, GSSD-NNNN or other key>, or none
  ```

  No summary of the change, no area to look at, no finding or fix of an earlier round. It reads the merge request
  description, the ticket and the threads others left itself, reads no note or memory about the branch, merge request
  or ticket and ignores any already in its context, covers the whole diff, says which areas and claims it checked,
  verifies every finding, and returns each with severity, verdict, `file:line`, scenario, evidence, suggestion and how
  it was verified. It edits and posts nothing.
- **After each round** the author fixes what the rule says, commits, and starts a new reviewer with the same brief at
  the new head, on the whole branch. Sections 5 and 6 do not apply.

## Releases

A release is a merge request from `develop` to `main` followed by an annotated tag on `main`. The tag pipeline builds
the Linux and Windows (nanoserver ltsc2019 and ltsc2022) images, signs those of a GA or a beta and moves the agent
catalog version:

| Tag | Publishes |
|---|---|
| `release-vX.Y.Z` | GA `X.Y.Z` (catalog `latestVersionGA`) |
| `beta-vX.Y.Z.N` | Beta |
| `alpha-vX.Y.Z.N` | Alpha |

Steps for a GA release `X.Y.Z`:

1. **Changelog entry in the Gluesync docs. Every release needs one, with no exception.** Repository
   `gluesync-docs-contents`, page `src/gluesync/v2.3/modules/gs-modules/pages/conductor-changelog.adoc` (and the
   `v2.2` copy when the release also targets 2.2 installs): a new `=== X.Y.Z` section at the top with
   `Released: _<Month D, YYYY>_` set to the release day, and customer-facing bullets (what changes for the user,
   anything that restarts or recreates a service, new environment variables, fixes). MR to `master`, which is the
   published site, and a second MR to `develop`. The docs MRs are merged **before or together with** the tag, never
   after it. A version marked `Unreleased` or `Upcoming` is never tagged.
2. MR `develop` → `main`, titled `Release Conductor X.Y.Z`, listing the merge requests it brings and the docs MRs,
   merged once its pipeline is green.
3. Annotated tag `release-vX.Y.Z` on the merged `main` commit, message `Conductor X.Y.Z: <one-line summary>`.
4. Check the tag pipeline (`docker_images`, `build_windows_nanoserver_artifacts`, `sign-images`,
   `update_budibase_version`) and that `molo17/gluesync-conductor:X.Y.Z` and its `-win-nanoserver-ltsc2019|2022` tags
   are on Docker Hub. When `sign-images` fails, `latest` already points to images without a signature: what to do is in
   the [quality gates](#quality-gates).

Beta and alpha tags need no changelog entry.
