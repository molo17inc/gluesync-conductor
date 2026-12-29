import type Docker from 'dockerode';
import { COMPOSE_PROJECT_LABEL } from '../../models/composeFile.model';
import { inspectSelf } from '../orchestrator/getOrchestrator/getOrchestrator';

/**
 * The compose project of the Conductor's own container, undefined when it is
 * not a compose container or Docker does not know it. Throws only what
 * `inspectSelf` throws (Docker not answering).
 */
const ownComposeProject = async (
  docker: Readonly<Docker>,
): Promise<string | undefined> => {
  const inspect = await inspectSelf(docker);
  const project = inspect?.Config?.Labels?.[COMPOSE_PROJECT_LABEL]?.trim();

  return project || undefined;
};

export default ownComposeProject;
