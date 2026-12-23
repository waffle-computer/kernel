/** What a runtime is told about its life. It is read once and checked before anything starts, so a wrong option leaves nothing to end. */
import { resolveAmbientTimeZone } from "../../../../core/tz/ambient.ts"
import { validateExplicitTimeZone } from "../../../../core/tz/lookup.ts"
import type { RuntimeOptions } from "../../../../runtime.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"

type FileOptions = NonNullable<RuntimeOptions["filesystem"]>
type Ownership = NonNullable<RuntimeOptions["workspaceOwnership"]>

/** What to do when somebody else has the volume. */
export const Busy = Object.freeze({ Error: "error", Wait: "wait" } as const)
export type Busy = (typeof Busy)[keyof typeof Busy]
/** When a hidden page lets go of its volume. */
export const Park = Object.freeze({ Auto: "auto", Hidden: "hidden", Never: "never" } as const)
export type Park = (typeof Park)[keyof typeof Park]

export interface LifePlan {
  /** The volume that keeps the files. Without one they are only in memory. */
  readonly volume: string | undefined
  readonly onBusy: Busy
  /** How long a start waits for a volume that somebody has, when it does not wait for good. */
  readonly reloadGraceMs: number
  /** How long it waits for the last owner's file, once it has the volume. */
  readonly handoffTimeoutMs: number
  readonly park: Park
  /** Ends a start that nobody waits for any more. */
  readonly signal: AbortSignal | undefined
  /** How long the disk may do nothing at the end. */
  readonly shutdownTimeoutMs: number
  /** What `/etc/machine-id` says. A volume keeps the one that it has. */
  readonly machineId: string | undefined
  readonly timezone: string
}

const Storage = Object.freeze({ Saved: "opfs", Memory: "memory" } as const)
const NAME = "waffle"
const HANDOFF_MS = 20_000
const SHUTDOWN_MS = 10_000
/** Browsers end a longer timer at once. */
const LONGEST_MS = 2 ** 31 - 1
const MACHINE_ID = /^[0-9a-f]{32}$/

export function readLife(options: RuntimeOptions): LifePlan {
  const files = options.filesystem ?? {}
  const ownership = options.workspaceOwnership ?? files.workspaceOwnership ?? {}
  const volume = volumeOf(files)
  return {
    volume,
    ...busyOf(files, ownership),
    park: ownership.park ?? Park.Auto,
    signal: ownership.signal,
    shutdownTimeoutMs: msOf("shutdownTimeoutMs", files.shutdownTimeoutMs, SHUTDOWN_MS),
    machineId: machineIdOf(files.machineId, volume),
    timezone: timezoneOf(options.timezone ?? files.timezone),
  }
}
function volumeOf({ storage = Storage.Memory, name = NAME }: FileOptions): string | undefined {
  if (storage === Storage.Saved) return name
  if (storage === Storage.Memory) return undefined
  throw new VfsError(
    VfsErrorCode.InvalidVfsSettings,
    String(storage),
    `Unsupported storage mode "${String(storage)}"; expected "opfs" or "memory"`,
  )
}
function busyOf(
  files: FileOptions,
  ownership: Ownership,
): Pick<LifePlan, "handoffTimeoutMs" | "onBusy" | "reloadGraceMs"> {
  return {
    onBusy: ownership.onBusy ?? files.onBusy ?? Busy.Error,
    reloadGraceMs: msOf("reloadGraceMs", ownership.reloadGraceMs, 0),
    handoffTimeoutMs: msOf("handoffTimeoutMs", ownership.handoffTimeoutMs, HANDOFF_MS),
  }
}
/** Only a missing option means the usual time. Anything else that is no time fails, so that it can't mean another one. */
function msOf(name: string, given: unknown, usual: number): number {
  if (given === undefined) return usual
  if (typeof given === "number" && given >= 0 && given <= LONGEST_MS) return given
  throw new VfsErrnoError(
    Errno.EINVAL,
    `${name} must be a number of milliseconds from 0 to ${LONGEST_MS}`,
  )
}
function machineIdOf(given: string | undefined, volume: string | undefined): string | undefined {
  if (given === undefined)
    return volume === undefined ? crypto.randomUUID().replaceAll("-", "") : undefined
  if (MACHINE_ID.test(given)) return given
  throw new TypeError("machineId must be 32 lowercase hexadecimal characters")
}
const timezoneOf = (given: string | undefined): string =>
  given === undefined ? resolveAmbientTimeZone() : validateExplicitTimeZone(given)
