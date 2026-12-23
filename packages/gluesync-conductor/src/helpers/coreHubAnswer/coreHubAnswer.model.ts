/**
 * What a Core Hub says about itself while an update watches it.
 *
 * - `serving`: it answers on its main port. It opens that port only once its
 *   database is open, every migration included, so from here on an older
 *   version could not open the database any more.
 * - `standby`: the standby site of a disaster-recovery pair. It serves no main
 *   port and opens no database, only its control port answers.
 * - `silent`: neither. Still starting (a migration can take minutes), or about
 *   to crash.
 */
export type CoreHubAnswer = 'serving' | 'standby' | 'silent';

export type CoreHubProbe = (
  addresses: ReadonlyArray<string>,
) => Promise<CoreHubAnswer>;

export type CreateCoreHubProbe = (
  serviceId: string,
) => Promise<CoreHubProbe | undefined>;

// The part of a container inspect that says where it is reached
// The last answer heard while a check goes on
export type AnswerMemory = Readonly<{
  // Asks, unless Core Hub already said `serving`
  ask: (probe: () => Promise<CoreHubAnswer>) => Promise<void>;
  answer: () => CoreHubAnswer | undefined;
}>;

export type ReachableContainer = Readonly<{
  HostConfig?: Readonly<{ NetworkMode?: string }>;
  NetworkSettings?: Readonly<{
    Networks?: Readonly<Record<string, Readonly<{ IPAddress?: string }>>>;
  }>;
}>;
