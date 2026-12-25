/** Programs below `/late` that the page brings only when the test says so, and a program that waits for them. */
import { Signal } from "../../../proc/types.ts"
import type { Runtime } from "../../../runtime.ts"
import { type ErrnoCode, VfsErrnoError } from "../../../vfs/errno.ts"
import { ENV, type PageCase, sleep, textOf } from "../../kernel/page/api/case.ts"

export const LATE = "/late"
export const TOOL = `${LATE}/tool`
export const OTHER = `${LATE}/other`
/** `exec-waits.c` */
const WAITS = "/usr/bin/exec-waits"
/** Says how it was called. */
const TOOL_URL = "/tool.wasm"
const LOOK_MS = 5
/** Time for something that should not happen, such as another download or the end of this one. */
export const SETTLE_MS = 300
const LIMIT_MS = 15_000

export interface LateCase extends PageCase {
  /** What is wrong in the kernel, for a case that it fails. */
  readonly known?: string
}

export async function until(what: string | (() => string), isTrue: () => boolean): Promise<void> {
  const end = performance.now() + LIMIT_MS
  while (!isTrue()) {
    if (performance.now() > end)
      throw new Error(`waited in vain for ${typeof what === "string" ? what : what()}`)
    await sleep(LOOK_MS)
  }
}

interface Download {
  readonly path: string
  readonly signal: AbortSignal
  readonly gate: PromiseWithResolvers<void>
}
export const Fate = { ABORTED: "aborted", GOES_ON: "goes on", OVER: "over" } as const
export type Fate = (typeof Fate)[keyof typeof Fate]

export class Downloads {
  private readonly all: Download[] = []
  private readonly over = new Set<Download>()
  private constructor(
    private readonly runtime: Runtime,
    private readonly bytes: Uint8Array,
  ) {}

  static async of(runtime: Runtime): Promise<Downloads> {
    const bytes = new Uint8Array(await (await fetch(TOOL_URL)).arrayBuffer())
    const downloads = new Downloads(runtime, bytes)
    await runtime.filesystem.mkdirp(LATE)
    runtime.filesystem.registerLazyPaths({ prefixes: [LATE] }, downloads.load)
    return downloads
  }
  private readonly load = async (path: string, signal: AbortSignal): Promise<void> => {
    const download = { path, signal, gate: Promise.withResolvers<void>() }
    this.all.push(download)
    await download.gate.promise
    this.over.add(download)
  }
  private readonly of = (path: string): readonly Download[] =>
    this.all.filter((one) => one.path === path)

  /** How often the page was asked for it. */
  count = (path: string): number => this.of(path).length
  whenAsked = (path: string, times = 1): Promise<void> =>
    until(`download ${times} of ${path}`, () => this.count(path) >= times)
  /** What became of each download of this program. */
  fates = (path: string): readonly Fate[] =>
    this.of(path).map((one) => {
      if (one.signal.aborted) return Fate.ABORTED
      return this.over.has(one) ? Fate.OVER : Fate.GOES_ON
    })
  whenAborted = (path: string): Promise<void> =>
    until(`the end of the download of ${path}`, () => this.fates(path).includes(Fate.ABORTED))
  async bring(path: string, contents = this.bytes): Promise<void> {
    await this.runtime.filesystem.writeFile(path, contents, { mode: 0o755 })
    for (const { gate } of this.of(path)) gate.resolve()
  }
  fail(path: string, errno: ErrnoCode): void {
    for (const { gate } of this.of(path)) gate.reject(new VfsErrnoError(errno, "not for this test"))
  }
}

/** A running program, and what it has printed. */
export class Watched {
  said = ""
  isOver = false
  private readonly running: ReturnType<Runtime["spawn"]>
  constructor(runtime: Runtime, path: string, args: readonly string[]) {
    this.running = runtime.spawn(path, args, {
      env: ENV,
      stdout: { onChunk: (bytes) => void (this.said += textOf(bytes)) },
    })
    void this.running.result.then(() => (this.isOver = true))
  }
  send = (signal: Signal): Promise<void> => this.running.signal(signal)
  whenSaid = (text: string): Promise<void> =>
    until(
      () => `"${text.trim()}" after "${this.said}"`,
      () => this.said.includes(text),
    )
  /** Everything that it printed, and how it ended. */
  async ended(): Promise<readonly unknown[]> {
    const { exit } = await this.running.result
    return [this.said, exit?.status]
  }
  async kill(): Promise<string> {
    await this.running.kill()
    return this.said
  }
}
/** What a handler of `exec-waits` does. */
export const Act = {
  NOTHING: "nothing",
  EXITS: "exits",
  JUMPS: "jumps",
  STARTS_CHILD: "starts-child",
  RUNS_OTHER: "runs-other",
} as const
export type Act = (typeof Act)[keyof typeof Act]
export interface Handling {
  readonly signals: readonly Signal[]
  readonly restarts?: boolean
  readonly act?: Act
}
export const NO_HANDLER: Handling = { signals: [] }

/** A program that asks for `TOOL` in its place. */
export function waiterIn(
  runtime: Runtime,
  { signals, restarts = false, act = Act.NOTHING }: Handling,
): Watched {
  const numbers = signals.length > 0 ? signals.join(",") : String(Signal.SIGWINCH)
  return new Watched(runtime, WAITS, [numbers, restarts ? "restart" : "plain", act, TOOL, OTHER])
}
