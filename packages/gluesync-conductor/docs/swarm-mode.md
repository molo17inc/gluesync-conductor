# Conductor on Docker Swarm

Conductor has two orchestrator backends: **compose** (default, unchanged) and
**swarm**. The HTTP API and response shapes are the same in both modes, so the
Core Hub UI needs no change.

## Detecting the mode

`getOrchestrator()` (cached after the first successful call) decides once per
process:

1. `CONDUCTOR_ORCHESTRATOR=compose|swarm` forces the mode.
2. Otherwise Conductor inspects its own container (`os.hostname()` is the
   container id). If it carries `com.docker.swarm.service.name`, the mode is
   **swarm**, the stack namespace is its `com.docker.stack.namespace` label and
   its own service name is the swarm service name without the `<namespace>_`
   prefix.
3. Anything else (no label, inspect fails, not in a container) is **compose**.

Podman has no Swarm mode: with `CONDUCTOR_ORCHESTRATOR=swarm` on Podman every
route except `/health` answers 501 with diagnosis `SWARM_UNSUPPORTED_ON_PODMAN`
(see [podman.md](./podman.md)).

In swarm mode `docker.info().Swarm.ControlAvailable` must be true: the Swarm
API (services, tasks, service logs) only answers on managers. On a worker,
every route except `/health` answers 503 with diagnosis `SWARM_NOT_MANAGER`.

While Docker does not answer, neither refusal can be decided: a request waits
for it for 5 s, then goes on. What needs Docker answers 503
`DOCKER_NOT_READY`; reads that do not need it still work.

## Stack file

The source of truth is the stack file in the root folder. The kit points
`DKR_COMPOSE_FILE` at it with an absolute path
(`/opt/gluesync-conductor/root-folder/docker-stack.yml`), so the compose file
helpers read and write it unchanged. Conductor reads it for the persisted `service` definitions and writes image
tags back to it after an update, so a later `docker stack deploy` does not
revert an update. Relative `file:` secrets/configs resolve against the root
folder, which is the kit directory on the manager.

Writes keep the file as it was: only the changed nodes are touched, and long
strings (a Traefik rule label, say) are written on one line, never folded
across lines (`lineWidth: 0`).

Environment interpolation: `docker stack deploy` does not read `.env`, so
Conductor exports `root-folder/.env` into the environment of the CLI it
spawns.

## Identity

A swarm service `<namespace>_<id>` is the Conductor service `id` (same ids as
in compose mode). Only services labelled `com.docker.stack.namespace=<ns>` are
considered. The Conductor type comes from the stack file service `labels` or
`deploy.labels` (`com.molo17.conductor.type`), then from the service spec
labels, then from the running task container labels.

When none of them carries the label, the type is worked out on read, the way
`autoAdoptServices` would have labelled the service in compose mode (the
shared `inferServiceType`): a stack service named `reverse-proxy`, `grafana`,
`prometheus` or `portainer` is `third-party`; otherwise the image name is
looked up in `agents.json` (`gluesync-core-hub` is `core-hub`, a source or
target connector is `agent`, Chronos and Conductor are `module`). An image that
is not in `agents.json` stays `unknown`. The stack file is never written for
this. It applies to `GET /containers` and to the types the update flow reads
from the stack file (`canUpdateContainers`, `prepareComposeUpdate`,
`editUpdateImagesInComposeFile`, the module discovery of the version route);
a label always wins over the inference.

## Startup

Swarm mode skips everything that edits the stack file or recreates containers
on its own: `autoAdoptServices`, `upAdoptedServices`, `healConductorConf` and
its `autoReboot`. `syncCollectLogsScripts` still runs (file copy only). The
update watchdog is not used: Swarm's own update monitor and rollback replace
it.

While the mode is undecided (the Docker daemon did not answer at startup),
startup retries detection for up to 60 s; if it is still unknown the compose
only healing is skipped with a warning. `POST /containers` and
`POST/PUT /services` answer 503 `DOCKER_NOT_READY` until the mode is known, and
container actions never fall back to compose. Pipelines an interrupted update
left in maintenance are resumed once the mode is known, however late that is.

## Shutdown

On SIGTERM or SIGINT (what Swarm and `docker stop` send) Conductor logs once,
closes the HTTP server (waiting at most 8 s) and exits 0, so it leaves inside
Docker's 10 s grace period instead of being killed (exit 137). A second signal
is ignored.

## Actions (`POST /containers`)

| Action | Swarm |
|---|---|
| start | scale to the stack file's `deploy.replicas` (default 1); if the service does not exist yet, `docker stack deploy` |
| stop | scale to 0 |
| restart | force update (`TaskTemplate.ForceUpdate + 1`), wait for convergence |
| restart, no ids | force update every stack service, Conductor last |
| kill | same as restart |
| pull | no-op success: Swarm pulls on update |
| update | a service already on the image of the stack file is not touched (any spec change is a rolling update in Swarm; `compose up` is a no-op there too) and reports `Service <id> is already on <image>.`; otherwise set the new image on the service with `UpdateConfig.FailureAction=rollback`, wait for `UpdateStatus` completed; on failure, roll back to the previous spec, except a Core Hub that has opened its database (see below); write the new tag to the stack file on success |
| update of Conductor itself | reply first, then update its own service; Swarm replaces the task and rolls back if the new one fails; refused when it would be a downgrade (see below) |
| remove / undeploy | remove the service (undeploy also deletes it from the stack file) |
| removeNetwork | unchanged |
| migration to 2.x | refused (`SWARM_UNSUPPORTED`), both inside an update and on `POST /migrate-to-two` (501; 503 while the mode is unknown) |

### Conductor self-update guard

The Conductor's target version comes from the backoffice catalog
(`latestVersionGA`), which can be older than the running one: a GA without
Swarm support would come back compose-only and start editing and recreating
the stack. In swarm mode (never in compose) the Conductor therefore does not
update itself unless the target is greater, by semver, than the running
version (image tag, text after the first `-` ignored), and the running version
is a valid semver (a dev build such as `swarm-dev` is not). A target equal to
the running version is not an update.

A refused update is the item `{ id: <conductor>, status: 'ERROR', message }` of
the `POST /containers` reply (`checkModuleUpdate` reports it as `refusal` and
`needsUpdate: false`); the other services of the same request are updated as
usual, and a request that names only the Conductor updates nothing. An "update
all" reports the item too.

`GET /services/<conductor>/version` leaves out of `latestVersionAlpha`,
`latestVersionBeta`, `latestVersionGA` (and the changelog) a version that the
guard refuses, and the Conductor is not listed in `servicesToUpdate` /
`mandatoryUpdate` of the Core Hub version route in that case.

Restart with no ids and the update of other services never wait on the
Conductor: its own service is changed after the HTTP reply, without update mode
or watchdog. A failed update is rolled back with `docker service rollback`
unless Swarm already rolled it back (rolling back again would undo that), or it
is a Core Hub that has opened its database on the new version (see below). Images
are not pruned after an update: the Docker API only reaches the manager.

The stack file receives the Conductor's new image before Swarm replaces its
task. If Swarm rolls that back, the Conductor that starts again (the old image)
compares the stack file image with the image it is running and, when they
differ, writes the running image back (only that service; an image written as a
`${VAR}` is left alone) and logs a warning. It does so in any rollback state
(`rollback_started`, `rollback_paused`, `rollback_completed`): Swarm marks the
rollback completed only after its monitor window, so the service is usually
still `rollback_started` when the rolled back task boots. The running image is
read from the Conductor's own container (`Config.Image`, digest stripped); the
image of the service spec is used only when that inspect fails.

"Converged" means: `UpdateStatus.State` is `completed` (or absent for a
service never updated), the number of tasks in state `running` equals the
desired replicas, and that stays true for `UPDATE_VERIFY_SECONDS` (default 20)
within `UPDATE_VERIFY_MAX_WAIT_SECONDS` (default 180). `rollback_completed`,
`rollback_paused` or `paused` count as failure.

Core Hub also has to answer (README, "Updates: when an updated service counts as
good"): once it is converged the Conductor asks it by service name until it
answers, and then it has to stay converged for `UPDATE_VERIFY_SECONDS` more, all
within `UPDATE_VERIFY_MAX_WAIT_SECONDS`. Swarm replaces a crashed task with a
new one that converges again, so meanwhile the Conductor follows the tasks that
converged first: one that ends (`failed`, `rejected`) fails the update. Not a
task moved to another node (`shutdown`), nor one ended by its Docker daemon,
which Swarm calls `failed` too (exit code 143 or 255), or `complete` when it ends
with 0, as on Windows, nor any that ended while the Conductor's own Docker API
did not answer: the tasks that converge next are followed instead. A task that
Swarm ends as unhealthy fails the update, though it may end with 143 too.

Without an answer before, the service is rolled back, unless Core Hub answers
when it is asked once more right before the rollback, also after a wait for
Docker. After an answer, or when the log of the ended task says that only its
port could not be opened, it is not, because its database is open on the new
version. That rule is the Conductor's: a task that fails inside Swarm's own
monitor window (`UpdateConfig.Monitor`) is rolled back by Swarm by itself,
whether Core Hub had answered or not.

Core Hub cannot be asked while a healthcheck you added keeps its task in
`starting`: the service is not converged then, and one that still is not when
`UPDATE_VERIFY_MAX_WAIT_SECONDS` are over is rolled back like any other.
`UPDATE_VERIFY_CORE_HUB_ANSWER=false` turns the question off.

Swarm pulls the new image while the task starts (compose pulls before `up`), so
the time a task of the new spec spends in `preparing` without an error does not
count against `UPDATE_VERIFY_MAX_WAIT_SECONDS`: a large image, such as a Windows
one of a few gigabytes, is not rolled back for downloading slowly. The pull itself
is bounded by `UPDATE_PULL_MAX_WAIT_SECONDS` (default 1200). A task that cannot be
scheduled stays `pending` and still counts.

## Other routes

- `GET /containers`: one entry per stack service (`type` as under Identity); `info` is built from the
  newest running task (container id, node, state, image without digest) plus
  a `swarm` object `{ serviceId, node, replicas, desiredReplicas, updateState }`.
- `GET /services*`: read the stack file (long-syntax volumes/ports supported).
- `POST/PUT /services`: write the stack file; new services get
  `deploy.restart_policy.condition: on-failure` instead of `restart:`, no
  `container_name`/`depends_on`, network `gluesync-net`.
- Version routes: current tag from the service spec image (digest stripped).
- `POST /collect-logs`: `docker service logs` per stack service instead of
  `docker ps` / `docker logs` on the local node.

## Kit requirements

Conductor runs as a stack service on a manager (`node.role == manager`), with
`/var/run/docker.sock`, the kit directory bound as
`/opt/gluesync-conductor/root-folder`, and `DKR_COMPOSE_FILE` set to the stack
file's absolute path inside the container. One replica only.

The `docker` CLI (for `docker stack deploy` and `docker service logs`) is run by
absolute path, never looked up on `PATH`: `/usr/local/bin/docker`,
`/usr/bin/docker` or `/bin/docker` on Linux, `C:\Windows\System32\docker.exe`
(where the Windows image puts it) or `C:\Program Files\docker\docker.exe` on
Windows. `DOCKER_CLI_PATH` overrides them.
