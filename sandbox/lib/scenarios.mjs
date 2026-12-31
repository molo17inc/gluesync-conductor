// Chaos profiles. Each iteration bumps every service to a new version and drives the
// update the way the UI does; a profile adds one fault on top.
//
// plan(target) returns what the runner should expect:
//   expect        'updated' | 'partial'
//   lagging       services allowed to stay on their old version
//   skipImages    services whose target image is advertised but never pushed
//   crashImages   services whose target image is a bad release (crash loop)
//   crashAfterMs  how long after its start a bad release crashes (default 1500)
//   startDelayMs  { service: ms }: Core Hub opens its port only that long after its start
//   crashOnceMs   { service: ms }: Core Hub crashes that long after it opened its port, the first time only
//   catalog       per-service catalog overrides { service: version }
//   freshToken    drive the update with a token the conductor has not cached
//   concurrent    send each update request N times in parallel
//   expectConductorRestarts   Docker restarts of the conductor the profile causes on purpose
//   refusal       { phrase, code, status, id }: the first update round must be refused with a failure
//                 containing the phrase, answered with that HTTP status and (when `code` is set) a
//                 diagnosis of that code, and leave everything untouched; checked as `id` (default
//                 compose.disk-full-refused). The fault is released right after that round (a disk
//                 fault always, anything else by the profile's `releaseRefusal(ctx, it)`) and the user
//                 clicks again, so the same iteration must still converge.
//   minRounds     keep clicking (after a failed or stalled round) until at least this many rounds
//   flapping      the profile toggles a fault while the bulk update runs (see beforeRound)
//   blanked       the profile blanks the compose file before the update (see compose-blanked)
//   downgraded    services the profile deliberately puts back on their old tag: ok-means-ok expects that tag for them
//   expectedDrift [{ service, key }] compose fields the profile changes on purpose: compose.no-unrelated-changes ignores them
//   proxyPages    the proxy-error-pages profile: evidence is recorded in it.proxyPages and checked (see checks.mjs)
//   drGuard, drSetup   the disaster recovery profiles: steps recorded in it.dr (see disasterRecovery.mjs)
//   logUpload     the log-upload-voucher profile: steps recorded in it.logUpload (see logUpload.mjs)
//   pipelines     the pipelines-* profiles: evidence recorded in it.pipelines (see pipelineMaintenance.mjs)
//   courierInbound  the courier-inbound profile: steps recorded in it.courier (see courierInbound.mjs)
//   controlOperation  the control-operation-hold profile: steps recorded in it.control (see controlOperation.mjs)
//   imagePrune    the image-prune-scope profile: evidence recorded in it.imagePrune (see imagePrune.mjs)
//   kitControl    the kit-control-migration profile: evidence recorded in it.kitControl (see kitControl.mjs)
//   cpuWithoutAvx2  the cpu-without-avx2 profile: evidence recorded in it.cpu (see cpuWithoutAvx2.mjs)
//   faultActive   (on the profile, not the plan) (ctx, it) => boolean | Promise<boolean>: true while the
//                 profile's Docker fault is in effect. The driver waits for it to end before it judges
//                 a round, so rounds that fail inside the fault do not count as "no progress"
//
// A profile may also set versions(i) -> { service: version }: tags used instead of versionsFor(i) for those services.
//
// before/during/after get (ctx, it). `during` runs alongside the update driver and
// can watch ctx.inflight to strike while an update request is in progress.
// beforeRound(ctx, it, { round, phase }) runs right before each update request is sent,
// for faults that must not be active during the conductor's self-update.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DISK_FULL_TEXT, env, SERVICES, versionsFor } from './env.mjs';
import { composeProblem } from './composeSampler.mjs';
import { releaseDiskFault, startDiskFault } from './diskFault.mjs';
import { DR_REFUSED_TEXT, enableDrByHand, guardOnSingleServices, guidedSetup } from './disasterRecovery.mjs';
import { courierInbound } from './courierInbound.mjs';
import { controlOperationHold } from './controlOperation.mjs';
import { recordPrune, seedBystanders } from './imagePrune.mjs';
import { makeOldKit, recordMigration } from './kitControl.mjs';
import { fakeCpuWithoutAvx2, restoreCpu } from './cpuWithoutAvx2.mjs';
import { logUploadWithVoucher } from './logUpload.mjs';
import {
  collectPipelines,
  silenceNewCoreHub,
  DRAIN_REFUSED_TEXT,
  ENTER_REFUSED_TEXT,
  UNREACHABLE_REFUSED_TEXT,
  expireModuleTokens,
  waitKeepaliveRenewal,
  killConductorWhilePaused,
  releasePinAfterFirstRound,
  releasePipelineRefusal,
  pinConductorAndChronos,
  seedInterruptedUpdate,
  seedPipelines,
  waitResumedAfterRestart,
  waitResumedOnceDockerIsBack,
} from './pipelineMaintenance.mjs';
import { backofficeAdmin, kitCompose } from './setup.mjs';
import { callConductor, containers, corehub, dockerProxy, health, waitConductor } from './stack.mjs';
import { docker, dockerBin, inSequence, now, run, sleep, waitFor } from './util.mjs';

const ALL = Object.keys(SERVICES);
const except = (...keep) => ALL.filter(s => !keep.includes(s));

// Resolves once a bulk (non-conductor) update request is in flight.
const bulkInFlight = (ctx, timeoutMs = 300000) =>
  waitFor('bulk update in flight', async () => ctx.inflight && ctx.inflight.round >= 2 && ctx.inflight, {
    timeoutMs,
    intervalMs: 250,
  });

// The conductor log shows compose recreating a service of the bulk update: `Container gluesync-grafana-1 Recreated`.
const RECREATED = /Container \S+ Recreated/;

// The sandbox's Docker socket proxy container, in the infra project (the conductor's DOCKER_HOST points at its socket).
const dockerProxyContainer = async () => {
  const found = await docker([
    'ps',
    '-aq',
    '--filter',
    'label=com.docker.compose.project=conductor-sandbox-infra',
    '--filter',
    'label=com.docker.compose.service=dockerproxy',
  ]);
  return found.out.split('\n').find(Boolean);
};

// Starts the Docker socket proxy again (a no-op when it runs) and waits until its admin API answers.
export const startDockerProxyContainer = async () => {
  const id = await dockerProxyContainer();
  if (id) await docker(['start', id]);
  return waitFor('docker proxy admin', async () => (await dockerProxy()).status === 200, { timeoutMs: 30000, intervalMs: 500 });
};

// docker-proxy-down: the Docker API is not refusing connections, it is gone: the proxy container
// is stopped for `downMs`, right after compose recreated a service of the bulk update.
const DOCKER_PROXY_DOWN_MS = 10000;
const stopProxyAfterRecreate = async (ctx, it) => {
  const bulk = await waitFor('bulk round in flight', async () => ctx.inflight?.phase === 'bulk' && ctx.inflight, {
    timeoutMs: 300000,
    intervalMs: 250,
  });
  if (!bulk.ok) return;
  const since = new Date(bulk.value.startedAt).toISOString();
  const seen = await waitFor(
    'recreate in the conductor log',
    async () => ctx.collector.since('gluesync-conductor', since).find(l => RECREATED.test(l.line)),
    { timeoutMs: 120000, intervalMs: 25 },
  );
  const id = await dockerProxyContainer();
  if (!seen.ok || !id) {
    it.notes.push(seen.ok ? 'docker proxy container not found' : 'no recreate seen in the conductor log: the proxy was not stopped');
    return;
  }
  it.dockerFault = { active: true };
  try {
    const stopped = await docker(['stop', '-t', '0', id]);
    it.notes.push(`docker proxy stopped (exit ${stopped.code}) at ${now()} after: ${seen.value.line.trim()}`);
    await sleep(DOCKER_PROXY_DOWN_MS);
  } finally {
    const back = await startDockerProxyContainer();
    it.notes.push(`docker proxy started again at ${now()}${back.ok ? '' : ' (admin API did not answer)'}`);
    it.dockerFault = { active: false };
  }
};

const containerOf = async service => (await containers()).find(c => c.service === service && c.state === 'running');

// docker-down-at-start, docker-hangs-at-start: the Docker API refuses connections, or accepts them
// and never answers, while the conductor starts, for longer than Fastify gives a plugin to load
// (10 s). The conductor must start anyway and answer /health during the outage, instead of exiting
// and being restarted by Docker until the API is back.
const DOCKER_DOWN_AT_START_MS = 20000;
// Until the requests below have their answers; released as soon as they do
const DOCKER_HANGS_AT_START_MS = 90000;
const HUNG_REQUEST_TIMEOUT_MS = 20000;
// Longer than the conductor's startup waits for the mode: 10 s for the engine, then 60 s of retries
const DOCKER_HANGS_PAST_STARTUP_MS = 100000;
const WAITS_IN_BACKGROUND = 'waiting for it in the background';

// pipelines-docker-back-late: Docker stays silent until the conductor says it went on without it
const restartConductorPastStartup = async (ctx, it) => {
  const conductor = await containerOf('gluesync-conductor');
  if (!conductor) {
    it.notes.push('no running conductor to restart');
    return;
  }
  const since = new Date().toISOString();
  try {
    await dockerProxy({ mode: 'hang', until: Date.now() + DOCKER_HANGS_PAST_STARTUP_MS + 60000 });
    const restarted = await docker(['restart', '-t', '10', conductor.id]);
    it.notes.push(`conductor restarted (exit ${restarted.code}) while the Docker API never answers`);
    const waiting = await waitFor(
      'conductor waits for Docker in the background',
      async () => {
        const r = await docker(['logs', '--since', since, conductor.id]);
        return `${r.out}${r.err}`.includes(WAITS_IN_BACKGROUND);
      },
      { timeoutMs: DOCKER_HANGS_PAST_STARTUP_MS, intervalMs: 1000 },
    );
    it.pipelines.waitedInBackground = waiting.ok;
    it.notes.push(waiting.ok ? `startup went on without Docker after ${Math.round(waiting.ms / 1000)}s` : 'startup never said it went on without Docker');
  } finally {
    await dockerProxy({ mode: 'pass' });
  }
  await waitResumedOnceDockerIsBack(ctx, it);
};

// Requests that ask Docker while it hangs: each must get an answer, not be left waiting. `start` of a
// service that already runs changes nothing, should it ever get through.
const askWhileDockerHangs = async (ctx, it, until) => {
  const ask = (method, p, body) =>
    callConductor(it, `docker-hangs:${method} ${p}`, method, p, { token: ctx.adminToken, body, timeoutMs: HUNG_REQUEST_TIMEOUT_MS });
  const answers = [];
  const refused = [['GET', '/containers'], ['POST', '/containers', { action: 'start', ids: ['grafana'] }]];
  await inSequence(refused, async ([method, p, body]) => {
    let last = null;
    // The first ones can be refused because the Core Hub link is not up yet: not what is looked for
    await waitFor(
      `${method} ${p} refused while Docker hangs`,
      async () => {
        last = await ask(method, p, body);
        return last.status === 0 || last.json?.diagnosis?.code === 'DOCKER_NOT_READY';
      },
      { timeoutMs: Math.max(1000, until - Date.now() - HUNG_REQUEST_TIMEOUT_MS), intervalMs: 1000 },
    );
    answers.push({ request: `${method} ${p}`, ok: last?.status === 503 && last.json?.diagnosis?.code === 'DOCKER_NOT_READY', status: last?.status ?? 0, ms: last?.ms, error: last?.error });
  });
  // Reads that answer without Docker (the versions of the compose file) or say it is unavailable
  const reads = await Promise.all([['/update-channels', 200], ['/info', 503], ['/version', 503]].map(async ([p, expected]) => ({ p, expected, r: await ask('GET', p) })));
  reads.forEach(({ p, expected, r }) => answers.push({ request: `GET ${p}`, ok: r.status === expected, status: r.status, ms: r.ms, error: r.error }));
  return answers;
};

const restartConductorWithoutDocker = mode => async (ctx, it) => {
  const conductor = await containerOf('gluesync-conductor');
  const outageMs = mode === 'hang' ? DOCKER_HANGS_AT_START_MS : DOCKER_DOWN_AT_START_MS;
  const down = { mode, restarted: false, healthWhileDownMs: null, notReadyLogged: false, pluginTimedOut: false, answers: [] };
  it.dockerDownAtStart = down;
  if (!conductor) {
    it.notes.push('no running conductor to restart');
    return;
  }
  try {
    // The fault first, with a cap in case this run dies, and count the outage only once the restart
    // returned: stopping the old conductor can take its whole shutdown timeout, and a window
    // counted from before would leave too little of it for the new process to boot into
    await dockerProxy({ mode, until: Date.now() + outageMs + 60000 });
    const restartedAt = new Date().toISOString();
    const restarted = await docker(['restart', '-t', '10', conductor.id]);
    const until = Date.now() + outageMs;
    await dockerProxy({ mode, until });
    down.restarted = restarted.code === 0;
    it.notes.push(`conductor restarted (exit ${restarted.code}) at ${now()}, Docker API fault "${mode}" until ${new Date(until).toISOString()} at the latest`);
    await ctx.collector.sync();
    const up = await waitFor('conductor /health without Docker', async () => Date.now() < until && (await health()).status === 200, {
      timeoutMs: outageMs,
      intervalMs: 500,
    });
    down.healthWhileDownMs = up.ok ? up.ms : null;
    if (mode === 'hang' && up.ok) {
      down.answers = await askWhileDockerHangs(ctx, it, until);
      await dockerProxy({ mode: 'pass' });
    }
    // The update replaces this conductor right after: read its own log now. The collector can
    // miss a container that lives this short
    const startup = await docker(['logs', '--since', restartedAt, conductor.id]);
    const text = `${startup.out}\n${startup.err}`;
    down.notReadyLogged = text.includes('Docker daemon not ready at startup');
    down.pluginTimedOut = text.includes('AVV_ERR_PLUGIN_EXEC_TIMEOUT');
  } finally {
    await waitFor('Docker API fault over', async () => (await dockerProxy()).json?.effective === 'pass', {
      timeoutMs: outageMs + 90000,
      intervalMs: 500,
    });
  }
  const back = await waitConductor({ timeoutMs: 120000 });
  if (!back.ok) it.notes.push('conductor did not answer /health after the Docker API came back');
};

// A hand edit of the kit compose file. Two things made the conductor restore its last-good copy
// over the edit:
// - it reads and rewrites the file all the time, so it could read it half-written: it is frozen
//   meanwhile;
// - on Docker Desktop for Mac, a write from the host can stay invisible past the old file size to
//   the containers (the conductor saw a longer file cut at its old length): the file is written
//   from inside the sandbox daemon, in place (`cat >` keeps the inode its single-file mount holds).
const editComposeByHand = async (ctx, it, edit) => {
  const file = path.join(env.kitDir, 'docker-compose.yml');
  const conductor = await containerOf('gluesync-conductor');
  const paused = conductor ? (await docker(['pause', conductor.id])).code === 0 : false;
  if (!paused) it.notes.push('could not pause the conductor for the compose edit: it may read the file half-written');
  ctx.sampler?.pause();
  try {
    const written = await run(dockerBin(), ['exec', '-i', env.dindName, 'sh', '-c', 'cat > "$1"', 'sh', file], {
      input: edit(fs.readFileSync(file, 'utf8')),
      timeoutMs: 30000,
    });
    if (written.code !== 0) throw new Error(`compose edit failed in the sandbox daemon: ${written.err || written.out}`);
  } finally {
    ctx.sampler?.resume();
    if (paused) await docker(['unpause', conductor.id]);
  }
};

// Disk-fault sizes. The kit's conductor runs with CONDUCTOR_UPDATE_MIN_FREE_BYTES=65536 and
// CONDUCTOR_WRITE_RESERVE_BYTES=4096, so a 256 KiB tmpfs is a meaningful "disk".
const ALMOST_FULL_KIB = 32; // more than the compose file (~10 KiB), below the 64 KiB minimum
const FLAP_OPEN_KIB = 96; // above the 64 KiB minimum: pre-flights pass while the toggle is open
const FLAP_ROUNDS = 3; // bulk rounds under flapping before the filler stops and the update must converge

const composeFile = () => path.join(env.kitDir, 'docker-compose.yml');

// full-restart-drift (2026-11-07, HQ): CoreHub runs a newer tag than the compose file names (an update made outside
// the conductor), then "restart all" is pressed twice, 28 s apart on HQ. The compose file and its last-good copy are
// put back to CoreHub's tag from before the update, without touching the container; the restart must keep the running
// tag, write it back into both files, and refuse the second request while the first runs.
const CORE_HUB = 'gluesync-core-hub';
const coreHubTagIn = text => new RegExp(String.raw`/${SERVICES[CORE_HUB].image}:([^\s"']+)`).exec(text)?.[1] ?? null;
const withCoreHubTag = (text, tag) =>
  text.replace(new RegExp(String.raw`(/${SERVICES[CORE_HUB].image}):[^\s"']+`), (_m, name) => `${name}:${tag}`);

const restartWithDrift = async (ctx, it) => {
  const drift = (it.restartDrift ||= {});
  const running = await containerOf(CORE_HUB);
  drift.runningTag = running?.tag ?? null;
  await waitFor('last-good backup', async () => fs.existsSync(env.lastGoodFile), { timeoutMs: 30000, intervalMs: 1000 });
  // What the compose file named before the update: the older tag
  fs.writeFileSync(composeFile(), withCoreHubTag(fs.readFileSync(composeFile(), 'utf8'), drift.olderTag));
  fs.writeFileSync(env.lastGoodFile, withCoreHubTag(fs.readFileSync(env.lastGoodFile, 'utf8'), drift.olderTag));
  it.notes.push(`compose and last-good put back to ${CORE_HUB}:${drift.olderTag} while it runs ${drift.runningTag}`);

  // On HQ the compose file had been behind for days. Here it was rewritten from the host a moment after the
  // conductor's own write at the end of the update, at the same size: the Docker Desktop file share can serve the
  // conductor its cached copy for a while. The restart goes out once the conductor reads the older tag itself.
  const conductorBefore = await containerOf('gluesync-conductor');
  const visible = await waitFor(
    'conductor sees the older core-hub tag',
    async () =>
      (await docker(['exec', conductorBefore.id, 'grep', '-c', `${SERVICES[CORE_HUB].image}:${drift.olderTag}`, '/opt/gluesync-conductor/root-folder/docker-compose.yml'])).out.trim() === '1',
    { timeoutMs: 10000, intervalMs: 100 },
  );
  it.metrics.composeVisibleInConductorMs = visible.ms;
  const restart = label =>
    callConductor(it, label, 'POST', '/containers', { token: ctx.adminToken, body: { action: 'restart', ids: [] }, timeoutMs: 60000 });
  // On HQ both requests reached the same conductor process (req-au, req-b4): the second one goes out as soon as
  // the first is answered, before the helper has recreated anything
  const first = await restart('full restart 1');
  const second = await restart('full restart 2 (while the first runs)');
  drift.statuses = [first.status, second.status];
  drift.firstItems = first.json?.data?.containers ?? [];
  drift.secondError = second.json?.error ?? null;
  it.notes.push(`full restarts answered ${drift.statuses.join(' then ')}`);

  const back = await waitFor(
    'conductor after full restart',
    async () => {
      const c = await containerOf('gluesync-conductor');
      return c && c.id !== conductorBefore?.id;
    },
    { timeoutMs: 300000, intervalMs: 3000 },
  );
  it.metrics.fullRestartMs = back.ms;
  if (!back.ok) it.notes.push('conductor container was not recreated by the full restart within 5 minutes');
  await waitFor('core-hub running after full restart', async () => !!(await containerOf(CORE_HUB)), { timeoutMs: 120000, intervalMs: 2000 });
  drift.afterContainerTag = (await containerOf(CORE_HUB))?.tag ?? null;
  drift.afterComposeTag = coreHubTagIn(fs.readFileSync(composeFile(), 'utf8'));
  drift.afterLastGoodTag = fs.existsSync(env.lastGoodFile) ? coreHubTagIn(fs.readFileSync(env.lastGoodFile, 'utf8')) : null;

  // A conductor the restart recreated knows nothing of it: it finds a running helper by the helper's label
  await waitFor('conductor answers after full restart', async () => (await health()).status === 200, { timeoutMs: 120000, intervalMs: 2000 });
  const helper = await docker([
    'run', '-d', '--rm', '--name', `${env.keepPrefix}fake-restart-helper`,
    '--label', 'com.molo17.conductor.helper=full-stack-restart', '--entrypoint', 'sleep', env.fakeBase, '120',
  ]);
  try {
    const third = await restart('full restart 3 (helper of another conductor running)');
    drift.helperStatus = third.status;
  } finally {
    if (helper.code === 0) await docker(['rm', '-f', helper.out.trim()]);
  }
  it.notes.push(`with a labelled helper running, a full restart answered ${drift.helperStatus}`);
};

// compose-blanked: what the compose file looks like to a reader that polls it from the moment
// the conductor starts: blank (empty, or only the newlines safeWriteFile pads with) until it is restored, and never anything else but the last-good bytes.
const watchRestore = async (lastGood, blanked) => {
  const file = composeFile();
  const stubs = new Set();
  const restored = await waitFor(
    'compose restore',
    async () => {
      const bytes = fs.readFileSync(file);
      if (lastGood && bytes.equals(lastGood)) return true;
      const text = bytes.toString('utf8');
      // Blank is what composeProblem calls blank: nothing but whitespace. The conductor writes in
      // place through safeWriteFile, which first grows the file to its final size with newlines (so the
      // overwrite cannot hit ENOSPC); for a file that was empty that is, for a moment, a file of
      // newlines. It means the same as an empty file to YAML, and a slow runner's poll sees it.
      if (!text.trim()) return false;
      if (stubs.size < 3 && !stubs.has(text.slice(0, 200))) {
        stubs.add(text.slice(0, 200));
        blanked.stubs.push({ at: now(), size: bytes.length, head: text.slice(0, 200) });
      }
      return !lastGood;
    },
    { timeoutMs: lastGood ? 60000 : 15000, intervalMs: 25 },
  );
  blanked.restoredMs = restored.ok ? restored.ms : null;
};

// Truncates the compose file to 0 bytes while the conductor is stopped (what an old conductor
// left behind on a full disk), starts it again and watches what it does with the file.
const blankCompose = async (ctx, it) => {
  const file = composeFile();
  const blanked = { lastGoodBytes: null, restoredMs: null, byteEqual: false, stubs: [], repairedByRunner: false };
  it.blanked = blanked;
  const original = fs.readFileSync(file);
  // The conductor writes the backup at startup and after every compose write.
  await waitFor('last-good backup', async () => fs.existsSync(env.lastGoodFile) && fs.statSync(env.lastGoodFile).size > 0, {
    timeoutMs: 30000,
    intervalMs: 1000,
  });
  const lastGood = fs.existsSync(env.lastGoodFile) ? fs.readFileSync(env.lastGoodFile) : null;
  blanked.lastGoodBytes = lastGood?.length ?? null;
  const c = await containerOf('gluesync-conductor');
  // The blank file is the fault: it must not count as a bad sample of the conductor.
  ctx.sampler?.pause();
  try {
    if (c) await docker(['stop', '-t', '10', c.id]);
    fs.truncateSync(file, 0);
    it.notes.push(`compose truncated to 0 bytes with the conductor ${c?.id} stopped at ${now()}`);
    if (c) await docker(['start', c.id]);
    // The restore is logged by this start of the conductor, which the round-1 self-update
    // replaces within a couple of seconds: follow its logs now rather than at the collector's next tick.
    await ctx.collector.sync();
    await watchRestore(lastGood, blanked);
    blanked.byteEqual = !!lastGood && fs.readFileSync(file).equals(lastGood);
    if (blanked.restoredMs === null) {
      // Keep the runner going: put the file back so the next iterations are not poisoned.
      fs.writeFileSync(file, original);
      blanked.repairedByRunner = true;
      it.notes.push('compose was not restored within the time limit; the runner put the original file back');
    } else {
      it.notes.push(`compose restored ${blanked.restoredMs}ms after the conductor started (byte-equal to last-good: ${blanked.byteEqual})`);
    }
    const back = await waitConductor({ timeoutMs: 120000 });
    if (!back.ok) it.notes.push('conductor did not become healthy after the compose was restored');
  } finally {
    ctx.sampler?.resume();
  }
};

// ---------------------------------------------------------------- proxy-error-pages

// The kit's proxy folder is sandbox/kit/proxy: a customer's traefik.yml (their own middleware, ACME
// resolver, log level, comments) and the kit's certs.yml, which nothing may ever change.
const proxyFile = name => path.join(env.kitDir, 'proxy', name);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const PROXY_SERVICE_BLOCK = /\n {2}reverse-proxy:\n(?:(?: {4}.*)?\n)*/;
const proxyBlock = () => PROXY_SERVICE_BLOCK.exec(fs.readFileSync(composeFile(), 'utf8'))?.[0] ?? '';
const proxyTag = () => /molo17\/traefik:(\S+)/.exec(proxyBlock())?.[1];
const wiringIn = () => {
  const conf = fs.readFileSync(proxyFile('traefik.yml'), 'utf8');
  return {
    static: conf.includes('- gluesync-pages@docker') && conf.includes('gluesyncerrorpages:'),
    labels: proxyBlock().includes('gluesyncerrorpages.mode=wrap'),
  };
};
const wired = () => {
  const w = wiringIn();
  return w.static && w.labels;
};
const unwired = () => {
  const w = wiringIn();
  return !w.static && !w.labels;
};

const proxyBackups = () => {
  const dir = path.join(env.kitDir, '.conductor', 'proxy-backup');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map(stamp => ({ stamp, files: fs.readdirSync(path.join(dir, stamp)).sort() }));
};

const conductorLogged = async (ctx, it, pattern) => {
  await ctx.collector.sync();
  return ctx.collector.since('gluesync-conductor', it.startedAt).some(l => pattern.test(l.line));
};

// What the proxy folder and the proxy's compose block look like right now.
const proxyState = () => ({
  conf: fs.readFileSync(proxyFile('traefik.yml'), 'utf8'),
  certsSha: sha256(proxyFile('certs.yml')),
  block: proxyBlock(),
  tag: proxyTag(),
});

const proxyBaseline = async (ctx, it) => {
  it.proxyPages = { baseline: proxyState(), originalTag: proxyTag() };
};

// The profile's two halves: the update moves reverse-proxy to a tag that can serve the pages, and the wiring must
// appear on its own; then the compose file goes back to the old tag (what a downgrade does) and the proxy is
// recreated, which the conductor sees as a Docker start event, and the wiring must go again, leaving the
// customer's files as they were.
const proxyErrorPages = async (ctx, it) => {
  const pages = it.proxyPages;
  const added = await waitFor('error pages wiring added', async () => wired(), { timeoutMs: 180000, intervalMs: 2000 });
  pages.added = { ok: added.ok, ms: added.ms };
  // The conductor writes both files, then recreates the proxy: wait until it says so before going on.
  pages.addedLogged = (
    await waitFor('add logged', () => conductorLogged(ctx, it, /\[proxy-error-pages\] (add|convert) done/), { timeoutMs: 120000, intervalMs: 2000 })
  ).ok;
  Object.assign(pages.added, proxyState(), { backups: proxyBackups() });

  const file = composeFile();
  const original = pages.originalTag;
  if (!original) {
    it.notes.push('could not read the proxy tag the iteration started with');
    return;
  }
  ctx.sampler?.pause();
  try {
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/(molo17\/traefik:)\S+/, (_, head) => `${head}${original}`));
  } finally {
    ctx.sampler?.resume();
  }
  const up = await kitCompose(['up', '-d', 'reverse-proxy'], { timeoutMs: 120000 });
  it.notes.push(`proxy put back on ${original} and recreated (up exit ${up.code}); the conductor must notice the start event`);
  const removed = await waitFor('error pages wiring removed', async () => unwired(), { timeoutMs: 120000, intervalMs: 2000 });
  pages.removed = { ok: removed.ok, ms: removed.ms };
  pages.removedLogged = (await waitFor('remove logged', () => conductorLogged(ctx, it, /\[proxy-error-pages\] remove done/), { timeoutMs: 60000, intervalMs: 2000 })).ok;
  Object.assign(pages.removed, proxyState());
};

export const PROFILES = [
  {
    name: 'clean',
    description: 'No fault. Baseline: conductor self-update, then chronos, then the rest.',
    plan: () => ({ expect: 'updated' }),
  },
  {
    name: 'backoffice-flaky',
    description: 'Backoffice answers 503 twice per service before recovering. Retries should absorb it.',
    plan: () => ({ expect: 'updated' }),
    before: async () => {
      const flaky = { mode: 'flaky', failCount: 2 };
      await backofficeAdmin('/__sandbox/chaos', { 'core-hub': flaky, chronos: { ...flaky }, conductor: { ...flaky }, grafana: { ...flaky } });
    },
  },
  {
    name: 'backoffice-module-down',
    description: 'Backoffice returns 500 for grafana only. Shows whether one module blocks the whole bulk update.',
    plan: () => ({ expect: 'partial', lagging: except('gluesync-conductor', 'gluesync-chronos') }),
    before: async () => backofficeAdmin('/__sandbox/chaos', { grafana: { mode: '500' } }),
  },
  {
    name: 'backoffice-slow',
    description: 'Backoffice takes 7s for core-hub (conductor timeout is 5s). Measures error latency and blast radius.',
    plan: () => ({ expect: 'partial', lagging: except('gluesync-conductor') }),
    before: async () => backofficeAdmin('/__sandbox/chaos', { 'core-hub': { mode: 'slow', delayMs: 7000 } }),
  },
  {
    name: 'catalog-agent-mismatch',
    description: 'Catalog keeps the agent one version behind core-hub. The conductor should refuse cleanly.',
    plan: (target, i) => ({
      expect: 'partial',
      lagging: except('gluesync-conductor', 'gluesync-chronos'),
      catalog: { 'gluesync-postgresql-cdc-source-agent': versionsFor(i - 1)['gluesync-postgresql-cdc-source-agent'] },
    }),
  },
  {
    name: 'missing-image',
    description: 'Prometheus target version is advertised but was never pushed. Checks what is left in the compose file.',
    plan: () => ({ expect: 'partial', lagging: ['prometheus'], skipImages: ['prometheus'] }),
  },
  {
    name: 'bad-release',
    description: 'The new grafana image crashes on start. The conductor must report it and roll grafana back.',
    plan: () => ({ expect: 'partial', lagging: ['grafana'], crashImages: ['grafana'] }),
  },
  {
    name: 'corehub-ws-drop',
    description: 'CoreHub drops the conductor WebSocket twice while the bulk update runs.',
    plan: () => ({ expect: 'updated' }),
    during: async ctx => {
      if (!(await bulkInFlight(ctx)).ok) return;
      await corehub.admin('/__sandbox/ws-drop', { mode: 'terminate' });
      await sleep(5000);
      await corehub.admin('/__sandbox/ws-drop', { mode: 'terminate' });
    },
  },
  {
    name: 'corehub-auth-outage',
    description: 'CoreHub /authentication/me returns 500 for 25s at the start. Expect 503, never 401, then recovery.',
    plan: () => ({ expect: 'updated', freshToken: true }),
    before: async () => corehub.chaos({ auth: { mode: 'error500', until: Date.now() + 25000 } }),
  },
  {
    name: 'corehub-down',
    description:
      'CoreHub container is stopped for 40s as the update starts, including while the conductor restarts. A bulk round that runs while it is down is refused with 503 (its pipelines cannot be put in maintenance mode) and the user clicks again.',
    plan: () => ({ expect: 'updated', extraCoreHubStarts: 1 }),
    before: async (ctx, it) => {
      const c = await containerOf('gluesync-core-hub');
      if (c) await docker(['stop', '-t', '2', c.id]);
      it.notes.push(`stopped core-hub ${c?.id} at ${now()}`);
      setTimeout(async () => {
        const stopped = (await containers()).find(x => x.service === 'gluesync-core-hub');
        if (stopped && stopped.state !== 'running') await docker(['start', stopped.id]);
        it.notes.push(`restarted core-hub at ${now()}`);
      }, 40000);
    },
  },
  {
    name: 'docker-socket-slow',
    description: 'Every Docker API connection from the conductor is delayed 3s for the first 90s of the update (overloaded host).',
    plan: () => ({ expect: 'updated' }),
    before: async () => dockerProxy({ mode: 'delay', delayMs: 3000, until: Date.now() + 90000 }),
  },
  {
    name: 'docker-socket-blip',
    description: 'Docker API refuses connections for 10s mid-update; GET /version and /containers are called during the blip.',
    plan: () => ({ expect: 'updated' }),
    faultActive: async () => (await dockerProxy()).json?.effective === 'refuse',
    during: async (ctx, it) => {
      if (!(await bulkInFlight(ctx)).ok) return;
      await sleep(1500);
      await dockerProxy({ mode: 'refuse', until: Date.now() + 10000 });
      await callConductor(it, 'during blip: /containers', 'GET', '/containers?type=all', { token: ctx.adminToken });
      await callConductor(it, 'during blip: /version', 'GET', '/version', { token: ctx.adminToken });
    },
  },
  {
    name: 'docker-proxy-down',
    description:
      'The Docker socket proxy container is stopped for 10s right after compose recreated a service of the bulk update (the Docker API is gone, not just refusing). The update must end with every service running, on its new image or rolled back, the compose file matching the containers and nothing left stopped or created-not-started; the next click converges.',
    // The user keeps clicking after a round that failed inside the outage.
    plan: () => ({ expect: 'updated', minRounds: 8 }),
    faultActive: (ctx, it) => it.dockerFault?.active === true,
    during: stopProxyAfterRecreate,
  },
  {
    name: 'docker-down-at-start',
    description:
      'The conductor is restarted while the Docker API refuses connections for 20s, longer than Fastify gives a plugin to load (10s). It must start anyway and answer /health during the outage, without Docker restarting it; once the API is back the update works.',
    plan: () => ({ expect: 'updated', dockerDownAtStart: true }),
    before: restartConductorWithoutDocker('refuse'),
  },
  {
    name: 'docker-hangs-at-start',
    description:
      'The conductor is restarted while the Docker API accepts connections and never answers. It must start and answer /health, and answer every request (GET and POST /containers with DOCKER_NOT_READY) instead of leaving them waiting; once the API is back the update works.',
    plan: () => ({ expect: 'updated', dockerDownAtStart: true }),
    before: restartConductorWithoutDocker('hang'),
  },
  {
    name: 'concurrent-update',
    description: 'Every update request is sent twice in parallel, like a double click or two open tabs.',
    plan: () => ({ expect: 'updated', concurrent: 2 }),
  },
  {
    name: 'conductor-crash-mid-update',
    description: 'The conductor process is SIGKILLed right after it rewrites the compose file in the bulk update (power cut, OOM kill).',
    plan: () => ({ expect: 'updated', expectConductorRestarts: 1 }),
    during: async (ctx, it) => {
      if (!(await bulkInFlight(ctx)).ok) return;
      // Strike the moment the conductor has rewritten the compose file, before it
      // has recreated the containers.
      const file = path.join(env.kitDir, 'docker-compose.yml');
      const before = fs.statSync(file).mtimeMs;
      const rewritten = await waitFor('compose rewrite', async () => fs.statSync(file).mtimeMs !== before, {
        timeoutMs: 20000,
        intervalMs: 25,
      });
      it.notes.push(rewritten.ok ? `compose rewritten ${rewritten.ms}ms into the bulk update` : 'compose rewrite not seen');
      const c = await containerOf('gluesync-conductor');
      if (!c) return;
      const r = await docker(['run', '--rm', '--pid=host', 'alpine:3.20', 'kill', '-9', String(c.pid)]);
      it.notes.push(`SIGKILL conductor pid ${c.pid} (${c.id}) at ${now()}: exit ${r.code}`);
      // Whatever the kill left behind, and what the restarted conductor made of it, must be a valid compose.
      const look = () => composeProblem(fs.readFileSync(file, 'utf8'));
      it.crashCompose = { afterKill: look() };
      await sleep(1000);
      const back = await waitConductor({ timeoutMs: 120000 });
      it.crashCompose.afterRestart = back.ok ? look() : 'conductor did not restart';
    },
  },
  {
    name: 'disk-full',
    description:
      "The compose file's filesystem has no free space when the update is sent (a 256 KiB tmpfs bind-mounted over the conductor's compose mount and filled). The update must be refused with 'not enough free disk space' and touch nothing; once space is freed the retry must update everything.",
    plan: () => ({ expect: 'updated', refusal: { phrase: DISK_FULL_TEXT, code: 'DISK_FULL', status: 507 } }),
    before: (ctx, it) => startDiskFault(ctx, it, { freeKiB: 0 }),
  },
  {
    name: 'disk-almost-full',
    description:
      'Free space on the compose file filesystem is above the compose size but below the conductor minimum (32 KiB left, minimum 64 KiB). Same expectation as disk-full: refused up front with nothing touched, then the retry succeeds.',
    plan: () => ({ expect: 'updated', refusal: { phrase: DISK_FULL_TEXT, code: 'DISK_FULL', status: 507 } }),
    before: (ctx, it) => startDiskFault(ctx, it, { freeKiB: ALMOST_FULL_KIB }),
  },
  {
    name: 'disk-flapping',
    description:
      'During the bulk update the compose filesystem toggles between full and 96 KiB free every 20-50 ms, so pre-flights sometimes pass and the compose write then hits ENOSPC. The UI-like driver keeps retrying. The compose file must never be blank or invalid at any sample; after the filler stops the update must converge.',
    plan: () => ({ expect: 'updated', flapping: { rounds: FLAP_ROUNDS }, minRounds: 14 }),
    // Not before the conductor's self-update: its helper recreates the conductor from the host compose file.
    beforeRound: async (ctx, it, { round, phase }) => {
      if (phase !== 'bulk') return;
      const flap = (it.flapping ||= { bulkRounds: 0 });
      if (flap.bulkRounds === 0) {
        await startDiskFault(ctx, it, { freeKiB: FLAP_OPEN_KIB, flap: true });
        flap.startRound = round;
      } else if (flap.bulkRounds === FLAP_ROUNDS) {
        await releaseDiskFault(it);
        flap.stopRound = round;
      }
      flap.bulkRounds += 1;
    },
    after: (ctx, it) => releaseDiskFault(it),
  },
  {
    name: 'compose-blanked',
    description:
      'The compose file is truncated to 0 bytes (what a conductor left behind on a full disk) and the conductor restarted. Within 60s it must restore the file from its last-good backup, byte for byte, log it, and never write a stub compose; then the normal update works.',
    plan: () => ({ expect: 'updated', blanked: true }),
    before: blankCompose,
  },
  {
    name: 'full-restart',
    description: 'After the update, the "restart all" action (down, up through a helper container; no pull).',
    plan: () => ({ expect: 'updated', extraCoreHubStarts: 1 }),
    after: async (ctx, it) => {
      const before = await containerOf('gluesync-conductor');
      const r = await callConductor(it, 'full restart', 'POST', '/containers', {
        token: ctx.adminToken,
        body: { action: 'restart', ids: [] },
        timeoutMs: 60000,
      });
      it.notes.push(`full restart answered ${r.status}`);
      const back = await waitFor(
        'conductor after full restart',
        async () => {
          const c = await containerOf('gluesync-conductor');
          return c && c.id !== before?.id;
        },
        { timeoutMs: 300000, intervalMs: 3000 },
      );
      it.metrics.fullRestartMs = back.ms;
      if (!back.ok) it.notes.push('conductor container was not recreated by the full restart within 5 minutes');
    },
  },
  {
    name: 'full-restart-drift',
    description:
      'The 2026-11-07 HQ outage: after the update, the compose file and its last-good copy name the core-hub tag from before the update while the newer one runs (updated outside the conductor). "Restart all" is sent twice in a row. The restart must keep the running tag (no downgrade), write it into both files and say so, and refuse the second request with 409. Then a container with the restart helper label runs: the recreated conductor must refuse a restart with 409 too.',
    plan: () => ({ expect: 'updated', extraCoreHubStarts: 1, restartDrift: true }),
    before: async (ctx, it) => {
      it.restartDrift = { olderTag: (await containerOf(CORE_HUB))?.tag ?? null };
    },
    after: restartWithDrift,
  },
  {
    name: 'compose-customization',
    description:
      'A customer edit (env var, label with $$, a comment) is added before the update and must survive it. The conductor and grafana also get a bare `- CUSTOMER_PASSTHROUGH` (takes the host value) and `CUSTOMER_VERSION=1.10`, and grafana a `depends_on`: the new conductor\'s startup adoption removes it, which rewrites every service through mergeServices, and both entries must come out as written (not dropped, not 1.1).',
    // The new conductor's startup adoption recreates grafana, so the next click often meets its
    // 409 "finishing its startup checks": the driver waits that out (no `minRounds` needed).
    plan: () => ({ expect: 'updated', customization: true, expectedDrift: [{ service: 'grafana', key: 'depends_on' }] }),
    before: async (ctx, it) => {
      const marker = /(\n {2}grafana:\n)/;
      if (!marker.test(fs.readFileSync(path.join(env.kitDir, 'docker-compose.yml'), 'utf8'))) {
        it.notes.push('could not find grafana block to customise');
        return;
      }
      // Replacer functions: in a replacement string "$$" would collapse to "$".
      const verbatim = '      - CUSTOMER_PASSTHROUGH\n      - CUSTOMER_VERSION=1.10\n';
      // The kit lives on between iterations: the edit of the previous one goes first, so each line
      // is there once (a name written twice is merged into one, which reads as a change)
      const previous = [
        /^ {4}# customer note: keep the CUSTOMER_SETTING below\n(?: {4}depends_on:\n {6}- gluesync-core-hub\n)?/gm,
        /^ {6}- (?:CUSTOMER_SETTING=keep-me|CUSTOMER_PASSTHROUGH|CUSTOMER_VERSION=1\.10|customer\.note=costs \$\$5 per month)\n/gm,
      ];
      await editComposeByHand(ctx, it, original =>
        previous
          .reduce((text, re) => text.replace(re, ''), original)
          .replace(marker, m => `${m}    # customer note: keep the CUSTOMER_SETTING below\n    depends_on:\n      - gluesync-core-hub\n`)
          .replace(/(\n {2}grafana:\n(?:.*\n)*? {4}environment:\n)/, m => `${m}      - CUSTOMER_SETTING=keep-me\n${verbatim}`)
          .replace(/(\n {2}grafana:\n(?:.*\n)*? {4}labels:\n)/, m => `${m}      - customer.note=costs $$5 per month\n`)
          .replace(/(\n {2}gluesync-conductor:\n(?:.*\n)*? {4}environment:\n)/, m => `${m}${verbatim}`),
      );
      // --no-deps: grafana's new depends_on must not bring Core Hub up again
      const r = await kitCompose(['up', '-d', '--no-deps', 'grafana']);
      it.notes.push(`customised grafana and the conductor in compose (grafana up exit ${r.code})`);
    },
  },
  {
    name: 'proxy-error-pages',
    description:
      'The update moves reverse-proxy to a molo17/traefik tag with the error pages wrapper (3.7.16.x): the conductor must add the wiring on its own (gluesync-pages middleware and plugin in proxy/traefik.yml, labels on the proxy service), back up both files first, recreate the proxy, never touch certs.yml and keep every line of the customer traefik.yml. Then the old tag is put back and the proxy recreated: the wiring must go again and traefik.yml and the proxy block of the compose file must be as they were.',
    versions: i => ({ 'reverse-proxy': `3.7.16.${100 + i}` }),
    // The proxy ends the iteration on the tag it started with, which is the downgrade half: the generic checks must
    // expect that tag for it, and the labels of its compose block (our wiring) may differ from before.
    plan: () => ({
      expect: 'updated',
      lagging: ['reverse-proxy'],
      proxyPages: true,
      downgraded: ['reverse-proxy'],
      expectedDrift: [{ service: 'reverse-proxy', key: 'labels' }],
    }),
    before: proxyBaseline,
    after: proxyErrorPages,
  },
  {
    name: 'ui-sequence',
    description:
      'What the Core Hub UI does: one update request per service, in the UI order, through the reverse proxy, with the UI auto-retry policy. Updating reverse-proxy recreates the proxy the request travels through.',
    // The UI never updates agents from the platform updates modal.
    plan: () => ({ expect: 'updated', ui: true, lagging: ['gluesync-postgresql-cdc-source-agent'] }),
  },
  {
    name: 'dr-update-guard',
    description:
      'Core Hub runs in a disaster-recovery pair (GS_DR_ENABLED=true set by hand in its environment). "Update all" must be refused with 409 and touch nothing, the version replies must mark Core Hub and Chronos updateBlocked, Chronos or Core Hub alone must be refused while grafana alone updates; once DR is off the update converges.',
    plan: () => ({
      expect: 'updated',
      refusal: { phrase: DR_REFUSED_TEXT, status: 409, id: 'dr.update-all-refused' },
      drGuard: true,
      // GS_DR_ENABLED is in the compose file when the iteration starts and gone at its end
      expectedDrift: [{ service: 'gluesync-core-hub', key: 'environment' }],
    }),
    before: enableDrByHand,
    releaseRefusal: guardOnSingleServices,
  },
  {
    name: 'dr-guided-setup',
    description:
      'After the update, the guided disaster-recovery setup of a single-host Compose kit: first site (env file, compose changes, Core Hub and Chronos recreated, pairing code), update refused through the env file, pairing code shown again, disable back to the original compose; then the same host joins with that code as the second site and is disabled again. No secret may reach a reply that is not meant for it, or the log.',
    // Core Hub is recreated by every change: first, disable, join, disable
    plan: () => ({ expect: 'updated', drSetup: true, extraCoreHubStarts: 4 }),
    after: guidedSetup,
  },
  {
    name: 'log-upload-voucher',
    description:
      'After the update, "collect logs" with a support voucher: the archive goes to the fake support portal in parts through the proxy, a dropped part and an expired link are recovered, the portal verifies every byte and the archive holds the logs; a malformed, revoked or expired voucher, a voucher with an e-mail and an archive above the portal limit are refused with their codes. The voucher never leaves its header or reaches the log.',
    plan: () => ({ expect: 'updated', logUpload: true }),
    after: logUploadWithVoucher,
  },
  {
    name: 'pipelines-maintenance',
    description:
      'Core Hub has two running pipelines, a stopped one, one a user put in maintenance by hand and a draft. Before Core Hub changes, the conductor puts the two running ones in maintenance mode (on the old Core Hub), and takes them out of it once the new Core Hub is stable; the others are never touched; the reply lists them on the Core Hub item; no paused-pipelines file is left.',
    plan: () => ({ expect: 'updated', pipelines: true }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'updated' }),
    after: collectPipelines,
  },
  {
    name: 'pipelines-drain-timeout',
    description:
      'One running pipeline takes 15s to drain, longer than the kit drain timeout (UPDATE_MAINTENANCE_DRAIN_TIMEOUT_SECONDS=8). The update must be refused with 409 before any image or the compose file changes, the pipeline paused quickly resumed at once and the slow one as soon as its drain ends; then the next click updates with the usual pause and resume. Conductor and Chronos are held back in the catalog until the refusal, so the first round is the one with Core Hub.',
    plan: () => ({
      expect: 'updated',
      pipelines: true,
      refusal: { phrase: DRAIN_REFUSED_TEXT, status: 409, id: 'pipelines.drain-refused' },
    }),
    before: async (ctx, it) => {
      await pinConductorAndChronos(ctx, it);
      await seedPipelines(ctx, it, { mode: 'refused', chaos: { drainMs: { billing: 15000 } } });
    },
    releaseRefusal: releasePipelineRefusal,
    after: collectPipelines,
  },
  {
    name: 'pipelines-enter-error',
    description:
      'Core Hub answers 500 when the conductor puts one running pipeline in maintenance mode. The update must be refused with 502 before anything changes, the other pipeline resumed; once Core Hub accepts the command the next click updates.',
    plan: () => ({
      expect: 'updated',
      pipelines: true,
      refusal: { phrase: ENTER_REFUSED_TEXT, status: 502, id: 'pipelines.enter-refused' },
    }),
    before: async (ctx, it) => {
      await pinConductorAndChronos(ctx, it);
      await seedPipelines(ctx, it, { mode: 'refused', chaos: { enterFail: { billing: 500 } } });
    },
    releaseRefusal: releasePipelineRefusal,
    after: collectPipelines,
  },
  {
    name: 'pipelines-corehub-unreachable',
    description:
      "Core Hub's pipeline API drops every connection (Core Hub does not answer) during the update. The conductor keeps trying for the drain timeout (8s in the kit), then refuses with 503: no maintenance command sent, no paused-pipelines file, nothing changed, and the details name UPDATE_PIPELINE_MAINTENANCE=false. Once Core Hub answers, the next click updates with the usual pause and resume.",
    plan: () => ({
      expect: 'updated',
      pipelines: true,
      refusal: { phrase: UNREACHABLE_REFUSED_TEXT, status: 503, id: 'pipelines.unreachable-refused' },
    }),
    before: async (ctx, it) => {
      await pinConductorAndChronos(ctx, it);
      await seedPipelines(ctx, it, { mode: 'unreachable', chaos: { noAnswer: true } });
    },
    releaseRefusal: releasePipelineRefusal,
    after: collectPipelines,
  },
  {
    name: 'pipelines-module-token-expired',
    description:
      "Core Hub forgets the conductor's module token while the WebSocket stays up, as the real one does after 72 hours without a REST call (GS-1499). Conductor and Chronos are held back so round 1 is the bulk update with Core Hub on the old connection: the pipeline list gets 401, the conductor must get a new token with a new handshake, then pause, update and resume as usual, and Core Hub must end up with one conductor connection.",
    plan: () => ({ expect: 'updated', pipelines: true }),
    before: async (ctx, it) => {
      await pinConductorAndChronos(ctx, it);
      await seedPipelines(ctx, it, { mode: 'token-expired' });
      await expireModuleTokens(ctx, it);
    },
    beforeRound: releasePinAfterFirstRound,
    after: collectPipelines,
  },
  {
    name: 'pipelines-module-token-keepalive',
    description:
      "Core Hub forgets the conductor's module token and nobody clicks: the conductor's keepalive (COREHUB_KEEPALIVE_INTERVAL_SECONDS=15 in the kit) reads /system/conditions, gets 401 and renews the token with a new handshake by itself. The update that follows never meets a refused token, and Core Hub ends up with one conductor connection.",
    plan: () => ({ expect: 'updated', pipelines: true }),
    before: async (ctx, it) => {
      await seedPipelines(ctx, it, { mode: 'keepalive' });
      await expireModuleTokens(ctx, it);
      await waitKeepaliveRenewal(ctx, it);
    },
    after: collectPipelines,
  },
  {
    name: 'pipelines-module-token-keepalive-corehub-2-2',
    description:
      "As pipelines-module-token-keepalive, on a Core Hub before 2.3.2: /system/conditions does not exist and Core Hub redirects it to its web UI. The keepalive must not follow the redirect (the UI page needs no token and extends nothing) but read /authentication/me, get the refusal there and renew the token.",
    plan: () => ({ expect: 'updated', pipelines: true }),
    before: async (ctx, it) => {
      await seedPipelines(ctx, it, { mode: 'keepalive', legacyCoreHub: true });
      await expireModuleTokens(ctx, it);
      await waitKeepaliveRenewal(ctx, it);
    },
    after: collectPipelines,
  },
  {
    name: 'pipelines-corehub-rollback',
    description:
      'The new Core Hub image crashes on start. The conductor rolls Core Hub back and only then resumes the paused pipelines, on the old Core Hub; the failed Core Hub item still lists them as resumed.',
    plan: () => ({
      expect: 'partial',
      pipelines: true,
      lagging: ['gluesync-core-hub', 'gluesync-postgresql-cdc-source-agent'],
      crashImages: ['gluesync-core-hub'],
    }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'rollback' }),
    after: collectPipelines,
  },
  {
    name: 'pipelines-corehub-late-crash',
    description:
      'The new Core Hub image runs for 35s without opening its port and then crashes, on every start, as one whose database migration fails: longer than UPDATE_VERIFY_SECONDS (20). The conductor must not take it for good at 20s: it rolls Core Hub back and only then resumes the paused pipelines, on the old Core Hub.',
    plan: () => ({
      expect: 'partial',
      pipelines: true,
      lagging: ['gluesync-core-hub', 'gluesync-postgresql-cdc-source-agent'],
      crashImages: ['gluesync-core-hub'],
      crashAfterMs: 35000,
    }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'rollback' }),
    after: collectPipelines,
  },
  {
    name: 'pipelines-corehub-slow-start',
    description:
      'The new Core Hub is healthy but opens its port only 35s after its start, as one with a long database migration: longer than UPDATE_VERIFY_SECONDS (20). The conductor must wait for it, not roll it back, and resume the pipelines on it.',
    plan: () => ({ expect: 'updated', pipelines: true, startDelayMs: { 'gluesync-core-hub': 35000 } }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'updated' }),
    after: collectPipelines,
  },
  {
    name: 'pipelines-corehub-crash-after-answer',
    description:
      'The new Core Hub answers, crashes once 10s later (within UPDATE_VERIFY_SECONDS) and then runs. Its database is open on the new version by then: the conductor must report the failure but not roll Core Hub back, in the compose file either, and resume the pipelines on the new Core Hub.',
    // Core Hub starts: the one after the crash
    plan: () => ({ expect: 'updated', pipelines: true, crashOnceMs: { 'gluesync-core-hub': 10000 }, extraCoreHubStarts: 1 }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'kept' }),
    after: collectPipelines,
  },
  {
    name: 'pipelines-conductor-restart',
    description:
      'The conductor is SIGKILLed while the running pipelines are in maintenance mode and it waits for Core Hub to confirm (Core Hub lists pipelines 6s late), before any image changed. The restarted conductor must resume them from its paused-pipelines file by itself; the next click then updates normally.',
    plan: () => ({ expect: 'updated', pipelines: true, expectConductorRestarts: 1 }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'restart', chaos: { listDelayMs: 6000 } }),
    during: killConductorWhilePaused,
    beforeRound: waitResumedAfterRestart,
    after: collectPipelines,
  },
  {
    name: 'pipelines-docker-back-late',
    description:
      'An interrupted update left the running pipelines in maintenance mode, and the conductor starts while the Docker API accepts connections and never answers, for longer than startup waits for it. Once Docker answers, the conductor must resume them by itself, with no restart and no click; the next click then updates normally.',
    plan: () => ({ expect: 'updated', pipelines: true }),
    before: async (ctx, it) => {
      await seedInterruptedUpdate(ctx, it);
      await restartConductorPastStartup(ctx, it);
    },
    after: collectPipelines,
  },
  {
    name: 'pipelines-corehub-back-late',
    description:
      "GS-1567: the new Core Hub starts but neither its pipeline API nor its module WebSocket answers for longer than the update keeps trying to resume (UPDATE_MAINTENANCE_RESUME_TIMEOUT_SECONDS=20 in the kit), so the update replies with the running pipelines still in maintenance mode. Once Core Hub answers again, the conductor's new handshake must resume them, with no restart and no new click, and the paused-pipelines file must be cleared.",
    plan: () => ({ expect: 'updated', pipelines: true }),
    before: (ctx, it) => seedPipelines(ctx, it, { mode: 'late' }),
    during: silenceNewCoreHub,
    after: collectPipelines,
  },
  {
    name: 'courier-inbound',
    description:
      'After the update, the kit loses its Courier wiring (the courier entry point in traefik.yml, 8090:8090 on reverse-proxy, the courier labels on Core Hub, and the running containers with them) and the conductor is restarted: its heal must put every piece back, keep the customer traefik.yml byte for byte and certs.yml untouched, back both files up, recreate the proxy and Core Hub exactly once each and log it. A second start must change nothing; with the opt-out label on the proxy a start must change nothing either. The kit is left wired.',
    // Core Hub starts: put back without labels, the heal's recreate, the opt-out setup, the wired kit put back
    plan: () => ({ expect: 'updated', courierInbound: true, extraCoreHubStarts: 4 }),
    after: courierInbound,
  },
  {
    name: 'control-operation-hold',
    description:
      'After the update, Gluesync Control is made to hold the install: its marker (.gluesync-control-operation.json, with a heartbeat) is written in the kit folder, the kit is put back without the Courier wiring and the conductor is restarted. While the marker is there the conductor must log that it waits, finish no startup, recreate nothing, leave the compose file and traefik.yml byte for byte, and refuse an action with 409 naming Gluesync Control. Once the marker goes the Courier heal must run and recreate the proxy and Core Hub once each. A marker whose heartbeat is ten minutes old must be ignored. A marker written with a clock an hour ahead, beating, must be waited for all the same. The kit is left wired.',
    // Core Hub starts: put back without labels, and the heal's recreate. The wired kit put back is what the heal wrote, so its up recreates nothing
    plan: () => ({ expect: 'updated', controlOperation: true, extraCoreHubStarts: 2 }),
    after: controlOperationHold,
  },
  {
    name: 'image-prune-scope',
    description:
      'Two images no container uses are added to the sandbox daemon before the update: one of an unrelated repository and one of a molo17 repository the kit does not run, with an old version tag. The update\'s image prune must keep both (it used to remove every unused image on the host) and still remove the grafana image the kit ran before the update.',
    plan: () => ({ expect: 'updated', imagePrune: true }),
    before: seedBystanders,
    after: recordPrune,
  },
  {
    name: 'cpu-without-avx2',
    description:
      'The conductor runs on a CPU without x86-64-v3 (no AVX2): a fake /proc/cpuinfo is bind-mounted on it before the update, so the conductor that its self-update starts runs the startup CPU check on an old CPU. The sandbox registry has no -debian tag: Core Hub and Chronos must keep their plain tag, the conductor must log that the -debian tag does not exist, and the update must converge.',
    plan: () => ({ expect: 'updated', cpuWithoutAvx2: true, expectedDrift: [{ service: 'gluesync-conductor', key: 'volumes' }] }),
    before: fakeCpuWithoutAvx2,
    after: restoreCpu,
  },
  {
    name: 'kit-control-migration',
    description:
      "Before the update the kit is made an old one: its old scripts, no Gluesync Control, no gluesync command on the host. The conductor that the update starts must deliver the binaries, the link and the run.sh shim, move the old scripts to .legacy byte for byte, link gluesync on the host's PATH through its helper, and log that without systemd the timers are not enabled. A restart must then change nothing.",
    // The runner restarts the conductor once after the update
    plan: () => ({ expect: 'updated', kitControl: true, expectConductorRestarts: 1 }),
    before: makeOldKit,
    after: recordMigration,
  },
  {
    name: 'conductor-bad-release',
    destructive: true,
    description: 'The new conductor image crashes on start. The self-update helper must roll the conductor back by itself.',
    plan: () => ({ expect: 'partial', lagging: ALL, crashImages: ['gluesync-conductor'], conductorMayDie: true }),
  },
];

// Also what a failed iteration relies on to leave nothing behind: no disk-fault mounts or
// filler files in the conductor, and the compose file on the host as the conductor last had it.
export const resetChaos = async () => {
  await releaseDiskFault().catch(() => {});
  await corehub.chaos({ auth: null, ws: null, pipelines: null });
  const state = (await backofficeAdmin('/__sandbox/state')).json;
  const clear = Object.fromEntries(Object.keys(state?.chaos || {}).map(k => [k, null]));
  if (Object.keys(clear).length) await backofficeAdmin('/__sandbox/chaos', clear);
  // A profile that was cut short may have left the proxy container stopped.
  await startDockerProxyContainer();
  await dockerProxy({ mode: 'pass' });
};
