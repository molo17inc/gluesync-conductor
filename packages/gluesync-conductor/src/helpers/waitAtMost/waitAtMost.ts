/**
 * What `work` resolves to, or `undefined` once `ms` have passed. The work goes
 * on: a later call can still use what it found.
 */
const waitAtMost = <T>(
  work: Readonly<Promise<T>>,
  ms: number,
): Promise<T | undefined> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ms);

    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

export default waitAtMost;
