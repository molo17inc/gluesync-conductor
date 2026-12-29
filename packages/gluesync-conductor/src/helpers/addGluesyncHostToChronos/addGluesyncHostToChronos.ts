import { composeServiceFieldConfig } from '../../models/composeFile.model';
import extractKeyValue from '../composeFile/extractKeyValue/extractKeyValue';
import { withEntry } from '../composeFile/composeEntries/composeEntries';
import { AddGluesyncHostToChronos } from './AddGluesyncHostToChronos.model';

/**
 * Adds GLUESYNC_HOST to gluesync-chronos service environment
 * only if it is not already present.
 */
const addGluesyncHostToChronos: AddGluesyncHostToChronos = (
  services,
  gluesyncHost,
) => {
  const chronosServiceName = 'gluesync-chronos';

  const service = services[chronosServiceName];
  if (!service) {
    return { services, updatedIds: [] };
  }

  // normalize environment array -> object
  const normalizedEnv = extractKeyValue(
    composeServiceFieldConfig.environment.separator,
    service.environment ?? [],
  );

  // Only add if missing
  if (normalizedEnv.GLUESYNC_HOST) {
    return { services, updatedIds: [] };
  }

  const updatedService = {
    ...service,
    environment: withEntry(service.environment, 'GLUESYNC_HOST', gluesyncHost),
  };

  return {
    services: { ...services, [chronosServiceName]: updatedService },
    updatedIds: [chronosServiceName],
  };
};

export default addGluesyncHostToChronos;
