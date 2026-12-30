/** The first program of a command, started by a real Worker: what it finds, and why it could not begin. */
import { WorkerJobs } from "../worker-jobs.ts"
import { appCount, endApp } from "./trees.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import type { StartRequest } from "../../../kernel/worker/start-request.ts"
import type { HostOptions } from "../../../kernel/worker/options.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import {
  HEADER_BYTES,
  I32,
  Kind,
  name,
  Op,
  Section,
  u32,
  VOID,
} from "../../../kernel/worker/wasm-code.ts"
import { bootWith } from "../check.ts"
import { Errno, exited, Signal } from "../../../kernel/tables/layout.ts"
import { startErrnoOf } from "../../../kernel/abi/child-status.ts"
import { SCRATCH } from "../places.ts"
import { resize, sceneOf } from "../scene.ts"
import { type Page, pageOn } from "./page.ts"
import { build, call, constant, DROP, type Import } from "../worker/module.ts"
import { auditKernel } from "../audit/kernel.ts"

const HANG_MS = 20_000
const RUNNABLE = 0o755
const MORE_THAN_AN_ARRAY = 2 ** 32 + 1
const I32_LOAD = 0x28
const EXIT: Import = {
  module: "wasi_snapshot_preview1",
  name: "proc_exit",
  params: [I32],
  results: [],
}
const SIZES: Import = {
  module: "wasi_snapshot_preview1",
  name: "args_sizes_get",
  params: [I32, I32],
  results: [I32],
}
const program = (imports: readonly Import[], code: readonly number[]): Uint8Array<ArrayBuffer> =>
  build({ imports, functions: [{ code, export: "_start" }] })
const SEVEN = program([EXIT], constant(7).concat(call(0)))
/** Never waits and never ends, so it stops only when its turn is over. */
const ENDLESS = program([], [Op.LOOP, VOID, Op.BR, 0, Op.END])
/** Ends with the number of its arguments. */
const COUNT = program(
  [EXIT, SIZES],
  constant(0).concat(constant(4), call(1), DROP, constant(0), I32_LOAD, 2, 0, call(0)),
)
/** Asks for a number that nobody has. A function that nobody has would not do: each gets one that says so. */
function lacking(): Uint8Array {
  const whole = Array.from(program([], []))
  const afterTypes = HEADER_BYTES + 2 + whole[HEADER_BYTES + 1]!
  const wanted = [1].concat(name("nobody"), name("has_this"), Kind.GLOBAL, I32, 0)
  const section = [Section.IMPORT].concat(u32(wanted.length), wanted)
  return new Uint8Array(whole.slice(0, afterTypes).concat(section, whole.slice(afterTypes)))
}
const EXEC: Import = { module: "runtime_proc", name: "exec", params: [I32, I32], results: [I32] }
/** Tries to go on as `/work/lacking`, and ends when that fails: a record with the addresses of its path, its arguments and its environment. */
const GOES_ON = build({
  imports: [EXEC],
  functions: [{ code: constant(0).concat(constant(12), call(0), DROP), export: "_start" }],
  data: [
    { at: 0, bytes: new Uint8Array(new Uint32Array([64, 32, 40, 0]).buffer) },
    { at: 32, bytes: new Uint8Array(new Uint32Array([64, 0, 0]).buffer) },
    { at: 64, bytes: new TextEncoder().encode("/work/lacking\0") },
  ],
})
const nextTurn = (): Promise<void> => new Promise((resolve) => void setImmediate(resolve))
const text = (string: string): Uint8Array => new TextEncoder().encode(string)

const folder = await mkdtemp(`${SCRATCH}/kernel-apps-`)
afterAll(() => rm(folder, { recursive: true }))
await Bun.write(`${folder}/count.wasm`, COUNT)

const opened: SuspendHost[] = []
afterEach(() => {
  for (const host of opened.splice(0)) host.stop()
})

async function open(options: Parameters<typeof bootWith>[3] = {}): Promise<Page> {
  const host = await bootWith(
    [{ id: "count", path: "/usr/bin/count", aliases: [] }],
    (id) => `${folder}/${id}.wasm`,
    undefined,
    { diagnostic: () => {}, ...options },
  )
  opened.push(host)
  const scene = await sceneOf(host)
  const { root } = scene
  root.mkdir("/work/deep")
  const put = (path: string, bytes: Uint8Array, mode = RUNNABLE): void =>
    root.put(path, bytes, mode)
  put("/work/seven", SEVEN)
  put("/work/endless", ENDLESS)
  put("/work/lacking", lacking())
  put("/work/goes-on", GOES_ON)
  put("/work/broken", SEVEN.slice(0, SEVEN.length - 3))
  put("/work/text", text("just words\n"))
  put("/work/private", SEVEN, 0o644)
  put("/work/script", text("#!/usr/bin/count one\n"))
  put("/work/round", text("#!/work/round\n"))
  put("/work/nobody", text("#!/work/missing\n"))
  put("/work/huge", SEVEN)
  resize(scene, "/work/huge", MORE_THAN_AN_ARRAY)
  root.symlink("loop", "/work/loop")
  return pageOn(host)
}

test.each<[string, string, Partial<StartRequest>, number]>([
  ["a file", "/work/seven", {}, 7],
  ["a file from the folder that it works in", "seven", { cwd: "/work" }, 7],
  ["a program of the image that nobody has compiled", "/usr/bin/count", {}, 1],
  ["with its arguments", "/usr/bin/count", { argv: ["a", "b", ""] }, 3],
  ["a script", "/work/script", { argv: ["x", "two"] }, 4],
])(
  "%s begins",
  async (_, path, more, code) => {
    const { start, ended, kernel, host } = await open()
    const pid = start(path, more)
    expect(appCount(kernel, pid)).toBe(1)
    expect(await ended()).toEqual([pid, exited(code)])
    expect(appCount(kernel, pid)).toBe(0)
    expect(auditKernel(kernel)).toEqual([])
    expect(auditKernel(host.kernel)).toEqual([])
  },
  HANG_MS,
)

// Files only: a small program of the image is compiled at once, and without this.
const failing = (error: Error): Partial<HostOptions> => ({ compile: () => Promise.reject(error) })
type Failing = [
  what: string,
  path: string,
  errno: number,
  more?: Partial<StartRequest>,
  options?: Partial<HostOptions>,
]
test.each<Failing>([
  ["no such file", "/work/missing", Errno.NOENT],
  ["a file in the place of a folder", "/work/text/x", Errno.NOTDIR],
  ["links that lead to themselves", "/work/loop", Errno.LOOP],
  ["a file that nobody may run", "/work/private", Errno.ACCES],
  ["a folder", "/work/deep", Errno.ACCES],
  ["neither a program nor a script", "/work/text", Errno.NOEXEC],
  ["a script without its interpreter", "/work/nobody", Errno.NOENT],
  ["a script that is its own interpreter", "/work/round", Errno.LOOP],
  ["no such folder to work in", "/work/seven", Errno.NOENT, { cwd: "/work/missing" }],
  ["a program that fits into no array", "/work/huge", Errno.NOMEM],
  ["a program that is cut off", "/work/broken", Errno.NOEXEC],
  ["an import that nobody has", "/work/lacking", Errno.NOEXEC],
  ["a download that failed", "/work/seven", Errno.IO, {}, failing(new TypeError("no network"))],
  ["no memory to compile it", "/work/seven", Errno.NOMEM, {}, failing(new RangeError("full"))],
])(
  "why it can't begin: %s",
  // Not as five parameters: for a row that has fewer, Bun would give the next one its `done`, and wait for that.
  async (...[, path, errno, more, options]) => {
    const { start, ended, kernel } = await open(options)
    const pid = start(path, more)
    expect(appCount(kernel, pid)).toBe(1)
    const [over, status] = await ended()
    expect([over, startErrnoOf(status)]).toEqual([pid, errno])
    expect(appCount(kernel, pid)).toBe(0)
    expect(auditKernel(kernel)).toEqual([])
    // The next one begins as if nothing had been.
    const next = start("/work/seven")
    if (!options) expect(await ended()).toEqual([next, exited(7)])
  },
  HANG_MS,
)

/** Its first start breaks off in the middle. */
class BreaksOnce extends SuspendHost {
  private isBroken = false
  override exec(...given: Parameters<SuspendHost["exec"]>): number {
    if (this.isBroken) return super.exec(...given)
    this.isBroken = true
    throw new TypeError("no network")
  }
}
test(
  "a start that breaks off says why, and the Worker goes on",
  async () => {
    const { start, ended, kernel } = await open({ Host: BreaksOnce })
    const pid = start("/work/seven")
    expect(appCount(kernel, pid)).toBe(1)
    const [over, status] = await ended()
    expect([over, startErrnoOf(status)]).toEqual([pid, Errno.IO])
    expect(appCount(kernel, pid)).toBe(0)
    expect(auditKernel(kernel)).toEqual([])
    const next = start("/work/seven")
    expect(await ended()).toEqual([next, exited(7)])
  },
  HANG_MS,
)
test(
  "a kill while its program is compiled counts, and not why it could not begin",
  async () => {
    const { promise: isAsked, resolve } = Promise.withResolvers<void>()
    const compile = (): Promise<never> => (resolve(), new Promise(() => {}))
    const { start, ended, kernel } = await open({ compile })
    const pid = start("/work/seven")
    await isAsked
    expect(endApp(kernel, pid, Signal.KILL)).toBe(0)
    expect(await ended()).toEqual([pid, Signal.KILL])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
test(
  "an `exec` that fails is no failed start of the program that has made it",
  async () => {
    const { start, ended, kernel } = await open()
    const pid = start("/work/goes-on")
    expect(await ended()).toEqual([pid, exited(0)])
    expect(auditKernel(kernel)).toEqual([])
  },
  HANG_MS,
)
test(
  "commands begin and are killed beside one that computes all the time",
  async () => {
    const { start, ended, kernel, host } = await open()
    const busy = start("/work/endless")
    // Turns follow each other only while somebody computes.
    while (host.counters.turns < 20) await Bun.sleep(1)
    for (const ms of [0, 1, 2, 4, 8, 16]) {
      const short = start("/work/seven")
      expect(await ended()).toEqual([short, exited(7)])
      const killed = start("/work/endless")
      // Before its Worker has looked, while it begins, or while both compute.
      if (ms > 0) await Bun.sleep(ms)
      expect(endApp(kernel, killed, Signal.KILL)).toBe(0)
      expect(await ended()).toEqual([killed, Signal.KILL])
    }
    expect(appCount(kernel, busy)).toBe(1)
    expect(endApp(kernel, busy, Signal.KILL)).toBe(0)
    expect(await ended()).toEqual([busy, Signal.KILL])
    expect(auditKernel(kernel)).toEqual([])
    // The Worker counts nobody any more, so it can rest.
    expect(host.describe()).toEndWith("0 active, 0 compute, 0 wait for a turn, 0 for the tables")
  },
  HANG_MS,
)

// The page looks at the queue to see how many Workers it should start. It would find nobody there.
test(
  "a Worker with nothing to do takes one command that computes from the queue, not all of them",
  async () => {
    const left: number[] = []
    const askTurn = (turn: () => void): void => {
      left.push(jobs.queued)
      setImmediate(turn)
    }
    const { start, ended, kernel, host } = await open({ askTurn })
    const jobs = new WorkerJobs(kernel)
    jobs.setRoom(1)
    const end = async (pid: number): Promise<void> => {
      expect(endApp(kernel, pid, Signal.KILL)).toBe(0)
      expect(await ended()).toEqual([pid, Signal.KILL])
    }
    // Its code is there from then on, and the next ones begin without a pause.
    const first = start("/work/endless")
    while (host.counters.turns < 5) await nextTurn()
    await end(first)
    left.length = 0
    const pids = [start("/work/endless"), start("/work/endless"), start("/work/endless")]
    while (left.length === 0) await nextTurn()
    // The one that began has just used up its first turn.
    expect(left[0]).toBe(2)
    for (const pid of pids) await end(pid)
  },
  HANG_MS,
)
test(
  "a command that waits for a Worker begins as soon as the one before it has ended",
  async () => {
    const { start, kernel, host } = await open({ sliceMs: Infinity })
    const jobs = new WorkerJobs(kernel)
    jobs.setRoom(1)
    // The Worker also looks by itself every few milliseconds.
    const timers = spyOn(globalThis, "setTimeout").mockImplementation((() => 0) as never)
    try {
      for (let i = 0; i < 4; i++) start("/usr/bin/count")
      expect(jobs.queued).toBe(3)
      for (let looks = 0; looks < 100 && jobs.queued > 0; looks++) await nextTurn()
      expect([jobs.queued, host.counters.turns]).toEqual([0, 0])
    } finally {
      timers.mockRestore()
    }
  },
  HANG_MS,
)
test(
  "many commands that follow each other share a slice, and then messages have their turn",
  async () => {
    const { start, ended, kernel, host } = await open({ sliceMs: 1 })
    const jobs = new WorkerJobs(kernel)
    jobs.setRoom(1)
    let ms = performance.now()
    // One command looks at the clock some ten times, so it is over long before its slice.
    const clock = spyOn(performance, "now").mockImplementation(() => (ms += 0.01))
    try {
      const pids = Array.from({ length: 40 }, () => start("/usr/bin/count"))
      expect(Math.min(...pids)).toBeGreaterThan(0)
      for (let i = 0; i < pids.length; i++) await ended()
      expect(host.counters.turns).toBeGreaterThan(0)
    } finally {
      clock.mockRestore()
    }
  },
  HANG_MS,
)
