// control-operation-hold: Gluesync Control (the `gluesync` command, the Windows Control window) updates,
// restores and rolls back the stack on its own, and while it does it keeps a marker with a heartbeat in the
// install folder (.gluesync-control-operation.json). A Conductor that starts meanwhile, as Control's own
// `compose up` makes it do, must touch nothing until the marker goes: no heal recreates a service, nothing
// writes the compose file, and an action asked of it is refused with 409. Once the marker is gone the
// startup goes on and the heals run. A marker whose heartbeat stopped (a Control that was killed) is
// ignored. A marker written with a clock an hour ahead (a VM clock that drifted from the host's) is waited
// for all the same once the Conductor sees its heartbeat move.
//
// The heal that shows it is the Courier one (see courierInbound.mjs): the kit is put back without the
// courier wiring while the conductor is stopped, so a conductor start that does not wait recreates the
// proxy and Core Hub at once.
//
// The hook records `it.control.steps` ({ id, ok, detail }), turned into checks by controlOperationChecks.

import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.mjs';
import { callConductor } from './stack.mjs';
import { docker, now, waitFor } from './util.mjs';
import {
  applyKit,
  composeFile,
  conductorLine,
  createdSince,
  hasCourierLabels,
  HUB_AFTER,
  nowSec,
  observe,
  restoreWired,
  running,
  STARTUP_DONE,
  traefikFile,
  unwiredKit,
} from './courierInbound.mjs';

const CORE_HUB = 'gluesync-core-hub';
const PROXY = 'reverse-proxy';
const MARKER = '.gluesync-control-operation.json';
// What Control does: a heartbeat every 15 s; the Conductor calls a marker stale after 120 s without one
const HEARTBEAT_MS = 15000;
// Longer than a whole conductor startup with its heals (seconds on the sandbox)
const HELD_WINDOW_MS = 60000;

const WAITING = /\[startup\] Gluesync Control is working on this install: the startup checks wait for it/;
const STALE = /\[control-operation\] the Gluesync Control marker is stale/;

const markerFile = () => path.join(env.kitDir, MARKER);
const read = file => fs.readFileSync(file, 'utf8');

const writeMarker = (startedAt, heartbeatAt) =>
  fs.writeFileSync(markerFile(), JSON.stringify({ operation: 'update', pid: process.pid, startedAt, heartbeatAt }));

const step = (it, id, ok, detail) => {
  it.control ||= { steps: [] };
  it.control.steps.push({ id, ok: !!ok, detail });
  it.notes.push(`${id}: ${ok ? 'ok' : 'NOT ok'}, ${detail}`);
};

const stopConductor = async () => {
  const conductor = await running('gluesync-conductor');
  if (!conductor) throw new Error('no running conductor container');
  await docker(['stop', '-t', '20', conductor.id], { timeoutMs: 60000 });
  return conductor.id;
};

const startConductor = async (ctx, id) => {
  const since = new Date().toISOString();
  const sinceSec = nowSec();
  await docker(['start', id]);
  await ctx.collector.sync();
  return { since, sinceSec };
};

// The conductor starts while Control holds the install: nothing may move until the marker goes
const heldPhase = async (ctx, it, unwired) => {
  const startedAt = now();
  const prepared = {};
  const id = await stopConductor();
  ctx.sampler?.pause();
  writeMarker(startedAt, now());
  // Beating from the start, as Control does: a slow applyKit must not leave the conductor a stale marker
  const heartbeat = setInterval(() => writeMarker(startedAt, now()), HEARTBEAT_MS);
  try {
    try {
      prepared.ok = await applyKit(it, unwired.compose, unwired.traefik);
      Object.assign(prepared, await observe());
    } finally {
      ctx.sampler?.resume();
    }
    const { since, sinceSec } = await startConductor(ctx, id);
    const waiting = await waitFor('startup waits for Control', () => conductorLine(ctx, since, WAITING), { timeoutMs: 120000, intervalMs: 2000 });
    // An absence: the startup must not finish while the marker is there, for longer than it takes without one
    const finished = await waitFor('startup must not finish', () => conductorLine(ctx, since, STARTUP_DONE), { timeoutMs: HELD_WINDOW_MS, intervalMs: 2000 });
    const refused = await callConductor(it, 'control hold: restart chronos', 'POST', '/containers', {
      token: ctx.adminToken,
      body: { action: 'restart', ids: ['gluesync-chronos'] },
      timeoutMs: 60000,
    });
    const [held, hub, proxy] = await Promise.all([observe(), createdSince(CORE_HUB, sinceSec), createdSince(PROXY, sinceSec)]);
    step(it, 'control.unwired-baseline', prepared.ok && !hasCourierLabels(prepared.hubLabels), `kit without the courier wiring before the conductor started: up ok ${prepared.ok}`);
    step(it, 'control.startup-waits', waiting.ok && !finished.ok, `conductor logged that it waits for Control: ${waiting.ok}; startup verdict logged while the marker was there: ${finished.ok}`);
    step(
      it,
      'control.nothing-recreated',
      hub.length === 0 && proxy.length === 0 && held.hubId === prepared.hubId && held.proxyId === prepared.proxyId,
      `while held: Core Hub containers created ${hub.length}, proxy containers created ${proxy.length} (expected 0 each)`,
    );
    step(
      it,
      'control.files-untouched',
      held.compose === prepared.compose && held.traefik === prepared.traefik,
      `while held: compose file byte-identical ${held.compose === prepared.compose}, traefik.yml byte-identical ${held.traefik === prepared.traefik}`,
    );
    const details = String(refused.json?.details ?? '');
    step(
      it,
      'control.action-refused',
      refused.status === 409 && details.includes('Gluesync Control is running an update'),
      `POST /containers restart while held -> HTTP ${refused.status}, details "${details}"`,
    );
  } finally {
    clearInterval(heartbeat);
  }
  return id;
};

// Control ends: the marker goes, and the startup goes on with its heals
const releasePhase = async (ctx, it) => {
  const since = new Date().toISOString();
  const sinceSec = nowSec();
  fs.rmSync(markerFile(), { force: true });
  const hubDone = await waitFor('Courier heal after the marker went', () => conductorLine(ctx, since, HUB_AFTER), { timeoutMs: 180000, intervalMs: 2000 });
  const startup = await waitFor('startup verdict after the marker went', () => conductorLine(ctx, since, STARTUP_DONE), { timeoutMs: 180000, intervalMs: 2000 });
  const [after, hub, proxy] = await Promise.all([observe(), createdSince(CORE_HUB, sinceSec), createdSince(PROXY, sinceSec)]);
  step(
    it,
    'control.heals-after-release',
    hubDone.ok && startup.ok && hasCourierLabels(after.hubLabels) && hub.length === 1 && proxy.length === 1,
    `after the marker went: Courier heal logged ${hubDone.ok}, startup verdict ${startup.ok}, Core Hub carries the courier labels ${hasCourierLabels(after.hubLabels)}, Core Hub created ${hub.length}, proxy created ${proxy.length} (expected 1 each)`,
  );
  return after;
};

// A marker left by a Control that died: its heartbeat is ten minutes old, the conductor must not wait for it
const stalePhase = async (ctx, it) => {
  const id = await stopConductor();
  const old = new Date(Date.now() - 600000).toISOString();
  writeMarker(old, old);
  try {
    const { since } = await startConductor(ctx, id);
    const startup = await waitFor('startup verdict with a stale marker', () => conductorLine(ctx, since, STARTUP_DONE), { timeoutMs: 240000, intervalMs: 2000 });
    const stale = await conductorLine(ctx, since, STALE);
    const waited = await conductorLine(ctx, since, WAITING);
    step(it, 'control.stale-ignored', startup.ok && !!stale && !waited, `stale marker: startup verdict logged ${startup.ok}, "marker is stale" logged ${!!stale}, waited for Control ${!!waited}`);
  } finally {
    fs.rmSync(markerFile(), { force: true });
  }
};

// Control's clock is an hour ahead of the conductor's: the marker looks stale by the clocks, but it beats,
// and the conductor must wait for it once it has seen a beat
const SKEW_MS = 3600000;
const skewedPhase = async (ctx, it) => {
  const id = await stopConductor();
  const ahead = () => new Date(Date.now() + SKEW_MS).toISOString();
  const startedAt = ahead();
  writeMarker(startedAt, ahead());
  const heartbeat = setInterval(() => writeMarker(startedAt, ahead()), HEARTBEAT_MS);
  try {
    const { since } = await startConductor(ctx, id);
    const waiting = await waitFor('startup waits for a Control whose clock is ahead', () => conductorLine(ctx, since, WAITING), { timeoutMs: 120000, intervalMs: 2000 });
    const finished = await waitFor('startup must not finish', () => conductorLine(ctx, since, STARTUP_DONE), { timeoutMs: 30000, intervalMs: 2000 });
    clearInterval(heartbeat);
    const releasedAt = new Date().toISOString();
    fs.rmSync(markerFile(), { force: true });
    const startup = await waitFor('startup verdict after the skewed marker went', () => conductorLine(ctx, releasedAt, STARTUP_DONE), { timeoutMs: 180000, intervalMs: 2000 });
    step(
      it,
      'control.skewed-clock-waits',
      waiting.ok && !finished.ok && startup.ok,
      `marker written an hour ahead, beating: conductor logged that it waits ${waiting.ok}; startup verdict while the marker was there ${finished.ok}; startup verdict once it went ${startup.ok}`,
    );
  } finally {
    clearInterval(heartbeat);
    fs.rmSync(markerFile(), { force: true });
  }
};

export const controlOperationHold = async (ctx, it) => {
  it.control ||= { steps: [] };
  const { start, unwired } = unwiredKit();
  if (unwired.compose === start.compose) {
    it.notes.push('the kit had no courier wiring when the profile started (no conductor start had wired it)');
  }
  try {
    await heldPhase(ctx, it, unwired);
    const wired = await releasePhase(ctx, it);
    await stalePhase(ctx, it);
    await skewedPhase(ctx, it);
    await restoreWired(ctx, it, wired);
  } catch (error) {
    // Whatever happened, the next profiles get a kit with no marker and the wiring they started with
    fs.rmSync(markerFile(), { force: true });
    fs.writeFileSync(composeFile(), start.compose);
    fs.writeFileSync(traefikFile(), start.traefik);
    it.notes.push(`control-operation-hold failed at ${now()}: ${error?.message ?? error}; the kit files were put back`);
    throw error;
  }
  if (read(composeFile()) !== start.compose) {
    it.notes.push('the compose file differs from the one the profile started with after the kit was put back wired');
  }
};

export const controlOperationChecks = it => {
  const steps = [...(it.control?.steps || [])];
  if (!steps.length) steps.push({ id: 'control.evidence', ok: false, detail: 'the profile recorded nothing' });
  return steps;
};
