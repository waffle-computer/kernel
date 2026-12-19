import { isJavaScriptCore } from "../proc/intrinsics/sleep.js"
import { Signal } from "../proc/types.js"
import { defineProgramPackage, installPrograms } from "../programs/index.js"
import { ASLEEP } from "./fixtures/heavy-heap-channel.js"
import { call, DROP, guestModule, i32, spawnImport, wait32 } from "./threads-guest-module.js"
import { createThreadRuntime } from "./threads-runtime-host.js"
import { until } from "./threads-runtime-regression-controls.js"

const PROGRAM = "/bin/sleeper"
const SLEEPERS = 4
/** WebKit keeps only a few fast memories. A page that makes more collects garbage at once. */
const MEMORIES = 12
const LIVE_OBJECTS = 300_000
const NEVER = 400
/** The root directory, the first descriptor after the three streams. */
const ROOT = 3
const CHDIR = 1

/** Waits for a word that nobody changes: it sleeps until it is killed. */
const sleeper = guestModule({
  imports: [spawnImport, { module: "runtime_fs", name: "fchdir", params: [0x7f] }],
  initial: i32(ROOT).concat(call(CHDIR), DROP, wait32(NEVER)),
})

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface SleepingWorkersRound {
  readonly isJavaScriptCore: boolean
  /** The page's longest pause, in milliseconds. */
  readonly pause: number
  /** How long each Worker asked to sleep. */
  readonly sleeps: readonly string[]
  readonly errors: readonly string[]
}

async function start() {
  const live = Array.from({ length: LIVE_OBJECTS }, (_, index) => ({ index, list: [index] }))
  const errors: string[] = []
  const worker = new URL("/heavy-heap-worker.js", location.href)
  const runtime = createThreadRuntime(false, errors, undefined, worker)
  const programs = [{ path: PROGRAM, source: () => Promise.resolve(sleeper) }]
  await installPrograms(runtime, [defineProgramPackage({ name: "sleeper", programs })])
  return { live, errors, runtime }
}
let page: ReturnType<typeof start> | undefined

/**
 * @browserEntry The page collects garbage while programs sleep in their Workers. If a sleeping
 * Worker holds up that collection, the page stands still and this never returns.
 */
export async function sleepingWorkersRound(): Promise<SleepingWorkersRound> {
  const { runtime, errors } = await (page ??= start())
  const sleeps: string[] = []
  const asleep = new BroadcastChannel(ASLEEP)
  asleep.addEventListener("message", ({ data }: MessageEvent<string>) => sleeps.push(data))
  const commands = Array.from({ length: SLEEPERS }, () => runtime.spawn(PROGRAM, []))
  await until(() => sleeps.length === SLEEPERS, "every program to sleep")
  let longest = 0
  const held: WebAssembly.Memory[] = []
  for (let index = 0; index < MEMORIES; index++) {
    const begin = performance.now()
    held.push(new WebAssembly.Memory({ initial: 1, maximum: 16 }))
    longest = Math.max(longest, performance.now() - begin)
    await pause(1)
  }
  await Promise.all(commands.map((command) => command.signal(Signal.SIGKILL)))
  await Promise.all(commands.map((command) => command.result))
  asleep.close()
  return { isJavaScriptCore, pause: Math.round(longest), sleeps, errors }
}
