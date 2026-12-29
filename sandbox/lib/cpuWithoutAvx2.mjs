// cpu-without-avx2: the conductor on a CPU without x86-64-v3 (no AVX2), like the HQ k8s-ci nodes that
// expose a Haswell-noTSX-class CPU model. On such a CPU the conductor's startup adoption moves Core Hub
// and Chronos to their `-debian` image, but only when that tag exists: the sandbox registry has no
// `-debian` tag at all, so both must keep their plain tag and the conductor must say why. Before the fix
// Core Hub was moved to a `-debian` tag nobody had published and every later recreate failed with
// `manifest unknown`.
//
// The profile writes a /proc/cpuinfo without avx2 into the kit and bind-mounts it over the conductor's
// own (runc allows a bind mount on /proc/cpuinfo, as lxcfs does). The mount is added to the conductor's
// service in the compose file before the update: the conductor's self-update recreates it from that file,
// and the new conductor's startup adoption runs the CPU check. `after` records what the compose file names
// and takes the mount out again once that adoption is over; the next iteration's self-update drops it from
// the running conductor.
//
// The CPU check reads /proc/cpuinfo only on x86_64: on another architecture (a sandbox on Apple silicon)
// it assumes a capable CPU and the fault cannot take effect, which the checks report as a WARN.
//
// The hooks record `it.cpu` ({ arch, coreHubImage, chronosImage }), turned into checks by cpuChecks.

import fs from 'node:fs';
import path from 'node:path';
import { env } from './env.mjs';
import { docker, waitFor } from './util.mjs';

const FAKE_CPUINFO = 'sandbox-cpuinfo';
const MOUNT_LINE = `      - ./${FAKE_CPUINFO}:/proc/cpuinfo:ro\n`;
const MOUNT_LINE_RE = new RegExp(String.raw`^ +- "?\./${FAKE_CPUINFO}:/proc/cpuinfo:ro"?\r?\n`, 'm');
// The last volume of the conductor's service in sandbox/kit/docker-compose.template.yml
const CONDUCTOR_LAST_VOLUME = '      - /var/run/sandbox-sock:/var/run/sandbox-sock\n';

// An x86-64-v2 CPU: avx but no avx2, bmi1, bmi2, fma, movbe (what the CPU check logs as missing first is avx2)
const CPUINFO = [
  'processor\t: 0',
  'vendor_id\t: GenuineIntel',
  'model name\t: Sandbox x86-64-v2 CPU (no AVX2)',
  'flags\t\t: fpu vme de pse tsc msr pae mce cx8 apic sep mtrr pge mca cmov pat pse36 clflush mmx fxsr sse sse2 ss syscall nx pdpe1gb rdtscp lm constant_tsc rep_good nopl xtopology cpuid pni pclmulqdq ssse3 cx16 pcid sse4_1 sse4_2 x2apic popcnt aes xsave avx f16c rdrand hypervisor lahf_lm abm',
  '',
  '',
].join('\n');

export const CPU_MISSING_AVX2 = 'Missing required flag: avx2';
const NOT_X86 = 'Non-x86_64 architecture';

const composeFile = () => path.join(env.kitDir, 'docker-compose.yml');
const imageOf = (compose, name) => new RegExp(String.raw`image: \S*/molo17/${name}:(\S+)`).exec(compose)?.[1] ?? null;

export const fakeCpuWithoutAvx2 = async (ctx, it) => {
  const info = await docker(['info', '--format', '{{.Architecture}}']);
  it.cpu = { arch: info.code === 0 ? info.out : null };
  fs.writeFileSync(path.join(env.kitDir, FAKE_CPUINFO), CPUINFO);
  const compose = fs.readFileSync(composeFile(), 'utf8');
  if (MOUNT_LINE_RE.test(compose)) return;
  if (!compose.includes(CONDUCTOR_LAST_VOLUME)) {
    it.notes.push('cpu-without-avx2: the conductor volumes were not found, no fake /proc/cpuinfo mounted');
    return;
  }
  fs.writeFileSync(composeFile(), compose.replace(CONDUCTOR_LAST_VOLUME, `${CONDUCTOR_LAST_VOLUME}${MOUNT_LINE}`));
  it.notes.push(`cpu-without-avx2: fake /proc/cpuinfo (no avx2) mounted on the conductor, daemon arch ${it.cpu.arch}`);
};

// What the conductor logs once its startup adoption (where the CPU check runs) is over (src/index.ts)
const ADOPTION_DONE = /All services already had a Conductor type|Applied Conductor labels to services|No services adopted/;

export const restoreCpu = async (ctx, it) => {
  // The self-updated conductor's startup work writes the compose file: read and rewrite it only after that
  const adopted = await waitFor(
    'startup adoption on the fake CPU',
    async () => {
      await ctx.collector.sync();
      const lines = ctx.collector.since('gluesync-conductor', it.startedAt).map(l => l.line);
      const oldCpuAt = lines.findIndex(l => l.includes(CPU_MISSING_AVX2));
      return oldCpuAt !== -1 && lines.slice(oldCpuAt).some(l => ADOPTION_DONE.test(l));
    },
    { timeoutMs: 60000, intervalMs: 1000 },
  );
  if (!adopted.ok) it.notes.push('cpu-without-avx2: no startup adoption on the fake CPU seen within 60 s');
  const compose = fs.readFileSync(composeFile(), 'utf8');
  it.cpu = { ...it.cpu, coreHubImage: imageOf(compose, 'gluesync-core-hub'), chronosImage: imageOf(compose, 'gluesync-chronos') };
  if (MOUNT_LINE_RE.test(compose)) fs.writeFileSync(composeFile(), compose.replace(MOUNT_LINE_RE, ''));
};

export const cpuChecks = (it, conductorLogs) => {
  const cpu = it.cpu || {};
  const lines = conductorLogs.map(l => l.line);
  const sawOldCpu = lines.some(l => l.includes(CPU_MISSING_AVX2));
  const notX86 = lines.some(l => l.includes(NOT_X86)) || (cpu.arch && !/x86_64|amd64/.test(cpu.arch));
  const kept = name => lines.some(l => l.includes(`${name}:`) && l.includes('-debian does not exist, keeping'));
  const steps = [
    {
      id: 'cpu.fault-effective',
      ok: sawOldCpu,
      detail: sawOldCpu
        ? `the conductor logged "${CPU_MISSING_AVX2}" (daemon arch ${cpu.arch})`
        : `the conductor never logged "${CPU_MISSING_AVX2}" (daemon arch ${cpu.arch}): the fake /proc/cpuinfo did not take effect`,
      // The check reads /proc/cpuinfo only on x86_64
      ...(notX86 && !sawOldCpu ? { severity: 'warn' } : {}),
    },
  ];
  if (!sawOldCpu) return steps;
  return [
    ...steps,
    ...[
      ['gluesync-core-hub', cpu.coreHubImage],
      ['gluesync-chronos', cpu.chronosImage],
    ].map(([name, tag]) => ({
      id: `cpu.${name.replace('gluesync-', '')}-kept-plain`,
      ok: !!tag && !tag.endsWith('-debian') && kept(name),
      detail: `compose names ${name}:${tag}; "-debian does not exist, keeping" ${kept(name) ? 'logged' : 'NOT logged'} for it (the sandbox registry has no -debian tag)`,
    })),
  ];
};
