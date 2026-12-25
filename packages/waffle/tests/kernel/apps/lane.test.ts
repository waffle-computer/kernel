/** A command whose first program has an adapter: which file that is, and what happens when it can't run. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import type { NumberedAdapter } from "../../../kernel/lane/adapters.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import type { RunnerStart } from "../../../kernel/lane/lane-host.ts"
import {
  Bell,
  L,
  makeBell,
  REASON_BYTES,
  ring,
  Special,
  Turn,
} from "../../../kernel/lane/layout.ts"
import type { RefusedStart, RunnerInit, Starting } from "../../../kernel/lane/messages.ts"
import { LANES } from "../../../kernel/core.ts"
import { loadImage } from "../../../kernel/late/system-image.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import type { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { bootWith } from "../check.ts"
import {
  appCount,
  Errno,
  Files,
  exited,
  Job,
  type Kernel,
  type KernelLayout,
  newStat,
  NONE,
  OpenFlag,
  P,
  ROOT_INO,
  Signal,
  signaled,
  startErrnoOf,
} from "../core.ts"
import { SCRATCH } from "../places.ts"
import { build, call, constant, DROP, type Import } from "../worker/module.ts"
import { ending, OTHER } from "./one-file/programs.ts"
import type { FromLane, ToLane } from "./lane-worker.ts"
import { pageOn } from "./page.ts"

const HANG_MS = 20_000
const CANNOT_START = 126
/** How the played program ends. */
const SEVEN = 7
/** Somebody else who has the same files. */
const OTHER_WORKER = 3
/** Long enough for a start that should not happen to happen. */
const SETTLE_MS = 40
/** Two things that happen at once come in both orders. */
const ROUNDS = 20
const LANE = "/usr/bin/lane"
const ROWS = [{ id: "lane", path: LANE, aliases: [] }]
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })
const EXEC: Import = { module: "runtime_proc", name: "exec", params: [I32, I32], results: [I32] }
/** Goes on as `LANE`: a record with the addresses of its path, its arguments and its environment. */
const GOES_ON = build({
  imports: [EXEC],
  functions: [{ code: constant(0).concat(constant(12), call(0), DROP), export: "_start" }],
  data: [
    { at: 0, bytes: new Uint8Array(new Uint32Array([64, 32, 40, 0]).buffer) },
    { at: 32, bytes: new Uint8Array(new Uint32Array([64, 0, 0]).buffer) },
    { at: 64, bytes: new TextEncoder().encode(`${LANE}\0`) },
  ],
})

const folder = await mkdtemp(`${SCRATCH}/kernel-lanes-`)
afterAll(() => rm(folder, { recursive: true }))
await Bun.write(`${folder}/lane.wasm`, NOTHING)
let worker: Worker | undefined
afterEach(() => worker?.terminate())

/** A program without an adapter, which ends with `OTHER`. */
const PLAIN = "/usr/bin/plain"
const ADAPTER: NumberedAdapter = { number: 1, url: "/adapter.js", connects: false }
const CONNECTED: NumberedAdapter = { ...ADAPTER, connects: true }

/** What the page does when it is asked for a Worker. */
interface Plan {
  readonly Files?: typeof Files
  /** Those that it has told of by then. */
  readonly adapters?: readonly NumberedAdapter[]
  readonly isSlow?: boolean
  readonly isStuck?: boolean
  readonly wanted: (page: Told, number: number, init: RunnerInit) => void
  /** A program waits for a port. */
  readonly starting?: () => void
}
interface Told {
  /** Without the ring that tells of it. */
  post(message: ToLane): void
  send(message: ToLane): void
}
/** The program is there, and is given to Worker 0. Then another spare one is wanted, and 0 turns out to be lost. */
const LOST_WITH_PROGRAM: Plan = {
  wanted: ({ send }, number) => number === 1 && send({ lost: 0 }),
}
/** Nobody has compiled the program yet, and each Worker is lost at once. */
const LOST_BEFORE_PROGRAM: Plan = {
  isSlow: true,
  wanted: ({ send }, lost) => send({ lost }),
}
const NEVER: Plan = { wanted: () => {} }

/** `early` is a program that this Worker is given before it exists, and `between` is done meanwhile. */
async function open(
  { adapters = [ADAPTER], isSlow, isStuck, wanted, starting = () => {}, Files: OwnFiles }: Plan,
  early?: string,
  between?: (host: SuspendHost) => void,
) {
  const bell = { worker: LANES, words: new Int32Array(makeBell()) }
  const image = await loadImage(ROWS, async () => NOTHING)
  const lane = new Worker(new URL("./lane-worker.ts", import.meta.url))
  worker = lane
  const told: Told = {
    post: (message) => lane.postMessage(message),
    send(message) {
      told.post(message)
      host.kernel.wakeWorker(LANES)
    },
  }
  const host = await bootWith(ROWS, (id) => `${folder}/${id}.wasm`, undefined, {
    bell,
    lanes: ["lane"],
    image,
    diagnostic: () => {},
    Files: OwnFiles,
  })
  host.files.putNow("/goes-on", GOES_ON, 0o755)
  host.files.putNow(PLAIN, ending(OTHER), 0o755)
  const broken = Promise.withResolvers<never>()
  const up = Promise.withResolvers<void>()
  const refused: RefusedStart[] = []
  /** Programs that wait for a port, and Workers that nobody needs any more, in their order. */
  const news: (Starting | number)[] = []
  lane.onerror = ({ message }) => broken.reject(new Error(message))
  lane.onmessage = ({ data }: MessageEvent<FromLane>) => {
    if ("failed" in data) return broken.reject(new Error(data.failed))
    if ("refused" in data) return void refused.push(data.refused)
    if ("starting" in data) {
      news.push(data.starting)
      return starting()
    }
    if ("spent" in data) return void news.push(data.spent)
    up.resolve()
    wanted(told, data.wanted, data.init)
  }
  const { memory, at } = host.kernel
  const page = pageOn(host)
  const pid = early === undefined ? NONE : page.start(early)
  // Worker 0 gives it away, and that rings.
  while (early !== undefined && Atomics.load(bell.words, Bell.Rings) === 0) await Bun.sleep(1)
  between?.(host)
  lane.postMessage({ memory, at, bell, image, adapters, isSlow, isStuck } satisfies ToLane)
  await Promise.race([up.promise, broken.promise])
  return {
    ...page,
    ...told,
    pid,
    refused,
    /** All of them until this Worker is not needed any more. */
    async newsUntil(runner: number): Promise<readonly (Starting | number)[]> {
      while (!news.includes(runner)) await Promise.race([Bun.sleep(1), broken.promise])
      return news.splice(0)
    },
    ended: () => Promise.race([page.ended(), broken.promise]),
  }
}

/** The Worker of a program, played by this thread. `says` is its first word, and what it does afterwards. */
function played(says: (caller: Caller, start: RunnerStart) => void): Plan["wanted"] {
  return (_, _number, { lane, port }) => {
    port.onmessage = ({ data }: MessageEvent<RunnerStart>) => {
      const caller = new Caller(lane, new Guest())
      caller.imports([], NO_STRINGS, NO_STRINGS)
      try {
        says(caller, data)
      } catch (error) {
        if (error !== LEAVE) throw error
      }
    }
  }
}
function slotOf(kernel: Kernel, pid: number): number {
  const slots = Array.from({ length: kernel.at.processes }, (_, slot) => slot)
  return slots.find((each) => kernel.proc(each, P.Pid) === pid)!
}
const REASON = "Error: its module is not there"
const REFUSING: Plan = { wanted: played((caller) => caller.refuse(REASON)) }

test(
  "the Worker of a program gets the address of its adapter, and the path that it was started by",
  async () => {
    const seen: RunnerStart[] = []
    const { start, ended, refused, host, newsUntil } = await open({
      wanted: played((caller, given) => {
        seen.push(given)
        caller.begins()
        caller.end(0, SEVEN)
      }),
    })
    host.files.symlink(LANE, ROOT_INO, "/link")
    const pid = start("/link")
    expect(await ended()).toEqual([pid, exited(SEVEN)])
    expect(seen.map(({ name, adapter }) => [name, adapter])).toEqual([["/link", ADAPTER]])
    expect(refused).toEqual([])
    // It asks for no port.
    expect(await newsUntil(0)).toEqual([0])
  },
  HANG_MS,
)
test(
  "a command whose adapter fails could not begin, and the page hears why",
  async () => {
    const { start, ended, refused, kernel } = await open(REFUSING)
    const pid = start(LANE)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.NOEXEC])
    expect(refused).toEqual([{ program: LANE, adapter: ADAPTER.number, why: REASON }])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "a command that goes on as a program whose adapter fails had begun",
  async () => {
    const { start, ended, refused, kernel } = await open(REFUSING)
    const pid = start("/goes-on")
    expect(await ended()).toEqual([pid, exited(CANNOT_START)])
    expect(refused.map(({ why }) => why)).toEqual([REASON])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "a program that is killed in the moment in which its adapter fails is reported as killed",
  async () => {
    const { start, ended, kernel } = await open({
      wanted: (_, _number, { lane, port }) => {
        const words = new Int32Array(lane.control)
        port.onmessage = () => {
          kernel.kill(running, Signal.KILL)
          // Not with `refuse`, which would wait here for ever when the kill is seen first.
          words[L.Import] = Special.Refuses
          words[L.Args] = 0
          Atomics.store(words, L.Turn, Turn.Kernel)
          ring(new Int32Array(lane.bell))
        }
      },
    })
    let running = NONE
    for (let round = 0; round < ROUNDS; round++) {
      running = start(LANE)
      expect(await ended()).toEqual([running, signaled(Signal.KILL)])
    }
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "a program that is killed while its file is read leaves nothing counted",
  async () => {
    const { start, ended, kernel } = await open({ ...NEVER, isStuck: true }, undefined, (host) => {
      const { files, image } = host
      const stat = newStat()
      files.actFor(0, 0)
      files.stat(ROOT_INO, PLAIN, true, stat)
      image.adapted.add(stat, ADAPTER.number)
    })
    const before = kernel.memoryHeld()
    const pid = start(PLAIN)
    while (kernel.memoryHeld() === before) await Bun.sleep(1)
    kernel.kill(pid, Signal.KILL)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(kernel.memoryHeld()).toBe(before)
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "the reason has a limit, and no program can say one once it has begun",
  async () => {
    const said = ["x".repeat(REASON_BYTES * 2), REASON]
    let starts = 0
    const { start, ended, refused } = await open({
      wanted: played((caller) => {
        if (starts++ === 1) caller.begins()
        caller.refuse(said[starts - 1]!)
      }),
    })
    start(LANE)
    await ended()
    expect(refused.map(({ why }) => why)).toEqual(["x".repeat(REASON_BYTES)])
    start(LANE)
    await ended()
    expect(refused.length).toBe(1)
  },
  HANG_MS,
)
test(
  "a program waits for the address of its adapter, which can come after it",
  async () => {
    const seen: string[] = []
    const { start, ended, send, kernel } = await open({
      adapters: [],
      wanted: played((caller, { adapter }) => {
        seen.push(adapter.url)
        caller.begins()
        caller.end(0, 0)
      }),
    })
    const pid = start(LANE)
    const slot = slotOf(kernel, pid)
    // The Worker that answers closes the file once the program is compiled.
    while (kernel.proc(slot, P.Worker) !== LANES || kernel.proc(slot, P.Program) !== 0)
      await Bun.sleep(1)
    await Bun.sleep(SETTLE_MS)
    expect(seen).toEqual([])
    send({ adapter: ADAPTER })
    expect(await ended()).toEqual([pid, exited(0)])
    expect(seen).toEqual([ADAPTER.url])
  },
  HANG_MS,
)
/** Before the first start opens its file, which it has only looked at by its name, the two programs change places. */
class SwappingFiles extends Files {
  private isSwapped = false
  override open(...given: Parameters<Files["open"]>): number {
    const [, path, flags] = given
    // Whoever makes the files opens them too, but not like a start.
    if (!this.isSwapped && flags === OpenFlag.PATH && [LANE, PLAIN].includes(path)) this.swap()
    return super.open(...given)
  }
  private swap(): void {
    this.isSwapped = true
    const { memory, at } = this
    const other = new Files(memory, at as KernelLayout, OTHER_WORKER)
    const moves = [
      [LANE, "/aside"],
      [PLAIN, LANE],
      ["/aside", PLAIN],
    ] as const
    for (const [from, to] of moves) expect(other.rename(ROOT_INO, from, ROOT_INO, to)).toBe(0)
  }
}
test.each([
  ["gets one", PLAIN, SEVEN, [PLAIN]],
  ["loses it", LANE, OTHER, []],
])(
  "a name that %s between the look at it and the start stands for what is opened",
  async (_, path, status, adapted) => {
    const seen: string[] = []
    const { start, ended } = await open({
      Files: SwappingFiles,
      wanted: played((caller, { name }) => {
        seen.push(name)
        caller.begins()
        caller.end(0, SEVEN)
      }),
    })
    const pid = start(path)
    expect(await ended()).toEqual([pid, exited(status)])
    expect(seen).toEqual(adapted)
  },
  HANG_MS,
)
test(
  "a program doesn't start when somebody writes to its file on the way to the Worker that would start it",
  async () => {
    const { pid, ended, kernel } = await open(
      NEVER,
      LANE,
      ({ files }) => void files.putNow(LANE, NOTHING, 0o755),
    )
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.NOEXEC])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command says that it could not begin when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel, newsUntil } = await open(plan)
    const pid = start(LANE)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.AGAIN])
    expect(appCount(kernel, pid)).toBe(0)
    expect(kernel.audit()).toEqual([])
    // It may only have had an error, and is still there.
    expect(await newsUntil(0)).toContain(0)
  },
  HANG_MS,
)
test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command that goes on as such a program had begun, when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel } = await open(plan)
    const pid = start("/goes-on")
    expect(await ended()).toEqual([pid, exited(CANNOT_START)])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
test(
  "the page hears which process waits for a port, and of a program that an `exec` starts there too",
  async () => {
    const { start, ended, newsUntil, kernel, self } = await open({
      adapters: [CONNECTED],
      wanted: played((caller) => {
        caller.begins()
        caller.end(0, 0)
      }),
    })
    for (const [runner, path] of [LANE, "/goes-on"].entries()) {
      const pid = start(path)
      await ended()
      const parentPid = kernel.proc(self, P.Pid)
      const starting = { runner, adapter: CONNECTED.number, pid, parentPid }
      expect(await newsUntil(runner)).toEqual([starting, runner])
    }
  },
  HANG_MS,
)
test(
  "a program that is killed while it waits for its port ends at once, and so does its Worker",
  async () => {
    const asked = Promise.withResolvers<void>()
    const { start, ended, newsUntil, kernel } = await open({
      ...NEVER,
      adapters: [CONNECTED],
      starting: asked.resolve,
    })
    const pid = start(LANE)
    await asked.promise
    kernel.kill(pid, Signal.KILL)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(await newsUntil(0)).toEqual([expect.objectContaining({ pid }), 0])
    expect(kernel.audit()).toEqual([])
  },
  HANG_MS,
)
/** Begins, and makes no call after that. */
const computing = (isThere: () => void): Plan => ({
  adapters: [CONNECTED],
  wanted: played((caller) => {
    caller.begins()
    isThere()
  }),
})
const waiting = (isThere: () => void): Plan => ({
  ...NEVER,
  adapters: [CONNECTED],
  starting: isThere,
})
test.each([
  ["waits for its port", waiting],
  ["computes", computing],
] satisfies [string, typeof computing][])(
  "a program that %s ends when the page has ended its Worker",
  async (_, planOf) => {
    const there = Promise.withResolvers<void>()
    const { start, ended, send, newsUntil, kernel } = await open(planOf(there.resolve))
    const pid = start(LANE)
    await there.promise
    // The Worker that answers has nothing to do now, and sleeps.
    await Bun.sleep(SETTLE_MS)
    send({ killed: 0 })
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(await newsUntil(0)).toEqual([expect.objectContaining({ pid }), 0])
    expect(kernel.audit()).toEqual([])
    // There is none with this number any more.
    send({ killed: 0 })
  },
  HANG_MS,
)
test(
  "the Worker that answers hears the page also when the message comes after the ring that tells of it",
  async () => {
    const there = Promise.withResolvers<void>()
    const { start, ended, post, host } = await open(computing(there.resolve))
    const pid = start(LANE)
    await there.promise
    await Bun.sleep(SETTLE_MS)
    host.kernel.wakeWorker(LANES)
    // It has looked for the message by now, and found none.
    await Bun.sleep(SETTLE_MS)
    post({ killed: 0 })
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
  },
  HANG_MS,
)
test(
  "a program that this Worker was given before it was there is found without another wake",
  async () => {
    const { pid, kernel } = await open(NEVER, LANE)
    const slot = slotOf(kernel, pid)
    expect(kernel.proc(slot, P.Worker)).toBe(LANES)
    while (kernel.proc(slot, P.Job) !== Job.None) await Bun.sleep(1)
  },
  HANG_MS,
)
