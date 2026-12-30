/** How a command begins and ends, on real tables and with a Worker that this thread plays. */
import { countsOf } from "../../../audit/counts.ts"
import type { KernelTables } from "../../../audit/processes.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import type { SpawnCommandOptions } from "../../../../../kernel/page/types/commands.ts"
import { PageProcess, type Program } from "../../../../../kernel/page/own/process.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { G, NONE } from "../../../../../kernel/tables/layout.ts"
import { Kernel } from "../../../core.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { type Behaviour, type Made, makeRuntime } from "../fake-worker.ts"
import { DEADLINE_MS, playDeadline } from "../../played.ts"
import { chooseForFile } from "../../../scene.ts"
import { Core } from "../../../core/builds.ts"
import { ProcessInRust } from "../../../../../kernel/core/process-in-rust.ts"

const selected = await chooseForFile(afterAll)

const encoder = new TextEncoder()
const [KILL, TERM] = [9, 15]
const [STOP, CONTINUE] = [19, 18]
/** Nobody else here has this number. */
const HOLDER = 7
const KILLED = { kind: "signaled", code: 9, status: 137 }
/** A start takes fewer turns of the page than this. */
const TURNS = 60
const LONG_ARGUMENT = 64 * 1024 * 1024

const programs: Record<string, Behaviour> = {
  "/bin/true": () => Promise.resolve(0),
  "/bin/sleep": ({ sleep }) => sleep(),
}
interface Counted extends Made {
  /** What is in use in the kernel's tables. */
  counts(): ReturnType<typeof countsOf>
}
const made: Made[] = []
function make(more: Record<string, Behaviour> = {}): Counted {
  let onlooker: KernelTables | undefined
  const all = makeRuntime({ ...programs, ...more }, {}, (memory, at) => {
    onlooker = { words: new Int32Array(memory), at }
    return Promise.resolve()
  })
  made.push(all)
  return { ...all, counts: () => countsOf(onlooker!) }
}
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
})
/**
 * With the next program at `path` the page starts `other`, which gets the same ends of its pipes. No program can give them away: that
 * takes a message with descriptors, which the kernel refuses.
 */
function startBeside(path: string, other: string): Promise<Program> {
  const { start } = PageProcess.prototype
  const started = Promise.withResolvers<Program>()
  const spy = spyOn(PageProcess.prototype, "start").mockImplementation(async function (
    this: PageProcess,
    plan,
    ...given
  ) {
    if (plan.path !== path) return start.call(this, plan, ...given)
    spy.mockRestore()
    const same = { ...plan, path: other, argv: [other] }
    started.resolve((await start.call(this, same, new AbortController().signal))!)
    return start.call(this, plan, ...given)
  })
  return started.promise
}
/** The page gives some things back a few turns after a result. */
async function untilSame(counts: Counted["counts"], before: unknown): Promise<void> {
  for (let i = 0; i < 200 && !Bun.deepEquals(counts(), before); i++) await Bun.sleep(5)
  expect(counts()).toEqual(before as ReturnType<Counted["counts"]>)
}
/** An input without an end, and how often its source was told that nobody wants it. */
function endless(): { stdin: ReadableStream<Uint8Array>; cancels: () => number } {
  let cancels = 0
  const stdin = new ReadableStream<Uint8Array>({ cancel: () => void cancels++ })
  return { stdin, cancels: () => cancels }
}

// Before the program begins

test.each([
  ["kill", {}],
  ["deadline", { deadlineMs: 5 }],
])("a %s is answered although the system never starts", async (stopRequested, options) => {
  const start = Promise.withResolvers<never>()
  const runtime = createRuntime({}, () => start.promise)
  const { stdin, cancels } = endless()
  const command = runtime.spawn("/bin/true", [], { ...options, stdin } as SpawnCommandOptions)
  if (stopRequested === "kill") void command.kill()
  const nothing = { bytes: new Uint8Array(0), truncated: false }
  expect(await command.result).toEqual({
    exit: null,
    stdout: nothing,
    stderr: nothing,
    stopRequested,
  } as never)
  expect(cancels()).toBe(1)
  expect(stdin.locked).toBe(true)
  start.reject(new Error("no system"))
  await runtime.dispose()
})
test.each([["kill"], ["deadline"]])("when both come, a %s counts if it is first", async (first) => {
  const { runtime } = make()
  const { command, expire } = playDeadline(() =>
    runtime.spawn("/bin/sleep", [], { deadlineMs: DEADLINE_MS }),
  )
  const requests = [command.kill, expire]
  if (first === "deadline") requests.reverse()
  for (const request of requests) void request()
  expect(await command.result).toMatchObject({ stopRequested: first })
})
test("the leader PID is available before exit and remains available afterwards", async () => {
  const seen = Promise.withResolvers<number>()
  const { runtime } = make({
    "/bin/leader": ({ calls, sleep }) => {
      seen.resolve(calls.task.pid)
      return sleep()
    },
  })
  const command = runtime.spawn("/bin/leader")
  const pid = await command.pid
  expect(pid).toBe(await seen.promise)
  await command.kill()
  expect(await command.pid).toBe(pid)
})
test("disposal just after allocation keeps the leader PID", async () => {
  const { runtime, counts, worker } = make()
  await runtime.run("/bin/true")
  const before = counts().processes
  const pid = worker.words[G.NextPid]!
  const command = runtime.spawn("/bin/sleep")
  for (let turn = 0; turn < TURNS && counts().processes === before; turn++) await Promise.resolve()
  expect(worker.find(pid)).not.toBe(NONE)
  const disposed = runtime.dispose()
  await expect(command.result).rejects.toThrow("disposed")
  expect(await command.pid).toBe(pid)
  await disposed
})
test("disposal waits for a pending terminal drain after the command exits", async () => {
  const { runtime } = make({
    "/bin/last": async ({ write }) => {
      await write(1, "final")
      return 0
    },
  })
  const terminal = runtime.openTerminal()
  await runtime.spawn("/bin/last", [], { terminal }).result
  const drain = terminal.closeAndDrain()
  await Promise.all([drain, runtime.dispose()])
  expect(await new Response(terminal.output).text()).toBe("final")
})
test("a process has a PID even when it cannot load the executable", async () => {
  const { runtime } = make()
  const command = runtime.spawn("/bin/missing")
  expect((await command.result).exit).toMatchObject({ kind: "start-failed", error: "ENOENT" })
  expect(await command.pid).toBeGreaterThan(0)
})
test("a command stopped or refused before process allocation has no PID", async () => {
  const { runtime } = make()
  const stopped = runtime.spawn("/bin/true")
  await stopped.kill()
  await expect(stopped.pid).resolves.toBeUndefined()
  const terminal = runtime.openTerminal()
  const refused = runtime.spawn("/bin/true", [], { terminal })
  terminal.close()
  await expect(refused.result).rejects.toThrow("Terminal is closed")
  await expect(refused.pid).resolves.toBeUndefined()
})
test("a signal sent before the program begins reaches it", async () => {
  const { runtime } = make()
  const command = runtime.spawn("/bin/sleep")
  await command.signal(TERM)
  expect(await command.result).toMatchObject({ exit: { kind: "signaled", code: TERM } })
})
test("a signal for a command that never began, or is over, changes nothing", async () => {
  const { runtime } = make()
  const missing = runtime.spawn("/bin/none")
  await missing.signal(TERM)
  expect(await missing.result).toMatchObject({ exit: { error: "ENOENT" } })
  const over = runtime.spawn("/bin/true")
  await over.result
  await over.signal(TERM)
  await expect(over.signal(0)).rejects.toThrow("invalid signal 0")
  await expect(over.signal(65)).rejects.toThrow("invalid signal 65")
})
/** A contended attempt throws. Record a signal only after the call completes. */
function recordSignals(arrived: number[]) {
  if (selected !== Core.TYPESCRIPT) {
    const { signalGroup } = ProcessInRust.prototype
    return spyOn(ProcessInRust.prototype, "signalGroup").mockImplementation(function (
      this: ProcessInRust,
      group,
      signal,
    ) {
      const count = signalGroup.call(this, group, signal)
      arrived.push(signal)
      return count
    })
  }
  const { killGroup } = Kernel.prototype
  return spyOn(Kernel.prototype, "killGroup").mockImplementation(function (this: Kernel, ...given) {
    const count = killGroup.apply(this, given)
    arrived.push(given[1])
    return count
  })
}

test("signals keep their order, though the lock is taken at the first and free at the second", async () => {
  let other!: LockKeeper
  const all = makeRuntime(programs, {}, (memory, at) => {
    other = new LockKeeper({ memory, at }, HOLDER)
    return Promise.resolve()
  })
  made.push(all)
  const command = all.runtime.spawn("/bin/sleep")
  while (all.started.length === 0) await Bun.sleep(1)
  const arrived: number[] = []
  const spy = recordSignals(arrived)
  try {
    expect(other.tryTake()).toBe(true)
    const stop = command.signal(STOP)
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
    const before = arrived.slice()
    other.drop()
    await Promise.all([stop, command.signal(CONTINUE)])
    expect(before).toEqual([])
    expect(arrived).toEqual([STOP, CONTINUE])
  } finally {
    spy.mockRestore()
  }
  await command.kill()
})
test("a kill in any turn of a start ends the command and leaves nothing behind", async () => {
  const { runtime, counts } = make()
  await runtime.run("/bin/true")
  const before = counts()
  const exits = new Set<string | undefined>()
  for (let turns = 0; turns < TURNS; turns++) {
    const { stdin, cancels } = endless()
    const command = runtime.spawn("/bin/sleep", [], { stdin })
    for (let i = 0; i < turns; i++) await Promise.resolve()
    const { exit, stopRequested } = await command.kill()
    expect(stopRequested).toBe("kill")
    expect(exit).toEqual((exit === null ? null : KILLED) as never)
    expect(cancels()).toBe(1)
    exits.add(exit?.kind)
  }
  // Both sides of the start were tried.
  expect(exits).toEqual(new Set([undefined, "signaled"]))
  await untilSame(counts, before)
})

// Starts that fail

test("a start that fails leaves nothing behind", async () => {
  const { runtime, beside, counts } = make()
  await runtime.filesystem.ready()
  beside.root.put("/bin/text", encoder.encode("echo hi\n"), 0o755)
  await runtime.run("/bin/true")
  const before = counts()
  const errorOf = async (path: string, args: string[] = [], cwd = "/"): Promise<unknown> => {
    const { exit } = await runtime.run(path, args, { cwd })
    return exit?.kind === "start-failed" ? exit.error : exit
  }
  expect(await errorOf("/bin/none")).toBe("ENOENT")
  expect(await errorOf("/bin/text")).toBe("ENOEXEC")
  expect(await errorOf("/bin/true", [], "/none")).toBe("ENOENT")
  expect(await errorOf("/bin/true", [], "/bin/true")).toBe("ENOTDIR")
  expect(await errorOf("/bin/true", ["x".repeat(LONG_ARGUMENT)])).toBe("ENOMEM")
  await untilSame(counts, before)
  expect(await runtime.run("/bin/true")).toMatchObject({ exit: { code: 0 } })
})
test("a start in a full system says so, and the next one works when there is room again", async () => {
  const { runtime, counts } = make()
  await runtime.run("/bin/true")
  const before = counts()
  const all = Array.from({ length: 80 }, () => runtime.spawn("/bin/sleep"))
  const refused = await Promise.race(all.map(({ result }) => result))
  expect(refused.exit).toEqual({ kind: "start-failed", code: 11, error: "EAGAIN", status: null })
  await Promise.all(all.map((command) => command.kill()))
  await untilSame(counts, before)
  expect(await runtime.run("/bin/true")).toMatchObject({ exit: { code: 0 } })
})

// The end

test("a program that ends just before the kill keeps its own status", async () => {
  const over = Promise.withResolvers<void>()
  const { runtime } = make({
    "/bin/last": async () => {
      // Before the page can look.
      queueMicrotask(over.resolve)
      return 7
    },
  })
  const command = runtime.spawn("/bin/last")
  await over.promise
  expect(await command.kill()).toMatchObject({
    exit: { kind: "exited", code: 7 },
    stopRequested: "kill",
  })
})
test.each<[what: string, options: SpawnCommandOptions]>([
  ["a kill", {}],
  ["its deadline", { deadlineMs: DEADLINE_MS }],
  ["the end of its first program, which stops it", { onLeaderExit: "stop" }],
])(
  "a command has its result after %s, though a program outside it keeps its output open",
  async (_, options) => {
    const taken = Promise.withResolvers<void>()
    const { runtime, counts } = make({
      "/bin/says": async (program) => {
        await program.write(1, "said")
        await taken.promise
        return options.onLeaderExit ? 0 : program.sleep()
      },
      // It has the same open files.
      "/bin/holds": (program) => {
        taken.resolve()
        return program.sleep()
      },
    })
    await runtime.run("/bin/true")
    const before = counts()
    const other = startBeside("/bin/says", "/bin/holds")
    const { command, expire } = playDeadline(() => runtime.spawn("/bin/says", [], options))
    const holder = await other
    await taken.promise
    if (options.deadlineMs) expire()
    else if (!options.onLeaderExit) void command.kill()
    const { stdout } = await command.result
    expect(new TextDecoder().decode(stdout.bytes)).toBe("said")
    await holder.endTree(KILL)
    await untilSame(counts, before)
  },
)
test("a result that nobody reads makes no noise when the runtime ends, and its input is told", async () => {
  const unhandled: unknown[] = []
  const record = (reason: unknown): void => void unhandled.push(reason)
  process.on("unhandledRejection", record)
  const { runtime, started } = make()
  const { stdin, cancels } = endless()
  runtime.spawn("/bin/sleep", [], { stdin, onLeaderExit: "stop" })
  const read = runtime.spawn("/bin/sleep")
  while (started.length < 2) await Bun.sleep(1)
  await runtime.dispose()
  await Bun.sleep(50)
  process.off("unhandledRejection", record)
  expect(unhandled).toEqual([])
  expect(cancels()).toBe(1)
  await expect(read.result).rejects.toThrow("disposed")
})
test("a command that ends before its deadline leaves no timer", async () => {
  const { runtime } = make()
  const set = spyOn(globalThis, "setTimeout")
  const clear = spyOn(globalThis, "clearTimeout")
  try {
    await runtime.run("/bin/true", [], { deadlineMs: DEADLINE_MS })
    const at = set.mock.calls.findIndex(([, ms]) => ms === DEADLINE_MS)
    expect(at).not.toBe(-1)
    const timer: unknown = set.mock.results[at]!.value
    expect(clear.mock.calls.some(([cleared]) => cleared === timer)).toBe(true)
  } finally {
    set.mockRestore()
    clear.mockRestore()
  }
})
