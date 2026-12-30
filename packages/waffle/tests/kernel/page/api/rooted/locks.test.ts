/** Locks of the page: among its own open files, and between them and those of programs. */
import { endProcess } from "../../../processes.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { Whence } from "../../../../../kernel/abi/wire.ts"
import type { LockRequest, OpenFile } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import { Access, PAGE_OWNER } from "../../../../../kernel/tables/layout.ts"
import { LockErrno, LockMode, NO_END } from "../../../../../kernel/tables/file-locks.ts"
import type { Task } from "../../../../../kernel/worker/task/task.ts"
import { isInRust } from "../../../core/files.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { type Beside, isWaiting, Someone } from "../../beside.ts"
import { Command, Flock, ProgramCalls } from "../../program-calls.ts"
import { errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import {
  abortable,
  bytesOf,
  closing,
  endAll,
  names,
  processes,
  read,
  start,
  write,
} from "./product.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

afterEach(endAll)

const WHOLE = { style: "flock", type: "exclusive" } as const
const SHARED = { style: "flock", type: "shared" } as const
const FREE = { style: "flock", type: "unlock" } as const
const DONE = { answer: undefined }

/** What `fd_lock` tells of a lock. */
const RECORD_BYTES = 24
type Range = readonly [start: number, end: number]
const bytes = (type: LockRequest["type"], from: bigint, length: bigint): LockRequest => ({
  style: "posix",
  type,
  start: from,
  length,
})
const patient = (request: LockRequest, signal?: AbortSignal): LockRequest => ({
  ...request,
  wait: true,
  ...(signal && { signal }),
})

/** A process beside the page, with one open file. */
class Program {
  private readonly calls: ProgramCalls
  private readonly fd: number

  constructor({ beside }: FileRuntime, path: string) {
    const { world } = beside
    const task = beside.newProcess()
    this.calls = new ProgramCalls(world, task)
    this.fd = new Someone(world, task).open(path, { access: Access.Read | Access.Write })
    expect(this.fd).toBeGreaterThanOrEqual(0)
  }
  /** Of the whole file. */
  flock(how: Flock): number {
    return this.calls.call("fd_flock", this.fd, how | Flock.NONBLOCK)
  }
  /** Whether it can't have the whole file for itself. */
  isKeptOut(): boolean {
    const isKept = this.flock(Flock.EXCLUSIVE) !== 0
    if (!isKept) expect(this.flock(Flock.UNLOCK)).toBe(0)
    return isKept
  }
  /** 0 or an errno. Nothing when it would sleep until it can have it. */
  lock(mode: LockMode, range: Range = [0, NO_END], mayWait = false): number | undefined {
    try {
      return this.ask(mayWait ? Command.SET_WAIT : Command.SET, mode, range)
    } catch (error) {
      if (isWaiting(error)) return undefined
      throw error
    }
  }
  /** What it cannot have now, as [start, end] of the first lock in the way. */
  hinders(range: Range = [0, NO_END]): Range | undefined {
    expect(this.ask(Command.GET, LockMode.WRITE, range)).toBe(0)
    const view = new DataView(this.calls.result(RECORD_BYTES).buffer)
    if (view.getUint32(0, true) === LockMode.NONE) return undefined
    const [start, length] = [8, 16].map((at) => Number(view.getBigUint64(at, true))) as [
      number,
      number,
    ]
    return [start, length === 0 ? NO_END : start + length - 1]
  }
  private ask(command: Command, mode: LockMode, [from, end]: Range): number {
    const length = end === NO_END ? 0 : end - from + 1
    return this.calls.call("fd_lock", this.fd, command, mode, Whence.SET, from, length)
  }
}
/** Starts processes until there is no room for one more. Answers the last one. */
function fill(beside: Beside): Task {
  const all: Task[] = []
  const more = (): void => {
    for (;;) all.push(beside.newProcess())
  }
  expect(more).toThrow("no process")
  return all.at(-1)!
}
/** Whether a call still waits after others had their turn. */
async function waits(call: Promise<unknown>): Promise<boolean> {
  const nothing = Symbol("nothing")
  await Bun.sleep(10)
  return (await Promise.race([call.catch(() => {}), Promise.resolve(nothing)])) === nothing
}
async function files(all: FileRuntime, count: number): Promise<OpenFile[]> {
  const root = await all.filesystem.root("/")
  await write(root, "data", "0123456789")
  return Promise.all(
    Array.from({ length: count }, () => root.open("data", { access: "readwrite" })),
  )
}

test("one of two who open a file can have it for itself", async () => {
  const [one, other] = (await files(await start(), 2)) as [OpenFile, OpenFile]
  await one.lock(WHOLE)
  expect(await errnoOf(other.lock(SHARED))).toBe(Errno.EAGAIN)
  const wait = other.lock(patient(WHOLE))
  expect(await waits(wait)).toBe(true)
  await one.lock(FREE)
  await wait
  expect(await errnoOf(one.lock(SHARED))).toBe(Errno.EAGAIN)
  await other.lock(SHARED)
  await one.lock(SHARED)
})
test("a lock belongs to all duplicates, and the last one that is closed drops it", async () => {
  const range = { style: "ofd", type: "exclusive", start: 0n, length: 4n } as const
  for (const request of [WHOLE, range]) {
    const [one, other] = (await files(await start(), 2)) as [OpenFile, OpenFile]
    const twin = await one.duplicate()
    await one.lock(request)
    await twin.lock(request)
    await one.close()
    expect(await errnoOf(other.lock(request))).toBe(Errno.EAGAIN)
    await twin.close()
    await other.lock(request)
    await endAll()
  }
})
test("programs and the page wait for each other's locks", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  expect(program.flock(Flock.EXCLUSIVE)).toBe(0)
  expect(await errnoOf(file.lock(WHOLE))).toBe(Errno.EAGAIN)
  const wait = file.lock(patient(WHOLE))
  expect(await waits(wait)).toBe(true)
  expect(program.flock(Flock.UNLOCK)).toBe(0)
  await wait
  expect(program.flock(Flock.SHARED)).toBe(-LockErrno.AGAIN)
  await file.close()
  expect(program.flock(Flock.SHARED)).toBe(0)
})
test("ranges count from the start, the position or the end, and backwards too", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  const cases: [LockRequest, Range][] = [
    [bytes("exclusive", 2n, 3n), [2, 4]],
    [bytes("exclusive", 5n, -2n), [3, 4]],
    [bytes("exclusive", 7n, 0n), [7, NO_END]],
    [{ ...bytes("exclusive", 1n, 1n), whence: "current" }, [5, 5]],
    [{ ...bytes("exclusive", -1n, 5n), whence: "end" }, [9, 13]],
    [{ style: "posix", type: "exclusive" }, [0, NO_END]],
  ]
  await file.seek(4n, "start")
  for (const [request, range] of cases) {
    await file.lock(request)
    expect(program.hinders()).toEqual(range)
    await file.lock({ ...request, type: "unlock" })
    expect(program.hinders()).toBeUndefined()
  }
  const wrong: [LockRequest, number][] = [
    [bytes("exclusive", -1n, 1n), Errno.EINVAL],
    [bytes("exclusive", 1n, -2n), Errno.EINVAL],
    [bytes("exclusive", 2n ** 60n, 1n), Errno.EOVERFLOW],
    [bytes("exclusive", 1n, 2n ** 60n), Errno.EOVERFLOW],
  ]
  for (const [request, errno] of wrong) expect(await errnoOf(file.lock(request))).toBe(errno)
})
test("a range stays the same while the call waits for it, wherever the position and the end go", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  const cases: [LockRequest["whence"], () => Promise<unknown>][] = [
    ["current", () => file.seek(4n, "start")],
    ["end", () => file.truncate(5n)],
  ]
  for (const [whence, move] of cases) {
    await file.seek(0n, "end")
    expect(program.lock(LockMode.WRITE)).toBe(0)
    const wait = file.lock(patient({ ...bytes("exclusive", 0n, 1n), whence }))
    expect(await waits(wait)).toBe(true)
    await move()
    expect(program.lock(LockMode.NONE)).toBe(0)
    await wait
    expect(program.hinders()).toEqual([10, 10])
    await file.lock(bytes("unlock", 0n, 0n))
  }
})
test("closing any file of the page drops its ranges on that file, and no other locks", async () => {
  const all = await start()
  const [one, other, third] = (await files(all, 3)) as [OpenFile, OpenFile, OpenFile]
  const program = new Program(all, "/data")
  await one.lock(bytes("exclusive", 0n, 4n))
  // The page is one process, so its files are not in each other's way.
  await other.lock(bytes("exclusive", 2n, 4n))
  expect(program.hinders()).toEqual([0, 5])
  await one.lock(WHOLE)
  await other.lock({ style: "ofd", type: "exclusive", start: 100n, length: 1n })
  await third.close()
  expect(program.hinders([0, 50])).toBeUndefined()
  expect(program.isKeptOut()).toBe(true)
  expect(program.hinders()).toEqual([100, 100])
})
test("closing one of two duplicates drops the ranges of the page on that file too", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  const twin = await file.duplicate()
  await file.lock(WHOLE)
  await file.lock(bytes("exclusive", 0n, 4n))
  expect(program.hinders()).toEqual([0, 3])
  await twin.close()
  expect(program.hinders()).toBeUndefined()
  expect(program.isKeptOut()).toBe(true)
})
test("a lock needs one more process, and the page can ask again when there was no room", async () => {
  const all = await start()
  const { beside } = all
  beside.root.put("/data", bytesOf("0123456789"))
  const root = await all.filesystem.root("/")
  const ask = async (): Promise<void> => {
    const file = await root.open("data", { access: "readwrite" })
    await closing(file, file.lock(WHOLE))
  }
  const last = fill(beside)
  // With Rust a file belongs to that process from the start, so opening it is what fails.
  expect(await errnoOf(ask())).toBe(isInRust() ? Errno.EAGAIN : Errno.ENOLCK)
  endProcess(beside.world.kernel, last.slot, 0)
  expect(await errnoOf(ask())).toEqual(DONE)
})
test("a file that the page only reads or lists for a moment drops no range", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  const root = await all.filesystem.root("/")
  await file.lock(bytes("exclusive", 0n, 4n))
  expect(await read(root, "data")).toBe("0123456789")
  expect(await names(root, ".")).toContain("data")
  expect(program.hinders()).toEqual([0, 3])
})
test("the page closes files while somebody watches, and their locks go", async () => {
  const all = await start()
  const [file, twin] = (await files(all, 2)) as [OpenFile, OpenFile]
  const program = new Program(all, "/data")
  const watching = all.filesystem.watch("/")
  await file.lock(WHOLE)
  await file.lock(bytes("exclusive", 0n, 4n))
  expect(program.hinders()).toEqual([0, 3])
  await twin.close()
  expect(program.hinders()).toBeUndefined()
  expect(program.isKeptOut()).toBe(true)
  await file.close()
  expect(program.isKeptOut()).toBe(false)
  await watching.close()
})
test("whatever the page does with its locks waits until the tables are free", async () => {
  const all = await start()
  const [file, twin] = (await files(all, 2)) as [OpenFile, OpenFile]
  const program = new Program(all, "/data")
  await file.lock(bytes("exclusive", 0n, 4n))
  const lock = new LockKeeper(all, PAGE_OWNER + 4)
  const steps: [() => Promise<unknown>, Range | undefined][] = [
    [() => file.lock(bytes("exclusive", 0n, 8n)), [0, 7]],
    [() => twin.close(), undefined],
    [() => file.lock({ style: "ofd", type: "exclusive", start: 2n, length: 1n }), [2, 2]],
    [() => file.close(), undefined],
  ]
  for (const [step, range] of steps) {
    lock.take()
    const done = step()
    expect(await waits(done)).toBe(true)
    lock.drop()
    await done
    expect(program.hinders()).toEqual(range)
  }
})
test("two who wait for each other's ranges hear of it", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  expect(program.lock(LockMode.WRITE, [0, 9])).toBe(0)
  await file.lock(bytes("exclusive", 100n, 10n))
  expect(program.lock(LockMode.WRITE, [100, 109], true)).toBeUndefined()
  expect(await errnoOf(file.lock(patient(bytes("exclusive", 0n, 10n))))).toBe(Errno.EDEADLK)

  // And the other way round, until the page no longer waits.
  const { signal, abort } = abortable()
  expect(program.lock(LockMode.WRITE, [0, 9])).toBe(0)
  const wait = file.lock(patient(bytes("exclusive", 0n, 10n), signal))
  expect(await waits(wait)).toBe(true)
  expect(program.lock(LockMode.WRITE, [100, 109], true)).toBe(-LockErrno.DEADLK)
  abort()
  expect(await errnoOf(wait)).toBe(Errno.EINTR)
  expect(program.lock(LockMode.WRITE, [100, 109], true)).toBeUndefined()
})
test("whoever no longer wants a lock doesn't get it later", async () => {
  const [one, other, third] = (await files(await start(), 3)) as [OpenFile, OpenFile, OpenFile]
  await one.lock(WHOLE)
  const { signal, abort } = abortable()
  const wait = errnoOf(other.lock(patient(WHOLE, signal)))
  expect(await waits(wait)).toBe(true)
  abort()
  expect(await wait).toBe(Errno.EINTR)
  expect(await errnoOf(other.lock({ ...SHARED, signal }))).toBe(Errno.EINTR)
  // Closing one of two duplicates ends what was asked of that one.
  const twin = await other.duplicate()
  const closed = errnoOf(twin.lock(patient(WHOLE)))
  const stays = other.lock(patient(WHOLE))
  expect(await waits(closed)).toBe(true)
  await twin.close()
  expect(await closed).toBe(Errno.EBADF)
  expect(await waits(stays)).toBe(true)
  await one.close()
  await stays
  expect(await errnoOf(third.lock(SHARED))).toBe(Errno.EAGAIN)
  await other.close()
  await third.lock(WHOLE)
})
for (const when of ["before the end", "from a hook at the end"])
  test(`a lock that is asked for ${when} is refused when it would have to wait`, async () => {
    const all = await start()
    const [one, other, third] = (await files(all, 3)) as [OpenFile, OpenFile, OpenFile]
    await one.lock(WHOLE)
    const ask = (): Promise<unknown> => errnoOf(other.lock(patient(WHOLE)))
    let answer = when === "before the end" ? ask() : undefined
    all.runtime.onDispose(async () => {
      answer ??= ask()
      // One that is free can still be had.
      expect(await errnoOf(third.lock(bytes("exclusive", 0n, 1n)))).toEqual(DONE)
    })
    await all.runtime.dispose()
    expect(await answer).toBe(Errno.EINTR)
    expect(await errnoOf(third.lock(WHOLE))).toBe(Errno.EBADF)
    // That for the locks has ended. With the core in Rust the page keeps one for its files.
    expect(processes(all)).toBe(all.core ? 1 : 0)
    const program = new Program(all, "/data")
    expect(program.flock(Flock.EXCLUSIVE)).toBe(0)
    expect(program.lock(LockMode.WRITE)).toBe(0)
  })
test("a file has to be open for what its lock is about", async () => {
  const { filesystem } = await start()
  const root = await filesystem.root("/")
  await write(root, "data", "0123456789")
  const reader = await root.open("data", { access: "read" })
  const writer = await root.open("data", { access: "write" })
  const place = await root.open("data", { access: "path" })
  const directory = await root.open(".", { access: "read", directory: true })
  expect(await errnoOf(reader.lock(bytes("exclusive", 0n, 1n)))).toBe(Errno.EBADF)
  expect(await errnoOf(writer.lock(bytes("shared", 0n, 1n)))).toBe(Errno.EBADF)
  expect(await errnoOf(place.lock(SHARED))).toBe(Errno.EBADF)
  await reader.lock(bytes("shared", 0n, 1n))
  await writer.lock(bytes("exclusive", 5n, 1n))
  await reader.lock(bytes("unlock", 0n, 0n))
  await reader.lock(WHOLE)
  await directory.lock(WHOLE)
})
test("a lock stays with the file when its name goes", async () => {
  const all = await start()
  const [one, other] = (await files(all, 2)) as [OpenFile, OpenFile]
  const root = await all.filesystem.root("/")
  await one.lock(WHOLE)
  await root.rename("data", "moved")
  const again = await root.open("moved", { access: "read" })
  expect(await errnoOf(again.lock(WHOLE))).toBe(Errno.EAGAIN)
  await root.unlink("moved")
  expect(await errnoOf(other.lock(WHOLE))).toBe(Errno.EAGAIN)
  await write(root, "data", "another one")
  await (await root.open("data", { access: "read" })).lock(WHOLE)
})
test("a request that makes no sense is refused at once", async () => {
  const [file] = (await files(await start(), 1)) as [OpenFile]
  // From a page without types.
  const wrong: unknown[] = [
    { style: "other", type: "shared" },
    { style: "flock", type: "other" },
    { style: "posix", type: "shared", whence: "other" },
  ]
  for (const request of wrong)
    expect(await errnoOf(file.lock(request as LockRequest))).toBe(Errno.EINVAL)
})
