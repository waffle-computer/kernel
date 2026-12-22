// Lifecycle values of the shared-guest records `memory/shared-guest-backings.ts` owns.

/** How an alias stands against its backing. */
export const AliasPhase = Object.freeze({
  Reserved: "reserved",
  Transferred: "transferred",
  Stopped: "stopped",
  Aborted: "aborted",
  Retained: "retained",
} as const)
export type AliasPhase = (typeof AliasPhase)[keyof typeof AliasPhase]
/** How far a reserved alias got through process admission and launch. */
export const AliasAdmission = Object.freeze({
  Unclaimed: "unclaimed",
  Admitted: "admitted",
  Launched: "launched",
  Settled: "settled",
} as const)
export type AliasAdmission = (typeof AliasAdmission)[keyof typeof AliasAdmission]

/** Lifecycle of a non-guest service mapper (such as `waffle-fs`) that maps a shared backing. */
export const MapperPhase = Object.freeze({
  Reserved: "reserved",
  Attached: "attached",
  Detached: "detached",
  Retained: "retained",
} as const)
export type MapperPhase = (typeof MapperPhase)[keyof typeof MapperPhase]
