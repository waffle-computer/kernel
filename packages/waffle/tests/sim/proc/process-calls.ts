import type { RuntimeWorkerHost } from "../../../browser/worker/contracts.js"
import { workerEntrypoints } from "../../../browser/worker/image-lifetime.js"
import type { SharedControlAllocator } from "../../../memory/control.js"
import { publishHostSpawn } from "../../../proc/owner/host-spawn.js"
import { encodeOwnerTtyWrite, TtyEndpoint, TtyWait } from "../../../proc/tty/endpoint.js"
import {
  ProcessErrno,
  ProcessError,
  WaitIdOptions,
  WaitIdType,
  type DescriptorBinding,
  type SpawnRequest,
  type WaitIdResult,
} from "../../../proc/types.js"
import { connectProcess, type ProcessAccess } from "./process-client.js"
import { ImageEnded, ProgramImage } from "./program-image.js"
import { PROGRAM_PATH } from "./program-words.js"

const STDIO = [0, 1, 2]
/** The descriptor of the terminal that every process inherits. */
const OUTPUT = 1
const STOPPED = "stopped"

/** The system calls of a simulated process. Each waits as the real one does, but asynchronously. */
export class ProcessCalls {
  private readonly terminal: number

  constructor(
    readonly image: ProgramImage,
    private readonly access: ProcessAccess,
  ) {
    const terminal = access.descriptors.peek(OUTPUT)?.resource
    if (!(terminal instanceof TtyEndpoint)) throw new Error("The process inherited no terminal")
    this.terminal = terminal.endpointId
  }

  get env(): Readonly<Record<string, string>> {
    return this.image.request.env
  }

  get client(): ProcessAccess["client"] {
    return this.access.client
  }

  get descriptors(): ProcessAccess["descriptors"] {
    return this.access.descriptors
  }

  /** The new process has the terminal, and what `fds` names. */
  async spawn(
    env: Record<string, string>,
    fds: readonly DescriptorBinding[] = [],
    options: Pick<SpawnRequest, "pgroup"> = {},
  ): Promise<number> {
    const { client } = this
    const request: SpawnRequest = {
      executable: PROGRAM_PATH,
      argv: [PROGRAM_PATH],
      env,
      cwd: "/",
      // As `posix_spawn` asks for it.
      job: client.job,
      fds: STDIO.map((fd) => ({ parent: fd, child: fd })).concat(fds),
      ...options,
    }
    await this.image.whileStopped()
    return publishHostSpawn(client, client.pid, request)
  }

  kill(pid: number, signal: number): Promise<void> {
    return this.client.killAsync(pid, signal)
  }

  async killGroup(group: number, signal: number): Promise<void> {
    const { client } = this
    const result = await client.killGroupAsync(client.pid, group, signal)
    if (result < 0) throw new ProcessError(-result, "The group got no signal")
  }

  async pause(ms: number): Promise<void> {
    const until = performance.now() + ms
    const left = () => until - performance.now()
    await this.image.until(
      () => {
        this.image.checkAlive()
        return left() <= 0 || undefined
      },
      { left },
    )
    await this.image.whileStopped()
  }

  /** `waitpid(-1)`, with nothing when no child is left. */
  async awaitChild(): Promise<WaitIdResult | undefined> {
    for (;;) {
      const ended = await this.image.until(() => this.pollChildren(), { word: this.client.wake })
      if (ended !== STOPPED) return ended ?? undefined
      await this.image.whileStopped()
    }
  }

  /** Write one line to the terminal. */
  async tell(line: object): Promise<void> {
    let rest = new TextEncoder().encode(`${JSON.stringify(line)}\n`)
    while (rest.length > 0) {
      const frame = encodeOwnerTtyWrite(this.terminal, rest, TtyWait.BLOCK)
      const { result } = await this.image.ask(frame, true)
      this.image.checkAlive()
      if (result < 0) throw new Error(`The terminal refused a line: ${result}`)
      rest = rest.subarray(result)
    }
  }

  /** `null` when there is no child to wait for. */
  private pollChildren(): WaitIdResult | typeof STOPPED | null | undefined {
    this.image.checkAlive()
    if (this.image.isStopped) return STOPPED
    const { client } = this
    try {
      return client.waitid(client.pid, WaitIdType.P_ALL, 0, WaitIdOptions.WEXITED) ?? undefined
    } catch (error) {
      if (error instanceof ProcessError && error.errno === ProcessErrno.CHILD) return null
      throw error
    }
  }
}

/** A program, which answers its exit status. */
export type Main = (calls: ProcessCalls) => Promise<number>

async function start(
  main: Main,
  image: ProgramImage,
  post: RuntimeWorkerHost["postMessage"],
  allocateShared: SharedControlAllocator,
): Promise<number> {
  await image.start()
  return main(new ProcessCalls(image, connectProcess(image, post, allocateShared)))
}

/** What stands in for `browser/worker.ts` in the Workers of a program that runs `main`. */
export function programWorker(main: Main): ReturnType<typeof workerEntrypoints> {
  return workerEntrypoints(async (request, _executor, _host, { postToHost }, allocateShared) => {
    const image = new ProgramImage(request, postToHost)
    try {
      image.finish(await start(main, image, postToHost, allocateShared))
    } catch (error) {
      if (!(error instanceof ImageEnded)) throw error
      image.finish(undefined)
    }
    return undefined
  })
}
