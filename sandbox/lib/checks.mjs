// Invariants evaluated after every iteration. A check is { area, id, ok, severity, detail, evidence }.
// severity: fail (a real defect), warn (degraded / risky), info (worth knowing).

import fs from 'node:fs';
import { DISK_FULL_TEXT, env, RESTORED_LOG, SERVICES } from './env.mjs';
import { composeProblem } from './composeSampler.mjs';
import { describeState } from './util.mjs';
import { drChecks } from './disasterRecovery.mjs';
import { logUploadChecks } from './logUpload.mjs';
import { pipelineChecks } from './pipelineMaintenance.mjs';
import { courierChecks } from './courierInbound.mjs';
import { controlOperationChecks } from './controlOperation.mjs';
import { imagePruneChecks } from './imagePrune.mjs';
import { kitControlChecks } from './kitControl.mjs';
import { cpuChecks } from './cpuWithoutAvx2.mjs';

// severity is what a failure means; it defaults to 'fail'.
const result = (area, id, ok, detail, severity, evidence) => ({
  area,
  id,
  ok,
  severity: ok ? 'pass' : (severity ?? 'fail'),
  detail,
  ...(evidence ? { evidence } : {}),
});

// JSON with sorted keys, so two values compare equal regardless of key order.
const stable = v => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (!v || typeof v !== 'object') return JSON.stringify(v);
  const fields = Object.keys(v)
    .sort((a, b) => a.localeCompare(b))
    .map(k => `${JSON.stringify(k)}:${stable(v[k])}`);
  return `{${fields.join(',')}}`;
};

const commentLines = text => text.split('\n').filter(l => l.trim().startsWith('#')).length;

const updateCalls = it => it.api.filter(a => a.label.startsWith('update round'));

// ---------------------------------------------------------------- stack + compose

// A release that crashes on start must end up back on the previous version, running.
const badReleaseChecks = (pre, post, plan) =>
  (plan.crashImages || []).map(s => {
    const before = pre.byService[s];
    const now = post.byService[s];
    const ok = !!now && now.state === 'running' && now.tag === before?.tag;
    const where = now ? `${now.state} on ${now.tag}, restarts ${now.restartCount}` : 'gone';
    return result(
      'stack',
      'stack.bad-release-rolled-back',
      ok,
      ok ? `${s} rolled back to ${now.tag} and is running` : `${s} is ${where} (previous version ${before?.tag})`,
    );
  });

// Compose fields other than the image that the update changed, per service and top level.
const composeDrift = (pre, post, preServices, services) => {
  const drift = Object.keys(preServices)
    .filter(s => services[s])
    .flatMap(s => {
      const keys = new Set([...Object.keys(preServices[s]), ...Object.keys(services[s])]);
      keys.delete('image');
      return [...keys]
        .filter(k => stable(preServices[s][k]) !== stable(services[s][k]))
        .map(k => ({ service: s, key: k, before: preServices[s][k], after: services[s][k] }));
    });
  const topBefore = { ...pre.compose.parsed };
  const topAfter = { ...post.compose.parsed };
  delete topBefore.services;
  delete topAfter.services;
  if (stable(topBefore) !== stable(topAfter)) drift.push({ service: '(top level)', key: 'name/networks/volumes', before: topBefore, after: topAfter });
  return drift;
};

// The env var, label and comment a customer added before the update must survive it.
const customizationChecks = post => {
  const keep = ['CUSTOMER_SETTING=keep-me', 'customer.note=costs $$5 per month'];
  const missing = keep.filter(k => !post.compose.text.includes(k));
  // In the conductor and in grafana, each exactly as written (a bare name, and 1.10 not 1.1)
  const verbatim = [/^[ \t]+- CUSTOMER_PASSTHROUGH[ \t]*$/gm, /^[ \t]+- CUSTOMER_VERSION=1\.10[ \t]*$/gm];
  const altered = verbatim
    .map(re => [re.source, (post.compose.text.match(re) || []).length])
    .filter(([, count]) => count !== 2);
  const alteredText = altered.map(([re, n]) => `${re} found ${n}/2`).join('; ');
  return [
    result('compose', 'compose.customer-edits-kept', missing.length === 0, missing.length ? `customer edits lost: ${missing.join(', ')}` : 'customer env var and label kept'),
    result(
      'compose',
      'compose.customer-env-verbatim',
      altered.length === 0,
      altered.length
        ? `env entries not kept as written in the conductor and grafana: ${alteredText}`
        : 'bare CUSTOMER_PASSTHROUGH and CUSTOMER_VERSION=1.10 kept as written in the conductor and grafana',
    ),
    result(
      'compose',
      'compose.customer-comment-kept',
      post.compose.text.includes('# customer note'),
      post.compose.text.includes('# customer note') ? 'customer comment kept' : 'customer comment dropped by the rewrite',
      'warn',
    ),
  ];
};

// A lagging service may stay on its old tag or reach the target; every other must reach the target.
const versionProblem = (s, tag, { pre, target }, lagging) => {
  if (!tag) return `${s}: no container`;
  if (!lagging.has(s)) return tag === target[s] ? null : `${s}: running ${tag}, expected ${target[s]}`;
  const allowed = tag === target[s] || tag === pre.byService[s]?.tag;
  return allowed ? null : `${s}: ${tag} (neither old nor target)`;
};

const versionProblems = x => {
  const lagging = new Set(x.plan.lagging || []);
  return Object.keys(SERVICES)
    .map(s => versionProblem(s, x.post.byService[s]?.tag, x, lagging))
    .filter(Boolean);
};

// Containers left stopped, never started, or restarting on their own after the update.
const containerStateChecks = (pre, post, plan, crash) => {
  const looping = post.containers
    .filter(c => !crash.has(c.service) && c.service !== 'gluesync-conductor')
    .filter(c => {
      const before = pre.containers.find(p => p.id === c.id);
      return c.state === 'restarting' || (before && c.restartCount > before.restartCount);
    })
    .map(c => `${c.service} (${c.state}, restarts ${c.restartCount})`);
  const idle = post.containers
    .filter(c => !crash.has(c.service) && !(plan.conductorMayDie && c.service === 'gluesync-conductor'))
    .filter(c => ['created', 'exited', 'dead', 'paused'].includes(c.state))
    .map(c => `${c.service} (${c.name}: ${c.state}, image ${c.image})`);
  return [
    result(
      'stack',
      'stack.no-stopped-services',
      idle.length === 0,
      idle.length ? `containers left stopped or created but never started: ${idle.join('; ')}` : 'every kit container is running',
    ),
    result('stack', 'stack.no-crash-loops', looping.length === 0, looping.length ? looping.join('; ') : 'no unexpected restarts'),
  ];
};

const stackChecks = x => {
  const { pre, post, plan } = x;
  const out = [];
  const crash = new Set(plan.crashImages || []);

  const wrong = versionProblems(x);
  out.push(result('stack', 'stack.target-versions', wrong.length === 0, wrong.length ? wrong.join('; ') : `all services at expected versions (${plan.expect})`));

  const services = post.compose.parsed?.services || {};
  const mismatch = Object.entries(services).flatMap(([s, svc]) => {
    const running = post.byService[s];
    if (!running) return [`${s}: in compose but no container`];
    return svc.image === running.image ? [] : [`${s}: compose says ${svc.image}, container runs ${running.image}`];
  });
  out.push(
    result(
      'compose',
      'compose.matches-runtime',
      mismatch.length === 0,
      mismatch.length ? `compose file and running containers disagree: ${mismatch.join('; ')}` : 'compose file matches running containers',
    ),
  );

  const unpublished = Object.entries(services)
    .filter(([, svc]) => svc.image?.startsWith(env.registry) && !x.pushedRefs.has(svc.image))
    .map(([s, svc]) => `${s} -> ${svc.image}`);
  out.push(
    result(
      'compose',
      'compose.images-exist',
      unpublished.length === 0,
      unpublished.length
        ? `compose references images that do not exist in the registry (next restart of these services fails): ${unpublished.join('; ')}`
        : 'every image in the compose file exists',
    ),
    ...badReleaseChecks(pre, post, plan),
    ...containerStateChecks(pre, post, plan, crash),
    result(
      'stack',
      'stack.no-duplicate-containers',
      post.duplicates.length === 0,
      post.duplicates.length ? JSON.stringify(post.duplicates) : 'one container per service',
    ),
  );

  const strays = post.strays.filter(s => !pre.strays.some(p => p.id === s.id));
  const strayList = strays.map(s => `${s.name} (${s.image}, ${s.status})`).join('; ');
  out.push(
    result(
      'stack',
      'stack.no-leftover-helpers',
      strays.length === 0,
      strays.length ? `helper containers left behind: ${strayList}` : 'no leftover helper containers',
      'warn',
    ),
    // ---- compose fidelity
    result(
      'compose',
      'compose.valid',
      !post.compose.parseError && x.composeConfig.code === 0,
      post.compose.parseError || (x.composeConfig.code === 0 ? 'docker compose config passes' : x.composeConfig.err.slice(0, 400)),
    ),
  );

  const preServices = pre.compose.parsed?.services || {};
  const lost = Object.keys(preServices).filter(s => !services[s]);
  const added = Object.keys(services).filter(s => !preServices[s]);
  out.push(
    result(
      'compose',
      'compose.services-preserved',
      lost.length === 0 && added.length === 0,
      lost.length || added.length ? `lost: [${lost}] added: [${added}]` : 'same services before and after',
    ),
  );

  // A profile may declare the fields it changes on purpose (plan.expectedDrift: [{ service, key }])
  const expectedDrift = plan.expectedDrift || [];
  const drift = composeDrift(pre, post, preServices, services).filter(d => !expectedDrift.some(e => e.service === d.service && e.key === d.key));
  const driftList = drift.map(d => `${d.service}.${d.key}`).join(', ');
  out.push(
    result(
      'compose',
      'compose.no-unrelated-changes',
      drift.length === 0,
      drift.length ? `fields other than image changed: ${driftList}` : 'only image tags changed (or fields the profile changes on purpose)',
      'warn',
      drift.length ? drift : undefined,
    ),
  );

  const cBefore = commentLines(pre.compose.text);
  const cAfter = commentLines(post.compose.text);
  out.push(
    result(
      'compose',
      'compose.comments-preserved',
      cAfter >= cBefore,
      cAfter >= cBefore ? `${cAfter} comment lines kept` : `${cBefore - cAfter} of ${cBefore} comment lines dropped by the rewrite`,
      'warn',
    ),
  );

  const escapes = ['$$2y$$05$$', 'replacement=/api/$$1', 'replacement=/$$1'].filter(e => !post.compose.text.includes(e));
  out.push(
    result(
      'compose',
      'compose.dollar-escapes',
      escapes.length === 0,
      escapes.length ? `$$ escapes lost (compose would interpolate them): ${escapes.join(', ')}` : '$$ escapes intact',
    ),
  );

  if (plan.customization) out.push(...customizationChecks(post));
  return out;
};

// ---------------------------------------------------------------- compose safety

// Whatever the iteration did, the compose file the conductor sees was never blank or broken
// (sampled every ~25ms, see lib/composeSampler.mjs).
const neverBlankCheck = it => {
  const s = it.sampler;
  if (!s?.samples) return result('compose', 'compose.never-blank', false, 'the compose sampler recorded no samples', 'warn');
  if (s.badCount === 0) {
    const torn = s.torn ? ` (${s.torn} read(s) caught a write half way and were fine at the next sample)` : '';
    return result('compose', 'compose.never-blank', true, `${s.samples} samples of the compose file, none blank or invalid${torn}`);
  }
  const problems = [...new Set(s.bad.map(b => b.problem))].join(', ');
  return result(
    'compose',
    'compose.never-blank',
    false,
    `the compose file was unusable in ${s.badCount} of ${s.samples} samples: ${problems}`,
    'fail',
    s.bad,
  );
};

// The conductor keeps its last valid compose file in <kit>/.conductor; it is what restores a blanked one.
const lastGoodCheck = () => {
  if (!fs.existsSync(env.lastGoodFile)) return result('compose', 'compose.last-good-present', false, `no last-good backup at ${env.lastGoodFile}`);
  const text = fs.readFileSync(env.lastGoodFile, 'utf8');
  const problem = composeProblem(text);
  return result(
    'compose',
    'compose.last-good-present',
    !problem,
    problem ? `last-good backup is unusable: ${problem}` : `last-good backup present (${Buffer.byteLength(text)} bytes, every service)`,
  );
};

// disk-full, disk-almost-full and dr-update-guard: the first update is refused up front and changes nothing.
const refusalCheck = (it, plan) => {
  const r = it.refusal;
  const id = plan.refusal.id ?? 'compose.disk-full-refused';
  if (!r) return result('compose', id, false, 'no update round was recorded under the fault');
  const problems = [];
  if (!r.refused) {
    problems.push(`the update was not refused with "${plan.refusal.phrase}" (round ${r.round}: ${r.statuses?.join('/')} ${r.text || ''})`);
  }
  // The UI words the refusal from the diagnosis code, not from the English text: it must be there.
  if (r.refused && plan.refusal.code && !r.diagnoses?.every(code => code === plan.refusal.code)) {
    problems.push(`the refusal does not carry diagnosis.code "${plan.refusal.code}" (got ${JSON.stringify(r.diagnoses)})`);
  }
  if (r.refused && !r.statuses?.every(status => status === plan.refusal.status)) {
    problems.push(`the refusal was not answered with HTTP ${plan.refusal.status} (got ${r.statuses?.join('/')})`);
  }
  if (!r.composeUnchanged) problems.push('the compose bytes changed (or could not be read) during the refused update');
  if (!r.containersUnchanged) problems.push(`containers changed during the refused update: ${r.changedContainers.join(', ')}`);
  if (r.servicesStatus !== 200) problems.push(`the conductor answered ${r.servicesStatus} afterwards (update mode not released)`);
  const refusalCode = plan.refusal.code ? `, ${plan.refusal.code}` : '';
  const detail = `update refused ("${plan.refusal.phrase}", HTTP ${plan.refusal.status}${refusalCode}), compose identical (${r.composeBytes} bytes), no container touched`;
  return result('compose', id, problems.length === 0, problems.length ? problems.join('; ') : detail, 'fail', problems.length ? r : undefined);
};

// disk-flapping: every update that failed while the disk flapped must say why.
const flappingCheck = it => {
  const f = it.flapping;
  if (f?.startRound === undefined) {
    return result('compose', 'compose.disk-full-refused', false, 'the flapping fault was never injected (no bulk round ran)', 'warn');
  }
  const inWindow = a => {
    const n = Number(/update round (\d+)/.exec(a.label)?.[1]);
    return n >= f.startRound && n < (f.stopRound ?? Infinity);
  };
  const failed = updateCalls(it)
    .filter(inWindow)
    .filter(a => a.status >= 400 || (a.json?.data?.containers || []).some(c => c.status === 'ERROR'));
  const unexplained = failed.filter(a => !JSON.stringify(a.json ?? a.text ?? '').includes(DISK_FULL_TEXT));
  const describeFailure = a => `${a.label} -> ${a.status} ${JSON.stringify(a.json ?? a.text).slice(0, 200)}`;
  const detail = unexplained.length
    ? `${unexplained.length} of ${failed.length} update(s) that failed while the disk flapped do not say "${DISK_FULL_TEXT}": ${unexplained.map(describeFailure).join(' | ')}`
    : `${failed.length} update(s) failed while the disk flapped (rounds ${f.startRound}-${f.stopRound ?? 'end'}), all saying "${DISK_FULL_TEXT}"`;
  return result('compose', 'compose.disk-full-refused', unexplained.length === 0, detail);
};

// compose-blanked: restored from last-good, byte for byte, logged, never replaced by a stub.
const blankedCheck = (it, conductorLogs) => {
  const b = it.blanked;
  if (!b) return result('compose', 'compose.blanked-restored', false, 'the profile did not record the blanking');
  const logged = conductorLogs.filter(l => l.line.includes(RESTORED_LOG));
  const problems = [];
  if (b.lastGoodBytes === null) problems.push('there was no last-good backup before the compose was blanked');
  if (b.restoredMs === null) {
    problems.push(`the compose file was not restored within the time limit${b.repairedByRunner ? ' (the runner put the original back)' : ''}`);
  } else if (!b.byteEqual) {
    problems.push('the restored compose differs from the last-good backup');
  }
  if (b.stubs.length) problems.push(`a compose that is neither blank nor the last-good bytes appeared: ${b.stubs[0].head.replaceAll('\n', ' ').slice(0, 120)}`);
  if (!logged.length) problems.push(`the conductor never logged "${RESTORED_LOG}"`);
  else if (!logged.some(l => /"level":(50|60)/.test(l.line))) problems.push(`"${RESTORED_LOG}" was not logged at error level`);
  return result(
    'compose',
    'compose.blanked-restored',
    problems.length === 0,
    problems.length ? problems.join('; ') : `restored ${b.restoredMs}ms after the conductor started, byte-equal to last-good, logged at error level`,
    'fail',
    problems.length ? b : undefined,
  );
};

// conductor-crash-mid-update: what the SIGKILL left behind and what the restarted conductor made of it.
const crashComposeCheck = it => {
  const c = it.crashCompose;
  const problems = [c.afterKill && `right after the kill: ${c.afterKill}`, c.afterRestart && `after the restart: ${c.afterRestart}`].filter(Boolean);
  return result(
    'compose',
    'compose.valid-after-crash',
    problems.length === 0,
    problems.length ? `compose file not usable ${problems.join('; ')}` : 'compose file valid right after the kill and after the conductor restarted',
  );
};


// full-restart-drift: "restart all" with the compose file one core-hub tag behind the running container.
const restartDriftCheck = (it, conductorLogs) => {
  const d = it.restartDrift;
  if (!d?.statuses) return result('compose', 'compose.restart-keeps-running-tag', false, 'the profile did not get to the restart');
  const problems = [];
  if (d.olderTag === d.runningTag) problems.push(`no drift was set up: core-hub was on ${d.runningTag} before and after the update`);
  if (d.statuses[0] !== 200) problems.push(`the first restart answered ${d.statuses[0]}`);
  if (d.statuses[1] !== 409) problems.push(`the second restart, sent while the first ran, answered ${d.statuses[1]} instead of 409`);
  if (d.helperStatus !== 409) problems.push(`with the helper of another conductor running, a restart answered ${d.helperStatus} instead of 409`);
  if (d.afterContainerTag !== d.runningTag) problems.push(`core-hub came back on ${d.afterContainerTag}, it ran ${d.runningTag}`);
  if (d.afterComposeTag !== d.runningTag) problems.push(`the compose file names core-hub ${d.afterComposeTag}, not the running ${d.runningTag}`);
  if (d.afterLastGoodTag !== d.runningTag) problems.push(`the last-good copy names core-hub ${d.afterLastGoodTag}, not the running ${d.runningTag}`);
  const kept = d.firstItems.find(c => c.id === 'gluesync-core-hub');
  if (!kept || !/would have downgraded/.test(kept.message)) problems.push(`the restart reply does not say core-hub was kept: ${JSON.stringify(d.firstItems)}`);
  const logged = conductorLogs.filter(l => l.line.includes('compose-differs-from-running') && l.line.includes('gluesync-core-hub'));
  if (!logged.length) problems.push('the conductor never logged the pinned core-hub tag (reason compose-differs-from-running)');
  else if (!logged.some(l => /"level":40/.test(l.line))) problems.push('the pinned core-hub tag was not logged at warn level');
  return result(
    'compose',
    'compose.restart-keeps-running-tag',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : `compose named ${d.olderTag}, core-hub ran ${d.runningTag}: restart kept ${d.runningTag} in the container, the compose file and last-good, logged at warn; second restart refused with 409, and refused again while a labelled helper ran`,
    'fail',
    problems.length ? d : undefined,
  );
};

const composeSafetyChecks = x => {
  const { it, plan, conductorLogs } = x;
  return [
    neverBlankCheck(it),
    lastGoodCheck(),
    ...(plan.refusal ? [refusalCheck(it, plan)] : []),
    ...(plan.flapping ? [flappingCheck(it)] : []),
    ...(plan.blanked ? [blankedCheck(it, conductorLogs)] : []),
    ...(plan.restartDrift ? [restartDriftCheck(it, conductorLogs)] : []),
    ...(it.crashCompose ? [crashComposeCheck(it)] : []),
  ];
};

// ---------------------------------------------------------------- API error handling

const apiChecks = x => {
  const { it, pre, post, target, plan } = x;
  const out = [];

  const badShape = it.api
    .filter(a => a.status >= 400)
    .filter(a => !(a.json?.success === false && typeof a.json.error === 'string'))
    .map(a => `${a.label} -> ${a.status} ${a.contentType || ''} ${JSON.stringify(a.json ?? a.text).slice(0, 160)}`);
  out.push(
    result('errors', 'errors.consistent-shape', badShape.length === 0, badShape.length ? badShape.join(' | ') : 'every error response is {success:false, error}'),
  );

  const items = updateCalls(it).flatMap(a => (a.json?.data?.containers || []).map(c => ({ ...c, call: a.label })));
  const silent = items.filter(c => c.status === 'ERROR' && !c.message);
  out.push(
    result(
      'errors',
      'errors.items-explain-failure',
      silent.length === 0,
      silent.length
        ? `update reported ERROR without any message for: ${[...new Set(silent.map(c => c.id))].join(', ')}`
        : 'every ERROR item carries a message',
      'fail',
    ),
  );

  const lies = items
    .filter(c => c.status === 'OK' && SERVICES[c.id] && c.id !== 'gluesync-conductor')
    .filter(c => {
      const now = post.byService[c.id];
      // A service the profile deliberately puts back on its old tag (plan.downgraded) is expected on that tag at the end
      const expectedTag = (plan.downgraded || []).includes(c.id) ? pre.byService[c.id]?.tag : target[c.id];
      return now?.state !== 'running' || now.health === 'unhealthy' || now.tag !== expectedTag || (plan.crashImages || []).includes(c.id);
    })
    .map(c => {
      const now = post.byService[c.id];
      const where = now ? `${describeState(now)} on ${now.tag}, restarts ${now.restartCount}` : 'gone';
      return `${c.id} reported OK ("${c.message}") but is ${where}`;
    });
  out.push(result('errors', 'errors.ok-means-ok', lies.length === 0, lies.length ? [...new Set(lies)].join(' | ') : 'OK items match reality'));

  const refusals = updateCalls(it).filter(a => a.status >= 400);
  if (refusals.length) {
    out.push(
      result(
        'errors',
        'errors.refusal-status',
        false,
        refusals.map(a => `${a.label} -> HTTP ${a.status}: ${a.json?.error || ''} / ${String(a.json?.details || a.error || '').slice(0, 200)} (${a.ms}ms)`).join(' | '),
        'info',
      ),
    );
  }

  const slow = it.api
    // Reads only: updates, restarts, setups and log collections take as long as they take
    .filter(a => a.method === 'GET' && !a.label.startsWith('session:'))
    // Asked while Docker never answers: they wait out the conductor's own limits, checked by the profile
    .filter(a => !a.label.startsWith('docker-hangs:'))
    .filter(a => a.ms > 10000)
    .map(a => `${a.label} ${a.ms}ms`);
  out.push(result('errors', 'errors.read-latency', slow.length === 0, slow.length ? slow.join('; ') : 'reads under 10s', 'warn'));

  const transport = it.api.filter(a => a.status === 0).map(a => `${a.label}: ${a.error}`);
  out.push(result('errors', 'errors.transport', transport.length === 0, transport.length ? transport.join(' | ') : 'no dropped connections', 'warn'));
  return out;
};

// ---------------------------------------------------------------- resilience

// docker-down-at-start, docker-hangs-at-start: started without Docker inside Fastify's plugin timeout, said so, and was
// not restarted by Docker (resilience.conductor-no-crash counts the restarts).
const NOT_READY_AT_START = 'Docker daemon not ready at startup';
const dockerDownAtStartCheck = (it, conductorLogs) => {
  const d = it.dockerDownAtStart;
  if (!d?.restarted) return result('resilience', 'resilience.starts-without-docker', false, 'the profile did not restart the conductor');
  const problems = [];
  if (d.healthWhileDownMs === null) problems.push('the conductor did not answer /health while the Docker API was out');
  if (!d.notReadyLogged && !conductorLogs.some(l => l.line.includes(NOT_READY_AT_START))) {
    problems.push(`the restarted conductor never logged "${NOT_READY_AT_START}"`);
  }
  if (d.mode === 'hang') {
    if (!d.answers?.length) problems.push('no request was sent while Docker hung');
    (d.answers || [])
      .filter(a => !a.ok)
      .forEach(a => problems.push(`${a.request} got HTTP ${a.status} ${a.error || ''} after ${a.ms}ms while Docker hung`));
  }
  if (d.pluginTimedOut) problems.push("a plugin outlived Fastify's plugin timeout (AVV_ERR_PLUGIN_EXEC_TIMEOUT)");
  const answers = (d.answers || []).map(a => `; ${a.request} ${a.status} in ${a.ms}ms`).join('');
  return result(
    'resilience',
    'resilience.starts-without-docker',
    problems.length === 0,
    problems.length ? problems.join('; ') : `answered /health ${d.healthWhileDownMs}ms after its restart, the Docker API still out (${d.mode})${answers}`,
  );
};

// How often Docker restarted the conductor this iteration (a recreated container counts from zero).
const conductorRestarts = (cPre, cPost) => {
  if (!cPost) return 0;
  return cPre?.id === cPost.id ? cPost.restartCount - cPre.restartCount : cPost.restartCount;
};

const conductorCrashDetail = (cPost, restarts, expected) => {
  if (!cPost) return 'conductor is not running at the end of the iteration';
  if (restarts <= expected) return `conductor restarts by Docker: ${restarts} (expected ${expected})`;
  return `conductor process died and Docker restarted it ${restarts} time(s) (expected ${expected})`;
};

const resilienceChecks = x => {
  const { pre, post, plan, settled, corehubBefore, corehubAfter, it } = x;
  const out = [];
  out.push(
    result(
      'resilience',
      'resilience.converged',
      settled.ok,
      settled.ok ? `stack settled in ${Math.round(settled.ms / 1000)}s` : `did not settle in time: ${JSON.stringify(settled.last)}`,
    ),
  );

  const stuck = settled.last?.services === 503;
  out.push(result('resilience', 'resilience.update-mode-released', !stuck, stuck ? 'conductor still answers 503 "update in progress"' : 'update mode released'));

  const sockets = (corehubAfter?.modules || []).filter(m => m.tag === 'conductor');
  out.push(
    result(
      'resilience',
      'resilience.corehub-session',
      sockets.length === 1,
      sockets.length === 1 ? 'conductor holds exactly one CoreHub connection' : `conductor holds ${sockets.length} CoreHub connections`,
      sockets.length === 0 ? 'fail' : 'warn',
    ),
  );

  // The sandbox is Compose on Docker: Core Hub must be told so (Module-Environment)
  const environments = [...new Set(sockets.map(m => m.environment ?? '(none)'))];
  out.push(
    result(
      'resilience',
      'resilience.corehub-environment',
      sockets.length > 0 && environments.length === 1 && environments[0] === 'conductor-docker',
      `conductor reports Module-Environment: ${environments.join(', ') || '(no connection)'}`,
    ),
  );

  const cPre = pre.byService['gluesync-conductor'];
  const cPost = post.byService['gluesync-conductor'];
  const restarts = conductorRestarts(cPre, cPost);
  const expected = plan.expectConductorRestarts || 0;
  // The lines right before each restart of the same container: what it was doing when it died.
  // stdout and stderr of the startup banner can arrive out of order, so banner lines
  // are ignored when looking back.
  const banner = /^(SSL is enabled|SSL certificate verification|For Chrome|For Firefox|- Certificate file|- Key file)/;
  const logs = x.conductorLogs.filter(l => !banner.test(l.line) || l.line.startsWith('SSL is enabled'));
  const lastWords = logs
    .map((l, i) => ({ l, i }))
    .filter(({ l, i }) => i > 0 && l.line.startsWith('SSL is enabled') && logs[i - 1].incarnation === l.incarnation)
    .map(({ i }) => logs.slice(Math.max(0, i - 3), i).map(p => p.line.slice(0, 300)));
  out.push(
    result(
      'resilience',
      'resilience.conductor-no-crash',
      restarts <= expected && (!!cPost || plan.conductorMayDie),
      conductorCrashDetail(cPost, restarts, expected),
      'fail',
      lastWords.length ? lastWords : undefined,
    ),
  );
  // Only real restarts count: startup lines on stdout/stderr can interleave.
  if (lastWords.length && restarts > 0) {
    // A SIGKILL the profile delivers on purpose cannot be logged; anything beyond that should be.
    const silent = lastWords.filter(w => !w.some(line => /"level":(50|60)/.test(line))).slice(expected);
    out.push(
      result(
        'logging',
        'logging.exit-is-logged',
        silent.length === 0,
        silent.length
          ? `conductor exited ${silent.length} time(s) without an error line; last line before exit: ${silent[0][silent[0].length - 1]}`
          : 'every exit was preceded by an error line',
        'fail',
      ),
    );
  }

  const coreHubUpdated = pre.byService['gluesync-core-hub']?.tag !== post.byService['gluesync-core-hub']?.tag;
  const starts = (corehubAfter?.stats?.starts || 0) - (corehubBefore?.stats?.starts || 0);
  const expectedStarts = (coreHubUpdated ? 1 : 0) + (plan.extraCoreHubStarts || 0);
  out.push(
    result(
      'resilience',
      'resilience.corehub-restarts',
      starts <= expectedStarts,
      `CoreHub process started ${starts} time(s) this iteration, expected ${expectedStarts} (pipelines stop on every CoreHub restart)`,
      'warn',
    ),
  );

  it.metrics.coreHubStarts = starts;
  if (plan.dockerDownAtStart) out.push(dockerDownAtStartCheck(it, x.conductorLogs));
  return out;
};

// ---------------------------------------------------------------- logging

const SECRET_PATTERNS = () => [
  ['proxy password', new RegExp(env.proxyPass.replaceAll('-', String.raw`\-`))],
  ['license content', new RegExp(env.licenseText)],
  ['user session token', /sess-[0-9a-f]{8}-[0-9a-f]{4}/],
  ['CoreHub module token', /mod-conductor-\d{10,}/],
  ['Authorization header value', /Bearer\s+[A-Za-z0-9._-]{8,}/],
];

const fileLogDetail = (fileLog, replaced, resetOnRecreate) => {
  if (resetOnRecreate) {
    return `conductor file log ${fileLog.path} restarted at ${fileLog.firstTs} after the container was recreated: earlier history is gone`;
  }
  if (!fileLog.exists) return `no conductor file log at ${fileLog.path}`;
  return `file log ${fileLog.path}: ${fileLog.lines} lines${replaced ? ', kept across the recreate' : ''}`;
};

const loggingChecks = x => {
  const { it, conductorLogs } = x;
  const out = [];
  out.push(result('logging', 'logging.captured', conductorLogs.length > 0, `${conductorLogs.length} conductor log lines this iteration`));

  const leaks = SECRET_PATTERNS()
    .map(([what, re]) => {
      const hits = conductorLogs.filter(l => re.test(l.line));
      return hits.length ? { what, count: hits.length, sample: hits[0].line.replace(re, '<REDACTED>').slice(0, 240) } : null;
    })
    .filter(Boolean);
  const leakList = leaks.map(l => `${l.what} x${l.count}`).join(', ');
  out.push(
    result(
      'logging',
      'logging.no-secrets',
      leaks.length === 0,
      leaks.length ? `secrets in conductor logs: ${leakList}` : 'no secrets found in logs',
      'fail',
      leaks.length ? leaks : undefined,
    ),
  );

  const parsed = conductorLogs.map(l => {
    try {
      return l.line.startsWith('{') ? JSON.parse(l.line) : null;
    } catch {
      return null;
    }
  });
  const json = parsed.filter(Boolean);
  const timeKinds = new Set(json.map(j => typeof j.time));
  it.metrics.logLines = conductorLogs.length;
  it.metrics.logJsonRatio = conductorLogs.length ? +(json.length / conductorLogs.length).toFixed(2) : null;
  out.push(
    result(
      'logging',
      'logging.single-format',
      timeKinds.size <= 1 && json.length === conductorLogs.length,
      `${json.length}/${conductorLogs.length} lines are JSON; "time" field types: ${[...timeKinds].join(', ') || 'none'}`,
      'info',
    ),
  );

  const emptied = json.filter(j => j.level >= 40 && j.error && typeof j.error === 'object' && !Object.keys(j.error).length);
  out.push(
    result(
      'logging',
      'logging.error-details',
      emptied.length === 0,
      emptied.length
        ? `${emptied.length} warn/error lines carry "error":{} (Error objects under the "error" key serialize empty), e.g. ${[...new Set(emptied.map(j => j.msg))].slice(0, 4).join(' | ')}`
        : 'errors keep their message',
      'fail',
    ),
  );

  const errors = {};
  json.filter(j => j.level >= 50).forEach(j => {
    const urlSuffix = j.url ? ` ${j.url}` : '';
    const key = `${j.msg}${urlSuffix}`.slice(0, 160);
    errors[key] = (errors[key] || 0) + 1;
  });
  const top = Object.entries(errors).sort((a, b) => b[1] - a[1]);
  it.metrics.logErrors = top.reduce((n, [, c]) => n + c, 0);
  if (top.length) out.push(result('logging', 'logging.error-lines', false, top.slice(0, 6).map(([m, c]) => `${c}x ${m}`).join(' | '), 'info'));

  // Requests the conductor accepted but never answered, per incarnation.
  const open = new Map();
  conductorLogs.forEach((l, i) => {
    const j = parsed[i];
    if (!j?.reqId) return;
    const key = `${l.incarnation}:${j.reqId}`;
    if (j.msg === 'incoming request') open.set(key, { url: j.req?.url, method: j.req?.method, incarnation: l.incarnation });
    if (j.msg === 'request completed') open.delete(key);
  });
  const unanswered = [...open.values()].map(r => `${r.method} ${r.url} (incarnation ${r.incarnation})`);
  out.push(
    result(
      'logging',
      'logging.requests-complete',
      unanswered.length === 0,
      unanswered.length ? `requests with no "request completed" line: ${unanswered.join('; ')}` : 'every request has a completion line',
      'warn',
    ),
  );

  // 503 "CoreHub unavailable" / "updating" are expected states, logged at warn.
  const failedUpdates = updateCalls(it).filter(a => a.status >= 500 && a.status !== 503);
  const errorLogged = conductorLogs.some(l => /Error do containers action|failed|error/i.test(l.line) && /"level":50/.test(l.line));
  if (failedUpdates.length) {
    out.push(
      result(
        'logging',
        'logging.failures-logged',
        errorLogged,
        errorLogged ? 'failed update requests have error-level log lines' : 'update requests failed but nothing was logged at error level',
        'warn',
      ),
    );
  }

  if (x.fileLog) {
    const replaced = x.pre.byService['gluesync-conductor']?.id !== x.post.byService['gluesync-conductor']?.id;
    const resetOnRecreate = replaced && x.fileLog.firstTs && x.fileLog.firstTs >= it.startedAt;
    out.push(
      result(
        'logging',
        'logging.file-log-survives-recreate',
        !resetOnRecreate && x.fileLog.exists,
        fileLogDetail(x.fileLog, replaced, resetOnRecreate),
      ),
    );
  }
  return out;
};

// ---------------------------------------------------------------- proxy error pages

// The lines of a file that are not in another one (comments and blank lines are lines too).
const missingLines = (original, now) => {
  const have = new Set(now.split('\n'));
  return original.split('\n').filter(l => l.trim() && !have.has(l));
};

// proxy-error-pages profile: see scenarios.mjs. A capable tag brings the wiring, the old tag takes it away,
// and nothing but our own keys ever changes.
const wiringAddedCheck = (p, added) => {
  const notLogged = p.addedLogged ? '' : ', but the conductor never logged "add done"';
  const detail = added?.ok
    ? `wiring added ${Math.round(added.ms / 1000)}s after the iteration's update step${notLogged}`
    : 'the wiring (middleware and plugin in traefik.yml, labels on reverse-proxy) did not appear within 3 minutes of the update to a capable tag';
  return result('proxy', 'proxy.wiring-added', !!added?.ok && !!p.addedLogged, detail);
};

// What the update to a capable tag must have kept and left behind: the customer's own lines and the backup.
const addedFilesChecks = (base, added) => {
  const lost = missingLines(base.conf, added.conf);
  const backup = (added.backups || []).find(b => b.files.includes('docker-compose.yml') && b.files.includes('traefik.yml'));
  const certsBackedUp = (added.backups || []).some(b => b.files.includes('certs.yml'));
  return [
    result(
      'proxy',
      'proxy.customer-settings-kept',
      lost.length === 0 && added.conf.includes('- customer-headers@file') && added.conf.includes('certResolver: sandbox-resolver'),
      lost.length ? `lines of the customer traefik.yml lost: ${lost.join(' | ')}` : 'every line of the customer traefik.yml (middleware, ACME resolver, log level, comments) is still there',
    ),
    result(
      'proxy',
      'proxy.backup-made',
      !!backup && !certsBackedUp,
      backup ? `backup ${backup.stamp} holds ${backup.files.join(', ')}` : 'no <kit>/.conductor/proxy-backup/<stamp>/ with docker-compose.yml and traefik.yml',
    ),
  ];
};

const certsUntouchedCheck = (base, added, removed) => {
  const same = base.certsSha === added?.certsSha && base.certsSha === removed?.certsSha;
  return result(
    'proxy',
    'proxy.certs-untouched',
    same,
    same ? 'proxy/certs.yml has the same bytes before, with the wiring and after it was removed' : 'proxy/certs.yml changed',
  );
};

const wiringRemovedDetail = (p, removed, restored) => {
  if (restored) {
    const notLogged = p.removedLogged ? '' : ', but the conductor never logged "remove done"';
    return `wiring removed ${Math.round(removed.ms / 1000)}s after the old tag was back; traefik.yml and the proxy block are as they were${notLogged}`;
  }
  if (removed?.ok) {
    return 'the wiring went but traefik.yml or the proxy block of the compose file is not what it was before';
  }
  return 'the wiring was still there 2 minutes after reverse-proxy went back to a tag that cannot serve it';
};

const wiringRemovedCheck = (p, base, removed) => {
  const restored = !!removed?.ok && removed.conf === base.conf && removed.block.replace(/image: \S+/, '') === base.block.replace(/image: \S+/, '');
  return result('proxy', 'proxy.wiring-removed', restored && !!p.removedLogged, wiringRemovedDetail(p, removed, restored));
};

const proxyPagesChecks = it => {
  const p = it.proxyPages;
  if (!p) return [result('proxy', 'proxy.evidence', false, 'the profile recorded nothing about the proxy files')];
  const { baseline: base, added, removed } = p;

  return [
    wiringAddedCheck(p, added),
    ...(added?.ok ? addedFilesChecks(base, added) : []),
    certsUntouchedCheck(base, added, removed),
    wiringRemovedCheck(p, base, removed),
  ];
};

// The steps a feature profile recorded, as checks of its own area
const featureChecks = ({ it, plan, conductorLogs }) => [
  ...(plan.drGuard || plan.drSetup ? drChecks(it, plan, conductorLogs).map(s => result('dr', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.logUpload ? logUploadChecks(it, conductorLogs).map(s => result('logs', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.pipelines ? pipelineChecks(it).map(s => result('pipelines', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.courierInbound ? courierChecks(it).map(s => result('courier', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.controlOperation ? controlOperationChecks(it).map(s => result('control', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.imagePrune ? imagePruneChecks(it).map(s => result('images', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.kitControl ? kitControlChecks(it).map(s => result('kit-control', s.id, s.ok, s.detail, s.severity)) : []),
  ...(plan.cpuWithoutAvx2 ? cpuChecks(it, conductorLogs).map(s => result('cpu', s.id, s.ok, s.detail, s.severity)) : []),
];

export const runChecks = x => [
  ...stackChecks(x),
  ...composeSafetyChecks(x),
  ...apiChecks(x),
  ...resilienceChecks(x),
  ...loggingChecks(x),
  ...(x.plan.proxyPages ? proxyPagesChecks(x.it) : []),
  ...featureChecks(x),
];
