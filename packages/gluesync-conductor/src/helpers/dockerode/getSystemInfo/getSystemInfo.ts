import { dockerInfo } from '../dockerAnswer/dockerAnswer';
import { GetSystemInfo } from './getSystemInfo.model';

const getSystemInfo: GetSystemInfo = async (docker, log, abortSignal) => {
  const info = (await dockerInfo(docker, abortSignal)) || {};

  log.debug(`System info - CPUs: ${info.NCPU}, Memory: ${info.MemTotal} bytes`);

  return {
    ncpu: info.NCPU ?? undefined,
    memTotal: info.MemTotal ?? undefined,
  };
};

export default getSystemInfo;
