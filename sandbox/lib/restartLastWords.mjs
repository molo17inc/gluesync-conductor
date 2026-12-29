// What Conductor was doing each time its process started again in the same container, read from its logs: after a crash,
// a kill, or a `docker restart` of a profile.

// Every Conductor process prints it once, at the start of its banner
const PROCESS_START = 'SSL is enabled';
// What a new process writes around that line. stdout and stderr are read apart, so these can come in any order.
const STARTUP_NOISE =
  /^(SSL certificate verification|For Chrome|For Firefox|- Certificate file|- Key file|\(node:\d+\) |\(Use `node --trace-)/;
const LINES_KEPT = 3;

/**
 * The lines right before each restart of a container since `since` (an ISO time), one list per restart.
 * `lines` is the whole log followed so far, not only the part since then: the first process start of a container is its
 * creation, not a restart. A process that dies before its banner leaves no start here: Docker's restart count, which
 * resilience.conductor-no-crash reads, still has it.
 */
export const restartLastWords = (lines, since = '') => {
  const logs = lines.filter(l => !STARTUP_NOISE.test(l.line));
  const starts = logs.filter(l => l.line.startsWith(PROCESS_START));

  return starts
    .filter((start, i) => starts.slice(0, i).some(s => s.incarnation === start.incarnation) && start.ts >= since)
    .map(start =>
      logs
        .filter(l => l.incarnation === start.incarnation && l.ts < start.ts)
        .slice(-LINES_KEPT)
        .map(l => l.line.slice(0, 300)),
    );
};
