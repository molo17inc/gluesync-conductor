# Conductor sandbox

Runs the **real conductor** (built from this repo) against fake versions of every service in the default Docker kit, then drives 10–20 update cycles through it while injecting faults. Each run writes a report covering five areas: resilience, docker-compose rewrites, session handling, error handling and logging, plus what the feature profiles check (the proxy error pages, the Courier inbound port, disaster recovery, the voucher log upload).

Nothing touches your own Docker. The whole sandbox runs inside one isolated Docker-in-Docker container. That mattered most while the conductor's update pruned **every** unused image on its host; since the stack-only clean-up it removes only older images of the kit's own repositories (and still everything with `UPDATE_IMAGE_PRUNE=all`), which the `image-prune-scope` profile checks.

The runner calls the `docker` CLI by absolute path (`/usr/local/bin`, `/usr/bin` or `/bin`); set `SANDBOX_DOCKER_BIN` if yours lives elsewhere.

## Quick start

```bash
yarn install && yarn build          # repo root: builds packages/gluesync-conductor/build
cd sandbox && npm install
node run.mjs up                     # isolated daemon, registry, fakes, real conductor
node run.mjs iterate --iterations 17 --seed 4242
node run.mjs iterate --profiles all --shard 2/4   # every profile once, a quarter of them (what a CI job runs)
node run.mjs disk-check             # inject each disk fault, verify it from the conductor's side, release it (sandbox must be up)
node run.mjs enospc                 # real-kernel ENOSPC test of safeWriteFile (sandbox must be up)
node run.mjs status
node run.mjs down --purge           # remove everything except reports/
```

Reports are written to `sandbox/reports/<timestamp>-seed<N>/`:

- `report.md`: summary, an iteration table and findings grouped by area
- `report.json`: everything, machine-readable
- `iter-NN-<profile>/`: the API transcript, compose file before and after, checks, and conductor and CoreHub log slices
- `logs/`: every conductor and CoreHub incarnation's docker logs, kept across container replacement

## What is real and what is fake

| Piece | In the sandbox |
|---|---|
| Conductor | **Real**: image built from `packages/gluesync-conductor/build`, re-tagged per version so it can self-update |
| CoreHub | Fake (`fakes/fake.mjs`, role `corehub`): WSS `/ext-module` handshake (Module-License / Module-Tag, token, ping/pong), `/authentication/login`, `/authentication/me`, `/authentication/logout`, sessions persisted across restarts; the pipeline API of the update's maintenance mode (`GET /pipelines`, `GET /pipelines/{id}/entities-status`, `POST /pipelines/{id}/commands/maintenance/enter\|exit`, module token or session) with its pipelines, chaos (`listDelayMs`, `drainMs`, `enterFail`, …) and an event per command stamped with the fake's version, driven through `POST/GET /__sandbox/pipelines` |
| Chronos, agent, traefik, prometheus, grafana, portainer | Fake: same image names, labels, volumes and `command:` as the default kit, one tiny Node process each. The fake traefik forwards `/conductor/api/` to the conductor, as the real one does for the UI |
| api.backoffice.molo17.com | Fake, reached through the conductor's own `PROXY_HTTPS` support (an authenticating CONNECT proxy) and trusted with `NODE_EXTRA_CA_CERTS` |
| Support portal (voucher log upload) and its S3 | Fake, on the same host as the fake backoffice (`/support-api/...` and `/sbx-s3/...`); the kit's conductor has `GLUESYNC_SUPPORT_API_URL=https://api.backoffice.molo17.com/support-api`, so the upload goes through the same proxy as a real one |
| Docker Hub | Local registry `localhost:5000` inside the sandbox daemon; one image per service per version |
| Docker API | The conductor's `DOCKER_HOST` points at a pass-through socket proxy that can delay, refuse or never answer connections |

The kit's `proxy/` folder comes from `kit/proxy/` (a customer's `traefik.yml` with a `websecure` entry point, their own middleware, ACME resolver, log level and comments, plus the shipped `certs.yml`), not from `debug-container`: the conductor edits `traefik.yml` for the error pages wiring and the Courier entry point and must never lose any of it.

Every conductor start runs the Courier heal (`healCourierInbound`), so the first start after `up` wires the kit: the `courier` entry point in `proxy/traefik.yml`, `8090:8090` on `reverse-proxy`, the courier labels on Core Hub, and one recreate each of the proxy and Core Hub. Every later start finds it wired and changes nothing.

The kit (`kit/docker-compose.template.yml`) mirrors `debug-container/linux/docker-compose.yml`. It keeps the labels, the `$$` escapes, `sysctls`, `env_file` and the comment header, so that compose rewrite bugs show up.

## An iteration

1. Publish new versions of every service (`2.3.0.<100+i>`, `0.13.<100+i>`, …) to the registry and to the fake backoffice.
2. Apply the profile's fault. From here until the stack has settled, a sampler reads the compose file every ~25 ms (see *Compose file checks*).
3. Do what the UI does: read the containers, the services and every service's version, then send `POST /containers {action:update, ids:[]}` until everything is current. The conductor updates itself first, then Chronos, then everything else.
   A round the conductor refuses because it is briefly unavailable is waited out and sent again, and does not count as an update round (at most 12 such retries per iteration): a 503 (Core Hub or the conductor not answering) after 10 s; a 409 `Another container action is in progress` with `Retry-After` whose details say the conductor *is finishing its startup checks* (the just-started conductor, usually the one that has just updated itself, still holds the action gate for its startup heals) once that start of the conductor has logged its `[conductor-healer]` verdict (its logs since the container's `StartedAt`, as a restart keeps the id), which comes right after the gate is released (if the line does not come within 3 minutes the round stays failed, with a note). Every other 409 (the DR guard, a drain timeout, a disk refusal expected by the profile's `refusal`) keeps its own handling.
4. Clear the fault, wait for the stack to settle, then run the session probes.
5. Check the invariants (see `lib/checks.mjs`).

## Profiles (`lib/scenarios.mjs`)

| Profile | Fault |
|---|---|
| clean | none |
| backoffice-flaky | 2 × 503 per service, then recovery |
| backoffice-module-down | backoffice 500 for grafana only |
| backoffice-slow | backoffice takes 7s for core-hub (the conductor's timeout is 5s) |
| catalog-agent-mismatch | agent catalog one version behind core-hub |
| missing-image | prometheus target advertised but never pushed |
| bad-release | the new grafana image crash-loops |
| corehub-ws-drop | CoreHub drops the conductor WebSocket twice during the bulk update |
| corehub-auth-outage | `/authentication/me` returns 500 for 25s |
| corehub-down | CoreHub container stopped for 40s, including across the conductor's own restart; a bulk round that runs while it is down is refused with 503 (the pipelines cannot be put in maintenance mode) and the driver clicks again |
| docker-socket-slow | 3s delay on every Docker API connection for 90s |
| docker-socket-blip | Docker API refuses connections for 10s; `/version` and `/containers` are called during the blip. The driver waits for the blip to end (`faultActive`) before it judges a round, so rounds that fail inside it do not count as "no progress" |
| docker-proxy-down | the Docker socket proxy **container is stopped** for 10s (the API is gone, not just refusing) right after the conductor log shows compose recreating a service of the bulk update (`Container gluesync-grafana-1 Recreated`). The update must end with every service running, on its new image or rolled back (`stack.no-stopped-services`: nothing `created`-never-started or `exited`; `compose.matches-runtime`; no duplicates), and the next click converges (`minRounds: 8`). Without the conductor's Docker-outage handling it leaves services stopped, half recreated or on an image the compose file does not name |
| docker-down-at-start | the conductor is restarted while the Docker API refuses connections for 20s, longer than Fastify gives a plugin to load (10s). It must start anyway and answer `/health` during the outage, log `Docker daemon not ready at startup`, never hit `AVV_ERR_PLUGIN_EXEC_TIMEOUT`, and not be restarted by Docker (`resilience.starts-without-docker`, `resilience.conductor-no-crash`); once the API is back the update works |
| docker-hangs-at-start | the same restart while the Docker API **accepts connections and never answers** (proxy mode `hang`; those connections stay unanswered after the fault too). On top of the checks above, every request sent during the outage must get an answer: `GET` and `POST /containers` a 503 `DOCKER_NOT_READY`, `/info` and `/version` a 503, `/update-channels` a 200 with the versions of the compose file (`resilience.starts-without-docker`); the fault ends as soon as they are |
| concurrent-update | every update request is sent twice in parallel |
| conductor-crash-mid-update | SIGKILL right after the conductor rewrites the compose file; the compose must be valid right after the kill and after the restart |
| disk-full | the compose file's filesystem has 0 bytes free when the update is sent; the update must be refused with HTTP 507, `not enough free disk space` and `diagnosis.code` `DISK_FULL`, touching nothing; after the space is freed the retry updates everything |
| disk-almost-full | 32 KiB free: more than the compose file, less than the conductor's minimum (64 KiB in the sandbox); same expectation as disk-full |
| disk-flapping | during the bulk update the filesystem toggles between full and 96 KiB free every 20-50 ms; the UI-like driver keeps retrying; the compose is never blank or invalid, and after the filler stops the update converges |
| compose-blanked | the compose file is truncated to 0 bytes and the conductor restarted; within 60s it must restore it byte for byte from `.conductor/docker-compose.last-good.yml`, log `restored docker-compose.yml from last-good backup`, and never write a stub compose |
| full-restart | "restart all" (helper container: down, up; no pull) |
| full-restart-drift | the 2026-11-07 HQ outage: after the update, the compose file and its last-good copy name core-hub's tag from before the update while the newer one keeps running (updated outside the conductor); "restart all" is sent twice in a row; then a container carrying the restart helper label runs and a third restart is asked for. Core-hub must come back on the running tag, both files must name it, the pin must be logged at warn and listed in the reply, and the second and third requests must get 409 (`compose.restart-keeps-running-tag`) |
| compose-customization | customer env var, `$$` label and comment added before the update; the conductor and grafana also get a bare `- CUSTOMER_PASSTHROUGH` and `CUSTOMER_VERSION=1.10`, and grafana a `depends_on` that the new conductor's startup adoption removes, so every service is rewritten through `mergeServices`: both entries must stay as written (`compose.customer-env-verbatim`) |
| proxy-error-pages | the update moves `reverse-proxy` to a capable `molo17/traefik` tag (`3.7.16.<n>`, the profile's `versions(i)`); the conductor must add the MOLO17 error pages wiring by itself (`gluesync-pages@docker` and the `gluesyncerrorpages` plugin in `proxy/traefik.yml`, the labels on the `reverse-proxy` service), back up `docker-compose.yml` and `traefik.yml` to `.conductor/proxy-backup/<stamp>/`, recreate the proxy, keep every line of the customer's `traefik.yml` and never change `certs.yml`. Then the compose file goes back to the old tag and the proxy is recreated (a Docker start event): the wiring must go again, `traefik.yml` and the proxy's compose block as they were. Checks `proxy.*` (`lib/checks.mjs`) |
| ui-sequence | no fault; drives the update like the Core Hub UI's modal instead of "update all": one request per service in the UI's order, through the reverse proxy, with the UI's auto-retries (3, after 2s/4s/8s), then a manual Retry if it halted (`lib/uiDriver.mjs`) |
| dr-update-guard | Core Hub runs in a disaster-recovery pair: `GS_DR_ENABLED=true` is added by hand to its environment in the compose file (the container is left alone: the guard reads the compose file only). "Update all" must be refused with 409 `Disaster recovery is enabled on this Core Hub`, touching nothing (`dr.update-all-refused`, the same evidence as the disk refusals); the version replies the UI reads must carry `updateBlocked` and the reason for Core Hub and Chronos only; with DR still on, grafana alone updates while Chronos or Core Hub alone is refused; the refusal is logged at warn. Then the variable goes and the next click updates everything. Checks `dr.*` (`lib/disasterRecovery.mjs`) |
| dr-guided-setup | after the update, the guided setup of `/disaster-recovery/*` on the kit: an invalid request is refused with 400 and nothing written; **first site** (manual failover) answers 202 with a pairing code and an operator token, writes `gluesync-dr.env` (private) and the compose changes (env file, ports 1718 and 1719, the Chronos data mounted into Core Hub, `stop_grace_period: 60s`, `GS_DR_CONTROL_URL` on Chronos), backs both files up to `.conductor/dr-backup/`, recreates Chronos and Core Hub (the running Core Hub carries the variables); `GET /disaster-recovery/setup` reports it with no secret in it; a second setup is refused with 409; "update all" is refused through the env file and Core Hub's version reply says `updateBlocked`; the pairing code is shown again with the same content; **disable** puts Core Hub and Chronos back as they were and removes the env file. While the first site is set up, the runner also sends requests signed the way the active Core Hub of a pair relays them (`X-GS-DR-Auth`, the secret read from `gluesync-dr.env`, no user token; the conductor has no `GS_DR_*` variable of its own): a signed `GET /containers` must answer 200 signed as this site, the same header again 401, a signed request outside the relay list 403, and once disabled (the env file removed) a signed read 401. Then the same host **joins** with the code as the second site (`bootstrapActive` false, no pairing code to show) and is disabled again. No shared secret, token or pairing code may appear in the conductor log |
| log-upload-voucher | after the update, `POST /collect-logs` with a support voucher (pasted in lower case, with spaces) uploads to the fake support portal in 16 KiB parts while its S3 drops part 2 once and refuses part 3 once as an expired link: the reply must be `uploadedVia: portal`, the ticket, `verified: true`, no archive left; the portal must hold every byte and the archive (listed with the conductor's own `tar`) the logs of the conductor and Core Hub; the voucher travels only in `X-Gluesync-Voucher`, never on an S3 request, in a URL or a body. Then a malformed voucher (`voucher_format`, no portal call), a voucher with an e-mail (`validation`, no portal call), a revoked and an expired voucher (`voucher_invalid`, `voucher_expired`, only the check call) and an archive above the portal's `maxBytes` (`file_too_large`, no byte sent) are refused. No voucher may appear in the conductor log. Checks `logs.*` (`lib/logUpload.mjs`) |
| pipelines-maintenance | the fake Core Hub has two running pipelines, a stopped one, one a user put in maintenance by hand and a draft (`lib/pipelineMaintenance.mjs`). The two running ones must enter maintenance mode on the old Core Hub, exit it on the new one, the others never get a command, the reply lists them on Core Hub's item (`pausedPipelines`, `resumedPipelines`) and `.conductor/update-paused-pipelines.json` is gone at the end. Checks `pipelines.*` |
| pipelines-drain-timeout | one running pipeline takes 15 s to drain, the kit's `UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS` is 8: the update must be refused with 409 (`pipelines.drain-refused`, the same evidence as the disk refusals: compose identical, no container touched), the other pipeline resumed at once and the slow one once its drain ends, all on the old Core Hub; then the update converges with the usual pause and resume. The conductor and Chronos are held back in the catalog until the refusal (`releaseRefusal` offers them again), so the first round is the one with Core Hub; `pipelines.refusal-resumed` looks at the events inside that round only |
| pipelines-enter-error | the fake Core Hub answers 500 to `maintenance/enter` for one pipeline: refused with 502 (`pipelines.enter-refused`), the other resumed, then the update converges |
| pipelines-corehub-unreachable | the fake Core Hub drops every connection to its pipeline API (`noAnswer`): the conductor keeps trying for the kit's drain timeout (8 s), then refuses with 503 `Update refused: Core Hub did not answer` (`pipelines.unreachable-refused`: compose identical, no container touched); the refused round sent no maintenance command and wrote no paused-pipelines file, and the details name `UPDATE_PIPELINE_MAINTENANCE=false` (`pipelines.unreachable-*`); then the update converges with the usual pause and resume |
| pipelines-module-token-expired | the fake Core Hub forgets every module token while the WebSockets stay up (`POST /__sandbox/expire-module-tokens`), as the real one does after 72 hours without a REST call (GS-1499); Conductor and Chronos are held back for round 1. The pipeline list gets 401, the conductor must get a new token with a new handshake before it pauses anything (`pipelines.token-refused`, `pipelines.token-renewed`), update with the usual pause and resume, and leave Core Hub one conductor connection (`pipelines.one-module-connection`) |
| pipelines-module-token-keepalive | the fake Core Hub forgets every module token and nobody clicks: the conductor's keepalive (`COREHUB_KEEPALIVE_INTERVAL_SECONDS=15` in the kit) gets 401 on `GET /system/conditions` and renews the token with a new handshake by itself (`pipelines.keepalive-renewed`); the update that follows never meets a refused token (`pipelines.update-token-valid`) and leaves one conductor connection |
| pipelines-module-token-keepalive-corehub-2-2 | as pipelines-module-token-keepalive, with the fake Core Hub answering like one before 2.3.2: `GET /system/conditions` is a 302 to `/ui/v2`. The keepalive must not follow it (the UI page needs no token) and must get the refusal on `GET /authentication/me` instead (`pipelines.keepalive-renewed`) |
| pipelines-corehub-rollback | the new Core Hub image crashes: Core Hub is rolled back and only then are the pipelines resumed, on the old Core Hub; the failed Core Hub item lists them as resumed |
| pipelines-corehub-late-crash | the new Core Hub image runs 35 s without opening its port and then crashes, on every start, as one whose database migration fails. That is after the 20 s of `UPDATE_VERIFY_SECONDS`: the update must fail all the same, and Core Hub be rolled back before the pipelines are resumed on the old one |
| pipelines-corehub-slow-start | the new Core Hub is healthy but opens its port only 35 s after its start (a long database migration): the conductor must wait for it, not roll it back, and resume the pipelines on it |
| pipelines-corehub-crash-after-answer | the new Core Hub answers, crashes once 10 s later and then runs: the update must report it as failed but leave it on the new version, in the compose file too, since its database is open on it (`pipelines.core-hub-kept`), and the pipelines are resumed there |
| pipelines-conductor-restart | the conductor is SIGKILLed while the running pipelines are in maintenance mode, before any image changed (the fake Core Hub answers the pipeline list 6 s late to hold that window). The restarted conductor must resume them from its file before the next click, which then updates normally |
| pipelines-docker-back-late | an interrupted update left the running pipelines in maintenance mode, and the conductor is restarted while the Docker API accepts connections and never answers, until it says that it goes on without Docker (about 70 s). Once Docker answers, the conductor must resume them by itself, with no restart and no click (`pipelines.docker-late-waited`, `pipelines.resumed-once-docker-back`); the next click then updates normally |
| pipelines-corehub-back-late | GS-1567: the new Core Hub drops every pipeline API request and refuses the module WebSocket until the update has given up resuming (`UPDATE_MAINTENANCE_RESUME_TIMEOUT_SECONDS=20` in the kit) and replied with the pipelines still in maintenance mode. Once it answers again, the conductor's new handshake must resume them, with no restart and no new click |
| courier-inbound | after the update, the runner takes the Courier wiring out of the kit while the conductor is stopped: the `courier` entry point from `proxy/traefik.yml`, `8090:8090` from `reverse-proxy`, and the courier labels from Core Hub, with both containers recreated without them. Then it starts the conductor. The heal must put every piece back. `traefik.yml` minus the entry point must be the customer file byte for byte, and `certs.yml` must be untouched. Both files must be backed up to `.conductor/proxy-backup/<stamp>/`. The proxy and Core Hub must each be recreated exactly once, counted from Docker `create` events. The running Core Hub must then carry the labels and the running proxy must bind 8090. The conductor must log the add and the Core Hub recreate before and after. A second conductor start must change nothing: no backup, no recreate, the files byte-identical, logged `wiring already in place`. With `com.molo17.conductor.courier-inbound=false` on the proxy a start must change nothing either. Finally the kit is put back as the conductor wired it. The fake traefik reads neither `traefik.yml` nor labels, so the routing on 8090 is not exercised here: the demo-kits kit with the real `molo17/traefik` covers it. Checks `courier.*` (`lib/courierInbound.mjs`) |
| control-operation-hold | after the update, the runner plays Gluesync Control holding the install: while the conductor is stopped it writes `.gluesync-control-operation.json` in the kit folder (refreshing its heartbeat every 15 s, as Control does) and puts the kit back without the Courier wiring, then starts the conductor. While the marker is there the conductor must log `the startup checks wait for it`, log no startup verdict for 60 s, create no Core Hub or proxy container (Docker `create` events), leave the compose file and `traefik.yml` byte for byte, and answer `POST /containers` with 409 naming Gluesync Control. Once the marker is removed the Courier heal must run and recreate the proxy and Core Hub once each. A marker whose heartbeat is ten minutes old must be logged as stale and not waited for. A marker written with a clock an hour ahead and beating every 15 s (a VM clock that drifted) must be waited for all the same once the conductor has seen it beat: the conductor logs that it waits, logs no startup verdict for 30 s, and finishes its startup once the marker goes. The kit is left wired. Checks `control.*` (`lib/controlOperation.mjs`) |
| image-prune-scope | before the update the runner commits two images no container uses into the sandbox daemon: `sandbox-bystander/app:1.0` (an unrelated repository) and `localhost:5000/molo17/gluesync-oracle-ee:2.3.0.1` (a molo17 repository the kit does not run, old version tag). After the update both must still be there, and the grafana image the kit ran before the update must be gone (it is the kit's own repository and older than the new one). The bystanders are removed afterwards. Checks `images.*` (`lib/imagePrune.mjs`) |
| cpu-without-avx2 | the conductor runs on a CPU without x86-64-v3, as on the HQ k8s-ci nodes that expose no AVX2: a fake `/proc/cpuinfo` (no `avx2`) is bind-mounted on the conductor's service in the compose file before the update, so the conductor that its self-update starts runs the startup CPU check on an old CPU (`lib/cpuWithoutAvx2.mjs`). The sandbox registry has no `-debian` tag: Core Hub and Chronos must keep their plain tag and the conductor must log `-debian does not exist, keeping`. Checks `cpu.*`; on a non-x86_64 daemon the CPU check never reads `/proc/cpuinfo` and `cpu.fault-effective` is a WARN |
| kit-control-migration | before the update the runner makes the kit an old one: `run.sh`, `stop.sh`, `update.sh`, `collect-logs.sh` and `gluesync-cli` with content of its own, no `gluesync-linux-*`, no marker, no `gluesync` on the host (the sandbox's DinD container). The conductor that the update starts must deliver both binaries, the `gluesync` link and the `run.sh` shim, move the five old scripts to one `.legacy` folder byte for byte, and link `/usr/local/bin/gluesync` on the host through its privileged helper, where the command must answer its version; `.gluesync-control-host-setup` must say that without systemd the timers are not enabled. A restart of the conductor must then change none of those files (`lib/kitControl.mjs`) |
| conductor-bad-release | *(only with `--destructive`)* the new conductor image crashes on start |

Pick profiles with `--profiles a,b`. Replay a run with the same `--seed`.

A profile whose `plan.refusal` is not a disk fault lifts its fault in `releaseRefusal(ctx, it)`, which runs right after the refused round has been recorded (`dr-update-guard` tries single services there before it removes `GS_DR_ENABLED`).

The fake support portal is driven through the backoffice admin API: `POST /__sandbox/portal` (`reset`, `partBytes`, `maxBytes`, `faults`: `{ op: check|start|links|complete|put, part?, action: destroy|status, status?, body?, times? }`), `GET /__sandbox/portal/state` (every request, with where the voucher travelled, and every upload's part sizes) and `GET /__sandbox/portal/file?id=` (the upload as S3 joins it). It knows three vouchers: `GSV-SBX0-0000-0001` (ticket `GSSD-4242`), `-0002` (revoked) and `-0003` (expired). The kit's `GLUESYNC_SUPPORT_API_URL` is part of the rendered kit compose file: use `node run.mjs up --fresh` after pulling this change.

A profile that injects a Docker fault can expose `faultActive(ctx, it)` (true while the fault is in effect, sync or async): after each update round the driver waits (up to 60s) for it to turn false before comparing the containers with those before the round. `docker-socket-blip` reads the socket proxy's chaos mode, `docker-proxy-down` the flag it sets while the proxy container is stopped. `resetChaos` also starts the proxy container again if a profile was cut short while it was stopped.

`--profiles all` runs every non-destructive profile once, in the order of the table, minus `--exclude a,b` and `SANDBOX_EXCLUDE_PROFILES` (comma separated; an unknown name is an error). `--shard i/n` (1-based) keeps the profiles at positions `k` of that list with `k % n == i-1`, and implies `--profiles all`; `--iterations` is ignored for `all` and for a shard. `iterate` exits 1 if any iteration FAILs (WARN does not), and writes `junit.xml` next to `report.md`: one test case per iteration, named after the profile.

### Compose file checks (every profile)

- `compose.never-blank`: a background sampler reads the compose file the conductor sees every ~25 ms from before the profile's fault until the stack has settled. Every sample must be non-empty, parse, and contain every kit service. A sample that catches an in-flight write and is fine at the next one is counted as a torn read and ignored; two broken samples in a row, or an empty one, fail the check, with the samples as evidence.
- `compose.last-good-present`: `<kit>/.conductor/docker-compose.last-good.yml` exists, parses and has every service after each iteration (the conductor's backup of its last valid compose file).
- `compose.disk-full-refused` (disk profiles), `compose.blanked-restored` (compose-blanked), `compose.valid-after-crash` (conductor-crash-mid-update): see the profile table.

### How the disk faults work

The sandbox must never fill a real disk, and the conductor reads its compose file through a single-file bind mount (`./docker-compose.yml:/opt/gluesync-conductor/docker-compose.yml`), like the Linux kits. A disk profile therefore enters the conductor container's mount namespace from the privileged Docker-in-Docker container (`nsenter -t <pid> -m`, `lib/diskFault.mjs`) and, in there, mounts a 256 KiB tmpfs at `/run/sbx-disk`, copies the compose file into it, bind-mounts the copy over the compose file, and fills the tmpfs with a filler file down to the wanted free space (nothing in there reads `/proc` or runs `df`: inside the conductor's mount namespace `/proc` is the container's own, and `df` printed nothing on the CI runner, which once made the fault silently ineffective). The runner then **verifies** the fault from the Docker-in-Docker container, through `/proc/<pid>/mountinfo` and statfs on `/proc/<pid>/root/...`: exactly one tmpfs bind mount over the compose file, the file on a tmpfs, the free space that was asked for, the host's bytes. If any of that is not true it throws, with diagnostics (kernel, mount table, statfs, what `df` says in there), and the iteration fails with that message instead of a misleading disk-full result; `node run.mjs disk-check` runs the same checks for each kind of fault. The conductor now sees a compose file on a tiny filesystem: statfs reports what is left, and a write that needs more fails with ENOSPC. For `disk-flapping` a loop in the same namespace creates and removes a second filler file every 20-50 ms.

On Docker Desktop for Mac (gRPC FUSE) the conductor's compose bind goes stale a few seconds after the compose file is written (by anyone; the host inode does not change) (its `mountinfo` root ends in `//deleted`) and the kernel then refuses the bind mount; the runner detects that, restarts the conductor container (same id, sandbox only) and notes it on the iteration. Native Linux binds never go stale.

While the fault is active the compose file in `run/kit` on the host is **not** what the conductor sees. The runner reads the conductor's copy through `/proc/<pid>/root` (the stream sampler) or `nsenter ... base64`. When the fault ends (always, in a `finally`-style release that `resetChaos` and the start of every iteration also run), the runner copies the conductor's bytes back to the host file in place (never truncating first, so no reader sees an empty file), unmounts the bind and the tmpfs, and the generic checks see the real file. If the conductor container was replaced meanwhile, its mounts went with it and there is nothing to undo. The fault is only injected when no conductor self-update is about to run (the self-update helper recreates the conductor from the host compose file): `disk-full` and `disk-almost-full` rely on the update being refused before anything is touched, `disk-flapping` starts when the bulk phase begins.

The kit's conductor runs with `CONDUCTOR_UPDATE_MIN_FREE_BYTES=65536` and `CONDUCTOR_WRITE_RESERVE_BYTES=4096` (sandbox-only; defaults are 512 MiB and 1 MiB) so a 256 KiB tmpfs is meaningful. They are part of the rendered kit compose file: use `node run.mjs up --fresh` after pulling this change.

## Real-kernel ENOSPC test (`node run.mjs enospc`)

`safeWriteFile`'s statfs pre-flight normally refuses a write before the kernel can return ENOSPC, and its unit tests use an in-memory fake fs. `enospc` exercises the real thing (`lib/enospc.mjs`, `lib/enospcDriver.cjs`):

1. Bundles `safeWriteFile.ts` and its imports to one CJS file with the repo's esbuild (resolved from `@gluesync/scripts` through Yarn PnP, as `buildService` does) into `run/enospc/`.
2. Runs it in a `--privileged` `node:24-alpine` container of the sandbox daemon (pulled on first use; the sandbox must be up). Inside, a 64 KiB tmpfs is mounted at `/small` and filled to 0 bytes free. `safeWriteFile` gets a real fs whose `statfs` rejects with `ENOSYS` (a supported production path), with `CONDUCTOR_WRITE_RESERVE_BYTES=0`, so the write itself meets the kernel's ENOSPC.

| Case | Setup | Expectation |
|---|---|---|
| A | `/small/compose.yml` (exactly 4096 and 8192 bytes of YAML) bind-mounted over `/target/compose.yml` on the overlay (separate mount, so the in-place strategy), content grows by a page | `DiskFullError`/ENOSPC with a kernel `write:ENOSPC` cause, bytes and inode identical |
| B | same mount, shrinking and same-size content | succeeds, file equals the new bytes |
| C | `/small/dir/compose.yml` directly on the tmpfs (replace strategy), bigger content | ENOSPC, old bytes intact, no `.compose.yml.*.tmp` left |
| D | control: case A with Node's plain `fs.writeFile` | file ends truncated (neither old nor new bytes); printed as `control: plain writeFile left N bytes`. Its expectation is inverted: it passes when the bug reproduces |

The runner prints a PASS/FAIL table, writes `reports/<timestamp>-enospc/report.md` and `report.json`, and exits non-zero if any case fails. If a case fails, check the `detail` object first: a `harness:` message means the setup, not `safeWriteFile`, is at fault.

## In CI

The `sandbox` job of `.gitlab-ci.yml` runs on every merge request pipeline (no manual step), on the `hq-linux-docker` runners, after `build_artifacts` (it needs `packages/gluesync-conductor/build`). It is `parallel: 4`: shard `i` runs `node run.mjs iterate --profiles all --shard i/4`, one iteration per profile, so six or seven profiles each; shard 1 also runs `node run.mjs enospc`. The job fails if any iteration or ENOSPC case fails. Reports (with `junit.xml`, shown as the pipeline's test report) are kept as artifacts for two weeks.

- **Own daemon.** The job runs in a privileged container (the CI image below, which is `docker:28.3.3-dind` plus tooling) and starts its own `dockerd` there (data root on the image's `/var/lib/docker` volume, never overlay on overlay). Concurrent pipelines never share a daemon, so there is nothing to clash on names or ports, and the bind-mount paths under the checkout exist for the daemon that mounts them. The sandbox then runs its own DinD inside that daemon, exactly as on a Mac.
- **Excluded:** destructive profiles, and `conductor-crash-mid-update`, which can deadlock: a SIGKILL in the middle of the recreate leaves CoreHub `Created`, and the restarted conductor's SDK plugin blocks startup until CoreHub answers, so it crash-loops. Known bug; re-enable it by emptying `SANDBOX_EXCLUDE_PROFILES` in `ci/sandbox-job.sh`.
- **No signing, no registry credentials**: nothing leaves the job except the artifacts.
- **Nothing from Docker Hub, nothing from npm.** The job image is `nexus.hq.molo17.com/molo17-local/conductor-sandbox-ci:1` (`ci/sandbox-ci.Dockerfile`): `docker:28.3.3-dind` plus node, corepack with yarn prepared, and the sandbox's npm dependencies in `/opt/sandbox-deps` (the job symlinks `sandbox/node_modules` to it). `COREPACK_ENABLE_NETWORK=0` makes a yarn download fail instead of happen; `ci/sandbox-job.sh` fails if node, yarn or the deps are missing, or if `sandbox/package-lock.json` is not the one the image was built from. The sandbox's own images come from Nexus too, through `SANDBOX_IMAGE_MIRROR` (below). The conductor image's own `apk add` (`packages/gluesync-conductor/Dockerfile`) downloads through `ALPINE_MIRROR`, the Nexus proxy of the Alpine CDN, and falls back to the CDN when the mirror fails.

### Image mirror (`SANDBOX_IMAGE_MIRROR`)

Unset (a developer's Mac), every image comes from Docker Hub on first use. Set it to a registry/repository, e.g. `nexus.hq.molo17.com/molo17-local` (the job does), and the sandbox pulls `<mirror>/<name:tag>` instead and tags it with the canonical Docker Hub name before anything uses it, in the daemon that uses it (`seedImages` in `lib/setup.mjs`, the list is `requiredImages` in `lib/env.mjs`):

| Daemon | Images |
|---|---|
| host (the job's own `dockerd`, or Docker Desktop) | `docker:28.3.3-dind` (the sandbox DinD, and the certificate step, which uses its `openssl`) |
| sandbox (inside the DinD) | `registry:2.8.3`, `node:24.22.1-alpine` (FROM of the fakes and of the conductor image, and the ENOSPC test), `alpine:3.20` (nsenter fallback of the disk-full fault), `docker:28` and `docker:cli` (the helper images the conductor itself runs for self-update and "restart all"; it pulls them from Docker Hub when absent) |

`up` also creates a stopped `keep-*` container per image, so that a conductor that prunes every unused image after an update (one built before the stack-only clean-up, or `UPDATE_IMAGE_PRUNE=all`) does not delete the seeded helpers. Because the names are canonical and present, `docker build` (no `--pull`) uses the local image for `FROM` without contacting a registry, so neither Dockerfile needed changes for that. The fakes' `ws` package comes from the sandbox's own npm dependencies (staged into the build context), not from `npm install` in the image build. The mirror must hold every name above with the same tag; mirror a new image there before adding it to `requiredImages`.

`SANDBOX_DIND_ADD_HOSTS="host:ip,host:ip"` adds `--add-host` entries to the sandbox DinD, to prove the nested daemon never reaches a host (for example `registry-1.docker.io:127.0.0.1`); add the same `--add-host` flags to the outer `docker run` for the job container's own daemon.

### The CI image

Rebuild and push it when `ci/sandbox-ci.Dockerfile`, `sandbox/package.json`, `sandbox/package-lock.json` or the root `packageManager` change, and bump the tag (`:1` is the current one) in the Dockerfile header, in `.gitlab-ci.yml` and here. From the repository root, logged in to Nexus:

```bash
docker buildx build --platform linux/amd64,linux/arm64 --provenance=false --sbom=false \
  -f ci/sandbox-ci.Dockerfile --build-arg SOURCE_COMMIT=$(git rev-parse --short HEAD) \
  -t nexus.hq.molo17.com/molo17-local/conductor-sandbox-ci:1 --push .
docker buildx imagetools inspect nexus.hq.molo17.com/molo17-local/conductor-sandbox-ci:1
```

The build fails if `YARN_VERSION` (build arg, default `4.6.0`) differs from the root `packageManager`.

Everything the job does is in `ci/sandbox-job.sh`. To reproduce shard 2 of 4 locally, in the same image and with the same mirror, from a copy of the checkout (run `yarn install && yarn build` first):

```bash
docker run --rm --privileged --entrypoint sh \
  -v "$PWD":/src:ro -v /tmp/sandbox-out:/out \
  -e CI_NODE_INDEX=2 -e CI_NODE_TOTAL=4 \
  -e SANDBOX_NAME=conductor-sandbox-ci -e SANDBOX_PORT_OFFSET=1000 \
  -e SANDBOX_IMAGE_MIRROR=nexus.hq.molo17.com/molo17-local \
  nexus.hq.molo17.com/molo17-local/conductor-sandbox-ci:1 -c '
    mkdir -p /builds/conductor && cd /builds/conductor
    tar -C /src --exclude=./.git --exclude=./sandbox/node_modules --exclude=./sandbox/run --exclude=./sandbox/reports -cf - . | tar -xf -
    sh ci/sandbox-job.sh; rc=$?
    cp -a sandbox/reports/. /out/
    exit $rc'
```

`ci/sandbox-job.sh` gives each phase a time budget (`SANDBOX_UP_BUDGET` 600 s, `SANDBOX_ITERATE_BUDGET` 2400 s, `SANDBOX_ENOSPC_BUDGET` 420 s, `SANDBOX_TEARDOWN_BUDGET` 90 s) and the sandbox gives every docker command its own timeout, so a hang fails the job with a message (`... hung: killed after Ns`) well before the job's 60 minutes. `up` and `iterate` wait until the fake CoreHub accepts a TLS login, the fake backoffice and docker proxy answer and the conductor is healthy before they use them (`waitStackReady`): `docker compose up -d` returns before the fakes listen, and a slower host hits that window. `iterate` then also waits for the Conductor's startup adoption to finish (`waitConductorStartup`, the `[conductor-healer]` log line), so iteration 1 does not snapshot containers the Conductor is still recreating. Then `waitKitSettled` waits until every kit service has one running container and the containers' ids and image refs are unchanged for 3 polls 2 s apart (it also runs at the start of each iteration, with only the stability part required), and fails naming what kept changing. `SANDBOX_JOB_ONLY=disk-check` runs only `up` and `disk-check`, to diagnose a runner quickly.

It never touches your own sandbox: the nested daemon is private to the container, and `SANDBOX_NAME` / `SANDBOX_PORT_OFFSET` only matter when you run `ci/sandbox-job.sh` directly on a host that already runs one.

## Overriding names and ports

Defaults are listed under *Ports*. `SANDBOX_NAME` (default `conductor-sandbox`) names the DinD container and its volume (`<name>-dind`). `SANDBOX_PORT_OFFSET` is added to every default port; `SANDBOX_DOCKER_PORT`, `SANDBOX_CONDUCTOR_PORT`, `SANDBOX_COREHUB_PORT`, `SANDBOX_PROXY_PORT`, `SANDBOX_BACKOFFICE_ADMIN_PORT` and `SANDBOX_DOCKER_PROXY_ADMIN_PORT` set one port and win over the offset. Names inside the sandbox daemon (images, `keep-*` helpers, the infra compose project) cannot clash with anything on the host and are fixed.

## Ports (localhost only)

| Port | What |
|---|---|
| 23750 | sandbox Docker API (`DOCKER_HOST=tcp://127.0.0.1:23750 docker ps`) |
| 5317 | conductor API (`https`, sandbox CA in `run/kit/shared/sandbox-ca.pem`) |
| 5318 | fake CoreHub (log in with `admin`/`admin`, `viewer`/`viewer`, …) |
| 5319 | fake reverse proxy (`http`): `/conductor/api/...` reaches the conductor the way the UI does |
| 8088 | fake backoffice admin (`x-sandbox-admin` header) |
| 8089 | Docker socket proxy admin |
