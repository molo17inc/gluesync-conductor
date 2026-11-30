import axios from 'axios';
import * as https from 'node:https';

import {
  resolveCoreHubUrl,
  shouldVerifySsl,
} from '../../security/corehubIntrospect';
import stripTrailingSlashes from '../../utils/stripTrailingSlashes';
import { getLogger } from '../../utils/logger';

export type CallerHeaders = Readonly<{
  authorization?: string;
  cookie?: string;
}>;

export type DevModeGet = (
  url: string,
  headers: Readonly<Record<string, string>>,
) => Promise<unknown>;

const DEV_MODE_PATH = '/global-config/dev-mode';

const axiosGet: DevModeGet = async (url, headers) =>
  (
    await axios.get(url, {
      headers,
      timeout: 5000,
      httpsAgent: shouldVerifySsl()
        ? undefined
        : new https.Agent({ rejectUnauthorized: false }),
    })
  ).data;

/**
 * Whether Core Hub's dev mode (Settings, Dev mode: global config DEV_MODE) is
 * on, asked as the caller, so it is the same switch the UI shows. Anything but
 * a clear `{ "enabled": true }` counts as off: debug-only features stay off
 * when Core Hub cannot say.
 */
export const createDevModeCheck =
  (
    get: DevModeGet = axiosGet,
    coreHubUrl: () => string | null = resolveCoreHubUrl,
  ) =>
  async (caller: CallerHeaders): Promise<boolean> => {
    const base = coreHubUrl();
    if (!base) {
      return false;
    }

    const headers: Readonly<Record<string, string>> = {
      ...(caller.authorization ? { Authorization: caller.authorization } : {}),
      ...(caller.cookie ? { Cookie: caller.cookie } : {}),
    };

    try {
      const body = await get(
        stripTrailingSlashes(base) + DEV_MODE_PATH,
        headers,
      );
      return (body as { enabled?: unknown } | null)?.enabled === true;
    } catch (error) {
      getLogger().warn(
        { error: error instanceof Error ? error.message : String(error) },
        '[dev-mode] could not read Core Hub dev mode: debug-only features stay off',
      );
      return false;
    }
  };

const isCoreHubDevModeOn = createDevModeCheck();

export default isCoreHubDevModeOn;
