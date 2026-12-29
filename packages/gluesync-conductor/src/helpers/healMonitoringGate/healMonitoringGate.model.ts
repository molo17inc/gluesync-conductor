export type MonitoringTarget = 'grafana' | 'prometheus';

type ServiceRef = Readonly<{
  service: string;
  target: MonitoringTarget;
  // Every router of the service whose rule serves the target's path
  routers: ReadonlyArray<string>;
}>;

export type PlannedService = ServiceRef &
  (
    | Readonly<{ action: 'none' | 'skip'; reason: string }>
    | Readonly<{
        action: 'add';
        missingLabels: ReadonlyArray<string>;
        missingEnv: ReadonlyArray<string>;
      }>
  );

// Per service, what its env_file(s) set, later files winning: compose gives
// `environment` precedence over these
export type EnvFileValues = Readonly<
  Record<string, Readonly<Record<string, string>>>
>;

export type MonitoringGatePlan = Readonly<{
  // Where Traefik asks Core Hub whether the session is valid
  address: string;
  services: ReadonlyArray<PlannedService>;
}>;

export type HealMonitoringGateOutcome = Readonly<{
  action: 'add' | 'none' | 'skip';
  reason: string;
  // Services whose compose entry changed and that were recreated
  recreated?: ReadonlyArray<string>;
  backupDir?: string;
}>;

export type HealMonitoringGate = (
  options: Readonly<{ reason: string }>,
) => Promise<HealMonitoringGateOutcome>;
