/** Linux `reboot(2)` magic commands accepted by `runtime_proc.reboot`. */
export const RebootCommand = Object.freeze({
  AUTOBOOT: 0x01234567,
  HALT_SYSTEM: 0xcdef0123,
  POWER_OFF: 0x4321fedc,
} as const)
export type RebootCommand = (typeof RebootCommand)[keyof typeof RebootCommand]

/** Host-visible OS power actions produced by `reboot(2)` inside a booted runtime. */
export const PowerAction = Object.freeze({
  Reboot: "reboot",
  PowerOff: "poweroff",
  Halt: "halt",
} as const)
export type PowerAction = (typeof PowerAction)[keyof typeof PowerAction]

/** Discriminator for host-visible `BootOutcome` values. */
export const BootOutcomeKind = Object.freeze({
  POWER_ACTION: "power-action",
  INIT_EXITED: "init-exited",
  STOPPED: "stopped",
} as const)
export type BootOutcomeKind = (typeof BootOutcomeKind)[keyof typeof BootOutcomeKind]

/** Map a signed or unsigned 32-bit `reboot(2)` command to its canonical `PowerAction`. */
export function powerActionForRebootCommand(cmd: number): PowerAction | undefined {
  if (!Number.isInteger(cmd)) return undefined
  const unsigned = cmd >>> 0
  if (unsigned === RebootCommand.AUTOBOOT) return PowerAction.Reboot
  if (unsigned === RebootCommand.POWER_OFF) return PowerAction.PowerOff
  if (unsigned === RebootCommand.HALT_SYSTEM) return PowerAction.Halt
  return undefined
}
