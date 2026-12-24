// The pipeline maintenance profiles: before an update changes Core Hub's image the conductor puts
// every running pipeline in Core Hub's maintenance mode, and takes the same ones out of it once Core
// Hub is stable again (or rolled back). The fake Core Hub (fakes/fake.mjs) keeps the pipelines and
// an event per command, stamped with its own version, so the runner can tell on which Core Hub a
// pipeline was paused and on which it was resumed.

import fs from 'node:fs';
import path from 'node:path';
import { env, versionsFor } from './env.mjs';
import { backofficeAdmin, catalogFor } from './setup.mjs';
import { containers, corehub, waitConductor } from './stack.mjs';
import { docker, now, sleep, waitFor } from './util.mjs';

const CORE_HUB = 'gluesync-core-hub';

// Two running pipelines, one stopped, one a user put in maintenance by hand, one draft that has
// never been configured: only the first two may be paused and resumed
export const SEED = [
  { id: 'orders', name: 'Orders', running: true },
  { id: 'billing', name: 'Billing', running: true },
  { id: 'idle', name: 'Stopped', running: false },
  { id: 'held', name: 'In maintenance by hand', running: false, isInMaintenanceMode: true },
  { id: 'draft', name: 'Draft', running: true, configurationCompleted: false },
];
export const RUNNING = ['orders', 'billing'];

// The phrases of the conductor's refusals (pipelineMaintenance.ts)
export const DRAIN_REFUSED_TEXT = 'did not enter maintenance mode in time';
export const ENTER_REFUSED_TEXT = 'could not put every running pipeline in maintenance mode';
export const UNREACHABLE_REFUSED_TEXT = 'Core Hub did not answer';

// The list the conductor keeps while it holds pipelines (pausedPipelinesStore.ts)
export const pausedFile = () => path.join(env.kitDir, '.conductor', 'update-paused-pipelines.json');

const running = async service => (await containers()).find(c => c.service === service && c.state === 'running');
const tagOf = async service => (await running(service))?.tag ?? null;
const pipelinesState = async () => (await corehub.admin('/__sandbox/pipelines')).json ?? { pipelines: [], events: [] };

// mode: updated | refused | rollback | kept | restart, what pipelineChecks expects
// legacyCoreHub: Core Hub answers like one before 2.3.2, without /system/conditions
export const seedPipelines = async (ctx, it, { mode, chaos = null, legacyCoreHub = false }) => {
  it.pipelines = { mode, coreHubBefore: await tagOf(CORE_HUB) };
  await corehub.admin('/__sandbox/pipelines', {
    pipelines: SEED.map(p => ({ configurationCompleted: true, isInMaintenanceMode: false, ...p })),
    legacyCoreHub,
  });
  await corehub.chaos({ pipelines: chaos });
  const withChaos = chaos ? ' with chaos ' + JSON.stringify(chaos) : '';
  const legacy = legacyCoreHub ? ', Core Hub without /system/conditions (redirects it to the UI, as before 2.3.2)' : '';
  it.notes.push(`seeded pipelines ${SEED.map(p => p.id).join(', ')}${withChaos}${legacy}`);
};

// The conductor and Chronos stay where they are, so the first round is the bulk update with Core Hub
// (the round a refusal profile judges)
export const pinConductorAndChronos = async (ctx, it) => {
  const pinned = { 'gluesync-conductor': await tagOf('gluesync-conductor'), 'gluesync-chronos': await tagOf('gluesync-chronos') };
  await backofficeAdmin('/__sandbox/catalog', catalogFor(pinned));
  it.notes.push(`catalog pinned to the running conductor ${pinned['gluesync-conductor']} and chronos ${pinned['gluesync-chronos']}`);
};

// pipelines-module-token-expired: Core Hub forgets every module token while the WebSockets stay up,
// as the real one does once a module's session goes unused for 72 hours (GS-1499)
export const expireModuleTokens = async (ctx, it) => {
  const r = await corehub.admin('/__sandbox/expire-module-tokens', {});
  it.notes.push(`module tokens expired at ${now()}: ${JSON.stringify(r.json)}`);
};

// pipelines-module-token-keepalive: nobody clicks; the conductor's keepalive (every 15 s in the kit)
// must notice the refused token and get a new one by itself
export const waitKeepaliveRenewal = async (ctx, it) => {
  const since = new Date().toISOString();
  const renewed = await waitFor(
    'conductor handshake after the tokens expired',
    async () => (await pipelinesState()).events.find(e => e.op === 'module-handshake' && e.tag === 'conductor' && e.ts > since),
    { timeoutMs: 90000, intervalMs: 1000 },
  );
  it.pipelines.keepaliveRenewedMs = renewed.ok ? renewed.ms : null;
  it.notes.push(renewed.ok ? `keepalive renewed the module token ${Math.round(renewed.ms / 1000)}s after the expiry` : 'no new conductor handshake within 90s of the expiry');
};

// Round 1 was the bulk update with Core Hub on the old connection: from round 2 the catalog offers
// the conductor and Chronos again
export const releasePinAfterFirstRound = async (ctx, it, { round }) => {
  if (round !== 2) return;
  const target = versionsFor(it.index);
  await backofficeAdmin(
    '/__sandbox/catalog',
    catalogFor({ 'gluesync-conductor': target['gluesync-conductor'], 'gluesync-chronos': target['gluesync-chronos'] }),
  );
  it.notes.push('round 2: catalog offers the conductor and chronos again');
};

export const liftPipelineChaos = async (ctx, it) => {
  await corehub.chaos({ pipelines: null });
  it.notes.push(`pipeline chaos lifted at ${now()}`);
};

// After the refused round: the fault goes and the catalog offers the conductor and Chronos again, so
// the next clicks converge as usual (self-update, Chronos, the rest)
export const releasePipelineRefusal = async (ctx, it) => {
  if (it.pipelines) it.pipelines.fileInRefusal = fs.existsSync(pausedFile());
  await liftPipelineChaos(ctx, it);
  const target = versionsFor(it.index);
  await backofficeAdmin(
    '/__sandbox/catalog',
    catalogFor({ 'gluesync-conductor': target['gluesync-conductor'], 'gluesync-chronos': target['gluesync-chronos'] }),
  );
  it.notes.push('catalog offers the conductor and chronos again');
};

// pipelines-conductor-restart: the conductor is SIGKILLed while it waits for the pipelines to report
// maintenance mode (Core Hub's list answers 6 s late), before any image changed. The restarted
// conductor must resume them from its file. The next update click waits for that (beforeRound).
export const killConductorWhilePaused = async (ctx, it) => {
  const bulk = await waitFor('bulk round in flight', async () => ctx.inflight?.phase === 'bulk' && ctx.inflight, {
    timeoutMs: 300000,
    intervalMs: 250,
  });
  if (!bulk.ok) return;
  const entered = await waitFor(
    'running pipelines entered',
    async () => {
      const { events } = await pipelinesState();
      return RUNNING.every(id => events.some(e => e.op === 'entered' && e.id === id)) && fs.existsSync(pausedFile());
    },
    { timeoutMs: 60000, intervalMs: 100 },
  );
  const conductor = await running('gluesync-conductor');
  if (!entered.ok || !conductor) {
    it.notes.push(entered.ok ? 'conductor container not found' : 'the running pipelines never entered maintenance mode');
    return;
  }
  const killedAt = new Date().toISOString();
  const r = await docker(['run', '--rm', '--pid=host', 'alpine:3.20', 'kill', '-9', String(conductor.pid)]);
  it.pipelines.killedAt = killedAt;
  it.pipelines.fileAtKill = fs.readFileSync(pausedFile(), 'utf8');
  it.notes.push(`SIGKILL conductor pid ${conductor.pid} at ${killedAt} with ${RUNNING.join(', ')} in maintenance: exit ${r.code}`);
  await sleep(1000);
  const back = await waitConductor({ timeoutMs: 120000 });
  it.notes.push(back.ok ? `conductor back after ${Math.round(back.ms / 1000)}s` : 'conductor did not restart');
};

// pipelines-docker-back-late: what an update interrupted while it held the running pipelines left
// behind, both in Core Hub and in the conductor's file
export const seedInterruptedUpdate = async (ctx, it) => {
  await seedPipelines(ctx, it, { mode: 'docker-late' });
  await corehub.admin('/__sandbox/pipelines', {
    pipelines: SEED.map(p => ({
      configurationCompleted: true,
      isInMaintenanceMode: false,
      ...p,
      ...(RUNNING.includes(p.id) && { running: false, runningBeforeMaintenance: true, isInMaintenanceMode: true }),
    })),
  });
  fs.mkdirSync(path.dirname(pausedFile()), { recursive: true });
  fs.writeFileSync(pausedFile(), `${JSON.stringify({ pausedAt: new Date().toISOString(), pipelineIds: RUNNING }, null, 2)}\n`);
  it.notes.push(`${RUNNING.join(', ')} left in maintenance mode, listed in the paused-pipelines file`);
};

// Docker answers again: the conductor, not restarted since, must resume them by itself
export const waitResumedOnceDockerIsBack = async (ctx, it) => {
  const pm = it.pipelines;
  const { pipelines } = await pipelinesState();
  pm.heldWhileDockerHung = RUNNING.every(id => pipelines.some(p => p.id === id && p.isInMaintenanceMode));
  pm.killedAt = new Date().toISOString();
  await waitResumedAfterRestart(ctx, it);
};

// The next click waits until the restarted conductor has resumed the pipelines by itself
export const waitResumedAfterRestart = async (ctx, it) => {
  if (!it.pipelines?.killedAt || it.pipelines.resumedAfterRestart !== undefined) return;
  const resumed = await waitFor(
    'pipelines resumed after the restart',
    async () => {
      const { pipelines } = await pipelinesState();
      return RUNNING.every(id => pipelines.some(p => p.id === id && !p.isInMaintenanceMode && p.running));
    },
    { timeoutMs: 180000, intervalMs: 1000 },
  );
  it.pipelines.resumedAfterRestart = resumed.ok;
  it.notes.push(resumed.ok ? `restarted conductor resumed the pipelines in ${Math.round(resumed.ms / 1000)}s` : 'pipelines still in maintenance 3 minutes after the restart');
  await liftPipelineChaos(ctx, it);
};

// pipelines-corehub-back-late (GS-1567): the new Core Hub starts, but neither its pipeline API nor
// its module link answers until the update has given up resuming (UPDATE_MAINTENANCE_RESUME_TIMEOUT_SECONDS, 20 s in
// the kit) and replied. The conductor must not leave the pipelines in maintenance mode: once Core
// Hub answers they are resumed, with no restart and no new click.
export const silenceNewCoreHub = async (ctx, it) => {
  const before = it.pipelines?.coreHubBefore;
  const changed = await waitFor('Core Hub on its new version', async () => (await tagOf(CORE_HUB)) !== before && (await tagOf(CORE_HUB)), {
    timeoutMs: 300000,
    intervalMs: 100,
  });
  if (!changed.ok) {
    it.notes.push('Core Hub never changed version');
    return;
  }
  // The chaos goes to the new process: one sent while the old one is still going away is lost
  const newProcess = await waitFor(
    'the new Core Hub process answers',
    async () => (await corehub.admin('/__sandbox/state')).json?.version === changed.value,
    { timeoutMs: 60000, intervalMs: 100 },
  );
  // The conductor is cut off as the customer's was: no pipeline API and no module link, so what
  // resumes the pipelines is its new handshake once Core Hub is back
  const set = await corehub.chaos({ pipelines: { noAnswer: true }, ws: { reject: true } });
  const drop = await corehub.admin('/__sandbox/ws-drop', {});
  it.pipelines.silenced = newProcess.ok && set.status === 200 && drop.status === 200;
  it.pipelines.silencedAt = new Date().toISOString();
  it.notes.push(`Core Hub ${changed.value} started: its pipeline API stops answering and its module sockets are dropped and refused at ${it.pipelines.silencedAt} (${JSON.stringify(drop.json)})`);
  const replied = await waitFor(
    'the update replied with the pipelines left in maintenance',
    async () => it.api.find(a => a.method === 'POST' && a.path === '/containers' && a.json?.data?.containers?.find(c => c.id === CORE_HUB)?.pausedPipelines?.length),
    { timeoutMs: 300000, intervalMs: 500 },
  );
  await corehub.chaos({ pipelines: null, ws: null });
  it.pipelines.answersAgainAt = new Date().toISOString();
  it.notes.push(
    replied.ok
      ? `the update replied after ${Math.round(replied.ms / 1000)}s; Core Hub answers again at ${it.pipelines.answersAgainAt}`
      : `no update reply listed the paused pipelines; Core Hub answers again at ${it.pipelines.answersAgainAt}`,
  );
};

export const collectPipelines = async (ctx, it) => {
  const pm = (it.pipelines ||= {});
  // A resume can still be running in the background: give it time before judging
  const settled = await waitFor(
    'pipelines out of maintenance',
    async () => {
      const state = await pipelinesState();
      return RUNNING.every(id => state.pipelines.some(p => p.id === id && !p.isInMaintenanceMode)) && state;
    },
    { timeoutMs: 120000, intervalMs: 1000 },
  );
  const state = settled.ok ? settled.value : await pipelinesState();
  pm.final = state.pipelines;
  pm.events = state.events.filter(e => e.op !== 'list');
  pm.modules = (await corehub.admin('/__sandbox/state')).json?.modules ?? [];
  pm.coreHubAfter = await tagOf(CORE_HUB);
  pm.fileAfter = fs.existsSync(pausedFile()) ? fs.readFileSync(pausedFile(), 'utf8') : null;
  const refused = it.api.find(a => a.label === 'update round 1' && a.status >= 400);
  pm.refusedRound = refused ? { from: refused.ts, to: new Date(Date.parse(refused.ts) + refused.ms + 1000).toISOString() } : null;
  pm.replies = it.api
    .filter(a => a.method === 'POST' && a.path === '/containers')
    .map(a => ({ status: a.status, item: a.json?.data?.containers?.find(c => c.id === CORE_HUB), error: a.json?.error, details: a.json?.details }));
  // The next profiles get a Core Hub without pipelines, as before this feature
  await corehub.admin('/__sandbox/pipelines', { pipelines: [] });
  await corehub.chaos({ pipelines: null });
};

// ---------------------------------------------------------------- checks

const sorted = list => [...(list || [])].sort((x, y) => x.localeCompare(y));
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const eventsOf = (pm, op, id) => pm.events.filter(e => e.op === op && (id === undefined || e.id === id));
const step = (id, ok, detail) => ({ id, ok, detail });

const commonSteps = pm => {
  const touched = [...new Set(pm.events.filter(e => /^(enter|exit)/.test(e.op)).map(e => e.id))];
  const strangers = touched.filter(id => !RUNNING.includes(id));
  const finalOf = id => pm.final.find(p => p.id === id) || {};
  const notBack = RUNNING.filter(id => finalOf(id).isInMaintenanceMode || !finalOf(id).running);
  const unpaired = eventsOf(pm, 'entered').filter(e => !pm.events.some(x => x.op === 'exited' && x.id === e.id && x.ts >= e.ts));
  const byWhom = [...new Set(pm.events.filter(e => e.by).map(e => e.by))];
  return [
    step('pipelines.only-running-paused', strangers.length === 0, strangers.length ? `commands sent for ${strangers.join(', ')}, which were not running` : `only ${touched.join(', ') || 'nothing'} got maintenance commands; idle, held and draft were left alone`),
    step('pipelines.held-left-alone', finalOf('held').isInMaintenanceMode === true, finalOf('held').isInMaintenanceMode ? 'the pipeline put in maintenance by hand is still in maintenance' : 'the pipeline put in maintenance by hand was taken out of it'),
    step('pipelines.all-resumed', notBack.length === 0 && finalOf('idle').running === false, notBack.length ? `still paused at the end: ${notBack.join(', ')}` : 'every pipeline that was running runs again, the stopped one is still stopped'),
    step(
      'pipelines.every-pause-resumed',
      unpaired.length === 0,
      unpaired.length
        ? `entered maintenance and never exited: ${unpaired.map(e => e.id + '@' + e.version).join(', ')}`
        : `${eventsOf(pm, 'entered').length} pause(s), each followed by a resume`,
    ),
    step('pipelines.module-token', byWhom.every(r => r === 'EXTERNAL_MODULE'), `commands sent as ${byWhom.join(', ') || 'nobody'}`),
    step('pipelines.file-cleared', pm.fileAfter === null, pm.fileAfter === null ? 'no paused-pipelines file left in .conductor/' : `left behind: ${pm.fileAfter.slice(0, 200)}`),
  ];
};

// Paused on the old Core Hub (once Core Hub is current no update pauses anything), resumed on the
// new one, reported on Core Hub's reply item
// replyResumes: false when Core Hub answers only after the update replied (pipelines-corehub-back-late)
const updatedSteps = (pm, { replyResumes = true } = {}) => {
  // The first command Core Hub answered on its new version: by then every running pipeline must have
  // been in maintenance mode, entered on the old version
  const changedAt = pm.events.find(e => e.version === pm.coreHubAfter)?.ts ?? null;
  const lastBefore = id => pm.events.findLast(e => e.id === id && changedAt && e.ts < changedAt && /^(entered|exited)$/.test(e.op));
  const heldAtChange = RUNNING.filter(id => lastBefore(id)?.op === 'entered' && lastBefore(id)?.version === pm.coreHubBefore);
  const resumedOnNew = RUNNING.filter(id => eventsOf(pm, 'exited', id).some(e => e.version === pm.coreHubAfter));
  const reply = pm.replies.find(r => r.item?.pausedPipelines?.length);
  return [
    step(
      'pipelines.paused-before-core-hub-changed',
      pm.coreHubAfter !== pm.coreHubBefore && heldAtChange.length === RUNNING.length,
      `core-hub ${pm.coreHubBefore} -> ${pm.coreHubAfter} (first seen at ${changedAt}); in maintenance from the old Core Hub at that moment: ${heldAtChange.join(', ') || 'none'}`,
    ),
    step('pipelines.resumed-on-new-core-hub', resumedOnNew.length === RUNNING.length, `resumed on ${pm.coreHubAfter}: ${resumedOnNew.join(', ') || 'none'}`),
    step(
      'pipelines.reply-items',
      !!reply && sameSet(reply.item.pausedPipelines, RUNNING) && (!replyResumes || sameSet(reply.item.resumedPipelines, RUNNING)),
      reply ? `Core Hub item: paused ${reply.item.pausedPipelines}, resumed ${reply.item.resumedPipelines}` : 'no reply carried pausedPipelines on the Core Hub item',
    ),
  ];
};

// The refused round paused some pipelines and resumed them, on the same untouched Core Hub, before
// it answered
const refusedSteps = pm => {
  const round = pm.refusedRound;
  const inRound = e => round && e.ts >= round.from && e.ts <= round.to;
  const entered = pm.events.filter(e => e.op === 'entered' && inRound(e));
  const notResumed = entered.filter(e => !pm.events.some(x => x.op === 'exited' && x.id === e.id && inRound(x) && x.ts >= e.ts && x.version === e.version));
  if (!round) return [step('pipelines.refusal-resumed', false, 'no refused round recorded')];
  const outcome = notResumed.length ? `, not resumed before the reply: ${notResumed.map(e => e.id).join(', ')}` : ', all resumed before the reply';
  const enteredIds = entered.map(e => e.id).join(', ') || 'nothing';
  return [
    step(
      'pipelines.refusal-resumed',
      entered.length > 0 && notResumed.length === 0 && entered.every(e => e.version === pm.coreHubBefore),
      `refused round ${round.from}..${round.to}: entered ${enteredIds}${outcome} on ${pm.coreHubBefore}`,
    ),
  ];
};

// Core Hub did not answer: the refused round sent no command, wrote no paused-pipelines file, and the
// refusal points at the opt-out
const unreachableSteps = (pm, it) => {
  const round = pm.refusedRound;
  const inRound = e => round && e.ts >= round.from && e.ts <= round.to;
  const commands = pm.events.filter(e => inRound(e) && /^(enter|exit)/.test(e.op));
  const dropped = pm.events.filter(e => inRound(e) && e.op === 'dropped').length;
  const details = pm.replies.find(r => r.status === 503)?.details || '';
  const file = it.pipelines.fileInRefusal ? 'written' : 'never written';
  const seen = `refused round: ${dropped} request(s) to Core Hub's pipeline API dropped, ${commands.length} maintenance command(s) sent, paused-pipelines file ${file}`;
  return [
    step(
      'pipelines.unreachable-nothing-paused',
      !!round && commands.length === 0 && dropped > 0 && !it.pipelines.fileInRefusal,
      round ? seen : 'no refused round recorded',
    ),
    step('pipelines.unreachable-names-opt-out', details.includes('UPDATE_PIPELINE_MAINTENANCE=false'), details ? details.slice(0, 240) : 'no 503 details'),
  ];
};

const rolledBackSteps = pm => {
  const exits = eventsOf(pm, 'exited');
  const reply = pm.replies.find(r => r.item?.status === 'ERROR' && r.item?.resumedPipelines?.length);
  return [
    step('pipelines.resumed-after-rollback', pm.coreHubAfter === pm.coreHubBefore && exits.length > 0 && exits.every(e => e.version === pm.coreHubBefore), `core-hub back on ${pm.coreHubAfter} (was ${pm.coreHubBefore}); resumed on ${[...new Set(exits.map(e => e.version))].join(', ') || 'nothing'}`),
    step('pipelines.reply-items', !!reply && sameSet(reply.item.resumedPipelines, RUNNING), reply ? `failed Core Hub item: paused ${reply.item.pausedPipelines}, resumed ${reply.item.resumedPipelines}` : 'no failed Core Hub item reported resumedPipelines'),
  ];
};

// Core Hub failed after it had answered: its item says so, and that it was left on the new version
const keptSteps = pm => {
  const item = pm.replies.find(r => r.item?.status === 'ERROR')?.item;
  // A rollback resumes them on the previous version, also when a later round updates it again
  const exits = eventsOf(pm, 'exited');
  const resumedOn = [...new Set(exits.map(e => e.version))].join(', ') || 'nothing';
  return [
    step('pipelines.never-back-on-old-core-hub', exits.length > 0 && exits.every(e => e.version !== pm.coreHubBefore), `resumed on ${resumedOn}, was ${pm.coreHubBefore}`),
    step('pipelines.core-hub-kept', /it was not rolled back/.test(item?.message || ''), item ? `failed Core Hub item: ${item.message}` : 'no reply carried a failed Core Hub item'),
  ];
};

// The conductor's module token was refused: it must get a new one with a new handshake before it
// paused anything, then update as usual, and leave one connection to Core Hub, not two
const tokenExpiredSteps = pm => {
  const refused = eventsOf(pm, 'token-refused');
  const firstRefused = refused[0]?.ts ?? null;
  const firstEntered = eventsOf(pm, 'entered')[0]?.ts ?? null;
  const renewed = firstRefused
    ? pm.events.find(e => e.op === 'module-handshake' && e.tag === 'conductor' && e.ts > firstRefused && (!firstEntered || e.ts < firstEntered))
    : null;
  const conductors = pm.modules.filter(m => m.tag === 'conductor');
  return [
    step('pipelines.token-refused', refused.length > 0, refused.length ? `${refused.length} request(s) refused with 401, first at ${firstRefused} on ${refused[0].version}` : 'no request was refused: the expired token was never used'),
    step('pipelines.token-renewed', !!renewed, renewed ? `new conductor handshake at ${renewed.ts}, before the first pipeline entered maintenance (${firstEntered})` : 'no conductor handshake between the 401 and the first maintenance command'),
    step('pipelines.one-module-connection', conductors.length === 1, `conductor connections Core Hub holds at the end: ${conductors.length}`),
  ];
};

// The keepalive, not an update, found the refused token and renewed it; the update then never met a
// refused token
const keepaliveSteps = pm => {
  const refused = eventsOf(pm, 'token-refused');
  const byKeepalive = refused.filter(e => e.path === '/system/conditions' || e.path === '/authentication/me');
  const firstEntered = eventsOf(pm, 'entered')[0]?.ts ?? null;
  const duringUpdate = firstEntered ? refused.filter(e => e.ts >= firstEntered) : [];
  const conductors = pm.modules.filter(m => m.tag === 'conductor');
  return [
    step('pipelines.keepalive-renewed', byKeepalive.length > 0 && pm.keepaliveRenewedMs !== null, byKeepalive.length ? `keepalive refused ${byKeepalive.length} time(s), new token after ${Math.round((pm.keepaliveRenewedMs ?? 0) / 1000)}s` : 'the keepalive never met the refused token'),
    step('pipelines.update-token-valid', duringUpdate.length === 0, duringUpdate.length ? `${duringUpdate.length} refused request(s) during the update` : 'no request refused during the update'),
    step('pipelines.one-module-connection', conductors.length === 1, `conductor connections Core Hub holds at the end: ${conductors.length}`),
  ];
};

// Core Hub answered only after the update replied: every running pipeline must be resumed after
// that, by the same conductor (no restart), before the profile's settle wait ends
const lateSteps = pm => {
  const exitsAfter = RUNNING.filter(id => eventsOf(pm, 'exited', id).some(e => pm.answersAgainAt && e.ts >= pm.answersAgainAt));
  const dropped = pm.silencedAt ? pm.events.filter(e => e.op === 'dropped' && e.ts >= pm.silencedAt).length : 0;
  const reply = pm.replies.find(r => r.item?.pausedPipelines?.length);
  const leftOut = reply ? RUNNING.filter(id => !(reply.item.resumedPipelines || []).includes(id)) : [];
  const firstExitAfter = pm.events.find(e => e.op === 'exited' && pm.answersAgainAt && e.ts >= pm.answersAgainAt)?.ts ?? null;
  const handshake = pm.events.find(e => e.op === 'module-handshake' && e.tag === 'conductor' && pm.answersAgainAt && e.ts >= pm.answersAgainAt && (!firstExitAfter || e.ts <= firstExitAfter));
  return [
    step('pipelines.resumed-after-handshake', !!handshake && !!firstExitAfter, handshake ? `conductor handshake at ${handshake.ts}, first resume at ${firstExitAfter}` : 'no conductor handshake between Core Hub answering again and the resume'),
    // With the module link refused the conductor has no token and may not reach the pipeline API at
    // all: what matters is that the update replied without resuming them
    step('pipelines.late-core-hub-silent', !!pm.silencedAt && pm.silenced === true && leftOut.length > 0, pm.silencedAt ? `${dropped} request(s) to the new Core Hub dropped; the update replied without resuming ${leftOut.join(', ') || 'anything'}` : 'Core Hub was never silenced'),
    step('pipelines.resumed-once-back', exitsAfter.length === RUNNING.length, `resumed after Core Hub answered again (${pm.answersAgainAt}): ${exitsAfter.join(', ') || 'none'}`),
  ];
};

const restartSteps = pm => {
  const after = pm.killedAt ? pm.events.filter(e => e.ts > pm.killedAt) : [];
  const firstEnterAfter = after.find(e => e.op === 'enter-requested')?.ts ?? '~';
  const resumedByRestart = RUNNING.filter(id => after.some(e => e.op === 'exited' && e.id === id && e.version === pm.coreHubBefore && e.ts < firstEnterAfter));
  return [
    step('pipelines.killed-while-paused', !!pm.killedAt && /orders/.test(pm.fileAtKill || ''), pm.killedAt ? `killed at ${pm.killedAt}, paused-pipelines file then: ${(pm.fileAtKill || '').replace(/\s+/g, ' ').slice(0, 160)}` : 'the conductor was not killed'),
    step('pipelines.resumed-after-restart', resumedByRestart.length === RUNNING.length && pm.resumedAfterRestart === true, `resumed by the restarted conductor before the next update: ${resumedByRestart.join(', ') || 'none'}`),
  ];
};

const dockerLateSteps = pm => [
  step('pipelines.docker-late-waited', pm.waitedInBackground === true && pm.heldWhileDockerHung === true, pm.waitedInBackground ? 'startup gave up on Docker and waited for it in the background, the pipelines still paused' : 'the conductor never said it waits for Docker in the background'),
  step('pipelines.resumed-once-docker-back', pm.resumedAfterRestart === true, pm.resumedAfterRestart ? `resumed after Docker answered again (${pm.killedAt}), with no restart and no click` : 'never resumed after Docker answered again'),
];

export const pipelineChecks = it => {
  const pm = it.pipelines;
  if (!pm?.events) return [step('pipelines.evidence', false, 'the profile recorded nothing about the pipelines')];
  const { mode } = pm;
  return [
    ...commonSteps(pm),
    ...(mode === 'rollback' ? rolledBackSteps(pm) : updatedSteps(pm, { replyResumes: mode !== 'late' })),
    ...(mode === 'refused' ? refusedSteps(pm) : []),
    ...(mode === 'unreachable' ? unreachableSteps(pm, it) : []),
    ...(mode === 'restart' ? restartSteps(pm) : []),
    ...(mode === 'token-expired' ? tokenExpiredSteps(pm) : []),
    ...(mode === 'keepalive' ? keepaliveSteps(pm) : []),
    ...(mode === 'late' ? lateSteps(pm) : []),
    ...(mode === 'docker-late' ? dockerLateSteps(pm) : []),
    ...(mode === 'kept' ? keptSteps(pm) : []),
  ];
};
