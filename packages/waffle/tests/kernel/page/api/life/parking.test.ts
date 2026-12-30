/** What a page does with its volume while nobody looks at it. A person's eyes and the disk Worker are played here. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { FakeLocks } from "../../../../../../../tools/waffle-sim/origin/locks.ts"
import type { Life, Machine } from "../../../../../kernel/page/api/page.ts"
import { type PageView, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { Fate, hearOfVolume } from "../../../../../kernel/page/api/life/volume-news.ts"
import { createRuntime } from "../../../../../kernel/page/api/start.ts"
import type { RuntimeOptions } from "../../../../../runtime.ts"
import { fileState, isHidden, setFileState } from "../../../../../store/disk/disk-hold.ts"
import type { Locks } from "../../../../../store/disk/web-locks.ts"
import { OwnerLossReason } from "../../../../../vfs/runtime-error.ts"
import { DiskHold, FileState, Head } from "../../../../../kernel/tables/store.ts"
import { quiet, until } from "../tabs/played-site.ts"
import { machineOf, type TestMachine } from "./machine.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

/** Only a page that hears nothing from its disk waits so long. */
const PATIENT_MS = 20_000
type Park = "auto" | "hidden" | "never"
const ends: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const end of ends.splice(0)) await end().catch(() => {})
})

class Eyes implements PageView {
  private readonly listeners = new Set<(sight: Sight) => void>()
  constructor(
    private isOn = true,
    private readonly isPhone = false,
    readonly lastSaveMs?: number,
    readonly lockMs?: number,
    readonly locks?: Locks,
  ) {}
  get listening(): number {
    return this.listeners.size
  }
  isHidden(): boolean {
    return !this.isOn
  }
  isStoppedWhenHidden(): boolean {
    return this.isPhone
  }
  listen(listener: (sight: Sight) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  see(sight: Sight): void {
    if (sight === Sight.Hidden) this.isOn = false
    if (sight === Sight.Visible) this.isOn = true
    for (const listener of Array.from(this.listeners)) listener(sight)
  }
}
const saved = (park?: Park): RuntimeOptions => ({
  filesystem: { storage: "opfs" },
  workspaceOwnership: { park },
})
async function running(eyes: Eyes, options: RuntimeOptions, machine = machineOf()) {
  const runtime = createRuntime(options, () => Promise.resolve(machine), eyes)
  ends.push(() => runtime.dispose())
  await runtime.filesystem.ready()
  const { w } = machine.files
  const isAway = (): boolean => Atomics.load(w, Head.DISK_HOLD) === DiskHold.LET_GO
  return { runtime, w, isAway }
}

test.each([
  { park: "hidden", isPhone: false, parks: true },
  { park: "auto", isPhone: true, parks: true },
  { park: "auto", isPhone: false, parks: false },
  { park: undefined, isPhone: true, parks: true },
  { park: "never", isPhone: true, parks: false },
] as const)("a hidden page with %p", async ({ park, isPhone, parks }) => {
  const eyes = new Eyes(true, isPhone)
  const { isAway } = await running(eyes, saved(park))
  expect(isAway()).toBe(false)
  eyes.see(Sight.Hidden)
  expect(isAway()).toBe(parks)
  eyes.see(Sight.Visible)
  expect(isAway()).toBe(false)
})
test("the disk Worker hears whether anybody can see the page, also when that keeps its volume", async () => {
  const eyes = new Eyes()
  const { w } = await running(eyes, saved("never"))
  expect(isHidden(w)).toBe(false)
  eyes.see(Sight.Hidden)
  expect(isHidden(w)).toBe(true)
  const wake = Atomics.load(w, Head.DISK_WAKE)
  eyes.see(Sight.Visible)
  expect(isHidden(w)).toBe(false)
  expect(Atomics.load(w, Head.DISK_WAKE)).not.toBe(wake)
})
test("the disk Worker of a page that is hidden from its start hears that too", async () => {
  const { w } = await running(new Eyes(false), saved("never"))
  expect(isHidden(w)).toBe(true)
})
test("a page that is left hurries its disk Worker, whatever it was told, and has its files again when somebody goes back", async () => {
  const eyes = new Eyes()
  const { w, isAway } = await running(eyes, saved("never"))
  // The page only waits as long as the file is open.
  setFileState(w, FileState.CLOSING)
  eyes.see(Sight.Left)
  expect(isAway()).toBe(true)
  eyes.see(Sight.Restored)
  expect(isAway()).toBe(false)
})
test("a page that is left does not wait for good for a disk that hangs", async () => {
  const eyes = new Eyes()
  const { w } = await running(eyes, saved())
  eyes.see(Sight.Left)
  expect(fileState(w)).toBe(FileState.OPEN)
})
test("a page that is left while its disk Worker is still in line for the volume waits until it has left the line", async () => {
  const eyes = new Eyes()
  const { w } = await running(eyes, saved("hidden"))
  setFileState(w, FileState.RETURNING)
  // Another thread, because the page keeps this one busy.
  const worker = new Worker(new URL("line-worker.ts", import.meta.url).href)
  ends.push(async () => worker.terminate())
  await new Promise((resolve) => {
    worker.onmessage = resolve
    worker.postMessage(w)
  })
  eyes.see(Sight.Left)
  expect(fileState(w)).toBe(FileState.CLOSED)
})
test("a page that is left waits for its last save as long as it may", async () => {
  const eyes = new Eyes(true, false, PATIENT_MS)
  const { w } = await running(eyes, saved())
  const disk = new Worker(new URL("./slow-disk.ts", import.meta.url))
  ends.push(async () => disk.terminate())
  await new Promise((resolve) => {
    disk.onmessage = resolve
    disk.postMessage(w)
  })
  eyes.see(Sight.Left)
  expect(fileState(w)).toBe(FileState.CLOSING)
})
test.each([FileState.OPEN, FileState.CLOSING, FileState.RETURNING, FileState.LEAVING])(
  "a page that is left and then stopped waits until its disk Worker has given the lock back, from state %p on",
  async (state) => {
    // No time for the last save, so that only the stop waits.
    const eyes = new Eyes(true, false, 0, PATIENT_MS)
    const { w } = await running(eyes, saved("hidden"))
    setFileState(w, state)
    // Another thread, because the page keeps this one busy.
    const worker = new Worker(new URL("line-worker.ts", import.meta.url).href)
    ends.push(async () => worker.terminate())
    await new Promise((resolve) => {
      worker.onmessage = resolve
      worker.postMessage(w)
    })
    eyes.see(Sight.Left)
    eyes.see(Sight.Stopped)
    expect(fileState(w)).toBe(FileState.CLOSED)
  },
)
test("a page tells its disk Worker when the browser stops it and lets it go on, and that alone gives no volume away and takes none back", async () => {
  const eyes = new Eyes()
  const { w } = await running(eyes, saved("never"))
  const told = (): readonly number[] => [
    Atomics.load(w, Head.PAGE_STOPPED),
    Atomics.load(w, Head.DISK_HOLD),
  ]
  eyes.see(Sight.Hidden)
  eyes.see(Sight.Stopped)
  expect(told()).toEqual([1, DiskHold.KEEP])
  eyes.see(Sight.Resumed)
  expect(told()).toEqual([0, DiskHold.KEEP])
  eyes.see(Sight.Left)
  // No disk Worker answers here, and the page doesn't wait for good.
  eyes.see(Sight.Stopped)
  expect(told()).toEqual([1, DiskHold.LET_GO])
  eyes.see(Sight.Resumed)
  expect(told()).toEqual([0, DiskHold.LET_GO])
  eyes.see(Sight.Restored)
  expect(told()).toEqual([0, DiskHold.KEEP])
})
test("a page that is stopped with its volume says so until it goes on, and no other page does", async () => {
  const locks = new FakeLocks()
  const eyes = new Eyes(true, false, 0, 0, locks.manager("page"))
  const { w } = await running(eyes, saved("never"))
  const said: number[] = []
  const see = (...sights: readonly Sight[]): void => {
    for (const sight of sights) eyes.see(sight)
    said.push(locks.heldNames().length)
  }
  // In the background it keeps its volume, and nobody may end it for that.
  see(Sight.Hidden, Sight.Stopped)
  see(Sight.Resumed, Sight.Visible)
  see(Sight.Left)
  see(Sight.Stopped)
  eyes.see(Sight.Resumed)
  await quiet()
  see(Sight.Restored)
  setFileState(w, FileState.CLOSED)
  see(Sight.Left, Sight.Stopped)
  expect(said).toEqual([0, 0, 0, 1, 0, 0])
})
test("a runtime that ends while its page is stopped no longer says that it was", async () => {
  const locks = new FakeLocks()
  const eyes = new Eyes(true, false, 0, 0, locks.manager("page"))
  const { runtime } = await running(eyes, saved("never"))
  eyes.see(Sight.Left)
  eyes.see(Sight.Stopped)
  expect(locks.entries("page")).toBe(1)
  await runtime.dispose()
  await quiet()
  expect(locks.entries("page")).toBe(0)
})
test("the disk Worker of a page whose runtime ends hears of both too", async () => {
  const eyes = new Eyes()
  const { runtime, w } = await running(eyes, saved("never"))
  const ending = runtime.dispose()
  eyes.see(Sight.Stopped)
  expect(Atomics.load(w, Head.PAGE_STOPPED)).toBe(1)
  eyes.see(Sight.Resumed)
  expect(Atomics.load(w, Head.PAGE_STOPPED)).toBe(0)
  await ending
})
test("a window that is used again looks whether its site was cleared", async () => {
  const eyes = new Eyes()
  const { w } = await running(eyes, saved())
  const before = Atomics.load(w, Head.FILE_DOUBTS)
  eyes.see(Sight.Focused)
  expect(Atomics.load(w, Head.FILE_DOUBTS)).toBe(before + 1)
})
test("the disk Worker hears that somebody looks at the page", async () => {
  const { w } = await running(new Eyes(), saved("never"))
  expect(Atomics.load(w, Head.SEEN)).toBe(1)
})
test("the disk Worker of a page that opened hidden hears when somebody first looks, and then each change once", async () => {
  const eyes = new Eyes(false)
  const { w } = await running(eyes, saved("never"))
  const heard = (): number[] => [Head.SEEN, Head.PAGE_HIDDEN].map((word) => Atomics.load(w, word))
  expect(heard()).toEqual([0, 1])
  const before = Atomics.load(w, Head.DISK_WAKE)
  eyes.see(Sight.Visible)
  const first = Atomics.load(w, Head.DISK_WAKE)
  expect(first).toBeGreaterThan(before)
  expect(heard()).toEqual([1, 0])
  eyes.see(Sight.Hidden)
  expect(heard()).toEqual([1, 1])
  eyes.see(Sight.Visible)
  expect(heard()).toEqual([1, 0])
  expect(Atomics.load(w, Head.DISK_WAKE)).toBe(first + 2)
})
const STATES: Partial<Record<FileState, string>> = {
  [FileState.OPEN]: "open",
  [FileState.CLOSING]: "closing",
  [FileState.LEAVING]: "leaving the line",
  [FileState.CLOSED]: "closed",
}
const NOTED = {
  open: "noted while open, without its file",
  closing: "noted while closing, without its file",
  closed: "noted while closed, without its file",
} as const
/** Writes down what it is called for, and whether the page has let go of its file by then. */
function withNotes(onNote = (): void => {}): {
  readonly machine: TestMachine
  readonly calls: string[]
} {
  const machine = machineOf()
  const calls: string[] = []
  const note = (what: string) => (): void => {
    const isAway = Atomics.load(machine.files.w, Head.DISK_HOLD) === DiskHold.LET_GO
    calls.push(isAway ? `${what}, without its file` : what)
  }
  const lostChanges = {
    started: note("started"),
    look: note("look"),
    leaveNote: () => {
      note(`noted while ${STATES[fileState(machine.files.w)]}`)()
      onNote()
    },
    back: note("back"),
    reopened: note("reopened"),
  }
  return { machine: { ...machine, lostChanges }, calls }
}
test("a page that is left notes what it has not saved as soon as its last save has begun, and again after that. It takes the note back when somebody goes back", async () => {
  const eyes = new Eyes()
  // The last save is over once the page has noted something.
  const { machine, calls } = withNotes(() => setFileState(machine.files.w, FileState.CLOSING))
  await running(eyes, saved(), machine)
  expect(calls).toEqual(["started"])
  eyes.see(Sight.Left)
  expect(calls).toEqual(["started", NOTED.open, NOTED.closing])
  eyes.see(Sight.Restored)
  expect(calls).toEqual(["started", NOTED.open, NOTED.closing, "back, without its file"])
})
test("a hidden page that gives its file away does the same, and once more when it is closed. It has looked for the notes of others while it had its file", async () => {
  const eyes = new Eyes()
  const { machine, calls } = withNotes()
  await running(eyes, saved("hidden"), machine)
  const { w } = machine.files
  eyes.see(Sight.Hidden)
  const atOnce = ["started", "look", NOTED.open]
  expect(calls).toEqual(atOnce)
  // The file can still come back from both, with another save.
  for (const state of [FileState.CLOSING, FileState.LEAVING]) {
    setFileState(w, state)
    await quiet()
    expect(calls).toEqual(atOnce)
  }
  setFileState(w, FileState.CLOSED)
  await until(() => calls.length > atOnce.length, "it notes what the save has left out")
  expect(calls).toEqual(atOnce.concat(NOTED.closed))
  eyes.see(Sight.Left)
  expect(calls).toEqual(atOnce.concat(NOTED.closed, NOTED.closed, NOTED.closed))
})
test.each([Sight.Hidden, Sight.Left])(
  "the page has noted what is not saved before the app hears that it has no volume (%s)",
  async (sight) => {
    const eyes = new Eyes()
    const { machine, calls } = withNotes()
    await running(eyes, saved("hidden"), machine)
    const heard: string[][] = []
    const stop = hearOfVolume(({ fate }) => void (fate === Fate.Away && heard.push(calls.slice())))
    ends.push(async () => stop())
    eyes.see(sight)
    expect(heard).toHaveLength(1)
    expect(heard[0]).toContain(NOTED.open)
  },
)
test("a hidden page to which somebody comes back during its last save notes nothing more", async () => {
  const eyes = new Eyes()
  const { machine, calls } = withNotes()
  await running(eyes, saved("hidden"), machine)
  eyes.see(Sight.Hidden)
  eyes.see(Sight.Visible)
  setFileState(machine.files.w, FileState.CLOSED)
  await quiet()
  expect(calls.filter((call) => call.startsWith("noted"))).toEqual([NOTED.open])
})
test("a hidden page that keeps its file notes nothing", async () => {
  const eyes = new Eyes()
  const { machine, calls } = withNotes()
  await running(eyes, saved("never"), machine)
  eyes.see(Sight.Hidden)
  expect(calls).toEqual(["started"])
})
test("a page looks for the notes of others again once its file is open again, and not before", async () => {
  const story = news()
  const eyes = new Eyes()
  const { machine, calls } = withNotes()
  await running(eyes, saved("hidden"), machine)
  eyes.see(Sight.Hidden)
  setFileState(machine.files.w, FileState.CLOSED)
  eyes.see(Sight.Visible)
  await quiet()
  const tillBack = ["started", "look", NOTED.open, "back, without its file"]
  expect(calls).toEqual(tillBack)
  setFileState(machine.files.w, FileState.OPEN)
  await until(() => story.includes(Fate.Back), "the volume is back")
  expect(calls).toEqual(tillBack.concat("reopened"))
})
test("a page that is left while its runtime ends notes what is not saved", async () => {
  const eyes = new Eyes()
  const { machine, calls } = withNotes()
  const { runtime } = await running(eyes, saved(), machine)
  setFileState(machine.files.w, FileState.CLOSING)
  const ending = runtime.dispose()
  eyes.see(Sight.Left)
  await ending
  expect(calls).toEqual(["started", NOTED.closing, NOTED.closing])
})
test("files in memory are nothing to give away, so nobody listens", async () => {
  const eyes = new Eyes()
  await running(eyes, { workspaceOwnership: { park: "hidden" } })
  expect(eyes.listening).toBe(0)
})

function starting(eyes: Eyes, options: RuntimeOptions) {
  const { promise, resolve, reject } = Promise.withResolvers<Machine>()
  let starts = 0
  const start = (_: RuntimeOptions, _onError: unknown, { signal }: Life): Promise<Machine> => {
    starts++
    signal.addEventListener("abort", () => reject(signal.reason))
    return promise
  }
  const runtime = createRuntime(options, start, eyes)
  ends.push(() => runtime.dispose())
  const readiness = runtime.filesystem.ready().then(
    () => "ready",
    (error: unknown) => String(error),
  )
  return { runtime, readiness, resolve, starts: () => starts }
}
const HIDDEN = "Error: The page was hidden while its persistent filesystem was opening"

test("a start is over when its page is hidden, if it would have to give the volume away", async () => {
  const eyes = new Eyes()
  const { readiness } = starting(eyes, saved("hidden"))
  eyes.see(Sight.Hidden)
  expect(await readiness).toBe(HIDDEN)
  expect(eyes.listening).toBe(0)
})
test.each([
  { park: "never", isPhone: true },
  { park: "auto", isPhone: false },
  { park: "hidden", isPhone: false },
] as const)(
  "a start is over when its page is left, whatever it does when hidden: %p",
  async ({ park, isPhone }) => {
    const story = news()
    const eyes = new Eyes(true, isPhone)
    const { readiness } = starting(eyes, saved(park))
    eyes.see(Sight.Left)
    expect(await readiness).toBe(HIDDEN)
    expect(story).toEqual([Fate.Starting, Fate.GivenUp])
    expect(eyes.listening).toBe(0)
  },
)
test("a page that is left while its start is already ended says only that", async () => {
  const story = news()
  const eyes = new Eyes()
  const { runtime, readiness } = starting(eyes, saved())
  const ending = runtime.dispose()
  eyes.see(Sight.Left)
  await Promise.all([ending, readiness])
  expect(story).toEqual([Fate.Starting, Fate.Ended])
})
test("a page that is hidden already does not even begin", async () => {
  const { readiness, starts } = starting(new Eyes(false, true), saved())
  expect(await readiness).toBe(HIDDEN)
  expect(starts()).toBe(0)
})
test("a page that keeps its volume when it is hidden also starts like that", async () => {
  const eyes = new Eyes(false)
  const { readiness, resolve } = starting(eyes, saved())
  eyes.see(Sight.Hidden)
  resolve(machineOf())
  expect(await readiness).toBe("ready")
})

test("a runtime that ends does not take its volume back, and nobody listens after it", async () => {
  const eyes = new Eyes()
  const { runtime, isAway } = await running(eyes, saved("hidden"))
  eyes.see(Sight.Hidden)
  const ending = runtime.dispose()
  eyes.see(Sight.Visible)
  expect(isAway()).toBe(true)
  await ending
  expect(eyes.listening).toBe(0)
})
test.each([
  { sight: Sight.Hidden, park: "hidden", gives: true },
  { sight: Sight.Hidden, park: "never", gives: false },
  { sight: Sight.Left, park: "never", gives: true },
] as const)(
  "while a runtime with %p ends, a page gives its volume to others as before, and doesn't take it back",
  async ({ sight, park, gives }) => {
    const eyes = new Eyes()
    const { runtime, w, isAway } = await running(eyes, saved(park))
    setFileState(w, FileState.CLOSING)
    const ending = runtime.dispose()
    eyes.see(sight)
    expect(isAway()).toBe(gives)
    eyes.see(Sight.Visible)
    expect(isAway()).toBe(gives)
    await ending
  },
)

function news(): string[] {
  const story: string[] = []
  const stop = hearOfVolume(({ fate }) => story.push(fate))
  ends.push(async () => stop())
  return story
}
test("whoever shares the volume with other tabs hears when a hidden page gives it away, has it again and ends", async () => {
  const story = news()
  const eyes = new Eyes()
  const { runtime } = await running(eyes, saved("hidden"))
  expect(story).toEqual([Fate.Starting])
  eyes.see(Sight.Hidden)
  expect(story).toEqual([Fate.Starting, Fate.Away])
  eyes.see(Sight.Visible)
  await until(() => story.length === 3, "the volume is back")
  const end = runtime.dispose()
  expect(story).toEqual([Fate.Starting, Fate.Away, Fate.Back, Fate.Ended])
  await Promise.all([end, runtime.dispose()])
  expect(story).toHaveLength(4)
})
test("a page that keeps its volume when it is hidden says nothing of it", async () => {
  const story = news()
  const eyes = new Eyes()
  await running(eyes, saved("never"))
  eyes.see(Sight.Hidden)
  eyes.see(Sight.Visible)
  await quiet()
  expect(story).toEqual([Fate.Starting])
})
test("a page has its volume again only when its file is open", async () => {
  const story = news()
  const eyes = new Eyes()
  const { w } = await running(eyes, saved("hidden"))
  eyes.see(Sight.Hidden)
  setFileState(w, FileState.CLOSED)
  eyes.see(Sight.Visible)
  await quiet()
  expect(story).toEqual([Fate.Starting, Fate.Away])
  setFileState(w, FileState.OPEN)
  await until(() => story.length === 3, "the volume is back")
  expect(story).toEqual([Fate.Starting, Fate.Away, Fate.Back])
})
test("a page that is hidden again before it had its volume does not say that it has it", async () => {
  const story = news()
  const eyes = new Eyes()
  const { w } = await running(eyes, saved("hidden"))
  eyes.see(Sight.Hidden)
  setFileState(w, FileState.CLOSED)
  eyes.see(Sight.Visible)
  eyes.see(Sight.Hidden)
  setFileState(w, FileState.OPEN)
  await quiet()
  expect(story).toEqual([Fate.Starting, Fate.Away, Fate.Away])
})
test("a start that ends because its page is hidden says so, and not that the runtime has ended", async () => {
  const story = news()
  const eyes = new Eyes()
  const { readiness } = starting(eyes, saved("hidden"))
  eyes.see(Sight.Hidden)
  expect(story).toEqual([Fate.Starting, Fate.GivenUp])
  await readiness
})
test("a volume that is lost is told once, with the reason", async () => {
  const losses: string[] = []
  const stop = hearOfVolume((told) => {
    if (told.fate === Fate.Lost) losses.push(told.loss.reason)
  })
  const loss = { reason: OwnerLossReason.Superseded, message: "somebody else has it" }
  const start = (_: RuntimeOptions, _onError: unknown, { ownership }: Life): Promise<Machine> => {
    ownership.lose(loss)
    ownership.lose(loss)
    return Promise.resolve(machineOf())
  }
  const runtime = createRuntime(saved(), start, new Eyes())
  ends.push(() => runtime.dispose())
  await runtime.filesystem.ready().catch(() => {})
  stop()
  expect(losses).toEqual([OwnerLossReason.Superseded])
})
