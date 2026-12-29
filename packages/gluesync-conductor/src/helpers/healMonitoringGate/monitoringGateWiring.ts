import type {
  RawComposeFile,
  RawComposeService,
} from '../../models/composeFile.model';
import {
  appendLabels,
  labelMap,
  labelsOf,
  withServiceLabels,
} from '../healProxyErrorPages/composeLabelTransforms';
import type {
  EnvFileValues,
  MonitoringGatePlan,
  MonitoringTarget,
  PlannedService,
} from './healMonitoringGate.model';
import scalarText from '../scalarText/scalarText';

type ComposeJson = Partial<RawComposeFile>;

/** `com.molo17.conductor.monitoring-gate=false` on Grafana or Prometheus leaves that service as it is. */
export const OPT_OUT_LABEL = 'com.molo17.conductor.monitoring-gate';

/** Grafana with no login of its own: only users with a Core Hub session reach it. */
export const GRAFANA_ANONYMOUS_ENV: Readonly<Record<string, string>> = {
  GF_AUTH_ANONYMOUS_ENABLED: 'true',
  GF_AUTH_ANONYMOUS_ORG_ROLE: 'Viewer',
};

export const WIRING_IN_PLACE = 'Grafana and Prometheus need a Core Hub session';

const PATHS: Readonly<Record<MonitoringTarget, string>> = {
  grafana: '/grafana',
  prometheus: '/prometheus',
};

const ROUTER_RULE = /^traefik\.http\.routers\.([^.]+)\.rule$/;

const escapeRegExp = (text: string): string =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

// PathPrefix(`/grafana`), with backticks or quotes, alone or in a longer rule
const servesPath = (rule: string, path: string): boolean =>
  new RegExp(
    String.raw`PathPrefix\(\s*[\`"']${escapeRegExp(path)}/?[\`"']\s*\)`,
  ).test(rule);

/** Every router of `labels` whose rule serves `path`. */
export const routersFor = (
  labels: Readonly<Record<string, string>>,
  path: string,
): ReadonlyArray<string> =>
  Object.entries(labels).flatMap(([key, rule]) => {
    const router = ROUTER_RULE.exec(key)?.[1];
    return router !== undefined && servesPath(rule, path) ? [router] : [];
  });

/** The environment of a service as name -> value, list or map form. */
export const envMap = (
  environment: unknown,
): Readonly<Record<string, string>> => {
  if (Array.isArray(environment)) {
    return Object.fromEntries(
      environment
        .filter((entry): entry is string => typeof entry === 'string')
        .map(entry => {
          const at = entry.indexOf('=');
          return at < 0
            ? [entry, '']
            : [entry.slice(0, at), entry.slice(at + 1)];
        }),
    );
  }
  return environment && typeof environment === 'object'
    ? Object.fromEntries(
        Object.entries(environment).map(([key, value]) => [
          key,
          value === null || value === undefined ? '' : scalarText(value),
        ]),
      )
    : {};
};

/** The paths of a service's `env_file`, in order, whichever form it uses. */
export const envFilePaths = (envFile: unknown): ReadonlyArray<string> =>
  (Array.isArray(envFile) ? envFile : [envFile]).flatMap((entry: unknown) => {
    const path =
      entry && typeof entry === 'object' && 'path' in entry
        ? entry.path
        : entry;
    return typeof path === 'string' && path.trim() ? [path.trim()] : [];
  });

/**
 * What the service's container gets: its env_file(s), then `environment`,
 * which wins as it does in compose.
 */
const effectiveEnv = (
  composeJson: ComposeJson,
  envFiles: EnvFileValues,
  service: string,
): Readonly<Record<string, string>> => ({
  ...envFiles[service],
  ...envMap(composeJson.services?.[service]?.environment),
});

/** Where Traefik asks Core Hub whether a session is valid: https unless Core Hub runs without TLS. */
export const coreHubAuthAddress = (
  composeJson: ComposeJson,
  coreHub: string,
  envFiles: EnvFileValues = {},
): string => {
  const ssl = effectiveEnv(composeJson, envFiles, coreHub).SSL_ENABLED;
  const scheme = ssl?.toLowerCase() === 'false' ? 'http' : 'https';
  return `${scheme}://${coreHub}:1717/authentication/me`;
};

export const middlewareName = (router: string): string => `${router}-auth`;

/** The labels that put `router` behind the Core Hub session check, as the kits ship them. */
export const gateLabels = (
  router: string,
  address: string,
): Readonly<Record<string, string>> => {
  const mw = `traefik.http.middlewares.${middlewareName(router)}.forwardauth`;
  return {
    [`${mw}.address`]: address,
    [`${mw}.tls.insecureskipverify`]: 'true',
    [`${mw}.authrequestheaders`]: 'Cookie,Authorization',
    [`traefik.http.routers.${router}.middlewares`]: middlewareName(router),
  };
};

/** The gate labels of all `routers`. */
const gateLabelsOf = (
  routers: ReadonlyArray<string>,
  address: string,
): Readonly<Record<string, string>> =>
  routers.reduce<Readonly<Record<string, string>>>(
    (all, router) => ({ ...all, ...gateLabels(router, address) }),
    {},
  );

const describePort = (port: unknown): string => {
  if (port && typeof port === 'object' && 'target' in port) {
    const { published, target } = port as Readonly<{
      published?: unknown;
      target: unknown;
    }>;
    return published === undefined
      ? scalarText(target)
      : `${scalarText(published)}:${scalarText(target)}`;
  }
  return scalarText(port);
};

/** Why the service can be reached without going through Traefik, if it can. */
const exposure = (
  definition: Readonly<Record<string, unknown>> | undefined,
): string | undefined => {
  if (definition?.network_mode === 'host') {
    return 'it uses network_mode: host';
  }
  const ports = Array.isArray(definition?.ports) ? definition.ports : [];
  return ports.length > 0
    ? `it publishes port(s) ${ports.map(describePort).join(', ')} on the host`
    : undefined;
};

type Found = Readonly<{
  service: string;
  target: MonitoringTarget;
  routers: ReadonlyArray<string>;
  labels: Readonly<Record<string, string>>;
}>;

const findServices = (composeJson: ComposeJson): ReadonlyArray<Found> =>
  Object.entries(composeJson.services ?? {}).flatMap(([service, def]) => {
    const labels = labelMap(labelsOf(def));
    return (Object.keys(PATHS) as MonitoringTarget[]).flatMap(target => {
      const routers = routersFor(labels, PATHS[target]);
      return routers.length > 0 ? [{ service, target, routers, labels }] : [];
    });
  });

// Why the service is left as it is, if it is
const skipReason = (
  found: Found,
  composeJson: ComposeJson,
): string | undefined => {
  const { service, target, routers, labels } = found;

  if (labels[OPT_OUT_LABEL]?.toLowerCase() === 'false') {
    return `${OPT_OUT_LABEL}=false`;
  }
  // A middleware of the customer's own (their own auth, say) on any of its
  // routers: the whole service is left alone, and Grafana never gets
  // anonymous access without the gate in front of every route to it
  const foreign = routers.flatMap(router => {
    const existing = labels[`traefik.http.routers.${router}.middlewares`];
    return existing !== undefined && existing !== middlewareName(router)
      ? [`router ${router} already has middlewares "${existing}"`]
      : [];
  });
  if (foreign.length > 0) {
    return foreign.join('; ');
  }
  // Reachable around Traefik: anonymous Grafana would make the dashboards
  // public, and a gate on the Prometheus route would protect nothing
  const exposed = exposure(
    composeJson.services?.[service] as
      | Readonly<Record<string, unknown>>
      | undefined,
  );
  if (exposed !== undefined) {
    return target === 'grafana'
      ? `${exposed}, so anonymous access would make the dashboards public around the gate`
      : `${exposed}, so a gate on its route would not protect it`;
  }
  return undefined;
};

const planService = (
  found: Found,
  composeJson: ComposeJson,
  envFiles: EnvFileValues,
  address: string,
): PlannedService => {
  const { service, target, routers, labels } = found;
  const reason = skipReason(found, composeJson);

  if (reason !== undefined) {
    return { service, target, routers, action: 'skip', reason };
  }

  const wanted = gateLabelsOf(routers, address);
  // Labels already there keep their value (an address set by hand stays)
  const missingLabels = Object.keys(wanted).filter(
    key => labels[key] === undefined,
  );
  // A setting in an env_file counts as set: `environment` would override it
  const env = effectiveEnv(composeJson, envFiles, service);
  const missingEnv =
    target === 'grafana'
      ? Object.keys(GRAFANA_ANONYMOUS_ENV).filter(key => env[key] === undefined)
      : [];

  return missingLabels.length === 0 && missingEnv.length === 0
    ? { service, target, routers, action: 'none', reason: WIRING_IN_PLACE }
    : { service, target, routers, action: 'add', missingLabels, missingEnv };
};

/**
 * What each Grafana and Prometheus route of the compose file lacks, given what
 * the services' env_file(s) set. Pure.
 */
export const planMonitoringGate = (
  composeJson: ComposeJson,
  coreHub: string,
  envFiles: EnvFileValues = {},
): MonitoringGatePlan => {
  const address = coreHubAuthAddress(composeJson, coreHub, envFiles);
  return {
    address,
    services: findServices(composeJson).map(found =>
      planService(found, composeJson, envFiles, address),
    ),
  };
};

const GRAFANA_DATA_DIR = String.raw`(?:/var/lib/grafana|[a-z]:[\\/]grafana[\\/]data)[\\/]?`;
const GRAFANA_DATA_TARGET = new RegExp(`^${GRAFANA_DATA_DIR}$`, 'i');
const GRAFANA_DATA_SHORT = new RegExp(
  `(?:^|:)${GRAFANA_DATA_DIR}(?::[a-z,]+)?$`,
  'i',
);

/**
 * Whether Grafana's data dir (/var/lib/grafana, C:\grafana\data on Windows)
 * is on a volume, so that a recreate keeps what was made in its UI.
 */
export const keepsGrafanaData = (
  service: RawComposeService | undefined,
): boolean =>
  (Array.isArray(service?.volumes) ? service.volumes : []).some(
    (volume: unknown) =>
      typeof volume === 'string'
        ? GRAFANA_DATA_SHORT.test(volume)
        : typeof (volume as { target?: unknown } | null)?.target === 'string' &&
          GRAFANA_DATA_TARGET.test((volume as { target: string }).target),
  );

const addEnv = (
  environment: unknown,
  additions: Readonly<Record<string, string>>,
): unknown => {
  if (
    environment &&
    typeof environment === 'object' &&
    !Array.isArray(environment)
  ) {
    return { ...environment, ...additions };
  }
  const list = Array.isArray(environment) ? environment : [];
  return [
    ...list,
    ...Object.entries(additions).map(([key, value]) => `${key}=${value}`),
  ];
};

const withService = (
  composeJson: ComposeJson,
  name: string,
  change: (service: RawComposeService) => RawComposeService,
): ComposeJson => {
  const service = composeJson.services?.[name];
  return service
    ? {
        ...composeJson,
        services: { ...composeJson.services, [name]: change(service) },
      }
    : composeJson;
};

/**
 * The compose file with the missing gate labels and, on Grafana, the missing
 * anonymous settings added in the form the file uses. Nothing else changes, and
 * a value already there is kept. Pure.
 */
export const applyMonitoringGate = (
  composeJson: ComposeJson,
  plan: MonitoringGatePlan,
): ComposeJson =>
  plan.services.reduce((json, planned) => {
    if (planned.action !== 'add') {
      return json;
    }
    const wanted = gateLabelsOf(planned.routers, plan.address);
    const labelled = withServiceLabels(
      json,
      planned.service,
      appendLabels(
        labelsOf(json.services?.[planned.service]),
        Object.fromEntries(
          planned.missingLabels.map(key => [key, wanted[key]]),
        ),
      ),
    );
    return planned.missingEnv.length === 0
      ? labelled
      : withService(labelled, planned.service, service => ({
          ...service,
          environment: addEnv(
            service.environment,
            Object.fromEntries(
              planned.missingEnv.map(key => [key, GRAFANA_ANONYMOUS_ENV[key]]),
            ),
          ) as RawComposeService['environment'],
        }));
  }, composeJson);
