/** A Worker for programs that ends by itself, as when the browser ends it. Nothing tells the page but its Web Lock. */
import type { Machine, StartMachine } from "../../../../../kernel/page/api/page.ts"
import { startMachine } from "../../../../../kernel/page/own/machine.ts"
import type { CommandResult, RunningCommand } from "../../../../../kernel/page/types/commands.ts"
import type { Runtime, RuntimeOptions } from "../../../../../runtime.ts"
import { P, ProcState } from "../../../../../kernel/tables/layout.ts"
import { DASH, ENV, type PageCase, sleep, textOf } from "../case.ts"
import { sh } from "./in-page.ts"
import { inVolume, leftBy, printed, until, withRuntime } from "./tools.ts"

export enum Order {
  Close = "close",
  Throw = "throw",
}
const KILLED = 137
const GO = "/tmp/go"
/** What a page may wait for in the queue until it has a Worker again. */
const SOON_MS = 5_000
const LOOP = ["-c", "while :; do :; done"]
/** Runs until the file is there. */
const WAIT = ["-c", `until test -e ${GO}; do :; done; echo through`]
/** Each of its threads writes its letter to a file until the program ends. */
const TICKING = "/usr/bin/ticking-threads"
const LETTERS = ["a", "b", "c", "d"]
const LETTERS_FILE = "/tmp/letters"
/** Mostly enough for a program to get its Worker. */
const PLACED_MS = 50
/** Long enough for a thread that goes on to write some. */
const TICKS_MS = 100

/** What the name of a Worker ends with that ends as soon as it can take programs. */
const SHORT_LIVED = " ends at once"
/** Pauses of 250 ms, 500 ms and 1 s fit into this time, and the next one doesn't. */
const LOSSES_MS = 3_000
const MOST_STARTS = 3

/**
 * The kernel's own Worker, which also does what the page tells it. The order is a message to this Worker alone: WebKit can end the
 * whole page when a Worker is ended before it has read one from a `BroadcastChannel`.
 */
const script = `import ${JSON.stringify(new URL("/worker.js", globalThis.location?.href ?? "http://nowhere").href)}
const say = globalThis.postMessage.bind(globalThis)
if (self.name.endsWith("${SHORT_LIVED}")) globalThis.postMessage = (message, more) => {
  say(message, more)
  if ("ready" in message) setTimeout(close, 1)
}
const receive = onmessage
onmessage = (event) => {
  const { order } = event.data
  if (order === undefined) return receive(event)
  if (order === "${Order.Close}") return close()
  throw new Error("broken on purpose")
}`
/** Starts Workers that do what they are told. They count from 0, in the order in which they come. */
export interface Breaker {
  /** What a runtime needs to have them. */
  readonly options?: RuntimeOptions
  readonly start?: StartMachine
  /** How many Workers can take programs, or could until they ended. */
  readonly ready: () => number
  tell(number: number, order: Order): void
  /** From now on each new Worker ends at once, or no longer. Answers how many there have been. */
  shorten(isShort: boolean): number
  end(): void
}
interface Breakable extends Breaker {
  readonly failures: string[]
  /** How many programs and threads this Worker has. */
  runsIn(number: number): number
}
function breakerInPage(): Breaker {
  const workers: Worker[] = []
  const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }))
  let [ready, end] = [0, ""]
  const program = (): Worker => {
    const worker = new Worker(url, { type: "module", name: `${workers.length}${end}` })
    workers.push(worker)
    worker.addEventListener("message", ({ data }) => void (ready += Number("ready" in data)))
    return worker
  }
  return {
    options: { workers: { program } },
    ready: () => ready,
    tell: (number, order) => workers[number]!.postMessage({ order }),
    shorten(isShort) {
      end = isShort ? SHORT_LIVED : ""
      return workers.length
    },
    end: () => URL.revokeObjectURL(url),
  }
}
/** `../node/host.ts` has another one, without a page. */
export const breaking = { begin: breakerInPage }
export async function withBreakable<T>(
  use: (runtime: Runtime, breakable: Breakable) => Promise<T>,
  more: RuntimeOptions = {},
): Promise<T> {
  const failures: string[] = []
  const breaker = breaking.begin()
  let machine: Machine | undefined
  const start: StartMachine = async (...given) =>
    (machine = await (breaker.start ?? startMachine)(...given))
  const runsIn = (number: number): number => {
    // A Worker can report ready before start returns. No program can run until then.
    if (machine === undefined) return 0
    const { kernel } = machine
    return Array.from({ length: kernel.procHigh }, (_, slot) => slot).filter(
      (slot) =>
        kernel.proc(slot, P.State) === ProcState.Running && kernel.proc(slot, P.Worker) === number,
    ).length
  }
  const onError = (error: unknown): void => void failures.push(String(error))
  try {
    return await withRuntime(
      { ...more, ...breaker.options, onError },
      (runtime) => use(runtime, { ...breaker, failures, runsIn }),
      start,
    )
  } finally {
    breaker.end()
  }
}
const lost = (number: number): string =>
  `Error: Worker ${number} has ended by itself, and its programs with it`
const spawn = (runtime: Runtime, script: readonly string[]) =>
  runtime.spawn(DASH, script, { env: ENV })
/** What comes of it, or that it isn't through in good time. */
async function inTime<T>(work: Promise<T>): Promise<T | "runs"> {
  const late = Promise.withResolvers<"runs">()
  const timer = setTimeout(() => late.resolve("runs"), SOON_MS)
  try {
    return await Promise.race([work, late.promise])
  } finally {
    clearTimeout(timer)
  }
}
export const endOf = (result: Promise<CommandResult>): Promise<unknown> =>
  inTime(result.then(({ exit }) => exit?.status))
/**
 * Runs this until each of these Workers has one of them. A Worker can take several before another one has woken up. Answers once it
 * is so, with what will come of them.
 */
async function runInEach(
  numbers: readonly number[],
  script: readonly string[],
  runtime: Runtime,
  { runsIn }: Breakable,
): Promise<{ readonly results: Promise<CommandResult>[] }> {
  const results: Promise<CommandResult>[] = []
  while (!numbers.every((number) => runsIn(number) > 0)) {
    results.push(runtime.run(DASH, script, { env: ENV }))
    await sleep(PLACED_MS)
  }
  return { results }
}
/** One that is told before it can take programs would end while it starts, which is another case. */
async function tellBusyWorker({ ready, runsIn, tell }: Breakable, order: Order): Promise<void> {
  if (!(await until(() => runsIn(0) > 0 && ready() > 0))) throw new Error("no program in Worker 0")
  tell(0, order)
}
const isLost = ({ failures }: Breakable): boolean => failures.includes(lost(0))
/** Ends a runtime after its only Worker was told to close, once `wait` is over. Answers whether the page had heard by then that it was gone. */
async function endBeside(
  heard: string[],
  wait?: (breakable: Breakable) => Promise<unknown>,
): Promise<boolean> {
  return withBreakable(async (runtime, breakable) => {
    const busy = spawn(runtime, LOOP)
    busy.result.catch(() => {})
    await busy.pid
    await tellBusyWorker(breakable, Order.Close)
    await wait?.(breakable)
    const hadEnded = isLost(breakable)
    await runtime.dispose()
    heard.push(...breakable.failures.filter((failure) => failure !== lost(0)))
    return hadEnded
  })
}
const pair = (runtime: Runtime) => [spawn(runtime, WAIT), spawn(runtime, WAIT)]
/** Afterwards there are two Workers that have nothing to do. */
async function warmTwo(runtime: Runtime, { ready }: Breakable): Promise<void> {
  const both = pair(runtime)
  await until(() => ready() >= 2)
  await sh(runtime, `echo >${GO}`)
  for (const { result } of both) await result
  await sh(runtime, `rm ${GO}`)
}
const lettersIn = async (runtime: Runtime): Promise<string> =>
  textOf((await runtime.filesystem.readFile(LETTERS_FILE)) ?? new Uint8Array())
async function allWrite(runtime: Runtime): Promise<boolean> {
  const letters = await lettersIn(runtime)
  return LETTERS.every((letter) => letters.includes(letter))
}
/** All its threads write, and `victim` has one of them. One Worker can take them all before the other has woken up. */
async function tickIn(
  victim: number,
  runtime: Runtime,
  { runsIn }: Breakable,
): Promise<RunningCommand> {
  for (;;) {
    const command = runtime.spawn(TICKING, [LETTERS_FILE], { env: ENV })
    await until(() => allWrite(runtime))
    if (runsIn(victim) > 0) return command
    await command.kill()
    await sh(runtime, `rm ${LETTERS_FILE}`)
  }
}
const lossOfThreads = (name: string, victim: number): PageCase => ({
  name: `when ${name} Worker of a program with threads ends by itself, its run ends and no thread goes on`,
  right: [KILLED, true, "next\n", [lost(victim)], {}],
  async got(place) {
    await place.runtime.dispose()
    const said: unknown[] = []
    const left = await leftBy(() =>
      withBreakable(async (runtime, breakable) => {
        await warmTwo(runtime, breakable)
        const { result } = await tickIn(victim, runtime, breakable)
        breakable.tell(victim, Order.Close)
        said.push(await endOf(result))
        const before = await lettersIn(runtime)
        await sleep(TICKS_MS)
        said.push((await lettersIn(runtime)) === before)
        said.push(await inTime(sh(runtime, "echo next")), breakable.failures)
      }),
    )
    return said.concat(left)
  },
})

export const lostCases: readonly PageCase[] = [
  {
    name: "when the only Worker ends by itself, its command ends too, and the next one runs in another Worker",
    right: [KILLED, "next\n", [lost(0)], {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(() =>
        withBreakable(async (runtime, breakable) => {
          const { failures, tell } = breakable
          await sh(runtime, "true")
          const { results } = await runInEach([0], LOOP, runtime, breakable)
          tell(0, Order.Close)
          said.push(await Promise.race(results.map(endOf)))
          said.push(await inTime(sh(runtime, "echo next")), failures)
        }),
      )
      return said.concat(left)
    },
  },
  {
    name: "when each new Worker ends by itself at once, few are started, and commands go on once one stays",
    right: [true, true, [lost(0)], {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(() =>
        withBreakable(async (runtime, { failures, tell, shorten }) => {
          await sh(runtime, "true")
          const before = shorten(true)
          tell(0, Order.Close)
          await sleep(LOSSES_MS)
          const starts = shorten(false) - before
          said.push(starts > 0 && starts <= MOST_STARTS)
          // The last one of them may still take a command with it.
          const next = async (): Promise<boolean> => (await sh(runtime, "echo next")) === "next\n"
          said.push(await until(next), failures)
        }),
      )
      return said.concat(left)
    },
  },
  {
    name: "when one of two Workers ends by itself, the program in the other one goes on",
    right: [KILLED, ["0 through\n", `${KILLED} `], [lost(1)], {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(() =>
        withBreakable(async (runtime, breakable) => {
          const { failures, tell } = breakable
          await warmTwo(runtime, breakable)
          const { results } = await runInEach([0, 1], WAIT, runtime, breakable)
          tell(1, Order.Close)
          said.push(await Promise.race(results.map(endOf)))
          await sh(runtime, `echo >${GO}`)
          const ends = (await Promise.all(results)).map(
            ({ exit, stdout }) => `${exit?.status} ${textOf(stdout.bytes)}`,
          )
          said.push(Array.from(new Set(ends)).toSorted(), failures)
        }),
      )
      return said.concat(left)
    },
  },
  lossOfThreads("the first", 0),
  lossOfThreads("another", 1),
  {
    name: "when a Worker ends by itself while its programs write, their files stay whole and are saved",
    right: [KILLED, "whole\n", "whole\n", [lost(0)]],
    async got(place) {
      await place.runtime.dispose()
      const lines = "/work/lines"
      const check = `[ -s ${lines} ] && ! grep -v '^line$' ${lines} >/dev/null && echo whole`
      const said = await withBreakable(async (runtime, breakable) => {
        // Start the writer as the first command so it has Worker 0 to itself.
        const busy = spawn(runtime, ["-c", `while :; do echo line >>${lines}; done`])
        const wrote = async () => ((await runtime.filesystem.stat(lines))?.size ?? 0) > 0
        if (!(await until(wrote))) throw new Error("the writer did not write a line")
        await tellBusyWorker(breakable, Order.Close)
        return [await endOf(busy.result), await sh(runtime, check), breakable.failures]
      }, inVolume("lost-files"))
      const [end, whole, failures] = said
      return [end, whole, await printed("lost-files", check), failures]
    },
  },
  {
    name: "a runtime that ends in the moment in which a Worker does ends as always",
    // The first Worker still ran, and the page had heard of the end of the last one.
    right: [[], [false, true], {}],
    async got(place) {
      await place.runtime.dispose()
      const heard: string[] = []
      const hadEnded: boolean[] = []
      const left = await leftBy(async () => {
        hadEnded.push(await endBeside(heard))
        // The browser may be done with it, or have just begun.
        for (const ms of [1, 2, 3]) await endBeside(heard, () => sleep(ms))
        hadEnded.push(await endBeside(heard, (breakable) => until(() => isLost(breakable))))
      })
      return [heard, hadEnded, left]
    },
  },
  {
    name: "a Worker that breaks down and goes on is reported, and its programs go on",
    right: [["through\n"], 1, true, {}],
    async got(place) {
      await place.runtime.dispose()
      const said: unknown[] = []
      const left = await leftBy(() =>
        withBreakable(async (runtime, breakable) => {
          const { failures } = breakable
          await sh(runtime, "true")
          const { results } = await runInEach([0], WAIT, runtime, breakable)
          await tellBusyWorker(breakable, Order.Throw)
          if (!(await until(() => failures.length > 0))) throw new Error("no error from Worker 0")
          await runtime.filesystem.writeFile(GO, "")
          // Any of the waiting shells could be in Worker 0. Check them all.
          const outputs = (await Promise.all(results)).map(({ stdout }) => textOf(stdout.bytes))
          said.push(Array.from(new Set(outputs)), failures.length)
          said.push(failures[0]!.includes("broken on purpose"))
        }),
      )
      return said.concat(left)
    },
  },
]
