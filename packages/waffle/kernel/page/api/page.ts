/** What the groups of calls share: the parts of a runtime once it has started, and what it was asked for. */
import type { PageOwner } from "../../core/page-in-rust.ts"
import type { RuntimeOptions } from "../../../runtime.ts"
import type { PageInRust } from "../../core.ts"
import type { GetModule } from "../../core/source.ts"
import type { Desk, Gone } from "../../graphics/messages.ts"
import type { ImageEntry, SystemImage } from "../../late/system-image.ts"
import type { CountedMemory } from "../memory/counted-memory.ts"
import type { fetchJson } from "../runtime-files.ts"
import type { MakeWorker } from "../first-workers.ts"
import type { Lanes } from "../lanes.ts"
import type { Directories } from "../own/directories.ts"
import type { Ending } from "../own/ending.ts"
import type { Saving } from "../own/files/saving.ts"
import type { Steps } from "../own/files/steps.ts"
import type { LastCalls } from "../own/last-calls.ts"
import type { LostChanges } from "../own/lost-changes.ts"
import type { Mounts } from "../own/mounts/mounts.ts"
import type { Notices } from "../own/notices.ts"
import type { PageProcess } from "../own/process.ts"
import type { Supplies } from "../own/supplies.ts"
import type { PageFiles } from "../page-files.ts"
import type { PageWatches } from "../page-watch.ts"
import type { EndOffer, ProgramSource } from "../fork/program-bytes.ts"
import type { Compiler } from "./catalog/stream.ts"
import type { Later } from "./later.ts"
import type { LifePlan } from "./life/options.ts"
import type { Ownership } from "./life/ownership.ts"
import type { Stages } from "./life/stages.ts"
import type { FolderOrder } from "./mounts/options.ts"
import type { Use } from "./use.ts"

/** What mounts a folder of the computer. */
export interface HostFolders {
  /** Opens it, so that it can be mounted. Throws when it can't be. */
  open(order: FolderOrder): void
  /** It is not mounted any more, or wasn't in the end. Settled once nothing of it is open. */
  close(): Promise<void>
}
/** A system with its Workers. A test may give one without any. */
export interface Machine {
  readonly kernel: PageOwner
  readonly files: PageFiles
  /** The page's calls to the core. */
  readonly core: PageInRust
  readonly image: SystemImage
  /**
   * Puts the contents into a file that waits for them: `bytes`, or what the page finds. 0, also when it had them already, or
   * -errno.
   */
  readonly bring: (
    ino: number,
    source: Int32Array,
    signal: AbortSignal,
    given?: { readonly bytes: Uint8Array },
  ) => Promise<number>
  /** From then on `desk` answers what programs ask about the graphics card. */
  readonly serveGraphics: (desk: Desk) => void
  /** Tells a Worker that nobody uses a connection any more. */
  readonly dropGraphics: (worker: number, gone: Gone) => void
  /** Browser Workers compile installed programs as they arrive. */
  readonly compiler?: Compiler | undefined
  /** Compiles a file or a numbered image program before anybody starts it. Never rejects. */
  readonly compileAhead: (program: string | number) => Promise<void>
  /** Says where the files of copies are that the build has made for this program. Workers know it by the number. */
  readonly placeCopies: (program: number, addresses: readonly string[]) => void
  /** Says who brings this program's bytes when its copies have to be made. Answers how to end that, before its files go. */
  readonly offerBytes: (program: number, source: ProgramSource) => EndOffer
  /** The page vouches for this program, so a copy of it in the saved volume runs on later pages too. */
  readonly remember: (program: Pick<ImageEntry, "source" | "size">) => void
  /** Why a program can't run here, or not with these addresses. It is here because only a page that runs programs loads the code for that. */
  readonly packedProblem: (
    program: Uint8Array,
    addresses: readonly string[] | undefined,
  ) => string | undefined
  /** For the page after this one. Only a machine with a saved volume has it. */
  readonly lostChanges?: Omit<LostChanges, "end"> | undefined
  /** A page has none. */
  readonly folders?: HostFolders | undefined
  /** Starts what programs with an adapter need, unless it is there. */
  readonly openLanes: () => Promise<Pick<Lanes, "adapt">>
  /** True if all files were saved, otherwise what kept the page from confirming it. */
  readonly stop: () => Promise<true | string>
}
/** What a start is told about the life that begins with it. */
export interface Life extends Stages {
  /** Its disk Worker has the lock `lifeLock(name)`. No other runtime has this name. */
  readonly name: string
  readonly plan: LifePlan
  readonly ownership: Ownership
  readonly memory: CountedMemory
  /** For the files of its machine. */
  readonly lastCalls: LastCalls
  /** Aborted as soon as the end begins. */
  readonly ending: AbortSignal
  /** The kernel's tables are broken, and the Workers are ended. So the runtime ends too, without a `dispose` of the app. */
  readonly onBroken?: (error: Error) => void
  /** Aborted when nobody waits for the start any more. It then ends what it has begun, and rejects with the reason. */
  readonly signal: AbortSignal
  /** Gives those that have begun already. Without it, each one begins when it is wanted. */
  readonly makeWorker?: MakeWorker
  /** The same for the kernel's core. */
  readonly getModule?: GetModule | undefined
  /** Gets the program list that the page has already asked for. */
  readonly getManifest?: typeof fetchJson | undefined
}
/** `onError` hears of what no call can answer with. `supplies` knows the contents of files that come later. */
export type StartMachine = (
  options: RuntimeOptions,
  onError: (error: unknown) => void,
  life: Life,
  supplies: Supplies,
) => Promise<Machine>
export interface Started extends Machine {
  readonly process: PageProcess
  /** Those of the page's calls about files. */
  readonly steps: Steps
  readonly saving: Saving
  readonly mounts: Mounts
  readonly notices: Notices
  /** Not before somebody watches a file: from then on, each change costs a little. */
  readonly openWatches: () => PageWatches
  /** Settled when whoever watches files has heard of all that has happened to them before this call. */
  readonly tellWatchers: () => Promise<void>
}
export interface Page {
  /** Rejects when the system could not start. */
  readonly started: Promise<Started>
  readonly ending: Ending
  readonly life: Life
  readonly supplies: Supplies
  readonly use: Use
  readonly later: Later
  /**
   * The same as `started`, once the plain file calls that the page made before this one are done with the files. Whatever starts a
   * program, opens a folder or installs something waits for this, so it finds what the page has just written, also when nobody has
   * waited for that. A mount and a watch don't.
   */
  readonly afterFileCalls: () => Promise<Started>
  /** The directories that callers hold open by a number. All groups have the same ones, and the first need of them loads them. */
  readonly directories: () => Promise<Directories>
  /** Settled when the programs that the options name can be found. The first command waits for it. */
  installed: Promise<unknown>
}
