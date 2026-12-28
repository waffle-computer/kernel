/** Commands that the page starts, and how they end. */
import type { AudioSession } from "../../../browser/audio/protocol.ts"
import type { GraphicsSession } from "../../../browser/display/owner.ts"
import type { MediaSession } from "../../../browser/media/owner.ts"
import type { NetworkEgress } from "../../../browser/net/outbound.ts"
import type { CommandLeaderExit, ProcessExit, ProcessSignal } from "../../../proc/types.ts"
import type { RuntimeTerminal } from "./terminals.ts"

export interface CommandOutputOptions {
  readonly limitBytes?: number
  readonly onChunk?: (bytes: Uint8Array) => undefined
}

export interface CommandOptions {
  readonly filesystem: "runtime-root"
  /** The command and its descendants may open a private WebGPU connection while this session lives. */
  readonly graphics?: GraphicsSession
  readonly audio?: AudioSession
  readonly media?: MediaSession
  /**
   * `"join"`, the default, lets descendants that outlive the first process finish. `"stop"`
   * stops them as `kill()` would once the first process has its outcome, which the result keeps.
   */
  readonly onLeaderExit?: CommandLeaderExit
  /**
   * Present the standard descriptors Waffle provides as a terminal. Pass a `RuntimeTerminal`
   * from `runtime.openTerminal()` to attach a real interactive PTY (child starts as a new
   * session leader with that terminal as its controlling terminal and foreground process group).
   * If that terminal closes before the program has started, the command rejects.
   * Pass `true` to mark captured stdio as `isatty` without interactive input: every read of it
   * says that the input is over. A `stdin` given with it stays a pipe. By default stdio uses
   * pipes (`isatty` is false).
   */
  readonly terminal?: boolean | RuntimeTerminal
  /**
   * How the command and its descendants reach other computers. Without it they reach only each other, and names that
   * `/etc/hosts` has.
   */
  readonly networkEgress?: NetworkEgress
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  /**
   * A stream stays locked after the command ends, so each command needs its own.
   * A factory opens the stream once, when a program first reads or checks the pipe for readable data.
   */
  readonly stdin?:
    | Uint8Array
    | ReadableStream<Uint8Array>
    | (() => ReadableStream<Uint8Array>)
    | "closed"
  readonly stdout?: CommandOutputOptions | "closed"
  readonly stderr?: CommandOutputOptions | "closed"
  readonly deadlineMs?: number
}

export type SpawnCommandOptions = Omit<CommandOptions, "args" | "filesystem">

export interface CommandOutput {
  readonly bytes: Uint8Array
  readonly truncated: boolean
}

type StopRequest = "kill" | "deadline"

export type CommandResult = Readonly<{
  stdout: CommandOutput
  stderr: CommandOutput
}> &
  (
    | Readonly<{ exit: ProcessExit; stopRequested?: StopRequest }>
    | Readonly<{ exit: null; stopRequested: StopRequest }>
  )

export interface RunningCommand {
  /**
   * PID of the first process, or undefined if the command ended before it got one. The PID survives exec.
   * A process can still fail to load its executable. See result for the outcome.
   */
  readonly pid: Promise<number | undefined>
  readonly result: Promise<CommandResult>
  signal(signal: ProcessSignal): Promise<void>
  kill(): Promise<CommandResult>
}
