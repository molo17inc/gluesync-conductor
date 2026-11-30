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
  MonitoringGatePlan,
  MonitoringTarget,
  PlannedService,
} from './healMonitoringGate.model';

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

/** The router of `labels` whose rule serves `path`, if any. */
export const routerFor = (
  labels: Readonly<Record<string, string>>,
  path: string,
): string | undefined =>
  Object.entries(labels)
    .map(([key, value]) => [key.match(ROUTER_RULE)?.[1], value] as const)
    .find(
      ([router, rule]) => router !== undefined && servesPath(rule, path),
    )?.[0];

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
          String(value ?? ''),
        ]),
      )
    : {};
};

/** Where Traefik asks Core Hub whether a session is valid: https unless Core Hub runs without TLS. */
export const coreHubAuthAddress = (
  composeJson: ComposeJson,
  coreHub: string,
): string => {
  const ssl = envMap(composeJson.services?.[coreHub]?.environment).SSL_ENABLED;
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

type Found = Readonly<{
  service: string;
  target: MonitoringTarget;
  router: string;
  labels: Readonly<Record<string, string>>;
}>;

const findServices = (composeJson: ComposeJson): ReadonlyArray<Found> =>
  Object.entries(composeJson.services ?? {}).flatMap(([service, def]) => {
    const labels = labelMap(labelsOf(def));
    return (Object.keys(PATHS) as MonitoringTarget[]).flatMap(target => {
      const router = routerFor(labels, PATHS[target]);
      return router ? [{ service, target, router, labels }] : [];
    });
  });

const planService = (
  found: Found,
  composeJson: ComposeJson,
  address: string,
): PlannedService => {
  const { service, target, router, labels } = found;
  const middlewaresKey = `traefik.http.routers.${router}.middlewares`;
  const existing = labels[middlewaresKey];

  if (labels[OPT_OUT_LABEL]?.toLowerCase() === 'false') {
    return {
      service,
      target,
      router,
      action: 'skip',
      reason: `${OPT_OUT_LABEL}=false`,
    };
  }
  // A middleware of the customer's own (their own auth, say): left alone, and
  // Grafana never gets anonymous access without the gate in front of it
  if (existing !== undefined && existing !== middlewareName(router)) {
    return {
      service,
      target,
      router,
      action: 'skip',
      reason: `router ${router} already has middlewares "${existing}"`,
    };
  }

  const wanted = gateLabels(router, address);
  // Labels already there keep their value (an address set by hand stays)
  const missingLabels = Object.keys(wanted).filter(
    key => labels[key] === undefined,
  );
  const env = envMap(composeJson.services?.[service]?.environment);
  const missingEnv =
    target === 'grafana'
      ? Object.keys(GRAFANA_ANONYMOUS_ENV).filter(key => env[key] === undefined)
      : [];

  return missingLabels.length === 0 && missingEnv.length === 0
    ? { service, target, router, action: 'none', reason: WIRING_IN_PLACE }
    : { service, target, router, action: 'add', missingLabels, missingEnv };
};

/** What each Grafana and Prometheus route of the compose file lacks. Pure. */
export const planMonitoringGate = (
  composeJson: ComposeJson,
  coreHub: string,
): MonitoringGatePlan => {
  const address = coreHubAuthAddress(composeJson, coreHub);
  return {
    address,
    services: findServices(composeJson).map(found =>
      planService(found, composeJson, address),
    ),
  };
};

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
    const wanted = gateLabels(planned.router, plan.address);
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
