/** Which programs there are, and where their bytes come from. */
import type { PreparedReceipt } from "../../../core/wasi/prepared-receipt.ts"
import type { ProgramLoadKind } from "../../../proc/types.ts"
import type { Runtime } from "../../../runtime.ts"

export type ProgramLoadState =
  | {
      readonly kind:
        | typeof ProgramLoadKind.REGISTERED
        | typeof ProgramLoadKind.PREPARING
        | typeof ProgramLoadKind.LOADED
    }
  | { readonly kind: typeof ProgramLoadKind.ERROR; readonly error: unknown }

type ProgramSource = Uint8Array | Response
export type ProgramDefinition = {
  /** Loads and compiles it before somebody runs it, so that its first start need not wait. That begins when the system has
   * started and the page's first command has printed something. Nothing waits for it, and after a failure the first start tries
   * again. Otherwise it is loaded when somebody runs it. */
  readonly preload?: boolean
  readonly onLoad?: (state: ProgramLoadState) => void
} & (
  | {
      /** Without one it is a program like any other. */
      readonly adapter?: string
      /** A function is called like the `source` of a package's program. */
      readonly source:
        | Uint8Array
        | ((signal: AbortSignal) => ProgramSource | Promise<ProgramSource>)
      /** The receipt `wafflify process --receipt` wrote when the build prepared these bytes. The
       * loader checks the bytes against it and compiles them without the interrupt rewrite. */
      readonly prepared?: PreparedReceipt
      readonly script?: never
    }
  | {
      /** A script has the one of its interpreter. */
      readonly adapter?: never
      readonly script: { readonly interpreter: string; readonly prepare: () => Promise<void> }
      readonly source?: never
      readonly prepared?: never
    }
)

/** One program package: its WASI programs and the absolute paths they are installed at. */
export interface ProgramPackage {
  /** Package name, recorded in each marker file, for example "coreutils". */
  readonly name: string
  readonly programs: readonly PackageProgram[]
  /** Aggregate membership retains the original families and their payload ownership. */
  readonly packages?: readonly ProgramPackage[]
  /** Release what the package prepared itself, such as a standard library on the filesystem.
   * Runs once per installation, after its markers are gone and every process that loaded or
   * launched one of its programs has physically stopped. It may use files. The end of the runtime
   * waits for it, however long it takes, and keeps the storage and the page until then. So a wait
   * for something outside, such as a server, needs a time limit of its own. */
  readonly dispose?: () => Promise<void>
}

/** Answers the Worker that runs a program with an adapter of its own. */
export type GuestLauncher = () => Worker | Promise<Worker>

/** Answers the Worker for one program of a package. `fallback` is what the package would get without it. */
export type ProgramLaunch = (fallback: GuestLauncher) => ReturnType<GuestLauncher>

export type PackageProgram = {
  /** Canonical absolute path, for example /usr/bin/ls. */
  readonly path: string
  /** More absolute paths that run the same program, for example /bin/ls. */
  readonly aliases?: readonly string[]
} & (
  | {
      /** The program's WASI preview1 module, fetched on first exec. Write it as
       * `new URL("./ls.wasm", import.meta.url)` so bundlers emit the asset. */
      readonly launch?: ProgramLaunch
      readonly wasm: URL
      /** Maximum downloaded response bytes. Defaults to 256 MiB, checked before compilation. */
      readonly maxDownloadBytes?: number
      /** The receipt of a module the build already prepared with `wafflify process`. */
      readonly prepared?: PreparedReceipt
      readonly source?: never
      readonly script?: never
    }
  | {
      /** Called on first exec, not at install, and again after a failure. Also when a running
       * program forks, if its files were changed or deleted and the copies of its functions for
       * `fork` haven't all been loaded. It has to bring the same bytes then, or that `fork` fails
       * with `EIO`. It may prepare files the program needs before returning its Wasm bytes.
       * A Response can wrap the body to report progress. A program loaded this way can be
       * requested again when somebody reads its file. Return the same bytes on every call.
       * `signal` is aborted when this load fails, when the program is uninstalled, when the `signal`
       * of `installPrograms` is, or when the runtime ends. From then on nobody waits for the answer,
       * and the package's `dispose` may run, so stop there and leave nothing behind. */
      readonly launch?: ProgramLaunch
      readonly source: (signal: AbortSignal) => ProgramSource | Promise<ProgramSource>
      /** The receipt of a module the build already prepared with `wafflify process`. */
      readonly prepared?: PreparedReceipt
      readonly wasm?: never
      readonly maxDownloadBytes?: never
      readonly script?: never
    }
  | {
      readonly launch?: ProgramLaunch
      readonly script: {
        readonly interpreter: string
        /** Called like the `source` of a program, and answers the script's text. */
        readonly source: (signal: AbortSignal) => Promise<string>
      }
      readonly wasm?: never
      readonly maxDownloadBytes?: never
      readonly source?: never
      readonly prepared?: never
    }
)

export interface InstallProgramsOptions {
  /** Cancels new loads and launches immediately, including while marker writes are pending. */
  readonly signal?: AbortSignal
  /** Answers the Worker for programs that bring no `launch`. */
  readonly launcher?: GuestLauncher
  readonly onLoad?: (program: PackageProgram, state: ProgramLoadState) => void
  readonly launchInterpreter?: (interpreter: string) => ReturnType<GuestLauncher>
}

export interface ProgramInstallation {
  /** Directories holding the installed programs, in manifest order. Put these on PATH. */
  readonly path: readonly string[]
  /** Every installed executable path, canonical paths and aliases. */
  readonly executables: readonly string[]
  /** Uninstall. New execs fail at once: markers are removed and new loads refused. It then waits
   * for running processes of these programs to stop (it doesn't stop them), runs each package's
   * dispose hook, and only then releases the paths, so a reinstall can't race the cleanup. A
   * program that still runs can fork, except when its files were changed or deleted before and
   * the copies of its functions for `fork` can't be loaded. Then `fork` fails with `EIO`.
   * Runtime.dispose stops the processes but doesn't run package hooks. */
  dispose(): Promise<void>
}

export class ProgramConflictError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`Cannot install program at ${path}: ${reason}`)
    this.name = "ProgramConflictError"
  }
}

export class ProgramRollbackError extends AggregateError {
  constructor(errors: Iterable<unknown>, message = "Program rollback failed") {
    super(errors, message)
    this.name = "ProgramRollbackError"
  }
}

export type ProgramMode = "onDemand" | "preload"

export type ProgramState = ProgramLoadState | { readonly kind: typeof ProgramLoadKind.REMOVED }

export interface ProgramHandle {
  readonly name: string
  readonly path: string
  readonly aliases: readonly string[]
  readonly mode: ProgramMode
  readonly state: ProgramState
  preload(): Promise<void>
  remove(): Promise<void>
}

export interface ProgramsOptions {
  readonly preload?: readonly ProgramPackage[]
  readonly onDemand?: readonly ProgramPackage[]
  readonly launcher?: GuestLauncher
}

export interface RuntimePrograms extends Iterable<ProgramHandle> {
  readonly ready: Promise<void>
  readonly path: readonly string[]
  onDemand(...packages: ProgramPackage[]): Promise<void>
  preload(...targets: (ProgramPackage | string)[]): Promise<void>
  get(name: string): ProgramHandle | undefined
  status(): readonly ProgramHandle[]
  forEach(callback: (program: ProgramHandle) => void): void
}

/** A package from which single programs can be picked. */
export interface ProgramCatalog<
  Programs extends readonly PackageProgram[] = readonly PackageProgram[],
> extends ProgramPackage {
  readonly programs: Programs
  pick(...names: string[]): ProgramPackage
}

/** Installs packages after the runtime has started. */
export type InstallPrograms = (
  runtime: Runtime,
  packages: readonly ProgramPackage[],
  options?: InstallProgramsOptions,
) => Promise<ProgramInstallation>

export type DefineProgramPackage = <Package extends ProgramPackage>(
  definition: Package,
) => Package & ProgramCatalog<Package["programs"]>

/** A program that starts with an adapter, as its page sees it. */
export interface ConnectedProgram {
  readonly pid: number
  /** As `getppid` says it. The page has a process of its own, which is the parent of what it starts. */
  readonly parentPid: number
  /** The process itself, to compare with `parent` of others. It stays the same through `exec`. The number `pid` can come again for another process. */
  readonly process: symbol
  /** The `process` of its parent. */
  readonly parent: symbol
  /**
   * `lane.port` of the adapter is its other end. The scripts of the program can use that too, so check whatever comes. `kill` closes it,
   * and so does `runtime.dispose` before `ended`. However else the program ends, what it has sent still arrives, and the page has to
   * close it.
   */
  readonly port: MessagePort
  /**
   * Aborted when nothing of the program runs any more, however it ended. So it writes to no memory that it shares from then on. In WebKit
   * it never comes for a script that computes in WebAssembly of its own, because nothing stops that.
   */
  readonly ended: AbortSignal
  /**
   * Ends the process as SIGKILL does, also when it runs another program by now, and its Worker in the same step. After that
   * `port.onmessage` hears nothing more. With process number 1 the whole system ends, as with `BootedSystem.forceStop`. The `kill` of a
   * command needs more turns of the page's event loop, which a program that sends without end may never leave it.
   */
  kill(): void
}
export interface AdapterOptions {
  /**
   * Gives each program that starts with the adapter a port to the page. It is called before the first instruction of the program,
   * and again when an `exec` starts another one in the same process, whose `pid` stays. When it throws, the program doesn't start.
   */
  readonly connect?: ((program: ConnectedProgram) => void) | undefined
}
