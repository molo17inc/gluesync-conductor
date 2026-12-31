// kit-control-migration: an old kit gets Gluesync Control from the Conductor's own update. Before the
// update the runner makes the kit folder what an old install has: run.sh, stop.sh, update.sh,
// collect-logs.sh and gluesync-cli, no gluesync binary, no marker, no `gluesync` on the host's PATH.
// The Conductor that the update starts must then deliver the binaries, the link and the run.sh shim,
// move the old scripts to .legacy byte for byte, and set the host up through its privileged helper.
// A later restart must change nothing.
//
// The "host" is the sandbox's DinD container: the helper enters its namespaces, so the link lands in
// its /usr/local/bin. It has no systemd: the timers are not enabled there, and the log must say so
// (their part is covered by the unit tests of buildHostSetupScript).
//
// The hooks record `it.kitControl`, turned into checks by kitControlChecks.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.mjs';
import { waitConductorStartup } from './stack.mjs';
import { docker, dockerBin, run, waitFor } from './util.mjs';

const HOST_LINK = '/usr/local/bin/gluesync';
const LEGACY = '.legacy';
const MIGRATED = '.gluesync-control-migrated';
const HOST_SETUP = '.gluesync-control-host-setup';
const BINARIES = ['gluesync-linux-amd64', 'gluesync-linux-arm64'];
// What every old kit had, run.sh included. The content only has to be told apart from the shim's.
const OLD_SCRIPTS = ['run.sh', 'stop.sh', 'update.sh', 'collect-logs.sh', 'gluesync-cli'];
const DELIVERED = [...BINARIES, 'gluesync', 'run.sh', MIGRATED, HOST_SETUP];
const SHIM = path.join(env.conductorPkgDir, 'kit-control', 'run.sh');

const kit = (...parts) => path.join(env.kitDir, ...parts);
const oldScript = name => `#!/bin/sh\n# ${name} of an old kit, with a line of the customer\necho "old ${name}"\n`;
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const inHost = args => run(dockerBin(), ['exec', env.dindName, ...args], { timeoutMs: 30000 });
const exists = file => fs.existsSync(kit(file));

// Content and time of every file of Gluesync Control: the same before and after a restart that changes nothing
const fingerprint = () =>
  JSON.stringify(
    [...DELIVERED, LEGACY].filter(exists).map(file => {
      const stat = fs.lstatSync(kit(file));
      return [file, stat.mtimeMs, stat.isFile() ? sha(kit(file)) : null];
    }),
  );

export const makeOldKit = async (ctx, it) => {
  await inHost(['rm', '-f', HOST_LINK]);
  // The Conductor (root) wrote them, so the daemon's side (root too) removes them
  await inHost(['rm', '-rf', ...[...DELIVERED, ...OLD_SCRIPTS, LEGACY].map(file => kit(file))]);
  OLD_SCRIPTS.forEach(name => fs.writeFileSync(kit(name), oldScript(name), { mode: 0o755 }));
  const hostHasIt = (await inHost(['sh', '-c', `[ -e ${HOST_LINK} ] || [ -L ${HOST_LINK} ]`])).code === 0;
  it.kitControl = { oldKit: OLD_SCRIPTS.every(exists) && !DELIVERED.some(file => file !== 'run.sh' && exists(file)) && !hostHasIt };
  it.notes.push(`kit made an old one: ${OLD_SCRIPTS.join(', ')}, no Gluesync Control`);
};

const versionOn = async command => {
  const answer = await inHost([command, '--version']);
  return answer.code === 0 ? answer.out : `exit ${answer.code} ${answer.err}`.slice(0, 200);
};

const readLegacy = () => {
  const folders = exists(LEGACY) ? fs.readdirSync(kit(LEGACY)) : [];
  const same = name => folders.some(folder => exists(path.join(LEGACY, folder, name)) && fs.readFileSync(kit(LEGACY, folder, name), 'utf8') === oldScript(name));
  return { folders: folders.length, missing: OLD_SCRIPTS.filter(name => !same(name)) };
};

export const recordMigration = async (ctx, it) => {
  const k = it.kitControl;
  if (!k) return;
  const done = await waitFor('kit-control host setup', async () => exists(HOST_SETUP), { timeoutMs: 90000, intervalMs: 1000 });
  k.hostSetup = done.ok ? fs.readFileSync(kit(HOST_SETUP), 'utf8').trim() : null;
  k.missing = DELIVERED.filter(file => !exists(file));
  k.shim = exists('run.sh') && sha(kit('run.sh')) === sha(SHIM);
  k.leftScripts = OLD_SCRIPTS.filter(name => name !== 'run.sh' && exists(name));
  k.legacy = readLegacy();
  k.link = (await inHost(['readlink', HOST_LINK])).out;
  k.version = await versionOn(HOST_LINK);

  await waitConductorStartup();
  const before = fingerprint();
  const conductor = (await docker(['ps', '-q', '--filter', 'label=com.docker.compose.service=gluesync-conductor'])).out;
  k.restarted = conductor !== '' && (await docker(['restart', '-t', '20', conductor], { timeoutMs: 60000 })).code === 0;
  await waitConductorStartup();
  k.stable = before === fingerprint();
};

const list = names => (names.length ? names.join(', ') : 'none');

export const kitControlChecks = it => {
  const k = it.kitControl;
  if (!k?.legacy) return [{ id: 'kit-control.recorded', ok: false, detail: 'the profile recorded nothing' }];
  return [
    { id: 'kit-control.old-kit', ok: k.oldKit, detail: 'the kit had the old scripts and no Gluesync Control before the update' },
    { id: 'kit-control.delivered', ok: k.missing.length === 0 && k.shim, detail: `missing: ${list(k.missing)}; run.sh is the shim: ${k.shim}` },
    {
      id: 'kit-control.old-scripts-kept',
      ok: k.leftScripts.length === 0 && k.legacy.folders === 1 && k.legacy.missing.length === 0,
      detail: `still in the kit folder: ${list(k.leftScripts)}; ${k.legacy.folders} folder(s) in ${LEGACY}, not there byte for byte: ${list(k.legacy.missing)}`,
    },
    {
      id: 'kit-control.host-command',
      ok: k.link === kit('gluesync') && /^Gluesync Control \d/.test(k.version),
      detail: `${HOST_LINK} -> ${k.link || 'nothing'}, and it answers: ${k.version}`,
    },
    {
      id: 'kit-control.host-setup-logged',
      ok: !!k.hostSetup && k.hostSetup.includes(`linked ${HOST_LINK}`) && k.hostSetup.includes('no systemd'),
      detail: `${HOST_SETUP}: ${(k.hostSetup ?? 'missing').replaceAll('\n', ' | ')}`,
    },
    { id: 'kit-control.restarted', ok: k.restarted, detail: `the conductor was restarted after the update: ${k.restarted}` },
    { id: 'kit-control.second-start-changes-nothing', ok: k.stable, detail: `after a restart the delivered files are ${k.stable ? 'the same' : 'different'}` },
  ];
};
