/** While a program uses a mapped part, the page's calls about other files go on, and those about the same one keep their order. */
import { afterAll, expect, test } from "bun:test"
import { EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { Whence } from "../../../../kernel/abi/wire.ts"
import { AS_ITSELF } from "../../../../kernel/core/page.ts"
import { PageOwner } from "../../../../kernel/core/page-in-rust.ts"
import { Busy, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { FileVisits } from "../../../../kernel/shared-memory/files/visit.ts"
import { Steps } from "../../../../kernel/page/own/files/steps.ts"
import { LastCalls } from "../../../../kernel/page/own/last-calls.ts"
import { FileLocks, type LockOrder } from "../../../../kernel/page/own/rooted/locks.ts"
import { OpenedFile } from "../../../../kernel/page/own/rooted/opened.ts"
import { PageStore } from "../../../../kernel/page/own/store.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { LockKind, LockMode } from "../../../../kernel/tables/file-locks.ts"
import { OpenFlag } from "../../../../kernel/tables/files.ts"
import type { RustCore } from "../../core.ts"
import { pageCore } from "../../page/api/memory.ts"
import { chooseForFile } from "../../scene.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { CREATE } from "../disk-volume.ts"
import { OwnPage } from "../own-page.ts"
import { resize } from "../programs.ts"
import { coldFile, evict, HOME, PAGE, PART, REST, Shared, SIZE, tick } from "./shared.ts"
import { never } from "./page-side.ts"

await chooseForFile(afterAll)
const FLAGS = OpenFlag.READ | OpenFlag.WRITE
const OTHER = "/open/other"
const TEXT = new TextEncoder().encode("nobody has mapped this")
/** Long enough for several looks at the part. */
const LOOKS_MS = 40
const filled = (length: number, byte: number): Uint8Array<ArrayBuffer> =>
  new Uint8Array(length).fill(byte)

/** What a call has answered so far. */
class Noted<T> {
  isOver = false
  constructor(readonly answer: Promise<T>) {
    const end = (): void => void (this.isOver = true)
    void answer.then(end, end)
  }
}
const errnoOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => 0,
    (error: { errno?: unknown }) => error.errno ?? error,
  )

/** A real page, with the turns of its file calls. */
class Aside extends Shared {
  readonly own: OwnPage
  readonly store: PageStore

  constructor(file?: File, lastCalls?: LastCalls) {
    super(file)
    this.own = new OwnPage(this.file.h.world, undefined, lastCalls)
    this.store = new PageStore(this.own.files)
    serveFiles(this.own.core, this.buffers, () => this.publish)
  }
  static async withOther(lastCalls?: LastCalls): Promise<Aside> {
    const a = new Aside(undefined, lastCalls)
    await a.store.contents.write(OTHER, TEXT)
    return a
  }
  get contents() {
    return this.store.contents
  }
  async handle(): Promise<number> {
    const { files, rust } = this.own
    const handle = await files.patient(() => rust.sure(rust.open(PATH, FLAGS, 0, AS_ITSELF)))
    expect(handle).toBeGreaterThan(0)
    return handle
  }
  async open(): Promise<OpenedFile> {
    const { saving } = this.store
    const parts = {
      steps: new Steps(this.own.files),
      saving,
      imageBytes: () => new Uint8Array(),
      bringContents: async () => false,
    }
    return new OpenedFile(parts, await this.handle(), PATH, FLAGS, false)
  }
  async readsOther(): Promise<void> {
    expect(await this.contents.read(OTHER)).toEqual(TEXT)
  }
  /** Of the part, from its start. */
  first(count: number): number[] {
    return Array.from(this.file.home.subarray(0, count))
  }
}

const calls: Record<string, (file: OpenedFile) => Promise<unknown>> = {
  read: (file) => file.read(new Uint8Array(PAGE), 0n),
  write: (file) => file.write(filled(5, 7), 0n),
  "long write": (file) => file.write(filled(SIZE, 7), 0n),
  "shorter length": (file) => file.truncate(BigInt(PAGE + 5)),
}
for (const [name, call] of Object.entries(calls))
  test(`other files are read while a ${name} waits for a part that is in use`, async () => {
    const a = await Aside.withOther()
    const file = await a.open()
    a.file.busy(Busy.Take)
    const waiting = new Noted(call(file))
    for (let i = 0; i < 5; i++) await a.readsOther()
    await Bun.sleep(LOOKS_MS)
    await a.readsOther()
    expect(waiting.isOver).toBe(false)
    expect(a.raised).toBe(0)
    a.file.busy(Busy.Release)
    expect(await errnoOf(waiting.answer)).toBe(0)
    a.file.free()
  })

test("other files are read while a buffer is on its way, which is asked for once", async () => {
  for (const errno of [0, Errno.EIO]) {
    const a = await Aside.withOther()
    const file = await a.open()
    a.isHere = false
    const into = new Uint8Array(4)
    const waiting = new Noted(file.read(into, 0n))
    await a.readsOther()
    await Bun.sleep(LOOKS_MS)
    await a.readsOther()
    expect(waiting.isOver).toBe(false)
    expect(a.requests).toEqual([a.file.part])
    a.isHere = errno === 0
    a.arrival.resolve(errno === 0 ? 0 : EIO)
    expect(await errnoOf(waiting.answer)).toBe(errno)
    if (errno === 0) expect(into).toEqual(filled(4, HOME))
    a.file.free()
  }
})

test("a call that waits for the disk keeps its turn", async () => {
  // In the part, whose contents have to be read first, and behind it.
  for (const place of [0, PART]) {
    const { file, volume } = coldFile()
    const a = new Aside(file)
    const { files, rust } = a.own
    const opening = new Noted(a.handle())
    while (!opening.isOver) {
      volume.disk.serveLoads()
      await tick()
    }
    const handle = await opening.answer
    evict(volume)
    const into = new Uint8Array(REST.length)
    const order: string[] = []
    const reading = files.patient(() => {
      const count = rust.sure(rust.read(handle, into, place))
      if (count !== BLOCK) order.push("read")
      return count
    })
    const all = [reading, files.patient(() => order.push("other"))]
    await Bun.sleep(LOOKS_MS)
    expect(order).toEqual([])
    const both = new Noted(Promise.all(all))
    while (!both.isOver) {
      volume.disk.serveLoads()
      await tick()
    }
    expect(await reading).toBe(into.length)
    expect(order).toEqual(["read", "other"])
    file.free()
  }
})

test("a wait for the disk keeps its turn beside a wait for a part", async () => {
  const { file, volume } = coldFile()
  const a = new Aside(file)
  const { files, rust } = a.own
  const during = async <T>(work: Promise<T>): Promise<T> => {
    const noted = new Noted(work)
    while (!noted.isOver) {
      volume.disk.serveLoads()
      await tick()
    }
    return work
  }
  const handle = await during(a.handle())
  const into = new Uint8Array(REST.length)
  const read = (place: number): number => rust.sure(rust.read(handle, into, place))
  await during(files.patient(() => read(0)))
  evict(volume)
  file.busy(Busy.Take)
  const order: string[] = []
  const inPart = files.patient(() => read(0))
  const behind = files.patient(() => {
    const count = read(PART)
    if (count !== BLOCK) order.push("read")
    return count
  })
  const other = files.patient(() => order.push("other"))
  await Bun.sleep(LOOKS_MS)
  expect(order).toEqual([])
  await during(Promise.all([behind, other]))
  expect(order).toEqual(["read", "other"])
  file.busy(Busy.Release)
  expect(await inPart).toBe(into.length)
  file.free()
})

/** A cold file, and one whose part is in use. The page has both open. */
async function coldAndUsed() {
  const { file: cold, volume } = coldFile()
  const { h } = cold
  const path = "/open/used"
  const fd = h.open(path, CREATE)
  expect(resize(h, fd, PAGE)).toBe(0)
  const used = new File(h, fd, PART, 0, 3 * PART)
  used.run(Pages.Load)
  const a = new Aside(cold)
  a.others.push(used)
  const { files, rust } = a.own
  const until = async <T>(work: Promise<T>): Promise<T> => {
    const noted = new Noted(work)
    while (!noted.isOver) {
      volume.disk.serveLoads()
      await tick()
    }
    return work
  }
  const open = (name: string): Promise<number> =>
    until(files.patient(() => rust.sure(rust.open(name, FLAGS, 0, AS_ITSELF))))
  const handles = { inUse: await open(path), onDisk: await open(PATH) }
  evict(volume)
  used.busy(Busy.Take)
  const free = (): void => {
    used.free()
    cold.free()
  }
  return { a, used, handles, until, free }
}
test("a visit that waits for the disk behind a call that has left its turn keeps its own", async () => {
  const { a, used, handles, until, free } = await coldAndUsed()
  const { files, rust, core } = a.own
  const write = new Noted(files.patient(() => files.writeNext(handles.inUse, filled(5, 7), 0)))
  const order: string[] = []
  const visits = new FileVisits(core, (step) => files.patient(step))
  const file = rust.descriptorOf(handles.onDisk)!
  const visit = visits
    .visit(file, 0, 4, never, () => void order.push("visit"))
    .then((size) => expect(size).toBe(SIZE))
  const behind = files.patient(() => order.push("other"))
  await Bun.sleep(LOOKS_MS)
  // The disk hasn't answered, so the visit still has its turn.
  expect(order).toEqual([])
  await until(Promise.all([visit, behind]))
  expect(write.isOver).toBe(false)
  used.busy(Busy.Release)
  expect(await write.answer).toBe(5)
  free()
})

test("a call outside the turns that waits for a part takes no turn from the next one", async () => {
  const { a, used, handles, until, free } = await coldAndUsed()
  const { files, rust } = a.own
  const order: string[] = []
  const into = new Uint8Array(REST.length)
  const reading = files.patient(() => {
    const count = rust.sure(rust.read(handles.onDisk, into, PART))
    if (count !== BLOCK) order.push("read")
    return count
  })
  const behind = files.patient(() => order.push("other"))
  expect(rust.read(handles.inUse, new Uint8Array(1), 0)).toBe(BLOCK)
  await Bun.sleep(LOOKS_MS)
  expect(order).toEqual([])
  await until(Promise.all([reading, behind]))
  expect(order).toEqual(["read", "other"])
  used.busy(Busy.Release)
  free()
})

test("whole contents that come one after another stay in that order", async () => {
  const a = await Aside.withOther()
  a.file.busy(Busy.Take)
  const all = [
    a.contents.write(PATH, filled(SIZE, 1)),
    a.contents.write(PATH, filled(PAGE, 2)),
    a.contents.read(PATH),
    a.contents.write(PATH, filled(3, 3)),
  ]
  await Bun.sleep(LOOKS_MS)
  a.file.busy(Busy.Release)
  const seen = await Promise.all(all)
  expect(seen[2]).toEqual(filled(PAGE, 2))
  expect(await a.contents.read(PATH)).toEqual(filled(3, 3))
  a.file.free()
})

test("calls on one opened file stay in their order", async () => {
  const a = await Aside.withOther()
  const file = await a.open()
  const into = new Uint8Array(4)
  a.file.busy(Busy.Take)
  const read = file.read(into, 0n)
  // It looks at the part only now and then by now, and later calls would look more often.
  await Bun.sleep(LOOKS_MS)
  const first = file.write(filled(4, 1), 0n)
  await Bun.sleep(LOOKS_MS)
  const second = file.write(filled(2, 2), 0n)
  await Bun.sleep(LOOKS_MS)
  const cut = file.truncate(1n)
  await tick()
  a.file.busy(Busy.Release)
  await Promise.all([read, first, second, cut])
  expect(into).toEqual(filled(4, HOME))
  expect(a.first(5)).toEqual([2, 0, 0, 0, 0])
  expect(await file.stat()).toMatchObject({ size: 1 })
  a.file.free()
})

test("a lock from the end on counts from where earlier calls have put that", async () => {
  const a = await Aside.withOther()
  const { files } = a.own
  const { at, kernel: worker } = a.file.h.world
  const { modules } = worker.core as RustCore
  const kernel = new PageOwner(worker.memory, at, undefined, (owner) => pageCore(owner, modules))
  const locks = new FileLocks(kernel, files, { watch: () => () => {} })
  const file = await a.open()
  a.file.busy(Busy.Take)
  const cut = file.truncate(BigInt(PAGE))
  await Bun.sleep(LOOKS_MS)
  const order: LockOrder = {
    kind: LockKind.PROCESS,
    mode: LockMode.WRITE,
    whence: Whence.END,
    start: BigInt(-PAGE - 1),
    length: 1n,
    mayWait: false,
    closed: never,
  }
  // Only in the shorter file that is before its first byte.
  const locked = errnoOf(locks.change(file, order))
  await Bun.sleep(LOOKS_MS)
  a.file.busy(Busy.Release)
  await cut
  expect(await locked).toBe(Errno.EINVAL)
  await locks.stop()
  a.file.free()
})

test("the end of the runtime ends a call whose part never gets free", async () => {
  const ending = new AbortController()
  const a = await Aside.withOther(new LastCalls(LOOKS_MS, ending.signal))
  const file = await a.open()
  a.file.busy(Busy.Take)
  const waiting = new Noted(file.write(filled(5, 7), 0n))
  await Bun.sleep(2 * LOOKS_MS)
  expect(waiting.isOver).toBe(false)
  ending.abort()
  await a.readsOther()
  expect(await errnoOf(waiting.answer)).toBe(Errno.ECANCELED)
  await a.readsOther()
  a.file.busy(Busy.Release)
  expect(a.first(5)).toEqual(Array.from(filled(5, HOME)))
  a.file.free()
})

test("a start that is given up ends its call, and others go on", async () => {
  const a = await Aside.withOther()
  const handle = await a.handle()
  const start = new AbortController()
  const { files } = a.own
  const steps = new Steps(files, start.signal)
  a.file.busy(Busy.Take)
  const waiting = steps.attempt(() => files.writeNext(handle, filled(5, 7), 0))
  await a.readsOther()
  const reason = new Error("nobody wants it")
  start.abort(reason)
  expect(await errnoOf(waiting)).toBe(reason)
  await a.readsOther()
  a.file.busy(Busy.Release)
  expect(a.first(5)).toEqual(Array.from(filled(5, HOME)))
  a.file.free()
})

/** The program has the part for nine of ten milliseconds, until this is stopped. */
async function useOften(file: File, isOver: () => boolean): Promise<void> {
  while (!isOver()) {
    file.busy(Busy.Take)
    await Bun.sleep(9)
    file.busy(Busy.Release)
    await Bun.sleep(1)
  }
}
/** Its times are for whoever compares them. They decide nothing here. */
for (const isUsed of [false, true]) {
  const how = isUsed ? "in use" : "that nobody uses"
  test(`a page writes to a part ${how} and reads another file 100 times`, async () => {
    const a = await Aside.withOther()
    const file = await a.open()
    let isOver = false
    let writes = 0
    const write = async (): Promise<void> => {
      for (; !isOver; writes++) {
        await file.write(filled(PAGE, 7), 0n)
        await tick()
      }
    }
    const others = [write()].concat(isUsed ? useOften(a.file, () => isOver) : [])
    const times: number[] = []
    const start = performance.now()
    for (let i = 0; i < 100; i++) {
      const begin = performance.now()
      await a.readsOther()
      times.push(performance.now() - begin)
      await tick()
    }
    const all = (performance.now() - start).toFixed(0)
    isOver = true
    await Promise.all(others)
    expect(writes).toBeGreaterThan(0)
    expect(a.file.home[0]).toBe(7)
    const [median, longest] = [50, 99].map((at) =>
      times.toSorted((one, other) => one - other)[at]!.toFixed(2),
    )
    console.log(
      `A part ${how}: 100 reads in ${all} ms, ${median} ms in the middle, ${longest} ms at most, beside ${writes} writes`,
    )
    a.file.free()
  })
}
