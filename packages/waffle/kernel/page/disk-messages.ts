/** What a page and its disk Worker tell each other. */
import type { ErrnoCode } from "../../vfs/errno.ts"
import type { StorageErrorDetail } from "../../vfs/runtime-error.ts"
import type { VfsErrorCode } from "../../vfs/shared/error-code.ts"
import type { RuntimeStartupStage } from "../../vfs/shared/startup-stage.ts"
import type { Sign } from "../../store/disk/site-sign.ts"
import type { BellOf } from "../tables/process.ts"
import type { CoreModules } from "../core.ts"
import type { KernelLayout } from "../tables/memory.ts"

interface Setup {
  /** The page's `TABLES_VERSION`. */
  readonly version: number
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  /** A Web Lock that the page has. */
  readonly pageLock: string
  /** A random text. This Worker holds the Web Lock of that name as long as it lives, and the page waits for it. */
  readonly life: string
  /** All files in memory may have so many pages together, in the cache and with this Worker. */
  readonly memoryPages: number
  readonly bell?: BellOf | undefined
  /** The core in Rust, where the page has it. */
  readonly core?: CoreModules | undefined
}
/** The first disk Worker may link the core while the programs download. It has no volume or permission to write yet. */
export interface PrepareDisk extends Pick<Setup, "at" | "bell"> {
  readonly prepare: CoreModules
  readonly version: number
}
/** An unclaimed disk discards its shared inputs before answering. */
export interface DropDisk {
  readonly drop: true
}
export interface DiskDropped {
  readonly dropped: true
}
/** What a start needs in the volume beside the names that all of them need. */
export interface NeededNames {
  /** A program in each folder into which the page puts some. */
  readonly programs: readonly string[]
}
/** Whoever gives a system its disk Worker gets this for it. */
export interface DiskSetup extends Setup, NeededNames {
  /** The volume, which is one file. */
  readonly name: string
  readonly checkpointAt?: number
}
/** For a page without a volume. The Worker makes one in its own memory then. */
export interface MemorySetup extends Setup {
  readonly name?: undefined
}

/** What to do when somebody else has the volume. */
export const Busy = Object.freeze({ Error: "error", Wait: "wait" } as const)
export type Busy = (typeof Busy)[keyof typeof Busy]
/** How long to wait for whoever had the volume before. */
export interface Patience {
  readonly onBusy: Busy
  /** Without `Busy.Wait` a start waits so long for the volume. */
  readonly reloadGraceMs: number
  /** And so long for its file, once it has the volume. */
  readonly handoffTimeoutMs: number
}
export interface OwnDiskSetup extends DiskSetup {
  readonly patience: Patience
}

/** For a Worker that erases a volume that nobody can open any more, and does nothing else. */
export interface EraseSetup extends Pick<DiskSetup, "name" | "pageLock" | "life">, NeededNames {
  readonly erase: true
  readonly handoffTimeoutMs: number
}

/** What the page answers to `here`. A page that has given this Worker up doesn't, and may have started another one. */
export interface GoAhead {
  readonly goAhead: true
}

/** The volume as it was when the disk Worker opened it. */
export interface FoundVolume {
  /** The random number that it got when it was made. */
  readonly id: string
  /** The time of its latest change, as `LastChange.time`. 0 when it has none. */
  readonly latest: bigint
  /** There was none. This one is on the disk only after its first save. */
  readonly isNew: boolean
}

/** Why there is no volume, or why it is gone. An error's class would not arrive. */
/** `errno`: the disk failed, and there is nothing more to say of it. */
export type DiskTrouble = { readonly message: string } & (
  | { readonly code: VfsErrorCode; readonly detail?: StorageErrorDetail | undefined }
  | { readonly errno: ErrnoCode }
)
export type TellStage = (stage: RuntimeStartupStage, detail?: StorageErrorDetail) => void

/** The disk Worker says `moved` no more often than that. So for so long after one the page can't know whether the disk goes on. */
export const TELL_EVERY_MS = 100
/** To the page. */
export type FromDisk =
  | import("../shared-memory/delivery/disk.ts").FromDisk
  /** It holds its Web Lock, which tells its end from now on. It has not touched the store yet. */
  | { readonly here: true }
  | { readonly stage: RuntimeStartupStage; readonly detail?: StorageErrorDetail | undefined }
  /**
   * `lostSince`: commits that were saved after this time are missing, in ms since 1970. `isInDoubt`: they may be, but the device cannot
   * read the place that would tell. Files in memory have no `found`.
   */
  | {
      readonly ready: number
      readonly lostSince: number | undefined
      readonly isInDoubt?: boolean
      readonly found?: FoundVolume
    }
  /** The site's sign, once this Worker has found it. That can be after the volume is ready. The page compares it with its own. */
  | { readonly sign: Sign }
  /** As `lostSince` with a doubt, when that shows only after the volume is ready. */
  | { readonly inDoubtSince: number }
  | { readonly erased: true }
  /** The disk has taken something of the last save. */
  | { readonly moved: true }
  | { readonly trouble: DiskTrouble }
  /** This Worker's script and the page have other tables. */
  | { readonly otherBuild: true }
  /** This Worker has other Web Locks than the page. */
  | { readonly otherLocks: true }
