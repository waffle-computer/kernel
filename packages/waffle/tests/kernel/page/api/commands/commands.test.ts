/** How a command begins and ends, on real tables and with a Worker that this thread plays. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import type { SpawnCommandOptions } from "../../../../../kernel/page/types/commands.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import { Domain, Errno, Kernel, PAGE_OWNER } from "../../../core.ts"
import { unix } from "../../../core/socket-steps.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import type { Beside } from "../../beside.ts"
import { Sockets } from "../../sockets.ts"
import { type Behaviour, type Made, makeRuntime } from "../fake-worker.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const encoder = new TextEncoder()
const TERM = 15
const [STOP, CONTINUE] = [19, 18]
/** Nobody else here has this number. */
const HOLDER = 7
const DEADLINE_MS = 98_765
const KILLED = { kind: "signaled", code: 9, status: 137 }
/** A start takes fewer turns of the page than this. */
const TURNS = 60
const LONG_ARGUMENT = 64 * 1024 * 1024
/** Descriptors that every program has. */
const STANDARD = 3
/** Where two programs meet. No file has this name. */
const MEETING = unix("\0meeting")

const programs: Record<string, Behaviour> = {
  "/bin/true": () => Promise.resolve(0),
  "/bin/sleep": ({ sleep }) => sleep(),
}
interface Counted extends Made {
  /** What is in use in the kernel's tables. */
  counts(): ReturnType<Kernel["counts"]>
}
const made: Made[] = []
function make(more: Record<string, Behaviour> = {}): Counted {
  let onlooker: Kernel | undefined
  const all = makeRuntime({ ...programs, ...more }, {}, (memory, at) => {
    onlooker = new Kernel(memory, at, PAGE_OWNER)
    return Promise.resolve()
  })
  made.push(all)
  return { ...all, counts: () => onlooker!.counts() }
}
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose().catch(() => {})
})
const socketsOf = (beside: Beside, { slot }: { readonly slot: number }): Sockets =>
  new Sockets(beside.world, beside.programIn(slot).task)
/** Asks until something else comes than `EAGAIN`. */
async function untilReady(ask: () => number): Promise<number> {
  for (;;) {
    const answer = ask()
    if (answer !== -Errno.AGAIN) return answer
    await Bun.sleep(1)
  }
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
  const set = spyOn(globalThis, "setTimeout")
  const command = runtime.spawn("/bin/sleep", [], { deadlineMs: DEADLINE_MS })
  const [expire] = set.mock.calls.find(([, ms]) => ms === DEADLINE_MS)!
  set.mockRestore()
  const requests = [command.kill, expire as () => void]
  if (first === "deadline") requests.reverse()
  for (const request of requests) void request()
  expect(await command.result).toMatchObject({ stopRequested: first })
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
  const { killGroup } = Kernel.prototype
  const spy = spyOn(Kernel.prototype, "killGroup").mockImplementation(function (
    this: Kernel,
    ...given
  ) {
    // It throws while somebody has the lock, and is called again later.
    const count = killGroup.apply(this, given)
    arrived.push(given[1])
    return count
  })
  expect(other.tryTake()).toBe(true)
  const stop = command.signal(STOP)
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  expect(arrived).toEqual([])
  other.drop()
  await Promise.all([stop, command.signal(CONTINUE)])
  spy.mockRestore()
  expect(arrived).toEqual([STOP, CONTINUE])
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
  ["its deadline", { deadlineMs: 20 }],
  ["the end of its first program, which stops it", { onLeaderExit: "stop" }],
])(
  "a command has its result after %s, though a program outside it keeps its output open",
  async (_, options) => {
    const taken = Promise.withResolvers<void>()
    const listens = Promise.withResolvers<void>()
    const { runtime, beside, counts } = make({
      "/bin/says": async (program) => {
        await program.write(1, "said")
        await listens.promise
        const sockets = socketsOf(beside, program)
        const fd = sockets.open(Domain.UNIX)
        expect(sockets.connect(fd, MEETING)).toBe(0)
        expect(sockets.give(fd, 1)).toBe(0)
        await taken.promise
        return options.onLeaderExit ? 0 : program.sleep()
      },
      // It has the same open file.
      "/bin/holds": async (program) => {
        const sockets = socketsOf(beside, program)
        const fd = sockets.open(Domain.UNIX)
        expect(sockets.bind(fd, MEETING)).toBe(0)
        expect(sockets.listen(fd, 1)).toBe(0)
        listens.resolve()
        const other = await untilReady(() => sockets.accept(fd))
        expect(await untilReady(() => sockets.take(other))).toBeGreaterThanOrEqual(STANDARD)
        taken.resolve()
        return program.sleep()
      },
    })
    await runtime.run("/bin/true")
    const before = counts()
    const command = runtime.spawn("/bin/says", [], options)
    const holder = runtime.spawn("/bin/holds")
    await taken.promise
    if (!options.deadlineMs && !options.onLeaderExit) void command.kill()
    const { stdout } = await command.result
    expect(new TextDecoder().decode(stdout.bytes)).toBe("said")
    await holder.kill()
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
