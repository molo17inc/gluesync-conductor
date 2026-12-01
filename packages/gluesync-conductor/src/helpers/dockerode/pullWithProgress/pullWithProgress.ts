import type Docker from 'dockerode';
import describeFailure from '../../describeFailure/describeFailure';
import { getLogger } from '../../../utils/logger';
import {
  PullBytes,
  notePull,
  reportPullBytes,
} from '../../updateProgress/updateProgress';

export type Layer = Readonly<{ current: number; total: number; done: boolean }>;

export type PullEvent = Readonly<{
  id?: string;
  status?: string;
  progressDetail?: Readonly<{ current?: number; total?: number }>;
  error?: string;
  errorDetail?: Readonly<{ message?: string }>;
}>;

// Statuses about the whole image ("Pulling from molo17/x", "Digest: ...",
// "Status: Downloaded newer image"), not about one layer
const isImageStatus = (status: string): boolean =>
  /^(Pulling from|Digest:|Status:)/.test(status);

/**
 * The layers after one event of the pull stream. Only the download is
 * counted: extraction is quick next to it and Docker reports it in other
 * units. A layer is done once downloaded: Podman says "Download complete" and
 * never "Pull complete". A layer the host already has is done with no bytes.
 */
export const applyPullEvent = (
  layers: ReadonlyMap<string, Layer>,
  event: PullEvent,
): ReadonlyMap<string, Layer> => {
  const { id, status = '' } = event;
  if (!id || isImageStatus(status)) {
    return layers;
  }
  const layer = layers.get(id) ?? { current: 0, total: 0, done: false };
  const set = (next: Layer): ReadonlyMap<string, Layer> =>
    new Map([...layers, [id, next]]);

  if (status === 'Downloading') {
    const total = event.progressDetail?.total ?? layer.total;
    const current = event.progressDetail?.current ?? layer.current;
    return set({
      ...layer,
      current: Math.min(current, total || current),
      total,
    });
  }
  if (status === 'Verifying Checksum') {
    return set({ ...layer, current: layer.total });
  }
  if (
    status === 'Download complete' ||
    status === 'Extracting' ||
    status === 'Pull complete' ||
    status === 'Already exists'
  ) {
    return set({ ...layer, current: layer.total, done: true });
  }
  // "Pulling fs layer", "Waiting": a layer to download, size not known yet
  return set(layer);
};

/**
 * Bytes and layers so far. Docker gives a layer's size only once its download
 * starts (three at a time by default), so the total is 0, meaning not known,
 * while a layer still to download has no size: a total of the started layers
 * alone showed 100% of a few KB, then fell back to 49%.
 */
export const pullBytes = (layers: ReadonlyMap<string, Layer>): PullBytes => {
  const all = [...layers.values()];
  const sizesKnown = all.every(l => l.done || l.total > 0);
  return {
    downloadedBytes: all.reduce((sum, l) => sum + l.current, 0),
    totalBytes: sizesKnown ? all.reduce((sum, l) => sum + l.total, 0) : 0,
    layersDone: all.filter(l => l.done).length,
    layersTotal: all.length,
  };
};

const eventError = (event: PullEvent): string | undefined =>
  event.error ?? event.errorDetail?.message;

export type PullWithProgressOptions = Readonly<{
  // No event for this long: the stream is given up (compose pulls next)
  stallMs?: number;
}>;

const stallMsFromEnv = (): number => {
  const seconds = Number(process.env.UPDATE_PULL_STALL_SECONDS);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : 300) * 1000;
};

// Reads Docker's pull stream (one JSON object per line) until it ends
const readPullStream = (
  stream: Readonly<
    NodeJS.ReadableStream & { destroy?: (error?: Readonly<Error>) => void }
  >,
  onEvent: (event: PullEvent) => void,
  stallMs: number,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const state = new Map<'buffer', string>([['buffer', '']]);
    const timer = new Map<'id', NodeJS.Timeout>();
    const settle = (error?: Readonly<Error>): void => {
      clearTimeout(timer.get('id'));
      if (error) {
        stream.destroy?.(error);
        reject(error);
      } else {
        resolve();
      }
    };
    const arm = (): void => {
      clearTimeout(timer.get('id'));
      timer.set(
        'id',
        setTimeout(
          () =>
            settle(
              new Error(
                `no progress from Docker for ${Math.round(stallMs / 1000)}s`,
              ),
            ),
          stallMs,
        ),
      );
    };
    const handleLine = (line: string): void => {
      if (line.trim() === '') {
        return;
      }
      const event = JSON.parse(line) as PullEvent;
      const error = eventError(event);
      if (error) {
        throw new Error(error);
      }
      onEvent(event);
    };

    arm();
    stream.on('data', (chunk: Readonly<Buffer> | string) => {
      arm();
      const lines = `${state.get('buffer')}${chunk.toString()}`.split('\n');
      state.set('buffer', lines.at(-1) ?? '');
      try {
        lines.slice(0, -1).forEach(handleLine);
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
    stream.on('end', () => {
      try {
        handleLine(state.get('buffer') ?? '');
        settle();
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
    stream.on('error', settle);
  });

/**
 * Pulls `image` through the Docker API so its download can be followed layer
 * by layer (`docker compose pull` says nothing until it is done). Best effort:
 * this never throws. A failure (a registry that needs credentials only the
 * compose CLI reads, a stalled stream, an engine without progress) is noted
 * on the update and left to the `docker compose pull` that always follows,
 * which then finds the layers already pulled here.
 */
const pullWithProgress = async (
  docker: Readonly<Docker>,
  component: string,
  image: string,
  { stallMs = stallMsFromEnv() }: PullWithProgressOptions = {},
): Promise<boolean> => {
  const layers = new Map<'layers', ReadonlyMap<string, Layer>>([
    ['layers', new Map()],
  ]);
  try {
    const stream = (await docker.pull(image)) as NodeJS.ReadableStream;
    await readPullStream(
      stream,
      event => {
        const next = applyPullEvent(layers.get('layers') ?? new Map(), event);
        layers.set('layers', next);
        if (next.size > 0) {
          reportPullBytes(component, pullBytes(next));
        }
      },
      stallMs,
    );
    return true;
  } catch (error) {
    const reason = describeFailure(error);
    getLogger().warn(
      { service: component, image, error: reason },
      '[update] pull progress unavailable, docker compose pulls the image',
    );
    notePull(component, `Download progress unavailable: ${reason}`);
    return false;
  }
};

export default pullWithProgress;
