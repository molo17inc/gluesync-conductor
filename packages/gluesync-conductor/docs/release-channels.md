# Release channels per component, and the downgrade guard

A deployment follows one release channel (GA, beta, alpha), set in Core Hub
(Settings, Release channel) and sent by the UI with every update. Two things
change here:

1. **Per-component channels (dev mode only).** Each component (Core Hub,
   Chronos, the Conductor, Grafana, Prometheus, Traefik, ...) can be taken from
   its own channel, so one component can be tried from beta while everything
   else stays on GA.
2. **Downgrade guard (always on).** An update never moves a component to an
   older version than the one it runs unless the caller asks for that
   component explicitly. Before this change, "update all" on beta moved the
   Conductor from 0.14.6 to 0.14.2.6 and Chronos from 0.3.6 to 0.1.75, because
   the backoffice beta rows were behind GA.

## Where the overrides live

In the deployment's compose (or stack) file, as a top-level extension field:

```yaml
x-gluesync-release-channels:
  gluesync-chronos: beta
```

Compose ignores `x-` fields, so writing it touches no container, and the
setting travels with the file (backups, the last-good copy, a restored
install). Keys are compose service ids. A component without a key follows the
deployment's channel.

Core Hub and the agents always run one version, so Core Hub's key moves the
agents too, and an agent cannot have a key of its own (the API refuses it).

## Dev mode gate

The gate is Core Hub's dev mode, the switch in the UI under Settings, Dev mode
(global config `DEV_MODE`). The Conductor asks Core Hub
`GET /global-config/dev-mode` as the caller, with the caller's `Authorization`
or `gs-auth` cookie, so it is the same switch the UI shows. Any answer other than
`{ "enabled": true }`, including Core Hub being down, counts as off.

- `PUT /update-channels` answers 403 while dev mode is off.
- An update or a version check applies the saved overrides only while dev mode
  is on. With dev mode off, the overrides stay in the file and are ignored, and
  the update logs a warning.
- Dev mode is asked about only when overrides are saved, so an install without
  overrides makes no extra call.

## API

| Call | What it does |
|---|---|
| `GET /update-channels?releaseChannel=ga` | Lists each managed service with its channel and why that channel applies (`deployment`, `override`, or `core-hub` for an agent), the running version, what that channel offers, the order between the two, and the `decision`: `update`, `current`, `downgrade-blocked`, `downgrade` or `not-offered`. Role: control. |
| `PUT /update-channels` `{ "overrides": { "gluesync-chronos": "beta" } }` | Replaces the overrides. `null` or `"default"` removes a key. Unknown services, agents and unknown channels are refused with 400, each one named. Role: configuration. Dev mode only. |
| `POST /containers` `{ "action": "update", ..., "allowDowngrade": ["gluesync-chronos"] }` | Lets the listed services move to an older version. Without it, a service whose channel offers an older version is left out with an `ERROR` item that gives the reason, and the rest of the update goes on. |
| `GET /services/:id/version/:releaseChannel` | Uses the service's own channel when it has an override, and adds `releaseChannel`, `channelSource` and, for an older offer, `downgrade { version, channel, reason }`. A version older than the running one no longer appears in `latestVersion*`, so the UI does not offer it as an update, and `servicesToUpdate` does not list it. |

**Core Hub and the agents are held back together.** They always run one
version, so when one of them is refused, none of them moves: an agent running a
newer build than the channel offers (say `2.3.4.0` while GA offers `2.3.3.1`)
holds back Core Hub and every other agent on "update all". The reply is still
`success: true`, and the refusal is only in the items: the refused service has
an `ERROR` item with the reason, and Core Hub and each other agent an `ERROR`
item `<id> runs Core Hub's version and is held back with <refused id>, which is
refused: <reason>`. The modules (Chronos, Grafana, ...) are updated as usual.
To move all of them, list Core Hub's id in `allowDowngrade`. A client must read
the items, not only `success`, to tell that Core Hub did not move. The reply
has no top-level field for it: adding one changes the response schema (and
`openapi.json`), which this change leaves as it is.

Example: Chronos from beta, everything else on GA. With dev mode on,
`PUT /update-channels {"overrides":{"gluesync-chronos":"beta"}}`, then the
usual "update all" with `releaseChannel: "ga"`.

## Version order

`compareReleaseVersions(running, target)` gives `newer`, `older`, `same` or
`unordered`:

- The leading numbers are compared first, and a missing number counts as 0:
  `0.14.2.6 < 0.14.6` and `2.3.3 == 2.3.3.0`.
- Except for a fourth number on top of the same three: `X.Y.Z` against
  `X.Y.Z.N` (N not 0) is `unordered`, because the fourth number is used both
  ways. The Conductor's `beta-v0.14.2.1` to `.6` came before
  `release-v0.14.2`, while `alpha-v0.14.6.1` came after `release-v0.14.6`.
  So moving from beta `0.14.2.6` to GA `0.14.2` goes ahead. Two versions that
  both carry a fourth number are still ordered by it: `0.14.6.1 < 0.14.6.2`.
- With equal numbers, a version that carries extra build markers after the
  other's suffix is the earlier build. Build markers are commit hashes and
  `develop`, `dev`, `snapshot`, `alpha`, `beta`, `rc` and `mrN`. So
  `2.3.3.0.66c2d05a26 < 2.3.3.0` and
  `13.0.14.dashboard3.develop < 13.0.14.dashboard3`.
- Suffixes of the same shape are ordered by their counter:
  `dashboard3 < dashboard4`. A commit hash is never read as a counter, even
  when it looks like one: `2.3.3.0.ab12345678` against `2.3.3.0.ab98765432` is
  `unordered`.
- The image variant suffix (`-debian`, `-alpine`) and a leading `v` are
  ignored.
- Anything else is `unordered`. Such an update goes ahead as before, and the
  preview reports it as `unordered`.

The existing Swarm guard for the Conductor (`conductorUpdateRefusal`) is kept.
On Swarm it still refuses a target that is not newer, and a running dev build.
The downgrade guard now runs before it on every orchestrator.

## GKO counterpart (not in this MR)

GKO (`gluesync-operator`) resolves versions the same way: `observe()` takes
`Backoffice.Versions(name).ForChannel(p.Channel())` for every workload, and the
API server's `/services/:id/version` does the same. The same design maps onto
it:

- **Storage:** a new `spec.releaseChannels map[string]string` on
  `GluesyncPlatform`, keyed like `spec.modules` (short image name, with or
  without the `gluesync-` prefix, plus `core-hub`). This is the CR
  counterpart of the compose `x-` field. A helper `p.ChannelFor(w)` returns
  the override, or Core Hub's override for an agent, or `p.Channel()`, and
  replaces `p.Channel()` in `observe()`, in the update steps and in
  `server.go`'s version handler.
- **Dev mode gate:** the operator already holds a Core Hub client
  (`readChannel` keeps the module session). It reads `GET /global-config/dev-mode`
  in the same reconcile and stores the result in `status.devMode`. Overrides
  apply only while that is true. The API server's `PUT /update-channels` (the
  same route and body as the Conductor, so the UI has one client for both)
  patches `spec.releaseChannels` only when Core Hub says dev mode is on.
  Under `updatePolicy: gitops` the spec is written in Git, and the gate still
  decides whether the overrides are applied.
- **Downgrade guard:** port `compareReleaseVersions` to Go and refuse, per
  component, a target older than `ComponentStatus.Version` unless the update
  request lists it in `allowDowngrade`. A refused component keeps
  `Available` empty, and the reason goes in the component's condition, so the
  UI shows it the same way as the Conductor's item. This also fixes the GKO
  half of the 29 Nov finding (Chronos 0.3.6 → 0.1.75 on beta).
