# Gluesync Conductor - Container Management API

![Gluesync Conductor Logo](./packages/gluesync-conductor/public/gluesync-conductor.svg)

## Overview

Gluesync Conductor is a container management platform that provides a comprehensive RESTful API for managing Docker containers, with a focus on flexible configuration and consistent response formats.

## Features

- **Container Listing**: Get detailed information about all containers
- **Container Details**: Retrieve configuration for specific containers
- **Container Management**: Add, update, and manage containers
- **Version Checking**: Check for available container updates
- **Container Persistence**: Track which containers are persisted in configuration
- **Docker Label Integration**: Use Docker labels for container identification
- **Gluesync SDK Integration**: Connect to CoreHub for advanced orchestration capabilities

## Installation

### Prerequisites

- Node.js 16 or higher
- Docker and Docker Compose
- Yarn package manager

### Quick Start

```bash
# Install dependencies
cd packages/gluesync-conductor
yarn install

# Start the service
PORT=50015 yarn dev
```

## Available Scripts

### Code Quality
- **`yarn format`** - Format all files using Prettier
- **`yarn format:check`** - Check if files are properly formatted
- **`yarn format:write`** - Format files and write changes
- **`yarn lint`** - Run ESLint across all workspaces
- **`yarn lint:fix`** - Auto-fix ESLint issues across workspaces

### Development
- **`yarn type-check`** - Run TypeScript type checking across workspaces
- **`yarn build`** - Build all packages in topological order
- **`yarn do`** - Complete setup: install → build → type-check

### Documentation
- **`yarn get-openapi`** - Generate OpenAPI documentation from gluesync-conductor service


## API Endpoints

The Gluesync Conductor API provides the following endpoints for container management:

### Container Listing

**GET /containers**

Returns a list of all containers with detailed information including:

- Container ID
- Name
- Image
- Tag
- Version Tag (from labels)
- Persistence status
- Running status
- Creation time
- Status
- Ports
- Environment variables

**Response Format:**

```json
{
  "success": true,
  "data": [
    {
      "id": "1eab590c0dbfa0c1cd8e8e67a1f9cefc0b8f4909b4e2a0981eab6de0d5867529",
      "name": "gluesync-agent",
      "image": "molo17/gluesync-agent",
      "tag": "latest",
      "persisted": true,
      "created": "2025-04-10T14:23:45.000Z",
      "running": true,
      "status": "running",
      "ports": ["8080:8080"],
      "environment": {
        "GLUESYNC_MODULE_TAG": "conductor"
      }
    }
  ]
}
```

### Get Container

**GET /containers/{id}**

Retrieves detailed configuration for a specific container by its ID.

**Response Format:**
```json
{
  "success": true,
  "data": {
    "imageName": "gluesync-agent",
    "type": "target",
    "nickname": "gluesync-agent",
    "tag": "latest",
    "persisted": true,
    "environment": {
      "GLUESYNC_MODULE_TAG": "conductor",
      "type": "target",
      "maxRamPercentage": 90.0
    },
    "ports": ["8080:8080"],
    "volumes": ["/data:/app/data"]
  }
}
```

### Get Container Version

**GET /containers/{id}/version**

Checks for the latest available version of a container from the MOLO17 backoffice API.

**Response Format:**
```json
{
  "success": true,
  "data": {
    "container": {
      "id": "1eab590c0dbfa0c1cd8e8e67a1f9cefc0b8f4909b4e2a0981eab6de0d5867529",
      "name": "gluesync-agent",
      "image": "molo17/gluesync-agent",
      "tag": "latest"
    },
    "version": {
      "current": "1.2.3",
      "latest": "1.3.0",
      "updateAvailable": true
    }
  }
}
```

### Add Container

**POST /containers**

Adds one or more containers to the system. Containers are added to the Docker Compose file and can be started separately.

**Request Format:**

```json
{
  "containers": [
    {
      "imageName": "gluesync-agent",
      "type": "target",
      "nickname": "my-agent",
      "tag": "1.2.3",
      "environment": {
        "DEBUG": "true"
      },
      "ports": ["8080:8080"],
      "volumes": ["/data:/app/data"]
    }
  ]
}
```

**Response Format:**
```json
{
  "success": true,
  "data": {
    "message": "Containers added successfully"
  }
}
```

### Update Container

**PUT /containers/{id}**

Updates the configuration of an existing container.

**Request Format:**

```json
{
  "imageName": "gluesync-agent",
  "type": "target",
  "nickname": "updated-agent",
  "tag": "1.3.0",
  "environment": {
    "DEBUG": "false"
  },
  "ports": ["9090:8080"],
  "volumes": ["/new-data:/app/data"]
}
```

**Response Format:**
```json
{
  "success": true,
  "data": {
    "message": "Container updated successfully"
  }
}
```

### Pull Container Image

**POST /containers/{id}/pull**

Pulls the latest version of the image for a specific container from Docker Hub or the configured registry.

**Response Format:**
```json
{
  "success": true,
  "data": [
    "Pulling from molo17/gluesync-agent",
    "Digest: sha256:1234567890abcdef...",
    "Status: Downloaded newer image for molo17/gluesync-agent:latest"
  ]
}
```

### Restart Container

**POST /containers/{id}/restart**

Gracefully restarts a container with a 10-second timeout.

**Response Format:**
```json
{
  "success": true,
  "data": [
    "Container 1eab590c0dbf restarted successfully"
  ]
}
```

### Collect Logs

**POST /collect-logs**

Collects the logs of every container and the diagnostics of the environment
into an archive and sends it to MOLO17 support.

**Request body** (all fields optional):

| Field | Meaning |
|-------|---------|
| `voucher` | Support voucher of the ticket (`GSV-XXXX-XXXX-XXXX`, case and separators do not matter). The archive goes straight into that ticket through the support portal |
| `ticketId` | Legacy upload: ticket key (`GSSD-1234`, `1234` or `#1234`) |
| `email` | Legacy upload: e-mail of the person sending the logs |
| `localOnly` | `true` keeps the archive on the host and ignores every credential |

`voucher` cannot be combined with `ticketId` or `email` (`400`, `code: "validation"`).

With a voucher the portal checks it **before** anything is collected, the archive
is streamed to the portal in parts (never held in memory), and nothing falls back
to WebDAV, FTP or the legacy script. The archive is deleted only when the portal
confirms it holds every byte (`verified: true`); otherwise it stays and
`archivePath` says where. Without a voucher the legacy path runs unchanged:
WebDAV, then FTP, then the legacy script.

The portal address defaults to `https://api.support.molo17.com` and can be
overridden with `GLUESYNC_SUPPORT_API_URL` (a trailing slash is ignored).
Requests (the API and the storage uploads) go through `PROXY_HTTPS` /
`PROXY_HTTP` when they are set. The `User-Agent` and the upload's
`source.version` carry `CONDUCTOR_VERSION` (CI bakes it into the image),
otherwise the tag of the image the Conductor container runs, and `unknown`
only outside a container with no `CONDUCTOR_VERSION`.

**Response Format:**
```json
{
  "success": true,
  "output": "...",
  "uploadedVia": "portal",
  "ticketKey": "GSSD-1234",
  "size": 12894208,
  "verified": true
}
```

`uploadedVia` is `portal`, `webdav` or `ftp`. `archivePath` is present when the
archive was kept (local-only mode, or an upload the portal could not verify).

**Errors** are `{ "success": false, "error": "...", "details"?, "code"?, "maxBytes"? }`:

| Status | `code` | Meaning |
|--------|--------|---------|
| 400 | `validation` | `voucher` sent together with `ticketId` or `email` |
| 400 | `voucher_format` | The voucher is not `GSV-XXXX-XXXX-XXXX`; the portal was not called |
| 400 | `voucher_invalid` | Unknown or revoked voucher |
| 400 | `voucher_expired` | The ticket was closed more than 30 days ago |
| 400 | `file_too_large` | The archive exceeds what the portal takes (`maxBytes`, at most 5 GiB); the archive is kept |
| 429 | `rate_limited` | The portal is limiting requests from this host |
| 502 | `portal_unreachable` | The portal or its storage could not be reached; check the proxy and the firewall (the portal API and `*.s3.eu-central-1.amazonaws.com`) |
| 500 | none | Collection or archive failure |

## Updates: when an updated service counts as good

After an update recreated a service, the Conductor watches it before it reports success, on Compose, Podman, Windows and Swarm (what Swarm does is in [`docs/swarm-mode.md`](packages/gluesync-conductor/docs/swarm-mode.md)). A service that restarts, exits or becomes unhealthy fails its update and goes back to the previous image.

Every service has to stay up for `UPDATE_VERIFY_SECONDS`, and be healthy when it has a healthcheck. **Core Hub also has to answer**, because it has no healthcheck and staying up says little about it: it migrates its database before it opens its port, and a migration that fails can take it down a minute after its start. The Conductor waits until it answers, and then for it to stay up for `UPDATE_VERIFY_SECONDS` from there. It asks the new container, at its own address, for `GET /health` on Core Hub's port (`GLUESYNC_PORT`, default 1717). Any answer below 500 counts, a redirect or a 401 too, since older versions have no `/health`. For the standby site of a disaster-recovery pair, which does not open that port, the control port answering `STANDBY` counts.

| What Core Hub does | Outcome |
|---|---|
| Answers, and stays up for `UPDATE_VERIFY_SECONDS` after that, or until `UPDATE_VERIFY_MAX_WAIT_SECONDS` are over | `OK` |
| Restarts or exits before it ever answered | `ERROR`, rolled back to the previous image, for a migration that failed: the previous version can still open the database. A rollback that has to wait, for the other services of the update or for Docker, asks once more right before it: a Core Hub that came up meanwhile is not rolled back |
| Restarts or exits before it answered, and its log says `The Gluesync web server could not start on port …` | `ERROR`, **not** rolled back: it had already opened its database, as in the next row |
| Answers, then restarts or exits before the check is over | `ERROR`, **not** rolled back: it has opened its database, and the previous version cannot open a migrated one. The compose or stack file keeps the new image, also when the two versions happen to have the same database: the Conductor cannot tell. Look at its log, then update to a version that works |
| Still runs after `UPDATE_VERIFY_MAX_WAIT_SECONDS` without an answer, or had been up for `UPDATE_VERIFY_SECONDS` when Docker stopped answering for longer than `CONDUCTOR_DOCKER_WAIT_MS` | `OK`, and the message says that it has not answered yet: a long migration is not a failure |
| Still has a healthcheck (one you added) on `starting` after `UPDATE_VERIFY_MAX_WAIT_SECONDS`, on Compose, Podman or Windows | `OK`, with the message of the row above only when it has not answered |
| The same on Swarm, which does not route to a task before it is healthy | `ERROR`, rolled back |

A Core Hub that crashes for the first time after the check is over is not noticed by the update. One that is killed after its migration but before it answers looks like one whose migration failed, and is rolled back.

| Variable | Default | Meaning |
|---|---|---|
| `UPDATE_VERIFY_SECONDS` | `20` | How long an updated service has to stay up. On Compose, `0` turns the whole check off, Core Hub's answer included |
| `UPDATE_VERIFY_MAX_WAIT_SECONDS` | `180` | Longest check of one service: the wait for a healthcheck to report healthy, and for Core Hub to answer. The update request stays open meanwhile |
| `UPDATE_VERIFY_CORE_HUB_ANSWER` | `true` | `false` does not ask Core Hub for an answer: it counts as good once it stayed up for `UPDATE_VERIFY_SECONDS`, like the other services |

## Updates: running pipelines go into maintenance mode

When an update (`POST /containers {"action": "update"}`) changes Core Hub's image, on Compose or on Swarm, the Conductor first puts every **running** pipeline into Core Hub's maintenance mode, which drains and stops sync gracefully, and takes the same pipelines out of it afterwards:

1. Once the services to update are known and before the compose/stack file is written, the Conductor lists the pipelines and pauses those that are configured, not already in maintenance mode, and have an entity syncing or migrating. Stopped pipelines, drafts and pipelines a user put in maintenance mode are left alone, and stay as they are after the update.
2. It waits until every paused pipeline reports maintenance mode. If that takes longer than `UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS`, the update is refused with **409**, no image changes, and the pipelines paused so far are resumed (a pipeline still draining is resumed as soon as it gets there). If Core Hub refuses a command or cannot list the pipelines, the update is refused with **502**, with the same clean-up. A **401** is not a refusal yet: Core Hub ends the session of the Conductor's module token once it goes unused for its session duration (72 hours by default), even with the module connection up, so the Conductor gets a new token with a new handshake and sends the request once more; only a second 401 refuses the update. If no new token comes within 30 seconds, Core Hub counts as not answering (see below). If Core Hub does not answer at all (stopped, restarting, or the Conductor's module connection still reconnecting), the Conductor keeps trying until the same timeout, then refuses the update with **503** `Update refused: Core Hub did not answer`: nothing is paused and no image changes, so Core Hub's image never changes while a pipeline may still be syncing. The timeout bounds the whole pause, from the first request to Core Hub to the last pipeline in maintenance mode.
3. The pipelines are resumed as soon as Core Hub passes the check of its update (it stayed up and it answers, see above), without waiting for the modules (Chronos, Grafana, Prometheus, the proxy), which carry no sync. If Core Hub fails and is rolled back, they are resumed on the previous version after the rollback; if it fails with its database already open, it is not rolled back and they are resumed once it is back.
   On Windows the Conductor cannot reach a recreated Core Hub until it restarts (Windows NAT keeps the old DNS answer), so it restarts itself once the whole update (stability check, rollback, reply) is done, and the restarted Conductor resumes the pipelines from the file below. The reply says `Resumed once the Conductor has restarted: …`.

The list of paused pipelines is written to `.conductor/update-paused-pipelines.json` next to the compose/stack file before the first pipeline is paused, and removed once all are resumed. Pipelines still in the file are resumed as soon as Core Hub is back, however long that takes: the Conductor tries at its start, every time its module connection makes a new handshake with Core Hub (Core Hub restarted, updated, or reachable again), and when an update ends. Waiting for Core Hub has no deadline: a Core Hub that takes longer than `UPDATE_MAINTENANCE_RESUME_TIMEOUT_SECONDS` to answer after an update (GS-1567) gets its pipelines back at its next handshake instead of keeping them in maintenance mode until someone takes them out by hand. Each attempt waits for the lock of container actions, so it runs after an update or restart in progress, and holds it for at most 30 seconds. While Core Hub is connected but does not take a pipeline out, the Conductor tries again after 10 seconds, doubling, up to 6 attempts (about 5 minutes); then it waits for the next handshake, update or start. A pipeline that is gone is dropped from the file. `UPDATE_MAINTENANCE_RESUME_ON_RECONNECT=false` stops the attempts on handshakes: the pipelines are then tried only at the Conductor's start and when an update ends.

A Conductor self-update and an update of the modules alone do not pause anything. A Core Hub without the pipeline API (before 2.2.9) has nothing to pause: the update goes on as before and the reply says so.

To update a Core Hub that is down (and so cannot pause anything), set `UPDATE_PIPELINE_MAINTENANCE=false` on the Conductor for that update; the 503 refusal says so too.

| Variable | Default | Meaning |
|---|---|---|
| `UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS` | `300` | How long Core Hub has to answer and the running pipelines to report maintenance mode before the update is refused (503 when Core Hub never answered, 409 when a drain did not finish). An update request can shorten it for itself with `drainTimeoutSeconds` (see below), never lengthen it |
| `UPDATE_MAINTENANCE_RESUME_TIMEOUT_SECONDS` | `300` | How long the update itself keeps trying to resume them before it replies; what is left is resumed at Core Hub's next handshake (see above), with no deadline |
| `UPDATE_MAINTENANCE_RESUME_ON_RECONNECT` | `true` | `false` stops resuming the pipelines an update left in maintenance mode at each handshake with Core Hub; they are then tried only at the Conductor's start and when an update ends |
| `UPDATE_PIPELINE_MAINTENANCE` | `true` | `false` turns the whole behaviour off, for example to update a Core Hub that is down |
| `COREHUB_KEEPALIVE_INTERVAL_SECONDS` | `300` | How often the Conductor reads Core Hub's `GET /system/conditions` (`/authentication/me` on a Core Hub before 2.3.2, which redirects the path to its web UI) with its module token. The read keeps the session behind the token alive, and a token Core Hub refuses is renewed with a new handshake at once. `0` turns it off |

Core Hub's item in the reply carries two more fields (nothing else changes):

```json
{
  "id": "gluesync-core-hub",
  "status": "OK",
  "message": "Agent gluesync-core-hub updated and restarted.",
  "pausedPipelines": ["8a1f…", "c03e…"],
  "resumedPipelines": ["8a1f…", "c03e…"]
}
```

Core Hub endpoints used (gluesync-kotlin `corehub/src/main/kotlin/com/molo17/gluesync/corehub/server/route/rest/`), with the token Core Hub gives the Conductor in the module handshake (role `EXTERNAL_MODULE`, which may start and stop replication):

| Call | Source |
|---|---|
| `GET /pipelines` (`isInMaintenanceMode`, `configurationCompleted`) | `PipelinesRoutes.kt` `basicPipelinesRoute`, `PipelineResponseDto` in commons-model |
| `GET /pipelines/{id}/entities-status` (`isSyncActive`, `isMigrationActive`) | `PipelinesRoutes.kt`, `EntityStatus` in commons-model |
| `POST /pipelines/{id}/commands/maintenance/enter` and `/exit` | `SyncCommandRoutes.kt` `maintenanceRoutes`, mounted by `RestRoutes.kt` `commandRoutes` |

## Updates: per-request drain, versions and disaster-recovery pairs

These are for Oneglue's remote site update; a request without the new fields behaves as before.

**Drain per request.** An update request (`POST /containers` with `action: update`) may carry `drainTimeoutSeconds`, an integer of at least 30. It shortens `UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS` for that update and never lengthens it; a lower or missing value keeps the setting.

**Versions in the handshake.** Once the container engine is known, the `/ext-module` handshake also sends `Module-Version` (this Conductor's version: `CONDUCTOR_VERSION`, else its image tag) and `Module-Runtime-Version` (the Docker or Podman engine version). A value that is empty, `unknown` or longer than 64 characters is not sent, and a version that cannot be read never holds back `Module-Environment`. Core Hub 2.3.4 and later report them as `managerVersion` and `runtimeVersion`.

**Standby update of a DR pair.** An update that includes Core Hub or Chronos on a host with `GS_DR_ENABLED` is refused with **409**, as before, unless the request carries `pairRunId` (1 to 128 characters) **and** this host's Core Hub reports `STANDBY` on the open `GET /health` of its DR control port (`GS_DR_CONTROL_PORT`, HTTPS first, then HTTP). Such an update does not drain pipelines: a standby runs none and serves no REST API. Without the ID, on the active site, or when the role cannot be read, the update is refused as before, with the reason in front of `details`.

**Requests the active Core Hub relays.** A standby's Core Hub serves no API, so Oneglue reaches this Conductor through the active Core Hub of the pair (gluesync-kotlin `DrPeerModuleRelay`). The active node checks the user, then forwards without the user's credentials, signed in `X-GS-DR-Auth` with the shared secret of the pair (the Core Hub DrHmac format over the method, the path with its query, and the SHA-256 of the body; 60 s replay window) and naming the user in `X-GS-DR-Relay-User` and `X-GS-DR-Relay-Role`. Conductor accepts such a request in place of the user check only on `GET /containers`, `/health`, `/version`, `/services/{id}/version[/{channel}]` and `POST /containers` with `action: update`, and runs it as `EXTERNAL_MODULE`:

- another endpoint: **403**; a POST whose action is not `update`: **403**;
- a bad, replayed or out-of-window signature: **401**, unsigned;
- a body over 64 KiB: **413**, refused while it is read, before the signature is checked;
- every answer to a verified request, refusals included, carries `X-GS-DR-Auth`, signed as this site's node id.

The secret and the node id come from `GS_DR_SHARED_SECRET` and `GS_DR_NODE_ID` in Conductor's environment when set. Otherwise Conductor reads them from this site's `gluesync-dr.env`, the 0600 file its DR setup writes for Core Hub, at each relayed request, so a pair set up by Conductor needs no change to Conductor's service and a disable turns the path off at once. With no secret, the `X-GS-DR-Auth` header is ignored and the user check applies. The secret is never logged or returned.

| Variable | Default | Meaning |
|---|---|---|
| `GS_DR_SHARED_SECRET` | from `gluesync-dr.env` | The shared secret of the pair, to verify relayed requests and sign their answers. Set it only for a pair not set up by Conductor |
| `GS_DR_NODE_ID` | from `gluesync-dr.env`, else `peer-module` | The node id this Conductor signs its answers with; a request signed with it is refused |
| `GS_DR_CONTROL_PORT` | `1719` | The DR control port of this host's Core Hub, read for its role before a standby update |

## Disaster recovery: the certificate of the reverse proxy

The active Core Hub of a DR pair relays the updates of its standby site through the reverse proxy of that site
(`https://<host>/conductor/api`), and checks its certificate, host name included. Every kit ships the same default
certificate for the proxy (`shared/gluesync-cert.pem`, `CN=gluesync.com`), whose private key is in every kit: Core Hub
never trusts it. Conductor gives the proxy a certificate of the site's own:

- **At DR setup.** Once the first site is set up, or the second one joins, and their services are recreated, Conductor
  generates a certificate naming the host of this site's URL (`thisSite.url`, or the joiner's URL in the pairing code),
  writes it with its key over the files the proxy serves as its default certificate, and restarts the proxy once, after
  Core Hub and Chronos (the 202 of the setup lists it in `restarting`). It does this only when the proxy still serves the
  shared kit certificate, or one Conductor generated that does not name the host yet or ends within 30 days; the hosts a
  POST gave before are kept, after the site's own. A host that is not a DNS name or an IP address (a wildcard, an
  address with a zone index, `0.0.0.0` or `::`) is never used. A failure is logged and leaves the setup as it is.
- **On request.** `GET /disaster-recovery/proxy-certificate` shows the certificate the proxy serves (subject, names,
  validity, SHA-256 fingerprint, `sharedKitKey`, `generated`; never a key), whether Conductor may replace it, and in
  `warnings` when it has expired or ends within 30 days, or when the key file is not the one of the certificate.
  `POST /disaster-recovery/proxy-certificate` with `{"hosts": ["dr-a.example.com"]}` (1 to 10 DNS names or IP addresses
  the peer reaches this site at; no wildcard, zone index or unspecified address) generates one, answers 202, then
  restarts the proxy. Both need the role that may modify the configuration.

The proxy serves this certificate to every client of the site, the browser included. A browser that accepted the
shared kit certificate shows the certificate warning again after the restart, and the page's own requests fail until it
is reloaded and the new certificate accepted; the same holds for any other client that trusted the old one (Courier
callers, monitoring). The 202 of the setup names the proxy in `restarting` when this happens. The certificate is
written after the reply: when that step fails, or Conductor stops before it, the setup is not undone and the site keeps
the kit certificate, with a warning in the log; generate it then with `POST /disaster-recovery/proxy-certificate`.

The certificate is self-signed: ECDSA P-256, valid 825 days, CA:false, server authentication only, every host in its
subject alternative names. The peer site then trusts it in Core Hub (Settings, Disaster recovery, Trust between the
sites, from Core Hub 2.3.4.0), after comparing the fingerprint. What Conductor never does:

- replace a certificate of the customer's own (any other than the shared kit one or one it generated): 409;
- act on Swarm, where the proxy reads its certificate from Swarm secrets: 409 (DR setup is refused on Swarm anyway).

Conductor finds the files through the proxy service of the compose file: `traefik.yml` names the dynamic file
(`providers.file.filename`), whose `tls.stores.default.defaultCertificate` (else the first of `tls.certificates`) names the
certificate and its key, each mapped through the bind mounts of the proxy to the kit folder Conductor mounts (a named volume is not followed). The proxy restarted is the
one of Conductor's own compose project, when Conductor knows it. The files
are written in place (each is mounted on its own), the key with mode 0600 on Linux (on Windows it keeps the access
rights of the file it replaces). Podman kits work as Compose ones. The previous files are copied first to
`.conductor/proxy-certificate-backup/<UTC time>/`, and put back, with a second restart, when Docker fails to restart the
proxy container. Conductor does not check what the restarted proxy serves: a proxy that starts but cannot read the new
files (for example a proxy run as a user that cannot read a 0600 key) keeps the new files, and the backup is the way back.
Conductor records the fingerprint it generated, and the one of the generated certificate it replaced, in
`.conductor/proxy-certificate.json`, before it writes the files: a Conductor stopped between the two still takes the
files left on disk as its own. The record stays `pending` until the proxy has restarted: a Conductor that finds it so at
its start finishes the replacement (it restarts the proxy, or generates the certificate again for the same hosts when
only one of the two files was written, which would leave the site without HTTPS). In the kits Conductor serves its own API
with the same two files, so it generates them again before its server starts: with a key that is not the one of the
certificate it could not start at all. Disabling DR leaves the certificate in place: it is the site's identity, and the
peer may still trust it.

| Variable | Default | Meaning |
|---|---|---|
| `DR_PROXY_CERTIFICATE` | `auto` | `keep` turns off the certificate DR setup generates by itself; `POST /disaster-recovery/proxy-certificate` still works on request |

## Updates: release channels and the downgrade guard

An update never moves a service to an older version than the one it runs unless
the request lists it in `allowDowngrade`; a refused service gets an `ERROR`
item with the reason, and the rest of the update goes on (the reply stays
`success: true`). Core Hub and the agents move together: one refused agent
holds back Core Hub and every other agent, each with an `ERROR` item naming
the refused service, so read the items, not only `success`. In dev mode each
component can follow its own release channel. Details, and how versions are
ordered: [docs/release-channels.md](packages/gluesync-conductor/docs/release-channels.md).

## Updates: image clean-up

After an update on Docker Compose (and Podman, Windows), Conductor removes the
older images of the stack it manages, and only those. An image is removed when:

- every name it has is in a repository that a service of the compose file uses
  (`molo17/gluesync-*`, the kit's `molo17/traefik`, `molo17/prometheus`,
  `molo17/grafana`, `molo17/portainer`, or whatever else the compose file
  names);
- no container uses it, running or stopped;
- a container of a compose service of Conductor's own compose project ran it
  before the update, whatever its tag (`latest`, `develop`) and even with no
  name left (an image whose tag the update pulled again keeps neither tag nor
  digest on Docker's containerd image store); or each of its tags is older than
  a tag a container of that repository runs (`2.3.3.0` before `2.3.3.1`; a
  leading `v`, `v3.6.0` before `v3.7.20`, is read too), and an image with no
  tag left belongs to a repository a container runs.

Older images of a repository that no container runs any more (one the compose
file stopped naming, or a service that was removed) are kept.

Images of any other repository on the host are never touched, nor an image
that also carries a name outside the stack, nor an image the stack did not run
whose tag cannot be ordered (`latest`, `lts`). Removal is never forced: each
tag is untagged in turn, and an image that a container took meanwhile stays.
The update reply carries `pruneResult`
(`Pruned N images, and reclaimed X MB disk space successfully`, the space
Docker reports as not shared with another image) or `pruneError`; a failed
clean-up never fails the update. Swarm prunes nothing (the Docker API
only reaches the manager).

Before this change (Conductor 0.14.8, and the 0.14.9 alphas built before it)
the clean-up was `docker image prune -a`: every image no container used was
deleted, Gluesync's or not.

| Variable | Default | Effect |
|---|---|---|
| `UPDATE_IMAGE_PRUNE` | `stack` | `stack`: the clean-up above. `all`: every unused image on the host, as before this change. `off`: no clean-up. Any other value is read as `stack`, with a warning in the log |

## Updates, restores and rollbacks made by Gluesync Control

Gluesync Control (the `gluesync` command on Linux, `gluesync.exe` / `gluesync.com`
on Windows) updates, restores and rolls back the stack on its own: it stops
Core Hub, rewrites the compose file and runs `compose up`. While it does, it
keeps `.gluesync-control-operation.json` in the install folder (the folder
Conductor mounts as `root-folder`), refreshes its `heartbeatAt` every 15 s and
removes it at the end. While that file is there:

- every container action is refused with 409 and `Retry-After`, the details
  naming the operation and how to release it (`Gluesync Control is running an
  update on this server (started at …); try again when it has finished (if
  Gluesync Control no longer runs, remove .gluesync-control-operation.json
  from the install folder)`);
- the work that waits for the container-action lock (the startup heals, the
  proxy error pages heal after a proxy start, the Chronos scrape heal, the
  resume of paused pipelines) waits for Control too;
- a Conductor that starts meanwhile, as Control's own `compose up` makes it
  do, waits before its startup checks (the compose guard, the Swarm
  self-image reconcile, the Conductor heal and its self-restart);
- the compose file and `.env` are not written, whatever asks for it (a
  container action already running, the legacy-update switch, the release
  channels, a service change, the disaster-recovery setup): the request
  fails with 503 and the `CONTROL_OPERATION_RUNNING` diagnosis, to retry
  once Control has finished;
- a heal or a disaster-recovery change whose recreate fails while Control
  holds the install does not put the compose file back and recreates nothing
  again: the compose file is Control's then. The other file of the change
  (`traefik.yml`, which the proxy heals edit and Control's rollback puts back
  too, or `gluesync-dr.env`) is matched to the compose file found on disk: it
  stays as the change wrote it while that compose file carries the change
  (its labels and ports, or the disaster-recovery wiring), and goes back to
  what it was when it does not. A `traefik.yml` that is no longer the one the
  heal wrote is Control's, and is left alone; a compose file that cannot be
  read leaves the other file as it is;
- `traefik.yml` is not written by a heal that finds the marker right before
  the write;
- a compose file that looks broken is not restored from its last-good copy:
  Control may be in the middle of writing it.

The marker only stops what starts, or writes, after Control wrote it: a
container action that was already running goes on, its writes of the compose
file fail as above, and what it does after a failed write (an update rolls
its services back with `compose up`) can still recreate services. Control's
own documentation says the same from its side: do not start an update from
the UI and from Control at once.

On Docker Swarm the file Control and the Conductor write is the kit's stack
file (`DKR_COMPOSE_FILE`), in the same folder as the marker: everything above
applies to it.

A marker whose heartbeat has stopped for `CONTROL_OPERATION_STALE_SECONDS`
belongs to a Control that was killed or a host that rebooted: it is logged as
stale and ignored. Control writes `heartbeatAt` with the host's clock, which
the clock of a WSL2 or Docker Desktop VM can drift away from after a sleep, so
the Conductor judges by its own clock once it has seen the heartbeat move: the
marker is held while the heartbeat moved forward within the stale age, however
far apart the two clocks are. Until it has seen a beat, only the clocks can
tell: a heartbeat older than the stale age, or that far in the future (a clock
that was wrong while Control ran), is stale. So that a beat has been seen by
the time something asks, the Conductor looks at the marker every 5 s in the
background, and at startup it watches a marker that the clocks call stale for
20 s (longer than the 15 s between two heartbeats) before its startup checks
go on.

A marker held for longer than `CONTROL_OPERATION_MAX_HOLD_SECONDS` since its
`startedAt` is ignored too, with a warning in the log: a Control that hangs
while its heartbeat still runs would otherwise hold the install for good. The
default is a day, since the data copy of a rollback or restore of a very large
Core Hub can take hours. A marker caught half written has no `startedAt`, so
the limit does not apply to that read; it still goes stale once Control stops
writing. To release a hold earlier, check that no `gluesync` command or
Control window is still working on this server, then remove
`.gluesync-control-operation.json` from the install folder.

A marker that is there but cannot be read is judged by its modification time,
which Control's heartbeat keeps recent. When the install folder itself cannot
be looked at (an error other than "not found" on the marker's path, such as a
permission denied), whether there is a marker cannot be told: it is taken as
absent, so the Conductor does not wait, and the log warns once until the
folder can be read again. Conductor never writes or removes the file.

The loops that wait for Control, the background look and the check whether a
container action is running (which the proxy error pages heal asks after a
proxy start) read the marker without blocking. The entry to the
container-action lock and the guard before a write of the compose file or
`.env` read it synchronously, so that no action can start between the check
and the write.

| Variable | Default | Effect |
|---|---|---|
| `CONTROL_OPERATION_WAIT` | `true` | `false`: the marker is ignored, as before this change |
| `CONTROL_OPERATION_STALE_SECONDS` | `120` | how long the heartbeat may stand still before the marker is ignored; any value that is not a positive number is read as `120` |
| `CONTROL_OPERATION_MAX_HOLD_SECONDS` | `86400` | how long after its `startedAt` a marker is still waited for, whatever its heartbeat (a day: the data copy of a very large Core Hub can take hours); any value that is not a positive number is read as `86400` |

## Docker Labels

Gluesync Conductor uses Docker labels to identify and track containers. The following labels are used:

### 1. Service ID Label

**Label:** `com.molo17.conductor.service_id`

This label stores the container's id, which serves as a unique identifier. It helps Gluesync Conductor identify which containers are persisted in the Docker Compose configuration file.

**Example:**
```yaml
labels:
  - "com.molo17.conductor.service_id=my-container-id"
```

### 2. Agent Type Label

**Label:** `com.molo17.conductor.type`

This label identifies the container as an agent managed by Gluesync Conductor. It is automatically set to `agent` for all agent containers created through the API.

**Example:**
```yaml
labels:
  - "com.molo17.conductor.type=agent"
```

## HTTPS Support

Gluesync Conductor supports HTTPS for secure communication. The HTTPS implementation includes:

- Automatic HTTP to HTTPS redirection for browsers
- Support for TLS certificates
- Configurable SSL verification

### Configuration

HTTPS support is configured using environment variables:

- `SSL_ENABLED`: Set to `true` to enable HTTPS (default: `false`)
- `SSL_CERT_FILE`: Path to the SSL certificate file
- `SSL_KEY_FILE`: Path to the SSL private key file
- `SSL_SKIP_VERIFY`: Set to `true` to skip certificate verification (default: `true`)

### Example Usage

```bash
# Start with HTTPS enabled
SSL_ENABLED=true SSL_CERT_FILE=/path/to/cert.pem SSL_KEY_FILE=/path/to/key.pem PORT=50002 yarn dev
```

### Certificate Notes

- For development, you can generate self-signed certificates using OpenSSL
- For production, use certificates from a trusted certificate authority
- When using self-signed certificates in Chrome, you may need to type "thisisunsafe" when the certificate warning appears
- For Firefox, you may need to add a security exception

## Gluesync SDK Integration

Gluesync Conductor integrates with the Gluesync SDK to enable communication with CoreHub for advanced container orchestration capabilities.

### Configuration

The Gluesync SDK integration is configured using environment variables:

- `GLUESYNC_LICENSE_FILE`: Path to the Gluesync license file (default: `/opt/gluesync/data/gs-license.dat`)
- `GLUESYNC_SECURITY_CONFIG`: Path to the security configuration file (default: `/opt/gluesync/data/security-config.json`)
- `COREHUB_UDP_PORT_RANGE`: Port range for CoreHub discovery (default: `1718-1727`, recommended: `1717-1727`)

### Connection Management

The integration handles CoreHub connections with the following features:

- Automatic initialization on server startup
- Graceful shutdown on server termination
- Proper error handling and logging

## Persistence Management

Gluesync Conductor tracks which containers are persisted in the Docker Compose configuration file. This information is exposed through the `persisted` field in container responses.

- **persisted: true** - The container is defined in the Docker Compose file
- **persisted: false** - The container exists in Docker but is not defined in the Docker Compose file

This allows you to distinguish between containers that were created through the Gluesync Conductor API and those that were created by other means.

## YAML File Handling

Gluesync Conductor uses a fixed YAML file named `docker-compose.yml` located at the project root. This file stores the container configurations and is used to determine which containers are persisted.

You can provide your own YAML file by:

1. Placing a file named `docker-compose.yml` in the project root
2. Setting the `PROJECT_CWD` environment variable to point to a directory containing your YAML file

```bash
PROJECT_CWD=/path/to/your/directory PORT=50015 yarn dev
```

## Integration Guide

For detailed integration flows and code examples showing how to use the Gluesync Conductor API in your applications, see the [Integration Flows Guide](./packages/gluesync-conductor/docs/integration-flows.md). This guide includes:

- Diagrams for container addition and update workflows
- Code examples for common operations
- Best practices for API integration
- Complete integration examples with error handling

## Container engines

Docker is the default engine. Podman (rootful and rootless, Linux) is supported
through its Docker-compatible socket: see [Conductor on Podman](./packages/gluesync-conductor/docs/podman.md)
for the socket matrix, the kit `.env` keys, SELinux options and what is not
supported (Swarm). Docker Swarm stacks are described in
[Conductor on Docker Swarm](./packages/gluesync-conductor/docs/swarm-mode.md).

## Verifying an image

The GA and beta images, Linux and Windows, are signed from the first version whose tag (`release-vX.Y.Z` or
`beta-vX.Y.Z.N`) has the public key [`cosign.pub`](cosign.pub) in this repository; the versions tagged without it are
not, nor is one whose signing failed, which the version catalog never offers. Check an image with
[cosign](https://docs.sigstore.dev/cosign/) 3 and that key:

```bash
cosign verify --key cosign.pub molo17/gluesync-conductor:<version>
```

With cosign 2.6, add `--new-bundle-format`. The command fails when the image has no signature or was not signed by
MOLO17's key. Alpha and develop images are not signed.

## Development

```bash
# Run development server with auto-reload (HTTP)
PORT=50015 yarn dev

# Run development server with HTTPS
SSL_ENABLED=true SSL_CERT_FILE=./certs/cert.pem SSL_KEY_FILE=./certs/key.pem PORT=50015 yarn dev

# Run with CoreHub discovery port range
COREHUB_UDP_PORT_RANGE=1717-1727 PORT=50015 yarn dev

# Run tests
yarn test

# Build for production
yarn build
```

## Contributing

How code is written here, what a review checks, the quality gates and the release steps are in [AGENTS.md](./AGENTS.md).

## License

This project is dual-licensed under the GNU General Public License (GPL) Version 3 and the MOLO17 Commercial License. See the main project README for details.

Copyright (C) 2025 MOLO17. All rights reserved.
