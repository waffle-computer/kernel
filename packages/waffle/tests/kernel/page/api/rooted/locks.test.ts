/** Locks of the page: among its own open files, and between them and those of programs. */
import { afterEach, expect, test } from "bun:test"
import { addedTo } from "../../../../../kernel/core-install.ts"
import type { LockRequest, OpenFile } from "../../../../../kernel/page/types/rooted.ts"
import { Errno } from "../../../../../vfs/errno.ts"
import {
  Kernel,
  LockErrno,
  LockKind,
  LockMode,
  newStat,
  NO_END,
  PAGE_OWNER,
  ROOT_INO,
  WOULD_BLOCK,
} from "../../../core.ts"
import { LockKeeper } from "../../../lock-keeper.ts"
import { errnoOf, type FileRuntime } from "../files/file-runtime.ts"
import { abortable, endAll, processes, start, write } from "./product.ts"

afterEach(endAll)

const WHOLE = { style: "flock", type: "exclusive" } as const
const SHARED = { style: "flock", type: "shared" } as const
const FREE = { style: "flock", type: "unlock" } as const
const DONE = { answer: undefined }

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
  /** An open file that nobody else has. */
  private static readonly FILE = 900
  private readonly kernel: Kernel
  private readonly slot: number
  private readonly inode: number

  constructor({ memory, at, files }: FileRuntime, path: string) {
    this.kernel = new Kernel(memory, at, PAGE_OWNER + 3)
    this.kernel.mutex.mayPark = false
    this.slot = this.kernel.createHost(PAGE_OWNER + 3)
    files.actFor(0, 0)
    const stat = newStat()
    expect(files.stat(ROOT_INO, path, true, stat)).toBe(0)
    this.inode = stat.row
  }
  lock(kind: LockKind, mode: LockMode, [from, end]: Range = [0, NO_END], mayWait = false): number {
    const request = { kind, inode: this.inode, mode, start: from, end }
    return addedTo(this.kernel).locks.change(this.slot, Program.FILE, request, mayWait)
  }
  /** What it cannot have now, as [start, end] of the first lock in the way. */
  hinders(kind: LockKind, range: Range = [0, NO_END]): Range | undefined {
    const [from, end] = range
    const request = { kind, inode: this.inode, mode: LockMode.WRITE, start: from, end }
    const held = { mode: LockMode.NONE, pid: 0, start: 0, end: 0 }
    const { locks } = addedTo(this.kernel)
    return locks.test(this.slot, Program.FILE, request, held) ? [held.start, held.end] : undefined
  }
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
  expect(program.lock(LockKind.FLOCK, LockMode.WRITE)).toBe(0)
  expect(await errnoOf(file.lock(WHOLE))).toBe(Errno.EAGAIN)
  const wait = file.lock(patient(WHOLE))
  expect(await waits(wait)).toBe(true)
  expect(program.lock(LockKind.FLOCK, LockMode.NONE)).toBe(0)
  await wait
  expect(program.lock(LockKind.FLOCK, LockMode.READ)).toBe(-LockErrno.AGAIN)
  await file.close()
  expect(program.lock(LockKind.FLOCK, LockMode.READ)).toBe(0)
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
    expect(program.hinders(LockKind.PROCESS)).toEqual(range)
    await file.lock({ ...request, type: "unlock" })
    expect(program.hinders(LockKind.PROCESS)).toBeUndefined()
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
    expect(program.lock(LockKind.PROCESS, LockMode.WRITE)).toBe(0)
    const wait = file.lock(patient({ ...bytes("exclusive", 0n, 1n), whence }))
    expect(await waits(wait)).toBe(true)
    await move()
    expect(program.lock(LockKind.PROCESS, LockMode.NONE)).toBe(0)
    await wait
    expect(program.hinders(LockKind.PROCESS)).toEqual([10, 10])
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
  expect(program.hinders(LockKind.PROCESS)).toEqual([0, 5])
  await one.lock(WHOLE)
  await other.lock({ style: "ofd", type: "exclusive", start: 100n, length: 1n })
  await third.close()
  expect(program.hinders(LockKind.PROCESS, [0, 50])).toBeUndefined()
  expect(program.hinders(LockKind.FLOCK)).toBeDefined()
  expect(program.hinders(LockKind.PROCESS)).toEqual([100, 100])
})
test("the page closes files while somebody watches, and their locks go", async () => {
  const all = await start()
  const [file, twin] = (await files(all, 2)) as [OpenFile, OpenFile]
  const program = new Program(all, "/data")
  const watching = all.filesystem.watch("/")
  await file.lock(WHOLE)
  await file.lock(bytes("exclusive", 0n, 4n))
  expect(program.hinders(LockKind.PROCESS)).toEqual([0, 3])
  await twin.close()
  expect(program.hinders(LockKind.PROCESS)).toBeUndefined()
  expect(program.hinders(LockKind.FLOCK)).toBeDefined()
  await file.close()
  expect(program.hinders(LockKind.FLOCK)).toBeUndefined()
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
    expect(program.hinders(LockKind.PROCESS)).toEqual(range)
  }
})
test("two who wait for each other's ranges hear of it", async () => {
  const all = await start()
  const [file] = (await files(all, 1)) as [OpenFile]
  const program = new Program(all, "/data")
  expect(program.lock(LockKind.PROCESS, LockMode.WRITE, [0, 9])).toBe(0)
  await file.lock(bytes("exclusive", 100n, 10n))
  expect(program.lock(LockKind.PROCESS, LockMode.WRITE, [100, 109], true)).toBe(WOULD_BLOCK)
  expect(await errnoOf(file.lock(patient(bytes("exclusive", 0n, 10n))))).toBe(Errno.EDEADLK)

  // And the other way round, until the page no longer waits.
  const { signal, abort } = abortable()
  expect(program.lock(LockKind.PROCESS, LockMode.WRITE, [0, 9])).toBe(0)
  const wait = file.lock(patient(bytes("exclusive", 0n, 10n), signal))
  expect(await waits(wait)).toBe(true)
  expect(program.lock(LockKind.PROCESS, LockMode.WRITE, [100, 109], true)).toBe(-LockErrno.DEADLK)
  abort()
  expect(await errnoOf(wait)).toBe(Errno.EINTR)
  expect(program.lock(LockKind.PROCESS, LockMode.WRITE, [100, 109], true)).toBe(WOULD_BLOCK)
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
    expect(processes(all)).toBe(0)
    const program = new Program(all, "/data")
    expect(program.lock(LockKind.FLOCK, LockMode.WRITE)).toBe(0)
    expect(program.lock(LockKind.PROCESS, LockMode.WRITE)).toBe(0)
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
