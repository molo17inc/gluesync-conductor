/** Reads the disaster-recovery role of this host's Core Hub (ACTIVE, STANDBY, ...). */
export type DrRoleReader = () => Promise<string>;

export type StandbyUpdateDecision = Readonly<{
  allowed: boolean;
  // Why a pair step was refused, added to the details of the 409
  reason?: string;
}>;
