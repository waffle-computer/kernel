/** What a runtime is told about its life. It is read once and checked before anything starts, so a wrong option leaves nothing to end. */
import { resolveAmbientTimeZone } from "../../../../core/tz/ambient.ts"
import { validateExplicitTimeZone } from "../../../../core/tz/lookup.ts"
import type { PreparedReceipt } from "../../../../core/wasi/prepared-receipt.ts"
import type { RuntimeOptions } from "../../../../runtime.ts"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.ts"
import { VfsError, VfsErrorCode } from "../../../../vfs/runtime-error.ts"
import { Busy, type Patience } from "../../disk-messages.ts"
import { type Sources, sourcesOf } from "../../sources.ts"
import type { ProgramsOptions } from "../../types/programs.ts"
import { receiptsOf } from "../catalog/receipts.ts"
import { type MountPlan, readMounts } from "../mounts/options.ts"
import { refuse } from "../not-built.ts"

type FileOptions = NonNullable<RuntimeOptions["filesystem"]>
type Ownership = NonNullable<RuntimeOptions["workspaceOwnership"]>

/** When a hidden page lets go of its volume. */
export const Park = Object.freeze({ Auto: "auto", Hidden: "hidden", Never: "never" } as const)
export type Park = (typeof Park)[keyof typeof Park]

export interface LifePlan extends Patience {
  /** The volume that keeps the files. Without one they are only in memory. */
  readonly volume: string | undefined
  readonly park: Park
  /** Ends a start that nobody waits for any more. */
  readonly signal: AbortSignal | undefined
  /** How long the disk may do nothing at the end. */
  readonly shutdownTimeoutMs: number
  /** What `/etc/machine-id` says. A volume keeps the one that it has. */
  readonly machineId: string | undefined
  readonly timezone: string
  /** Programs that the page vouches for although it doesn't install them. */
  readonly receipts: readonly PreparedReceipt[]
  /** Where the runtime's own files come from. */
  readonly sources: Sources
  readonly mounts: MountPlan
  readonly programs: Required<Pick<ProgramsOptions, "onDemand" | "preload">>
  readonly onStateChange: FileOptions["onStateChange"]
  readonly onStartupStage: RuntimeOptions["onStartupStage"]
}

export const Storage = Object.freeze({ Saved: "opfs", Memory: "memory" } as const)
const NAME = "waffle-workspace"
/** File systems have names of at most 255 bytes. */
const LONGEST_NAME = 200
/** So long a volume may stay open after its owner has gone. */
export const HANDOFF_MS = 20_000
const SHUTDOWN_MS = 10_000
/** Browsers end a longer timer at once. */
const LONGEST_MS = 2 ** 31 - 1
const MACHINE_ID = /^[0-9a-f]{32}$/
const OPTIONS = {
  sharedMemory: true,
  programs: true,
  preparedReceipts: true,
  filesystem: true,
  files: true,
  workers: true,
  onError: true,
  onStartupStage: true,
  memoryGroups: true,
  mounts: true,
  filesystemBudget: true,
  workspaceOwnership: true,
  timezone: true,
} satisfies Record<keyof RuntimeOptions, true>
const WORKERS = {
  program: true,
  disk: true,
  lanes: true,
  runner: true,
  display: true,
  media: true,
  audioWorklet: true,
} satisfies Record<keyof NonNullable<RuntimeOptions["workers"]>, true>

export function readLife(
  options: RuntimeOptions,
  machine: Pick<RuntimeOptions, "files" | "workers"> = options,
): LifePlan {
  mustKnow(options as Readonly<Record<string, unknown>>, OPTIONS)
  mustKnow(machine.workers ?? {}, WORKERS, "workers.")
  const files = options.filesystem ?? {}
  const ownership = options.workspaceOwnership ?? files.workspaceOwnership ?? {}
  const volume = volumeOf(files)
  const { programs = {} } = options
  refuse(programs, ["launcher"])
  const { onDemand = [], preload = [] } = programs
  return {
    volume,
    ...busyOf(files, ownership),
    park: ownership.park ?? Park.Auto,
    signal: ownership.signal,
    shutdownTimeoutMs: msOf("shutdownTimeoutMs", files.shutdownTimeoutMs, SHUTDOWN_MS),
    machineId: machineIdOf(files.machineId, volume),
    timezone: timezoneOf(options.timezone ?? files.timezone),
    receipts: receiptsOf(options.preparedReceipts),
    sources: sourcesOf(machine.files, machine.workers),
    mounts: readMounts(options, volume !== undefined, files),
    programs: { onDemand: Array.from(onDemand), preload: Array.from(preload) },
    onStateChange: files.onStateChange,
    onStartupStage: options.onStartupStage,
  }
}
/** An option that nobody reads would do nothing, and the app would never hear of it. The known ones are not read here. */
function mustKnow(given: Readonly<Record<string, unknown>>, known: object, group = ""): void {
  const isUnknown = (name: string): boolean =>
    !Object.hasOwn(known, name) && given[name] !== undefined
  const unknown = Object.keys(given).find(isUnknown)
  if (unknown !== undefined) throw new TypeError(`createRuntime has no option ${group}${unknown}`)
}
function volumeOf({ storage = Storage.Memory, name = NAME }: FileOptions): string | undefined {
  if (storage === Storage.Saved) return fileNameOf(name)
  if (storage === Storage.Memory) return undefined
  throw new VfsError(
    VfsErrorCode.InvalidVfsSettings,
    String(storage),
    `Unsupported storage mode "${String(storage)}"; expected "opfs" or "memory"`,
  )
}
/** A volume is a file, whose name goes on with a dot and a random part. So `my` must not begin like the file of `my.app`. */
export function fileNameOf(name: string): string {
  const file = encodeURIComponent(name).replaceAll(".", "%2E")
  if (file.length > 0 && file.length <= LONGEST_NAME) return file
  throw new VfsErrnoError(
    file.length === 0 ? Errno.EINVAL : Errno.ENAMETOOLONG,
    `filesystem.name must have 1 to ${LONGEST_NAME} characters, and more than one counts for some`,
  )
}
function busyOf(files: FileOptions, ownership: Ownership): Patience {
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
