/** What a page gets and gives when it starts a runtime. The calls themselves are in `kernel/page/api/`. */
import type { RuntimeAudio } from "./browser/audio/protocol.js"
import type { RuntimeDisplay } from "./browser/display/owner.js"
import type { RuntimeMedia } from "./browser/media/owner.js"
import type { WorkerSource } from "./browser/worker/source.js"
import type { PreparedReceipt } from "./core/wasi/prepared-receipt.js"
import type { MemoryGroupPolicyOptions } from "./group/state.js"
import type { BootedSystem, BootOptions } from "./kernel/page/types/boot.js"
import type {
  CommandResult,
  RunningCommand,
  SpawnCommandOptions,
} from "./kernel/page/types/commands.js"
import type {
  RuntimeFilesystem,
  RuntimeStartupObserver,
  SharedFilesystemOptions,
} from "./kernel/page/types/files.js"
import type { FilesystemRuntimeOptions, MountManager } from "./kernel/page/types/mounts.js"
import type { RuntimeNetwork } from "./kernel/page/types/network.js"
import type {
  AdapterOptions,
  ProgramDefinition,
  ProgramsOptions,
  RuntimePrograms,
} from "./kernel/page/types/programs.js"
import type { OpenTerminalOptions, RuntimeTerminal } from "./kernel/page/types/terminals.js"
import type { RuntimeReservations, SharedMemoryDeclaration } from "./memory/reservations.js"

/**
 * `mounts`, `filesystemBudget` and `workspaceOwnership` configure the filesystem directly and take
 * precedence over the same `filesystem` options.
 */
export interface RuntimeOptions extends FilesystemRuntimeOptions {
  /** An issued `declareSharedMemoryPlatform` result. Omission selects the unbounded default. */
  readonly sharedMemory?: SharedMemoryDeclaration
  readonly programs?: ProgramsOptions
  /** Trusted build receipts for executable files. Snapshotted at creation and matched by output SHA-256. */
  readonly preparedReceipts?: readonly PreparedReceipt[]
  filesystem?: SharedFilesystemOptions
  /**
   * The folder with the runtime's own files, as seen from the page: `"./runtime/"`. Leave it out when the app's bundler makes them, as
   * Vite does with `waffle()`. It has to be on the page's own origin, because a browser starts no Workers from another one. See
   * docs/guides/bundlers.md.
   */
  readonly files?: string | URL
  /**
   * Workers that the page makes itself, or whose files don't lie in `files`. A function makes a new one each time. A start asks for
   * the first ones at once, and ends them if it doesn't need them.
   */
  readonly workers?: {
    readonly program?: WorkerSource
    readonly disk?: WorkerSource
    readonly lanes?: WorkerSource
    readonly runner?: WorkerSource
    readonly display?: WorkerSource
    readonly media?: WorkerSource
    readonly audioWorklet?: string | URL
  }
  /**
   * Errors that no call returns, such as a `RuntimeFileError` when the first `fork` cannot download
   * its driver. Without it they go to `console.error`. Throws and rejected async returns are
   * ignored. See docs/runtime-startup.md.
   */
  readonly onError?: (error: unknown) => void
  /** Optional filesystem startup milestones, never awaited. See docs/runtime-startup.md. */
  onStartupStage?: RuntimeStartupObserver
  /** Memory group limits: members, parallelism, page budget. See docs/memory-groups.md. */
  memoryGroups?: MemoryGroupPolicyOptions
}
export interface Runtime {
  readonly sharedMemory: Pick<RuntimeReservations, "snapshot" | "check">
  readonly programs: RuntimePrograms
  readonly filesystem: RuntimeFilesystem
  /** The table of file systems. */
  readonly mounts: MountManager
  readonly disposed: boolean
  /** Boot a real PID 1 init process with `/dev/console` and guest-owned PTYs. */
  boot(executable: string, options?: BootOptions): Promise<BootedSystem>
  /** Open a host-held PTY master for interactive command sessions. */
  openTerminal(options?: OpenTerminalOptions): RuntimeTerminal
  spawn(executable: string, args?: readonly string[], options?: SpawnCommandOptions): RunningCommand
  run(
    executable: string,
    args?: readonly string[],
    options?: SpawnCommandOptions,
  ): Promise<CommandResult>
  /** Registers cleanup after owned processes stop. The returned function unregisters it.
   * Such functions run one after the other, the last registered first, and may still use files.
   * `dispose()` waits for each of them, however long it takes, and until the last one has ended the
   * storage and the page stay taken. So one that waits for something outside, such as a server,
   * needs a time limit of its own. */
  onDispose(cleanup: () => void | Promise<void>): () => void
  /** Register a program at an absolute canonical path. The runtime creates the executable
   * and loads its contents on first use unless you request preload. Releasing the registration
   * removes the file if the runtime created it and it is still unchanged. Running processes continue. */
  registerProgram(name: string, program: ProgramDefinition): () => void
  /**
   * Names the JavaScript that programs bring along: the default export of `module` is a `MakeAdapter`, see
   * `@waffle-os/runtime/adapter`. A program gets it when `registerProgram` names it, and each process loads the module in a
   * Worker of its own. Releasing the name removes only that. Programs that were registered with it keep it. With `connect` each
   * of them has a port to the page, see docs/guides/program-adapters.md.
   *
   * The server has to send a `Content-Security-Policy` with `/runner.js`. Without it the program's scripts can make
   * requests as the page's user, through `import()`. The same guide has the header.
   */
  registerAdapter(name: string, module: string | URL, options?: AdapterOptions): () => void
  /** Localhost services, name lookups and the ways out, made on first use. */
  network(): Promise<RuntimeNetwork>
  /** Lazy display ownership. Does not start a GPU service. */
  display(): Promise<RuntimeDisplay>
  /** Lazy Web Audio ownership. Does not create an AudioContext until used. */
  audio(): Promise<RuntimeAudio>
  /** Lazy WebCodecs media ownership. Does not start a media Worker until used. */
  media(): Promise<RuntimeMedia>
  dispose(): Promise<void>
}
