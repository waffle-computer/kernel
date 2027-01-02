/** A booted system: its process number 1, its terminals and its end. */
import type { PageOwner } from "../../../core/page-in-rust.ts"
import { G, NONE } from "../../../tables/layout.ts"
import { Over } from "../../../tables/apps.ts"
import { unlessAborted } from "../../../late/aborts.ts"
import { AsRoot } from "../../own/as-root.ts"
import { makeConsole } from "../../own/console.ts"
import { LOCK_LIMIT_MS } from "../../own/lock-limit.ts"
import type { PageProcess } from "../../own/process.ts"
import type { Size } from "../../own/terminals.ts"
import { type End, stopByForce, whenOver } from "../../over.ts"
import type { BootedSystem, BootOutcome } from "../../types/boot.ts"
import type { CommandOptions } from "../../types/commands.ts"
import type { WayOut } from "../network/way-out.ts"
import type { Page } from "../page.ts"
import { sizeOf } from "../terminals/size.ts"
import type { GraphicsPrograms } from "../windows.ts"
import { BootedTerminals, type OpenedTerminal } from "./terminals.ts"

/** The program that a system begins with is the first one of its process. */
const FIRST_IMAGE = 1

export async function bootSystem(
  page: Page,
  executable: string,
  command: CommandOptions,
  size: Size,
  graphics: GraphicsPrograms,
  wayOut: WayOut,
): Promise<BootedSystem> {
  const terminals = new BootedTerminals(page)
  const console = terminals.add(size)
  const start = async (): Promise<PageOwner> => {
    const [{ kernel, files, process }] = await Promise.all([page.afterFileCalls(), page.installed])
    await makeConsole(new AsRoot(files))
    await startFirst(page, process, console, executable, command, graphics, wayOut)
    return kernel
  }
  const starting = start()
  const givenUp = new AbortController()
  // From before the start on, because the runtime may end in the middle of it.
  let system: Booted | undefined
  const started = unlessAborted(starting, givenUp.signal).then(
    (kernel) => (system = new Booted(page, kernel, terminals, givenUp, wayOut)),
  )
  page.ending.onClose(async () => {
    await endOf(started, givenUp, page.ending.signal)
    await system?.stopWithRuntime()
  })
  try {
    return (await started).handleWith(console.handle)
  } catch (error) {
    wayOut.close()
    // Why the start failed counts, and not what goes wrong here.
    await terminals.drain().catch(() => {})
    throw error
  }
}
/**
 * The runtime ends in the middle of the start. No program begins from then on, so a start that hangs is given up: somebody may
 * keep the lock, or a file never comes.
 */
async function endOf(
  started: Promise<unknown>,
  givenUp: AbortController,
  { reason }: AbortSignal,
): Promise<void> {
  const limit = setTimeout(() => givenUp.abort(reason), LOCK_LIMIT_MS)
  await started.catch(() => {})
  clearTimeout(limit)
}
/** Its input and output are the console. That is no session's terminal, so it can give it to one. */
async function startFirst(
  page: Page,
  process: PageProcess,
  { held }: OpenedTerminal,
  path: string,
  { args = [], cwd = "/", env = {}, graphics: session }: CommandOptions,
  graphics: GraphicsPrograms,
  wayOut: WayOut,
): Promise<void> {
  const screen = await held.opened
  const mustGoOn = (): void => held.mustGoOn()
  if (!screen) return mustGoOn()
  const side = await (await process.terminals()).programSide(screen, mustGoOn)
  try {
    const argv = [path].concat(args)
    const descriptors = [side, side, side] as const
    const gateway = await wayOut.open(page.ending.signal)
    const plan = { path, argv, env, cwd, descriptors, terminal: NONE, gateway }
    const program = await process.startFirst(plan, mustGoOn)
    // It is not started when the end of the runtime has begun.
    if (!program) return page.ending.mustGoOn()
    if (session) graphics.allow(session, program)
  } finally {
    await process.close(side)
  }
}

class Booted {
  private readonly result: Promise<BootOutcome>

  constructor(
    private readonly page: Page,
    private readonly kernel: PageOwner,
    private readonly terminals: BootedTerminals,
    /** Aborted when nobody waits for the kernel any more. */
    private readonly givenUp: AbortController,
    wayOut: WayOut,
  ) {
    this.result = this.live().finally(() => wayOut.close())
    // Whoever never reads it need not hear of a failure.
    this.result.catch(() => {})
  }
  /** Its terminals still have all that the programs have printed when it answers. */
  private async live(): Promise<BootOutcome> {
    const { outcome } = await this.whenOver()
    await this.terminals.drain()
    return outcome
  }
  private async whenOver(): Promise<End> {
    try {
      return await whenOver(this.kernel, { signal: this.givenUp.signal })
    } catch (error) {
      // Their readers hear that it is over too. Nobody waits for that: the kernel may never answer.
      void this.terminals.drain().catch(() => {})
      throw error
    }
  }
  handleWith(console: BootedSystem["console"]): BootedSystem {
    return Object.freeze<BootedSystem>({
      console,
      initImageGeneration: FIRST_IMAGE,
      result: this.result,
      openTerminal: (options) => {
        this.page.ending.mustGoOn()
        if (this.isOver) throw new Error("Booted system is stopped")
        return this.terminals.add(sizeOf(options)).handle
      },
      forceStop: () => this.stop(),
    })
  }
  private get isOver(): boolean {
    const { words, broken } = this.kernel
    return broken.found() !== undefined || Atomics.load(words, G.Over) !== Over.NO
  }
  private async stop(): Promise<BootOutcome> {
    if (!this.isOver) await stopByForce(this.kernel)
    return this.result
  }
  /** When the kernel can't be asked any more, nobody waits for its answer either. */
  async stopWithRuntime(): Promise<void> {
    try {
      await this.stop()
    } catch (error) {
      this.givenUp.abort(error)
      throw error
    }
  }
}

// Every start needs its files, and this waits for one, see `machine.ts`.
export { startMachine } from "../../own/machine.ts"
