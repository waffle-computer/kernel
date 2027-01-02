/** A command whose first program has an adapter: which file that is, and what happens when it can't run. */
import { HostSignals } from "../host-signals.ts"
import { appCount } from "./trees.ts"
import { afterEach, expect, test } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import type { NumberedAdapter } from "../../../kernel/lane/adapters.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import { Handing } from "../../../kernel/lane/handing.ts"
import type { RunnerStart } from "../../../kernel/lane/lane-host.ts"
import { L, REASON_BYTES, ring, Special, Turn } from "../../../kernel/lane/layout.ts"
import { ALWAYS } from "../../../kernel/lane/shapes.ts"
import {
  LANES,
  Errno,
  exited,
  Job,
  NONE,
  P,
  Signal,
  signaled,
} from "../../../kernel/tables/layout.ts"
import type { RustCore } from "../../../kernel/core.ts"
import { ROOM_TRIES } from "../../../kernel/worker/instances/memory-budget.ts"
import { adapt } from "../check.ts"
import { startErrnoOf } from "../../../kernel/abi/child-status.ts"
import { sceneOf } from "../scene.ts"
import { makeTask } from "../../../kernel/worker/task/task.ts"
import type { World } from "../world.ts"
import { build } from "../worker/module.ts"
import { execsBesideThread } from "../worker/threaded.ts"
import { ADAPTER, type Lanes, type LanesOptions, openLanes, type Plan } from "./lane-page.ts"
import { ending, execs, OTHER } from "./one-file/programs.ts"
import { type AnyRustCore, ownCore } from "./own-core.ts"
import { auditKernel } from "../audit/kernel.ts"

const HANG_MS = 20_000
const CANNOT_START = 126
/** How the played program ends. */
const SEVEN = 7
/** Long enough for a start that should not happen to happen. */
const SETTLE_MS = 40
/** The pause after the last of them has two seconds, which is long for the start of a small program. */
const LOSSES = 4
/** Two things that happen at once come in both orders. */
const ROUNDS = 20
const LANE = "/usr/bin/lane"
/** Leads to `LANE`. */
const LINK = "/link"
/** A program without an adapter, which ends with `OTHER`. */
const PLAIN = "/usr/bin/plain"
const NOTHING = build({ imports: [], functions: [{ code: [], export: "_start" }] })
const CONNECTED: NumberedAdapter = { ...ADAPTER, connects: true }
const SECOND: NumberedAdapter = { number: 2, url: "/second.js", connects: false }

let lanes: Lanes | undefined
afterEach(() => lanes?.close())
/** How programs get to their Workers in this test. */
let handing: Handing = Handing.Port
function inBothWays(name: string, body: () => Promise<void>, limitMs: number): void {
  test.each(Object.values(Handing))(
    `${name}, handed over by the %s`,
    (way) => {
      handing = way
      return body()
    },
    limitMs,
  )
}

/** The program is there, and is given to Worker 0. Then another spare one is wanted, and 0 turns out to be lost. */
const LOST_WITH_PROGRAM: Plan = {
  wanted: ({ send }, number) => {
    if (number === 1) send({ lost: 0, hasLived: false })
    return undefined
  },
}
/** Nobody has compiled the program yet, and each Worker is lost at once. */
const LOST_BEFORE_PROGRAM: Plan = {
  wanted: ({ send }, lost) => {
    send({ lost, hasLived: false })
    return undefined
  },
}
const NEVER: Plan = { wanted: () => undefined }

async function open(plan: Plan, options?: LanesOptions): Promise<Lanes> {
  lanes = await openLanes({ lane: NOTHING }, ["lane"], plan, { handing, ...options })
  const { root } = await sceneOf(lanes.host)
  root.put("/goes-on", execs(LANE), 0o755)
  root.put("/leaves-thread", execsBesideThread(LANE), 0o755)
  root.put(PLAIN, ending(OTHER), 0o755)
  return lanes
}

/** The Worker of a program, played by this thread. `says` is its first word, and what it does afterwards. */
const played = (
  says: (caller: Caller, start: RunnerStart, runner: number) => void,
  loads: (url: string, runner: number) => void = () => {},
): Plan => ({
  wanted:
    (_, runner, { lane }) =>
    (data) => {
      if ("ahead" in data) return loads(data.ahead, runner)
      const caller = new Caller(lane, new Guest())
      caller.imports(ALWAYS, NO_STRINGS, NO_STRINGS)
      try {
        says(caller, data, runner)
      } catch (error) {
        if (error !== LEAVE) throw error
      }
    },
})
const adaptPlain = ({ files, image }: Lanes["host"], { number }: NumberedAdapter): void =>
  adapt(files, image, PLAIN, number)
function slotOf(kernel: Lanes["kernel"], pid: number): number {
  const slots = Array.from({ length: kernel.at.processes }, (_, slot) => slot)
  return slots.find((each) => kernel.proc(each, P.Pid) === pid)!
}
/** The Worker that answers has its program, which can start once there is a Worker for it. */
async function untilCompiled(kernel: Lanes["kernel"], pid: number): Promise<void> {
  const slot = slotOf(kernel, pid)
  // It closes the file then.
  while (kernel.proc(slot, P.Worker) !== LANES || kernel.proc(slot, P.Program) !== 0)
    await Bun.sleep(1)
}
/** Its engine has no memory so many times. When it is not to try again, this ends it. */
function lacksMemory(caller: Caller, times = Infinity): void {
  for (let i = 0; i < times; i++) caller.noMemory(LANE)
}
const REASON = "Error: its module is not there"
const REFUSING = played((caller) => caller.refuse(REASON))

inBothWays(
  "the Worker of a program gets the address of its adapter, and the path that it was started by",
  async () => {
    const seen: RunnerStart[] = []
    const { start, ended, refused, host, newsUntil } = await open(
      played((caller, given) => {
        seen.push(given)
        caller.begins()
        caller.end(0, SEVEN)
      }),
    )
    const { root } = await sceneOf(host)
    root.symlink(LANE, LINK)
    const pid = start(LINK)
    expect(await ended()).toEqual([pid, exited(SEVEN)])
    expect(seen.map(({ name, adapter }) => [name, adapter])).toEqual([[LINK, ADAPTER]])
    expect(refused).toEqual([])
    // It asks for no port.
    expect(await newsUntil(0)).toEqual([0])
  },
  HANG_MS,
)
inBothWays(
  "an `exec` of a program with threads starts one with an adapter behind a lane too",
  async () => {
    const seen: string[] = []
    const { start, ended, refused, kernel } = await open(
      played((caller, { name }) => {
        seen.push(name)
        caller.begins()
        caller.end(0, SEVEN)
      }),
    )
    const pid = start("/leaves-thread")
    expect(await ended()).toEqual([pid, exited(SEVEN)])
    expect(seen).toEqual([LANE])
    expect(refused).toEqual([])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "a first program without memory reports ENOMEM without blaming its adapter",
  async () => {
    const { start, ended, refused, kernel } = await open(played((caller) => lacksMemory(caller)))
    const pid = start(LANE)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.NOMEM])
    expect(refused).toEqual([])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "a program begins once the engine has memory for it, and waits longer when nobody can hear that there is none",
  async () => {
    let times = 1
    const { start, ended, refused, kernel } = await open(
      played((caller) => {
        lacksMemory(caller, times)
        caller.begins()
        caller.end(0, SEVEN)
      }),
    )
    const first = start(LANE)
    expect(await ended()).toEqual([first, exited(SEVEN)])
    times = 2 * ROOM_TRIES
    const goesOn = start("/goes-on")
    expect(await ended()).toEqual([goesOn, exited(SEVEN)])
    expect(refused).toEqual([])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
test(
  "a program that another one goes on as says itself that there is no memory for it",
  async () => {
    const { start, ended, refused, kernel, self, host } = await open(
      played((caller) => lacksMemory(caller)),
    )
    const { by } = await sceneOf(host)
    const page = makeTask(self, kernel.proc(self, P.Pid))
    const [read, write] = by.pipe(page)
    const pid = start("/goes-on", { descriptors: [NONE, NONE, write] })
    expect(await ended()).toEqual([pid, exited(CANNOT_START)])
    const said = new Uint8Array(100)
    const length = by.read(page, read, said)
    expect(new TextDecoder().decode(said.subarray(0, length))).toBe(`${LANE}: Out of memory\n`)
    expect(refused).toEqual([])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "an adapter can still fail after a wait for memory, and the page hears of it",
  async () => {
    const { start, ended, refused } = await open(
      played((caller) => {
        lacksMemory(caller, 1)
        caller.refuse(REASON)
      }),
    )
    start(LANE)
    const [, status] = await ended()
    expect(startErrnoOf(status)).toBe(Errno.NOEXEC)
    expect(refused.map(({ why }) => why)).toEqual([REASON])
  },
  HANG_MS,
)
inBothWays(
  "a command whose adapter fails could not begin, and the page hears why",
  async () => {
    const { start, ended, refused, kernel } = await open(REFUSING)
    const pid = start(LANE)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.NOEXEC])
    expect(refused).toEqual([{ program: LANE, adapter: ADAPTER.number, why: REASON }])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "the page hears of a program whose adapter fails by the path that it was started by",
  async () => {
    const { start, ended, refused, host } = await open(REFUSING)
    const { root } = await sceneOf(host)
    root.symlink(LANE, LINK)
    start(LINK)
    await ended()
    expect(refused.map(({ program }) => program)).toEqual([LINK])
  },
  HANG_MS,
)
inBothWays(
  "a command that goes on as a program whose adapter fails had begun",
  async () => {
    const { start, ended, refused, kernel } = await open(REFUSING)
    const pid = start("/goes-on")
    expect(await ended()).toEqual([pid, exited(CANNOT_START)])
    expect(refused.map(({ why }) => why)).toEqual([REASON])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "a program that is killed in the moment in which its adapter fails is reported as killed",
  async () => {
    const { start, ended, kernel, kill } = await open({
      wanted: (_, _number, { lane }) => {
        const words = new Int32Array(lane.control)
        return (data) => {
          if ("ahead" in data) return
          kill(running)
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
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "a program that is killed while its file is read leaves nothing counted",
  async () => {
    const { start, ended, kernel, kill, host } = await open(NEVER, { isStuck: true })
    adaptPlain(host, ADAPTER)
    const before = kernel.memoryHeld()
    const pid = start(PLAIN)
    while (kernel.memoryHeld() === before) await Bun.sleep(1)
    kill(pid)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(kernel.memoryHeld()).toBe(before)
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "the reason has a limit, and no program can say one once it has begun",
  async () => {
    const said = ["x".repeat(REASON_BYTES * 2), REASON]
    let starts = 0
    const { start, ended, refused } = await open(
      played((caller) => {
        if (starts++ === 1) caller.begins()
        caller.refuse(said[starts - 1]!)
      }),
    )
    start(LANE)
    await ended()
    expect(refused.map(({ why }) => why)).toEqual(["x".repeat(REASON_BYTES)])
    start(LANE)
    await ended()
    expect(refused.length).toBe(1)
  },
  HANG_MS,
)
inBothWays(
  "a program waits for the address of its adapter, which can come after it",
  async () => {
    const seen: string[] = []
    const workers: number[] = []
    const plan = played((caller, { adapter }) => {
      seen.push(adapter.url)
      caller.begins()
      caller.end(0, 0)
    })
    const { start, ended, send, kernel, newsUntil } = await open(
      {
        wanted: (page, runner, init) => {
          workers.push(runner)
          return plan.wanted(page, runner, init)
        },
      },
      { adapters: [] },
    )
    const pid = start(LANE)
    await untilCompiled(kernel, pid)
    await Bun.sleep(SETTLE_MS)
    expect(seen).toEqual([])
    send({ adapter: ADAPTER })
    expect(await ended()).toEqual([pid, exited(0)])
    expect(seen).toEqual([ADAPTER.url])
    // It got the Worker that was there, and another one waits.
    await newsUntil(0)
    expect(workers).toEqual([0, 1])
  },
  HANG_MS,
)
inBothWays(
  "a Worker loads the adapter of the next program while it waits, and gets no program with another one",
  async () => {
    const urls = [ADAPTER.url, SECOND.url]
    const paths = [PLAIN, PLAIN, LANE]
    /** What the Worker of each program and those that wait for others hear. */
    const heard = Array.from(paths.concat(urls), (): string[] => [])
    const note = (runner: number, text: string): void => void heard[runner]!.push(text)
    const { start, ended, host } = await open(
      played(
        (caller, { adapter }, runner) => {
          note(runner, `starts with ${adapter.url}`)
          caller.begins()
          caller.end(0, 0)
        },
        (url, runner) => note(runner, url),
      ),
      { adapters: [ADAPTER, SECOND] },
    )
    adaptPlain(host, SECOND)
    // One waits for each adapter.
    while (heard.flat().length < urls.length) await Bun.sleep(1)
    expect(heard.slice(0, urls.length)).toEqual(urls.map((url) => [url]))
    for (const path of paths) {
      start(path)
      await ended()
    }
    while (heard.some(({ length }) => length === 0)) await Bun.sleep(1)
    const used = (url: string): string[] => [url, `starts with ${url}`]
    expect(heard).toEqual([
      used(ADAPTER.url),
      used(SECOND.url),
      used(SECOND.url),
      [SECOND.url],
      [ADAPTER.url],
    ])
  },
  HANG_MS,
)
inBothWays(
  "a Worker waits for programs only while a file has their adapter, however many adapters come and go",
  async () => {
    const waiting = new Set<number>()
    const gone: number[] = []
    let made = 0
    const { send, newsUntil } = await open({
      wanted: (_, runner) => {
        made++
        waiting.add(runner)
        return undefined
      },
      unneeded: (adapter) => void gone.push(adapter),
    })
    const numbers = Array.from({ length: ROUNDS }, (_, round) => ADAPTER.number + round)
    for (const number of numbers) {
      if (number !== ADAPTER.number) send({ adapter: { ...ADAPTER, number } })
      // Each gets one, and the numbers of Workers begin with 0.
      const runner = number - ADAPTER.number
      while (!waiting.has(runner)) await Bun.sleep(1)
      send({ unused: number })
      expect(await newsUntil(runner)).toEqual([runner])
      waiting.delete(runner)
    }
    await Bun.sleep(SETTLE_MS)
    expect([made, waiting.size, gone]).toEqual([ROUNDS, 0, numbers])
  },
  HANG_MS,
)
inBothWays(
  "a start that is under way gets its Worker and its adapter although no file has that any more",
  async () => {
    const seen: string[] = []
    const gone: number[] = []
    const made: number[] = []
    const plan = played((caller, { adapter }) => {
      seen.push(adapter.url)
      caller.begins()
      caller.end(0, SEVEN)
    })
    const { start, ended, send, kernel } = await open({
      wanted: (page, runner, init) => {
        made.push(runner)
        return plan.wanted(page, runner, init)
      },
      unneeded: (adapter) => void gone.push(adapter),
    })
    // After this one comes a pause, in which there is none for the program.
    send({ lost: 0, hasLived: true })
    const pid = start(LANE)
    await untilCompiled(kernel, pid)
    send({ unused: ADAPTER.number })
    await Bun.sleep(SETTLE_MS)
    expect(gone).toEqual([])
    expect(await ended()).toEqual([pid, exited(SEVEN)])
    while (gone.length === 0) await Bun.sleep(1)
    await Bun.sleep(SETTLE_MS)
    // No other Worker came to wait for a program that can't come.
    expect([seen, made, gone]).toEqual([[ADAPTER.url], [0, 1], [ADAPTER.number]])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "an adapter that no file has any more is needed until a program that is still being read is over",
  async () => {
    const gone: number[] = []
    const plan: Plan = { ...NEVER, unneeded: (adapter) => void gone.push(adapter) }
    const { start, ended, send, kernel, kill, host } = await open(plan, { isStuck: true })
    adaptPlain(host, ADAPTER)
    const before = kernel.memoryHeld()
    const pid = start(PLAIN)
    while (kernel.memoryHeld() === before) await Bun.sleep(1)
    send({ unused: ADAPTER.number })
    await Bun.sleep(SETTLE_MS)
    expect(gone).toEqual([])
    kill(pid)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    while (gone.length === 0) await Bun.sleep(1)
    expect(gone).toEqual([ADAPTER.number])
  },
  HANG_MS,
)
inBothWays(
  "the page hears why a program could not run before it hears that nobody needs the adapter any more",
  async () => {
    const order: string[] = []
    const refusing = played((caller) => {
      // This Worker answers lanes in turns, so it hears that before it gets the reason.
      lanes!.send({ unused: ADAPTER.number })
      Bun.sleepSync(SETTLE_MS)
      caller.refuse(REASON)
    })
    const { start, ended, refused } = await open({
      ...refusing,
      unneeded: () => void order.push(`after ${refused.length}`),
    })
    start(LANE)
    await ended()
    while (order.length === 0) await Bun.sleep(1)
    expect(order).toEqual(["after 1"])
  },
  HANG_MS,
)
inBothWays(
  "the pauses after Workers whose adapter ends them hold up no program with another adapter",
  async () => {
    const heard: string[] = []
    const plan = played(
      (caller) => {
        caller.begins()
        caller.end(0, SEVEN)
      },
      (url, runner) => {
        heard.push(url)
        if (url === ADAPTER.url && heard.length <= LOSSES + 1)
          lanes!.send({ lost: runner, hasLived: true })
      },
    )
    const { start, ended, host } = await open(plan, { adapters: [ADAPTER, SECOND] })
    adaptPlain(host, SECOND)
    while (heard.length < LOSSES + 1) await Bun.sleep(1)
    const pid = start(PLAIN)
    expect(await ended()).toEqual([pid, exited(SEVEN)])
    // Another one waits for `SECOND` before the pause of `ADAPTER` is over.
    while (heard.length < LOSSES + 2) await Bun.sleep(1)
    expect(heard.filter((url) => url === ADAPTER.url).length).toBe(LOSSES)
    expect(heard.at(LOSSES + 1)).toBe(SECOND.url)
  },
  HANG_MS,
)
inBothWays(
  "a program goes on waiting for a Worker when one for another adapter can't be made",
  async () => {
    const { start, ended, send, kernel } = await open(
      played((caller) => {
        caller.begins()
        caller.end(0, SEVEN)
      }),
      { adapters: [ADAPTER, SECOND] },
    )
    // After this one comes a pause, in which there is none for the program.
    send({ lost: 0, hasLived: true })
    const pid = start(LANE)
    await untilCompiled(kernel, pid)
    send({ lost: 1, hasLived: false })
    expect(await ended()).toEqual([pid, exited(SEVEN)])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
interface Swapping {
  readonly options: Pick<LanesOptions, "coreOf">
  /** Whoever swaps them. Until it is there, nobody does. */
  scene: World | undefined
}
/** Before the first start opens its file, which it has only looked at by its name, the two programs change places. */
function swapping(): Swapping {
  const swap = (): void => {
    const { scene } = made
    if (!scene) return
    made.scene = undefined
    const moves = [
      [LANE, "/aside"],
      [PLAIN, LANE],
      ["/aside", PLAIN],
    ] as const
    for (const [from, to] of moves) expect(scene.root.rename(from, to)).toBe(0)
  }
  const swappingCore = (OfBuild: AnyRustCore): AnyRustCore =>
    class extends OfBuild {
      override openProgram(
        ...given: Parameters<RustCore["openProgram"]>
      ): ReturnType<RustCore["openProgram"]> {
        swap()
        return super.openProgram(...given)
      }
    }
  const made: Swapping = { options: ownCore(swappingCore), scene: undefined }
  return made
}
test.each([
  ["gets one", PLAIN, SEVEN, [PLAIN]],
  ["loses it", LANE, OTHER, []],
])(
  "a name that %s between the look at it and the start stands for what is opened",
  async (_, path, status, adapted) => {
    const seen: string[] = []
    const swaps = swapping()
    const { start, ended, host } = await open(
      played((caller, { name }) => {
        seen.push(name)
        caller.begins()
        caller.end(0, SEVEN)
      }),
      swaps.options,
    )
    swaps.scene = await sceneOf(host)
    const pid = start(path)
    expect(await ended()).toEqual([pid, exited(status)])
    expect(seen).toEqual(adapted)
  },
  HANG_MS,
)
inBothWays(
  "a program doesn't start when somebody writes to its file on the way to the Worker that would start it",
  async () => {
    const { pid, ended, kernel } = await open(NEVER, {
      early: LANE,
      between: async (host) => {
        const { root } = await sceneOf(host)
        root.put(LANE, NOTHING, 0o755)
      },
    })
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.NOEXEC])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
test.each([
  ["it has been given the program", LOST_WITH_PROGRAM],
  ["the program is still being compiled", LOST_BEFORE_PROGRAM],
])(
  "a command says that it could not begin when its Worker is lost and %s",
  async (_, plan) => {
    const { start, ended, kernel } = await open(plan)
    const pid = start(LANE)
    expect(appCount(kernel, pid)).toBe(1)
    const [who, status] = await ended()
    expect([who, startErrnoOf(status)]).toEqual([pid, Errno.AGAIN])
    expect(appCount(kernel, pid)).toBe(0)
    expect(auditKernel(kernel)).toEqual([])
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
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "the page hears which process waits for a port, and of a program that an `exec` starts there too",
  async () => {
    const { start, ended, newsUntil, kernel, self } = await open(
      played((caller) => {
        caller.begins()
        caller.end(0, 0)
      }),
      { adapters: [CONNECTED] },
    )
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
inBothWays(
  "a program that is killed while it waits for its port ends at once, and so does its Worker",
  async () => {
    const asked = Promise.withResolvers<void>()
    const { start, ended, newsUntil, kernel, kill } = await open(
      { ...NEVER, starting: asked.resolve },
      { adapters: [CONNECTED] },
    )
    const pid = start(LANE)
    await asked.promise
    kill(pid)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(await newsUntil(0)).toEqual([expect.objectContaining({ pid }), 0])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "a program that computes ends without a call when it is killed, also after the page has ended its Worker",
  async () => {
    const there = Promise.withResolvers<void>()
    const { start, ended, newsUntil, self, host } = await open(
      played((caller) => {
        caller.begins()
        there.resolve()
      }),
      { adapters: [CONNECTED] },
    )
    const pid = start(LANE)
    await there.promise
    // The Worker that answers has nothing to do now, and sleeps.
    await Bun.sleep(SETTLE_MS)
    // Its own copy of the kernel knows the bell of that Worker.
    new HostSignals(host.kernel).kill(pid, Signal.KILL, self)
    expect(await ended()).toEqual([pid, signaled(Signal.KILL)])
    expect(await newsUntil(0)).toEqual([expect.objectContaining({ pid }), 0])
    expect(auditKernel(host.kernel)).toEqual([])
  },
  HANG_MS,
)
inBothWays(
  "a program that this Worker was given before it was there is found without another wake",
  async () => {
    const { pid, kernel } = await open(NEVER, { early: LANE })
    const slot = slotOf(kernel, pid)
    expect(kernel.proc(slot, P.Worker)).toBe(LANES)
    while (kernel.proc(slot, P.Job) !== Job.None) await Bun.sleep(1)
  },
  HANG_MS,
)
