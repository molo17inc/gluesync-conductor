import { getLogger } from '../../utils/logger';
import { readComposeFile } from '../composeFile/readComposeFile/readComposeFile';
import type { AlignWithControlCompose } from './alignWithControlCompose.model';

/**
 * For a change whose recreate failed while Gluesync Control holds the install:
 * the compose file on disk is Control's, with or without the change, and the
 * change's own file (traefik.yml, gluesync-dr.env) has to match the one that is
 * there. Kept when the compose file still carries the change, put back when it
 * does not, kept when the compose file cannot be read (Control may be writing
 * it). Never throws: the caller reports the failed recreate.
 */
const alignWithControlCompose: AlignWithControlCompose = async (
  { log, file },
  matches,
  putBack,
) => {
  const logger = getLogger();

  try {
    if (matches(await readComposeFile({ raw: true }))) {
      logger.warn(
        `${log} ${file} stays as the change left it: it matches the compose file on disk`,
      );
      return;
    }

    logger.warn(
      (await putBack())
        ? `${log} ${file} put back as it was before the change, to match the compose file on disk`
        : `${log} ${file} left alone: it is no longer the one the change wrote`,
    );
  } catch (error) {
    logger.error(
      { error },
      `${log} ${file} could not be matched to the compose file on disk, left as it is`,
    );
  }
};

export default alignWithControlCompose;
