import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type Docker from 'dockerode';

import loadWithStubs from '../../testing/loadWithStubs';
import type {
  ResolveOutcome,
  StartupRetryOptions,
} from './resolveHostBasePath.model';

const here = (p: string): string => path.resolve(__dirname, p);

const saved = process.env.BASE_PATH;

beforeEach(() => {
  delete process.env.BASE_PATH;
});

afterEach(() => {
  if (saved === undefined) {
    delete process.env.BASE_PATH;
  } else {
    process.env.BASE_PATH = saved;
  }
});

type Inspect = Readonly<{
  Config?: { Labels?: Record<string, string> };
  Mounts?: ReadonlyArray<{ Source: string; Destination: string }>;
}>;

type InspectStub = (
  docker: Docker,
  options?: Readonly<{ timeoutMs?: number }>,
) => Promise<Inspect | undefined>;

type ResolveModule = {
  default: (docker: Docker) => Promise<ResolveOutcome>;
  ensureHostBasePath: (docker: Docker) => Promise<ResolveOutcome>;
  resolveHostBasePathAtStartup: (
    docker: Docker,
    options?: StartupRetryOptions,
  ) => Promise<{ settled: Promise<void> }>;
};

const load = (inspect: InspectStub) => {
  const logs: string[] = [];
  const log =
    (level: string) =>
    (...args: unknown[]) => {
      logs.push(
        `${level}: ${args.filter(a => typeof a === 'string').join(' ')}`,
      );
    };
  const helper = loadWithStubs<ResolveModule>(here('./resolveHostBasePath'), {
    [here('../../utils/logger')]: {
      getLogger: () => ({ info: log('info'), warn: log('warn') }),
    },
    [here('../orchestrator/getOrchestrator/getOrchestrator')]: {
      inspectSelf: inspect,
    },
  });

  return {
    run: () => helper.default({} as Docker),
    atStartup: (options?: StartupRetryOptions) =>
      helper.resolveHostBasePathAtStartup({} as Docker, options),
    ensure: () => helper.ensureHostBasePath({} as Docker),
    logs,
  };
};

const WORKING_DIR = 'com.docker.compose.project.working_dir';

// What dockerode rejects with while the daemon is down
const refused = () =>
  Object.assign(new Error('connect ECONNREFUSED /var/run/docker.sock'), {
    code: 'ECONNREFUSED',
  });

describe('resolveHostBasePath', () => {
  it('leaves an absolute posix BASE_PATH untouched', async () => {
    process.env.BASE_PATH = '/srv/gluesync';
    const { run, logs } = load(async () => ({
      Config: { Labels: { [WORKING_DIR]: '/other' } },
    }));

    await run();

    assert.equal(process.env.BASE_PATH, '/srv/gluesync');
    assert.deepEqual(logs, []);
  });

  const untouchedWindows = (value: string) => async () => {
    process.env.BASE_PATH = value;
    const { run } = load(async () => ({
      Config: { Labels: { [WORKING_DIR]: '/other' } },
    }));

    await run();

    assert.equal(process.env.BASE_PATH, value);
  };

  it(
    'leaves an absolute Windows BASE_PATH untouched',
    untouchedWindows(String.raw`C:\Program Files\Gluesync`),
  );

  it(
    'leaves an absolute Windows BASE_PATH with forward slashes untouched',
    untouchedWindows('C:/Program Files/Gluesync'),
  );

  const healedHelperPath = (value: string) => async () => {
    process.env.BASE_PATH = value;
    const { run, logs } = load(async () => ({
      Config: { Labels: { [WORKING_DIR]: String.raw`E:\Kits\gluesync` } },
    }));

    await run();

    assert.equal(process.env.BASE_PATH, String.raw`E:\Kits\gluesync`);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^info: \[base-path\] BASE_PATH "/);
    assert.ok(logs[0].includes(value));
    assert.ok(logs[0].includes(String.raw`E:\Kits\gluesync`));
  };

  it(
    'replaces the helper mount point C:/update_context',
    healedHelperPath('C:/update_context'),
  );

  it(
    'replaces the helper mount point with backslashes, any case and a trailing slash',
    healedHelperPath('c:\\update_context\\'),
  );

  it(
    'replaces the helper mount point with a trailing forward slash',
    healedHelperPath('C:/UPDATE_CONTEXT/'),
  );

  it('keeps the helper mount point and warns when the host path is unknown', async () => {
    process.env.BASE_PATH = 'C:/update_context';
    const { run, logs } = load(async () => ({ Config: { Labels: {} } }));

    await run();

    assert.equal(process.env.BASE_PATH, 'C:/update_context');
    assert.match(logs[0], /^warn: \[base-path\]/);
  });

  it('does not mistake a host path that merely contains update_context for the helper mount point', async () => {
    process.env.BASE_PATH = 'C:/update_context/gluesync';
    const { run, logs } = load(async () => ({
      Config: { Labels: { [WORKING_DIR]: '/other' } },
    }));

    await run();

    assert.equal(process.env.BASE_PATH, 'C:/update_context/gluesync');
    assert.deepEqual(logs, []);
  });

  it('replaces "." with the working_dir label', async () => {
    process.env.BASE_PATH = '.';
    const { run, logs } = load(async () => ({
      Config: { Labels: { [WORKING_DIR]: String.raw`C:\Kits\gluesync` } },
    }));

    await run();

    assert.equal(process.env.BASE_PATH, String.raw`C:\Kits\gluesync`);
    assert.deepEqual(logs, [
      String.raw`info: [base-path] BASE_PATH "." is not an absolute host path; using C:\Kits\gluesync from the conductor container`,
    ]);
  });

  it('replaces an empty or unset BASE_PATH', async () => {
    const inspect = async () => ({
      Config: { Labels: { [WORKING_DIR]: '/home/me/kit' } },
    });

    process.env.BASE_PATH = '';
    await load(inspect).run();
    assert.equal(process.env.BASE_PATH, '/home/me/kit');

    delete process.env.BASE_PATH;
    await load(inspect).run();
    assert.equal(process.env.BASE_PATH, '/home/me/kit');
  });

  it('falls back to the kit directory mount on Linux', async () => {
    process.env.BASE_PATH = '.';
    const { run } = load(async () => ({
      Config: { Labels: {} },
      Mounts: [
        { Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
        {
          Source: '/home/me/kit',
          Destination: '/opt/gluesync-conductor/root-folder',
        },
      ],
    }));

    await run();

    assert.equal(process.env.BASE_PATH, '/home/me/kit');
  });

  it('falls back to the kit directory mount on Windows', async () => {
    process.env.BASE_PATH = '.';
    const { run } = load(async () => ({
      Mounts: [
        {
          Source: String.raw`C:\Kits\gluesync`,
          Destination: String.raw`c:\opt\gluesync-conductor\root-folder\\`,
        },
      ],
    }));

    await run();

    assert.equal(process.env.BASE_PATH, String.raw`C:\Kits\gluesync`);
  });

  it('warns and changes nothing when nothing is found', async () => {
    process.env.BASE_PATH = '.';
    const { run, logs } = load(async () => ({
      Config: { Labels: {} },
      Mounts: [{ Source: '/a', Destination: '/b' }],
    }));

    await run();

    assert.equal(process.env.BASE_PATH, '.');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^warn: \[base-path\]/);
  });

  it('warns and changes nothing when the container is unknown', async () => {
    process.env.BASE_PATH = '.';
    const { run, logs } = load(async () => undefined);

    await run();

    assert.equal(process.env.BASE_PATH, '.');
    assert.match(logs[0], /^warn:/);
  });

  it('does not throw when the inspect fails', async () => {
    process.env.BASE_PATH = '.';
    const { run, logs } = load(async () => {
      throw refused();
    });

    assert.equal(await run(), 'docker-unavailable');

    assert.equal(process.env.BASE_PATH, '.');
    assert.match(logs[0], /^warn:/);
  });

  it('bounds the inspect so a daemon that never answers cannot hold startup', async () => {
    process.env.BASE_PATH = '.';
    const seen: Array<number | undefined> = [];
    const { atStartup } = load(async (_docker, options) => {
      seen.push(options?.timeoutMs);
      return { Config: { Labels: { [WORKING_DIR]: '/srv/kit' } } };
    });

    await (
      await atStartup()
    ).settled;

    assert.equal(seen.length, 1);
    assert.ok(seen[0] !== undefined && seen[0] > 0 && seen[0] <= 5000);
  });
});

describe('resolveHostBasePathAtStartup', () => {
  // A clock the injected sleep moves forward, so no test waits for real time
  const clock = () => {
    const state = { ms: 0 };
    return {
      now: () => state.ms,
      sleep: async (ms: number) => {
        state.ms += ms;
      },
    };
  };

  it('settles at once when Docker answers the first time', async () => {
    process.env.BASE_PATH = '.';
    const { atStartup } = load(async () => ({
      Config: { Labels: { [WORKING_DIR]: '/srv/kit' } },
    }));

    const { settled } = await atStartup(clock());
    await settled;

    assert.equal(process.env.BASE_PATH, '/srv/kit');
  });

  it('keeps trying after startup until Docker answers, then resolves BASE_PATH', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { atStartup, logs } = load(async () => {
      calls.n += 1;
      if (calls.n < 4) {
        throw refused();
      }
      return {
        Config: {
          Labels: { [WORKING_DIR]: String.raw`C:\Program Files\Gluesync` },
        },
      };
    });

    const { settled } = await atStartup(clock());

    assert.equal(process.env.BASE_PATH, '.');
    await settled;

    assert.equal(calls.n, 4);
    assert.equal(process.env.BASE_PATH, String.raw`C:\Program Files\Gluesync`);
    // One warning for the first failure, none for the retries, then the fix
    assert.equal(logs.filter(l => l.startsWith('warn')).length, 1);
    assert.match(logs[logs.length - 1], /^info: \[base-path\]/);
  });

  it('gives up after its bound with one warning and never throws', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { atStartup, logs } = load(async () => {
      calls.n += 1;
      throw refused();
    });

    const { settled } = await atStartup({
      ...clock(),
      maxWaitMs: 10_000,
      intervalMs: 2000,
    });
    await settled;

    assert.equal(process.env.BASE_PATH, '.');
    assert.ok(calls.n >= 5 && calls.n <= 7);
    assert.equal(logs.filter(l => l.startsWith('warn')).length, 2);
    assert.match(logs[logs.length - 1], /Docker did not answer/);
  });

  it('does not retry when the answer is final', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { atStartup } = load(async () => {
      calls.n += 1;
      return undefined;
    });

    const { settled } = await atStartup(clock());
    await settled;

    assert.equal(calls.n, 1);
  });
});

describe('ensureHostBasePath', () => {
  it('inspects once, then answers from memory', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { ensure } = load(async () => {
      calls.n += 1;
      return { Config: { Labels: { [WORKING_DIR]: '/srv/kit' } } };
    });

    assert.equal(await ensure(), 'settled');
    assert.equal(await ensure(), 'settled');

    assert.equal(calls.n, 1);
    assert.equal(process.env.BASE_PATH, '/srv/kit');
  });

  it('shares one inspect between callers at the same time', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { ensure } = load(async () => {
      calls.n += 1;
      return { Config: { Labels: { [WORKING_DIR]: '/srv/kit' } } };
    });

    const outcomes = await Promise.all([ensure(), ensure(), ensure()]);

    assert.deepEqual(outcomes, ['settled', 'settled', 'settled']);
    assert.equal(calls.n, 1);
  });

  it('tries again on the next call while Docker does not answer', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { ensure } = load(async () => {
      calls.n += 1;
      if (calls.n === 1) {
        throw refused();
      }
      return { Config: { Labels: { [WORKING_DIR]: '/srv/kit' } } };
    });

    assert.equal(await ensure(), 'docker-unavailable');
    assert.equal(process.env.BASE_PATH, '.');
    assert.equal(await ensure(), 'settled');
    assert.equal(process.env.BASE_PATH, '/srv/kit');
  });

  // Docker came back after the startup retry gave up: the next operation
  // still gets the host path, not "."
  it('resolves BASE_PATH after the startup retry gave up', async () => {
    process.env.BASE_PATH = '.';
    const dockerUp = { now: false };
    const state = { ms: 0 };
    const { atStartup, ensure } = load(async () => {
      if (!dockerUp.now) {
        throw refused();
      }
      return { Config: { Labels: { [WORKING_DIR]: '/srv/kit' } } };
    });

    const { settled } = await atStartup({
      maxWaitMs: 4000,
      intervalMs: 2000,
      now: () => state.ms,
      sleep: async ms => {
        state.ms += ms;
      },
    });
    await settled;
    assert.equal(process.env.BASE_PATH, '.');

    dockerUp.now = true;
    assert.equal(await ensure(), 'settled');
    assert.equal(process.env.BASE_PATH, '/srv/kit');
  });
});

describe('resolveHostBasePath on an answer that is not an outage', () => {
  it('settles with one warning when Docker refuses the inspect', async () => {
    process.env.BASE_PATH = '.';
    const calls = { n: 0 };
    const { ensure, logs } = load(async () => {
      calls.n += 1;
      throw Object.assign(new Error('(HTTP code 403) forbidden'), {
        statusCode: 403,
      });
    });

    assert.equal(await ensure(), 'settled');
    assert.equal(await ensure(), 'settled');

    assert.equal(calls.n, 1);
    assert.equal(process.env.BASE_PATH, '.');
    assert.equal(logs.filter(l => l.startsWith('warn')).length, 1);
  });

  it('counts a timed-out inspect as Docker not answering', async () => {
    process.env.BASE_PATH = '.';
    const { ensure } = load(async () => {
      throw new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
    });

    assert.equal(await ensure(), 'docker-unavailable');
  });

  it('gives a slower daemon more time once the server listens', async () => {
    process.env.BASE_PATH = '.';
    const seen: Array<number | undefined> = [];
    const { ensure } = load(async (_docker, options) => {
      seen.push(options?.timeoutMs);
      throw refused();
    });

    await ensure();

    assert.ok(seen[0] !== undefined && seen[0] > 3000);
  });
});
