/** The first command that somebody types in a page, step by step, and what it gains when programs are made ready before. */
import type { Runner } from "./driver.ts"
import type { Host } from "./host.ts"
import { prompts } from "./prompt.ts"

export interface Ahead {
  /** Programs to compile once the prompt is there. */
  readonly compile: readonly string[]
  /** And those to make an instance of. */
  readonly instance: readonly string[]
  /** How long the user takes to type each line. */
  readonly restMs: number
  readonly lines: number
}
/** An engine call that took a part of the first line's time, from when the line was typed. */
interface Step {
  readonly what: string
  readonly from: number
  readonly ms: number
}
export interface FirstLine {
  /** From each line to the next prompt. */
  readonly linesMs: readonly number[]
  /** The engine's part of the first one. */
  readonly steps: readonly Step[]
  /** How long the programs took to get ready, and for how much of it this Worker could do nothing else. */
  readonly aheadMs: number
  readonly aheadBusyMs: number
}

const steps: Step[] = []
const note = (what: string, from: number): void => void steps.push({ what, from, ms: performance.now() - from })
/** Only for this measurement: watch what the kernel asks of the engine. */
function watchEngine(): void {
  const { compile, Instance } = WebAssembly
  Object.assign(WebAssembly, {
    async compile(source: Uint8Array<ArrayBuffer>) {
      const from = performance.now()
      const module = await compile(source)
      note("compile", from)
      return module
    },
  })
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args: [WebAssembly.Module, WebAssembly.Imports]) {
      const from = performance.now()
      const made = new target(...args)
      note("instance", from)
      return made
    },
  })
}

export async function firstLine(host: Host & Runner, line: string, { compile, instance, restMs, lines }: Ahead): Promise<FirstLine> {
  watchEngine()
  let aheadMs = 0
  let aheadBusyMs = 0
  const getReady = async (): Promise<void> => {
    const from = performance.now()
    // The longest time between two turns of the event loop is not enough here: many short stops add up.
    let last = from
    const beat = setInterval(() => {
      const now = performance.now()
      aheadBusyMs += Math.max(0, now - last - BEAT_MS)
      last = now
    }, BEAT_MS)
    for (const name of compile) await host.preload(name)
    for (const name of instance) host.slots.give(host.instances.untracked(await host.programFor(name)))
    aheadMs = performance.now() - from
    clearInterval(beat)
    await new Promise((resolve) => setTimeout(resolve, 0))
    host.slots.tidy()
  }
  let typedAt = 0
  const linesMs = await prompts(host, line, lines, restMs, async () => {
    if (compile.length + instance.length > 0) await getReady()
    steps.length = 0
    typedAt = performance.now() + restMs
  })
  const first = steps.filter(({ from }) => from < typedAt + linesMs[0]! + restMs / 2)
  return { linesMs, steps: first.map(({ what, from, ms }) => ({ what, from: from - typedAt, ms })), aheadMs, aheadBusyMs }
}
const BEAT_MS = 5
