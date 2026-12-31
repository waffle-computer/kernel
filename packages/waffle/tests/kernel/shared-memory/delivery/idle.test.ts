/**
 * A stored volume's disk Worker sleeps in the way that no browser loses a wake-up of, and doesn't look by itself, unless the page has
 * something on its way to it. It runs in a thread of its own here, and this thread is the page and a program.
 */
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test"
import type { FromPage } from "../../../../kernel/shared-memory/delivery/mail.ts"
import { wakeDisk } from "../../../../kernel/shared-memory/delivery/system.ts"
import { Errno as StoreErrno } from "../../../../kernel/tables/files.ts"
import { fileState, letGo, takeBack } from "../../../../store/disk/disk-hold.ts"
import { DISK_OWNER, Doing, G } from "../../../../kernel/tables/layout.ts"
import { kernelLayout } from "../../../../kernel/tables/memory.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { memories } from "../../core/version.ts"
import { chooseForFile } from "../../scene.ts"
import { answering, AT_CWD, tablesFor, worldOn } from "../../world.ts"
import { Scene } from "./fixture.ts"
import { type IdleDisk, MOUNTED, Rush, Told, VOLUME } from "./idle-disk.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** Only for one that hangs. */
setDefaultTimeout(60_000)
/** Longer than two looks of a Worker that waits for messages. */
const QUIET_MS = 600
/** So many answers in a row say that the disk Worker doesn't wait in between. */
const MANY = 100
const SIZES = { pages: 256, processes: 64 }

let worker: Worker | undefined
afterEach(() => worker?.terminate())

class Idle {
  readonly target = {
    number: DISK_OWNER,
    worker: { postMessage: (mail: FromPage): void => this.post(mail) },
  }
  /** Before a message is posted. */
  onPost = (): void => {}
  constructor(
    readonly scene: Scene,
    private readonly disk: Worker,
    readonly told: Int32Array,
  ) {
    scene.onWake = (owner) => {
      if (owner === DISK_OWNER) wakeDisk(this.w)
    }
  }
  static async start(losesWakes = false): Promise<Idle> {
    const at = kernelLayout(SIZES)
    const memory = tablesFor(at)
    const told = new Int32Array(new SharedArrayBuffer(Told.WORDS * Int32Array.BYTES_PER_ELEMENT))
    const disk = new Worker(new URL("./idle-disk.ts", import.meta.url))
    worker = disk
    const mounted = new Promise<void>((resolve, reject) => {
      disk.onmessage = ({ data }) => data === MOUNTED && resolve()
      disk.onerror = ({ message }) => reject(new Error(message))
    })
    disk.postMessage({ tables: memories.get(memory)!, at, told, losesWakes } satisfies IdleDisk)
    await mounted
    const { tables } = answering
    answering.tables = () => memory
    try {
      return new Idle(
        new Scene(
          {},
          undefined,
          worldOn(() => {}, SIZES),
        ),
        disk,
        told,
      )
    } finally {
      answering.tables = tables
    }
  }
  get w(): Int32Array {
    return this.scene.world.store
  }
  private post(bufferMail: FromPage): void {
    this.onPost()
    this.disk.postMessage({ volume: VOLUME, bufferMail })
  }
  /** The disk Worker takes its place among those that get buffers. */
  join(): void {
    this.scene.recipients.set(DISK_OWNER, this.target)
    this.scene.page.welcome(this.target)
  }
  /** From its next look on it finds more to do each time, until it hears a message. */
  rush(rush: Rush): void {
    Atomics.store(this.told, Told.RUSH, rush)
  }
  is(what: Told, value: number): boolean {
    return Atomics.load(this.told, what) === value
  }
  private get isAsleep(): boolean {
    return Atomics.load(this.scene.world.words, G.DiskDoing) === Doing.Sleep
  }
  /** Until it has slept for a while without an end. */
  async quiet(): Promise<void> {
    for (;;) {
      const naps = Atomics.load(this.told, Told.NAPS)
      await Bun.sleep(QUIET_MS)
      if (naps > 0 && this.isAsleep && this.is(Told.NAPS, naps)) break
    }
    expect(this.is(Told.IS_DUE, 0)).toBe(true)
  }
  /** A program wants everything saved. */
  async sync(errno = 0): Promise<void> {
    const ticket = Atomics.add(this.w, Head.SYNC_WANT, 1) + 1
    wakeDisk(this.w)
    await this.answered(ticket)
    expect(Atomics.load(this.w, Head.SYNC_ERRNO)).toBe(errno)
  }
  answered(ticket: number): Promise<void> {
    return until(() => Atomics.load(this.w, Head.SYNC_DONE) - ticket >= 0)
  }
  /** The last save of a hidden page fails, and then another tab has the volume when somebody looks at the page again. */
  async failsAndWaitsInLine(): Promise<void> {
    const { w, told, scene } = this
    Atomics.store(told, Told.FAILS, 1)
    Atomics.store(told, Told.LOCKED, 1)
    const { by, seat } = scene.world
    expect(by.mkdir(seat.proc, AT_CWD, "/open/last", 0o700)).toBe(0)
    letGo(w)
    await until(() => fileState(w) === FileState.CLOSED)
    expect(Atomics.load(w, Head.FAILED)).not.toBe(0)
    takeBack(w)
    await until(() => fileState(w) === FileState.RETURNING)
  }
  /** The other tab gives the lock back. */
  async getsLock(): Promise<void> {
    Atomics.store(this.told, Told.LOCKED, 0)
    Atomics.notify(this.told, Told.LOCKED)
    await until(() => fileState(this.w) === FileState.OPEN)
  }
  /** The next sleep waits for `work`, after it was found that no message is due. */
  async beforeSleep(work: () => Promise<void>): Promise<void> {
    Atomics.store(this.told, Told.HOLDS, 1)
    wakeDisk(this.w)
    await until(() => this.is(Told.IS_HELD, 1))
    try {
      await work()
    } finally {
      Atomics.store(this.told, Told.HOLDS, 0)
      Atomics.notify(this.told, Told.HOLDS)
    }
  }
}
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(1)
}

inRust("without a mapping it sleeps until a program needs it", async () => {
  const idle = await Idle.start()
  idle.join()
  await idle.quiet()
  await idle.sync()
  await idle.quiet()
  expect(idle.is(Told.HEARD, 0)).toBe(true)
})

for (const losesWakes of [false, true]) {
  const how = losesWakes ? ", also when asynchronous wake-ups are lost" : ""
  inRust(`it hears a delivery and a recall, and sleeps while a file is mapped${how}`, async () => {
    const idle = await Idle.start(losesWakes)
    const { scene } = idle
    idle.join()
    await idle.quiet()
    const a = scene.begin()
    expect(await scene.page.request(a.part)).toBe(0)
    await until(() => idle.is(Told.HEARD, 1))
    await idle.quiet()
    expect(scene.state(a.part)).toBeGreaterThan(0)
    expect(scene.reader.part().stored).toBe(true)
    expect(scene.reader.part().disk).toBe(2)
    await idle.sync()
    await idle.quiet()
    scene.rollback(a)
    scene.page.leaving(a.part)
    await scene.freed(a.part)
    expect(idle.is(Told.HEARD, 2)).toBe(true)
    await idle.quiet()
    expect(scene.errors).toEqual([])
  })
}

inRust("a message between its last look and its sleep ends that sleep", async () => {
  const idle = await Idle.start()
  const { scene } = idle
  idle.join()
  await idle.quiet()
  const a = scene.begin()
  await idle.beforeSleep(async () => {
    expect(await scene.page.request(a.part)).toBe(0)
    expect(idle.is(Told.HEARD, 0)).toBe(true)
  })
  await until(() => idle.is(Told.HEARD, 1))
  await idle.quiet()
  await idle.beforeSleep(async () => {
    scene.rollback(a)
    scene.page.leaving(a.part)
    const { length } = scene.woken
    await until(() => scene.woken.length > length)
    expect(idle.is(Told.HEARD, 1)).toBe(true)
  })
  await scene.freed(a.part)
  await idle.quiet()
})

for (const [what, rush] of [
  ["read what is not in memory", Rush.READS],
  ["sync", Rush.SYNCS],
  ["change more pages than there is room for", Rush.WRITES],
] as const) {
  inRust(`it hears a delivery and a recall while programs ${what} without a pause`, async () => {
    const idle = await Idle.start()
    const { scene } = idle
    idle.join()
    await idle.quiet()
    const a = scene.begin()
    await idle.beforeSleep(async () => {
      expect(await scene.page.request(a.part)).toBe(0)
      idle.rush(rush)
    })
    await until(() => idle.is(Told.HEARD, 1))
    await idle.quiet()
    await idle.beforeSleep(async () => {
      scene.rollback(a)
      scene.page.leaving(a.part)
      const { length } = scene.woken
      await until(() => scene.woken.length > length)
      idle.rush(rush)
    })
    // Only a message ends the rush, so it was heard during it.
    await until(() => idle.is(Told.HEARD, 2))
    await scene.freed(a.part)
    await idle.quiet()
    expect(scene.errors).toEqual([])
  })
}

inRust(
  "it hears a recall while it waits for the lock and programs sync a failed store without a pause",
  async () => {
    const idle = await Idle.start()
    const { scene, w } = idle
    idle.join()
    await idle.quiet()
    const a = scene.begin()
    expect(await scene.page.request(a.part)).toBe(0)
    await until(() => idle.is(Told.HEARD, 1))
    await idle.quiet()
    // The page tells of it later.
    scene.rollback(a)
    await idle.failsAndWaitsInLine()
    idle.rush(Rush.FAILED_SYNCS)
    await idle.sync(StoreErrno.IO)
    // From here on each answer is followed by the next question.
    await idle.answered(Atomics.load(w, Head.SYNC_WANT) + MANY)
    scene.page.leaving(a.part)
    // Only the recall ends the rush. The row and the charge go while the other tab still has the lock.
    await scene.freed(a.part)
    expect(fileState(w)).toBe(FileState.RETURNING)
    await idle.getsLock()
    expect(idle.is(Told.HEARD, 2)).toBe(true)
    await idle.quiet()
    expect(scene.errors).toEqual([])
  },
)

inRust("it sleeps again after a post that failed, and gets the buffer later", async () => {
  const idle = await Idle.start()
  const { scene } = idle
  idle.join()
  await idle.quiet()
  const error = new Error("failed post")
  idle.onPost = () => {
    // It sees the mark of a message that never comes.
    wakeDisk(idle.w)
    while (!idle.is(Told.IS_DUE, 1)) Atomics.wait(idle.told, Told.WORDS - 1, 0, 1)
    throw error
  }
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  expect(scene.errors).toEqual([error])
  await idle.quiet()
  expect(idle.is(Told.HEARD, 0)).toBe(true)
  idle.onPost = () => {}
  scene.page.welcome(idle.target)
  await until(() => idle.is(Told.HEARD, 1))
  await idle.quiet()
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
})

inRust("one that comes late gets the buffers that there are, and sleeps", async () => {
  const idle = await Idle.start()
  const { scene } = idle
  await idle.quiet()
  const a = scene.begin()
  expect(await scene.page.request(a.part)).toBe(0)
  expect(scene.state(a.part)).toBeGreaterThan(0)
  expect(scene.reader.part().disk).toBe(0)
  idle.join()
  await until(() => idle.is(Told.HEARD, 1))
  await idle.quiet()
  expect(scene.state(a.part)).toBeGreaterThan(0)
  expect(scene.reader.part().disk).toBe(2)
  scene.rollback(a)
  scene.page.leaving(a.part)
  await scene.freed(a.part)
  await idle.quiet()
})
