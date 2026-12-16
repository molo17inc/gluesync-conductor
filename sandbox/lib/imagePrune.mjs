// image-prune-scope: the update's image prune removes older versions of the kit's own images and
// nothing else on the host (16 Dec 2026: `docker image prune -a` deleted 141 unrelated images on a
// developer's machine). Before the update, two images no container uses are added to the sandbox
// daemon: one of an unrelated repository, one of a molo17 repository the kit does not use, with an
// old version tag. After the update both must still be there, and the grafana image the kit ran
// before the update (its own repository, older than the new one) must be gone.

import { docker } from './util.mjs';
import { env } from './env.mjs';
import { containers } from './stack.mjs';

const BYSTANDERS = ['sandbox-bystander/app:1.0', `${env.registry}/molo17/gluesync-oracle-ee:2.3.0.1`];
// A container the profile commits into new images: never started, the keeper of a base the
// sandbox needs anyway
const SOURCE = `${env.keepPrefix}alpine-3.20`;

const imageExists = async reference => (await docker(['image', 'inspect', reference])).code === 0;

export const seedBystanders = async (ctx, it) => {
  const grafana = (await containers()).find(c => c.service === 'grafana' && c.state === 'running');
  const made = await Promise.all(
    BYSTANDERS.map(async reference => {
      await docker(['rmi', reference]);
      // A commit makes an image with its own id, unlike a tag of the keeper's (which is in use)
      return (await docker(['commit', '--change', `LABEL sandbox.bystander=${reference}`, SOURCE, reference])).code === 0;
    }),
  );
  it.imagePrune = { grafanaBefore: grafana?.image ?? null, seeded: made.every(Boolean) };
  it.notes.push(`seeded ${BYSTANDERS.join(', ')}; grafana ran ${it.imagePrune.grafanaBefore}`);
};

export const recordPrune = async (ctx, it) => {
  const p = it.imagePrune;
  if (!p) return;
  const grafana = (await containers()).find(c => c.service === 'grafana' && c.state === 'running');
  p.grafanaAfter = grafana?.image ?? null;
  p.grafanaBeforeKept = p.grafanaBefore ? await imageExists(p.grafanaBefore) : null;
  p.bystandersKept = Object.fromEntries(await Promise.all(BYSTANDERS.map(async r => [r, await imageExists(r)])));
  p.pruneResults = it.api
    .filter(a => a.label.startsWith('update round'))
    .map(a => a.json?.data?.pruneResult ?? a.json?.data?.pruneError)
    .filter(Boolean);
  // Leave nothing behind for the next profile
  await Promise.all(BYSTANDERS.map(r => docker(['rmi', r])));
};

const keptDetail = (p, gone) => {
  if (!p.seeded) return 'could not seed the bystander images';
  if (gone.length) return `the update pruned images that are not the kit's: ${gone.join(', ')}`;
  return `kept ${Object.keys(p.bystandersKept).join(', ')}`;
};

const removedDetail = (p, moved) => {
  if (!moved) return `grafana did not move to a new image (${p.grafanaBefore} -> ${p.grafanaAfter})`;
  if (p.grafanaBeforeKept) return `the older grafana image ${p.grafanaBefore} is still on the host after the update`;
  return `removed ${p.grafanaBefore}; the update said: ${p.pruneResults.join(' | ') || 'nothing'}`;
};

export const imagePruneChecks = it => {
  const p = it.imagePrune;
  if (!p) return [{ id: 'images.prune-scope', ok: false, detail: 'the profile recorded nothing' }];
  const gone = Object.entries(p.bystandersKept ?? {})
    .filter(([, kept]) => !kept)
    .map(([reference]) => reference);
  const moved = p.grafanaBefore && p.grafanaAfter && p.grafanaBefore !== p.grafanaAfter;
  return [
    {
      id: 'images.prune-keeps-host-images',
      ok: p.seeded && gone.length === 0,
      detail: keptDetail(p, gone),
    },
    {
      id: 'images.prune-removes-older-stack-images',
      ok: !!moved && p.grafanaBeforeKept === false,
      detail: removedDetail(p, moved),
    },
  ];
};
