/** An application's page: it makes a runtime on the new kernel and uses nothing but its calls. */
import type { KernelRuntime, Machine, StartMachine } from "../../packages/waffle/kernel/page/api/page.ts"
import { createRuntime } from "../../packages/waffle/kernel/page/api/start.ts"

const SH = "/usr/bin/dash"
const MIB = 1024 * 1024
const LARGE = 16 * MIB
const COMMANDS = 30
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const textOf = (bytes: Uint8Array): string => decoder.decode(bytes)
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

let runtime: KernelRuntime
/** For a look at the tables when something hangs: the last two, as one case has two runtimes one after the other. */
const machines: Machine[] = []
const start: StartMachine = async (options, onError) => {
  const { startMachine } = await import("../../packages/waffle/kernel/page/own/machine.ts")
  step("start")
  const machine = await startMachine(options, onError)
  step("started")
  machines.splice(0, machines.length - 1)
  machines.push(machine)
  return machine
}
/** How far a case has got, and when, in ms. */
const steps: string[] = []
const step = (name: string): void => void steps.push(`${name} ${Math.round(performance.now())}`)
const whereabouts = (): unknown => ({ now: Math.round(performance.now()), steps, tables: machines.map(({ kernel }) => kernel.describe()) })
const KILLS = 40
const sh = (script: string, options = {}) => runtime.run(SH, ["-c", script], { env: { PATH: "/usr/bin:/bin" }, ...options })

/** Each answers what the driver compares. */
const cases: Record<string, () => Promise<unknown>> = {
  async output() {
    const { exit, stdout, stderr } = await sh("echo out; echo bad >&2; exit 3")
    return [exit, textOf(stdout.bytes), textOf(stderr.bytes)]
  },
  async pipeline() {
    const { stdout } = await sh("cat | cat | wc -c", { stdin: encoder.encode("hello") })
    return textOf(stdout.bytes).trim()
  },
  async failures() {
    const { exit } = await runtime.run("/usr/bin/none")
    return exit
  },
  async "kill of a pipeline"() {
    const chunk = Promise.withResolvers<void>()
    const running = runtime.spawn(SH, ["-c", "echo on; while :; do :; done | cat"], {
      env: { PATH: "/usr/bin:/bin" },
      stdout: { onChunk: (): undefined => void chunk.resolve() },
    })
    await chunk.promise
    const { exit, stopRequested } = await running.kill()
    return [exit, stopRequested]
  },
  /** Each at another moment of its start. */
  async "kills at any moment"() {
    for (let i = 0; i < KILLS; i++) {
      const running = runtime.spawn(SH, ["-c", "echo on; while :; do :; done | cat"], { env: { PATH: "/usr/bin:/bin" } })
      await new Promise((resolve) => setTimeout(resolve, i / 4))
      const { stopRequested } = await running.kill()
      if (stopRequested !== "kill") return i
    }
    return KILLS
  },
  /** The first start of a program while another one computes without a pause. */
  async "a first start beside a busy one"() {
    const busy = runtime.spawn(SH, ["-c", "echo on; while :; do :; done"], { env: { PATH: "/usr/bin:/bin" } })
    const from = performance.now()
    const { stdout } = await runtime.run("/usr/bin/seq", ["3"])
    console.log(`seq started and ended after ${Math.round(performance.now() - from)} ms`)
    await busy.kill()
    return textOf(stdout.bytes)
  },
  async "a callback that throws"() {
    let left = 10
    const onChunk = (): undefined => {
      if (--left === 0) throw new Error("enough")
    }
    return sh("while :; do echo y; done", { stdout: { onChunk } }).then(() => "it went on", messageOf)
  },
  async "files both ways"() {
    const { filesystem } = runtime
    await filesystem.mkdirp("/tmp/both")
    await filesystem.writeFile("/tmp/both/in", "from the page")
    // Programs aren't root, and the page made the directory.
    const { stdout } = await sh("cat /tmp/both/in; echo from a program > /tmp/out")
    return [textOf(stdout.bytes), await filesystem.readText("/tmp/out")]
  },
  async watching() {
    const seen = Promise.withResolvers<string | null>()
    const watch = runtime.filesystem.watch("/tmp", {
      onBatch: ({ events }) => {
        const mine = events.find(({ name }) => name === "watched")
        if (mine) seen.resolve(mine.name)
      },
    })
    // Only what happens after the kernel knows of the watch counts.
    const writes = (async () => {
      for (let isSeen = false; !isSeen;) {
        await sh("echo 1 > /tmp/watched")
        isSeen = await Promise.race([seen.promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(resolve, 20, false))])
      }
    })()
    const name = await seen.promise
    await writes
    watch.close()
    await watch.closed
    return name
  },
  async "many at once"() {
    const all = await Promise.all(Array.from({ length: COMMANDS }, (_, at) => sh(`echo ${at}`)))
    return all.every(({ stdout }, at) => textOf(stdout.bytes) === `${at}\n`)
  },
  async "much through the page"() {
    const stdin = new Uint8Array(LARGE).map((_, at) => at % 251)
    let count = 0
    let isRight = true
    const onChunk = (bytes: Uint8Array): undefined => {
      isRight &&= bytes.every((byte, at) => byte === (count + at) % 251)
      count += bytes.length
    }
    await runtime.run("/usr/bin/cat", [], { stdin, stdout: { limitBytes: 0, onChunk } })
    return [count, isRight]
  },
}
/** Files are there again in the next runtime, and the first one ends what still runs. */
async function twice(): Promise<unknown> {
  const name = `api-${Math.random()}`
  const options = { filesystem: { storage: "opfs", name } } as const
  steps.length = 0
  const first = createRuntime(options, start)
  await first.filesystem.writeFile("/kept", "before")
  step("written")
  first.onDispose(async () => {
    step("hook")
    await first.filesystem.writeFile("/last", "in a hook")
    step("hook over")
  })
  const endless = first.run(SH, ["-c", "while :; do :; done"]).then(() => "it ended", messageOf)
  await first.dispose()
  step("first over")
  const second = createRuntime(options, start)
  const kept = [await second.filesystem.readText("/kept"), await second.filesystem.readText("/last")]
  step("read")
  await second.dispose()
  step("second over")
  return [await endless, kept]
}
/** How long a page's first command takes, and the next ones: milliseconds. */
async function times(): Promise<unknown> {
  const from = performance.now()
  runtime = createRuntime({}, start)
  await sh("echo hi")
  const first = performance.now() - from
  const next: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    await runtime.run("/usr/bin/echo")
    next.push(performance.now() - start)
  }
  return { first, next: next.toSorted((a, b) => a - b)[next.length >> 1] }
}
Object.assign(globalThis, {
  lab: (name: string): Promise<unknown> => {
    if (name === "tables") return Promise.resolve(whereabouts())
    if (name === "times") return times()
    return name === "twice" ? twice() : cases[name]!()
  },
})
