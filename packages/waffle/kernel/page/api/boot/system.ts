/** A booted system: its process number 1, its terminals and its end. */
import { G, type Kernel, NONE, Over } from "../../../core.ts"
import { AsRoot } from "../../own/as-root.ts"
import { makeConsole } from "../../own/console.ts"
import type { PageProcess } from "../../own/process.ts"
import type { Size } from "../../own/terminals.ts"
import { type End, stopByForce, whenOver } from "../../over.ts"
import type { BootedSystem, BootOutcome } from "../../types/boot.ts"
import type { CommandOptions } from "../../types/commands.ts"
import type { Page } from "../page.ts"
import { sizeOf } from "../terminals/size.ts"
import { BootedTerminals, type OpenedTerminal } from "./terminals.ts"

/** The program that a system begins with is the first one of its process. */
const FIRST_IMAGE = 1

export async function bootSystem(
  page: Page,
  executable: string,
  command: CommandOptions,
  size: Size,
): Promise<BootedSystem> {
  const terminals = new BootedTerminals(page)
  const console = terminals.add(size)
  const start = async (): Promise<Kernel> => {
    await page.installed
    const { kernel, files, process } = await page.started
    await makeConsole(new AsRoot(files))
    await startFirst(page, process, console, executable, command)
    return kernel
  }
  const starting = start()
  // From before the start on, because the runtime may end in the middle of it.
  let system: Booted | undefined
  const started = starting.then((kernel) => (system = new Booted(page, kernel, terminals)))
  page.ending.onClose(async () => {
    await started.catch(() => {})
    await system?.stopWithRuntime()
  })
  try {
    return (await started).handleWith(console.handle)
  } catch (error) {
    // Why the start failed counts, and not what goes wrong here.
    await terminals.drain().catch(() => {})
    throw error
  }
}
/** Its input and output are the console. That is no session's terminal, so it can give it to one. */
async function startFirst(
  page: Page,
  process: PageProcess,
  { held }: OpenedTerminal,
  path: string,
  { args = [], cwd = "/", env = {} }: CommandOptions,
): Promise<void> {
  const screen = await held.opened
  const mustGoOn = (): void => held.mustGoOn()
  if (!screen) return mustGoOn()
  const side = await (await process.terminals()).programSide(screen, mustGoOn)
  try {
    const argv = [path].concat(args)
    const plan = { path, argv, env, cwd, descriptors: [side, side, side], terminal: NONE } as const
    const program = await process.startFirst(plan, mustGoOn)
    // It is not started when the end of the runtime has begun.
    if (!program) page.ending.mustGoOn()
  } finally {
    await process.close(side)
  }
}

class Booted {
  private readonly givenUp = new AbortController()
  private readonly result: Promise<BootOutcome>

  constructor(
    private readonly page: Page,
    private readonly kernel: Kernel,
    private readonly terminals: BootedTerminals,
  ) {
    this.result = this.live()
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
    return Atomics.load(this.kernel.words, G.Over) !== Over.NO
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
