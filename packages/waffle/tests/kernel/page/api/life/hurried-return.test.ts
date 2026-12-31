/**
 * A tab that is hidden, seen and hidden again faster than its disk Worker can follow. The page, the Worker's loop and its way to
 * the volume's lock are the real ones, in one thread. The browser's locks, the file and the person are played.
 */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { FakeLocks } from "../../../../../../../tools/waffle-sim/origin/locks.ts"
import { type PageView, Parking, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { Fate, hearOfVolume } from "../../../../../kernel/page/api/life/volume-news.ts"
import { takeAgain, type VolumeLock } from "../../../../../kernel/page/disk-open.ts"
import {
  fileState,
  isAway,
  isClosed,
  letGo,
  letGoOnceSaved,
} from "../../../../../store/disk/disk-hold.ts"
import { isAllSaved } from "../../../../../kernel/page/own-disk.ts"
import { type OpenFile, runDisk } from "../../../../../store/disk/disk-loop.ts"
import { openVolume } from "../../../../../store/disk/volume.ts"
import { type GiveBack, holdLock, isTaken } from "../../../../../store/disk/web-locks.ts"
import { flushedReader } from "../../../../store/disk/reopens.ts"
import { valueOf } from "../../../../store/one-value.ts"
import { MemoryFile } from "../../../../store/memory-file.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MEMORY_OBJECT_WORDS,
} from "../../../../../kernel/tables/regions.ts"
import { DISK_OWNER } from "../../../../../kernel/tables/layout.ts"
import { FileState, Head, PAGE } from "../../../../../kernel/tables/store.ts"
import { kernelLayout } from "../../../../../kernel/tables/memory.ts"
import { ROOT_INO } from "../../../../../kernel/tables/files.ts"
import { Beside } from "../../beside.ts"
import { memoryFor } from "../memory.ts"
import { diskSide } from "../../../disk-side.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const SIZES = { rows: 256, pages: 1024, processes: 32, pipes: 16, blocks: 32 }
const DISK = DISK_OWNER + 1
const LOCK = "volume:shared"
const MINE = "this tab"
const OTHER = "another tab"
const FINISHED = "the course is over"
/** A last save has more than 200. */
const FEWEST_STEPS = 100
const HANG_MS = 60_000

const ends: (() => void)[] = []
afterEach(() => {
  for (const end of ends.splice(0)) end()
})

/** A phone in somebody's hand. */
class Eyes implements PageView {
  private hear: (sight: Sight) => void = () => {}
  isHidden = (): boolean => false
  isStoppedWhenHidden = (): boolean => true
  listen(listener: (sight: Sight) => void): () => void {
    this.hear = listener
    return () => (this.hear = () => {})
  }
  see(sight: Sight): void {
    this.hear(sight)
  }
}

class Tab {
  readonly eyes = new Eyes()
  readonly locks = new FakeLocks()
  /** What the page and the file have heard, in order. */
  readonly story: string[] = []
  private readonly beside: Beside
  readonly w: Int32Array
  /** What happens at a moment that a test has chosen. */
  onFlush = (): void => {}
  onClose = (): void => {}
  onReopen = (_signal?: AbortSignal): void | Promise<void> => {}
  onLock = (): void => {}
  /** Its disk Worker sleeps until somebody wakes it, and nobody has since it looked. */
  sleepsForGood = false
  /** WebKit tells a Worker that its wait is over only when the page has time. */
  pageHasTime: Promise<void> = Promise.resolve()
  readonly at = kernelLayout(SIZES)
  private readonly memory = memoryFor(this.at).memory
  readonly data = new MemoryFile()
  private readonly file = this.openFile()
  private readonly disk = openVolume(
    this.memory,
    this.at,
    DISK,
    this.file,
    undefined,
    undefined,
    diskSide(this.memory, this.at).make,
  )

  constructor() {
    this.beside = new Beside(this.memory, this.at)
    this.w = new Int32Array(this.memory, this.at.base * Int32Array.BYTES_PER_ELEMENT)
    // No program here waits for them.
    this.disk.loader.names(ROOT_INO)
    const parking = new Parking(this.eyes, "auto", "shared")
    parking.opened({ files: this })
    ends.push(
      () => parking.stop(),
      hearOfVolume(({ fate }) => this.story.push(fate)),
    )
  }
  private openFile(): OpenFile {
    const { data } = this
    return {
      isLost: false,
      read: data.read.bind(data),
      write: data.write.bind(data),
      getSize: data.getSize.bind(data),
      truncate: data.truncate.bind(data),
      flush: () => {
        data.flush()
        this.onFlush()
      },
      close: () => {
        this.story.push("file closed")
        this.onClose()
      },
      isCurrent: async () => true,
      isSiteKept: async () => true,
      reopen: async (signal) => {
        await this.onReopen(signal)
        this.story.push("file open")
        return true
      },
    }
  }
  get state(): string {
    return FileState[fileState(this.w)]!
  }
  get holder(): string | undefined {
    return this.locks.holder(LOCK)
  }
  write(value = 1): void {
    expect(this.beside.system.write("/new", new Uint8Array(PAGE).fill(value))).toBe(PAGE)
  }
  /** Somebody else gets the volume. Answers how that one gives it back. */
  takenByAnother(): () => void {
    const { promise, resolve } = Promise.withResolvers<void>()
    void this.locks.as(OTHER, () => this.locks.request(LOCK, {}, () => promise))
    return resolve
  }
  private readonly lock: VolumeLock = {
    take: async (late, unwanted = late) => {
      const over = AbortSignal.any([late, unwanted])
      try {
        const giveBack = await holdLock(this.locks.manager(MINE), LOCK, over)
        this.onLock()
        return giveBack
      } catch (error) {
        await this.pageHasTime
        throw error
      }
    },
    isTaken: () => isTaken(this.locks.manager(MINE), LOCK),
    isLeft: () => Promise.resolve(false),
    tellFile: () => Promise.resolve(),
    answered: () => isTaken(this.locks.manager(MINE), "asked"),
  }
  /** The disk Worker's life. Whenever it sleeps, the next step of `course` is taken. It ends with the last one. */
  async live(course: Iterator<void>): Promise<void> {
    let giveBack: GiveBack = await this.lock.take(new AbortController().signal)
    const running = runDisk({
      w: this.w,
      at: this.at,
      owner: DISK,
      disk: this.disk,
      file: this.file,
      sleep: (wake, limitMs) => {
        this.sleepsForGood = limitMs === Infinity && Atomics.load(this.w, Head.DISK_WAKE) === wake
        if (course.next().done) throw new Error(FINISHED)
      },
      takeLock: async (signal) => void (giveBack = await takeAgain("shared", signal, this.lock)),
      giveLockBack: () => giveBack(),
    })
    await expect(running).rejects.toThrow(FINISHED)
  }
}

type Exchange = (words: Int32Array, index: number, expected: number, value: number) => number
/** Calls `then` once, when the disk Worker is about to say `state`, or right after that. */
function whenSaying(state: FileState, when: "before" | "after", then: () => void): void {
  const exchange: Exchange = Atomics.compareExchange.bind(Atomics)
  const watched: Exchange = (words, index, expected, value) => {
    if (index !== Head.FILE_STATE || value !== state) return exchange(words, index, expected, value)
    spy.mockRestore()
    if (when === "before") then()
    const found = exchange(words, index, expected, value)
    if (when === "after") then()
    return found
  }
  const spy = spyOn(Atomics, "compareExchange").mockImplementation(
    watched as typeof Atomics.compareExchange,
  )
  ends.push(() => spy.mockRestore())
}

test.each<{ moment: string; plan: (tab: Tab, show: () => void) => void }>([
  {
    moment: "during the last save",
    plan: (tab, show) => {
      tab.onFlush = () => {
        tab.onFlush = () => {}
        show()
      }
    },
  },
  {
    moment: "just before its disk Worker says that it closes the file",
    plan: (_, show) => whenSaying(FileState.CLOSING, "before", show),
  },
  {
    moment: "just after that",
    plan: (_, show) => whenSaying(FileState.CLOSING, "after", show),
  },
])("a page that is seen again $moment keeps its volume", async ({ plan }) => {
  const tab = new Tab()
  await tab.live(
    (function* () {
      tab.write()
      plan(tab, () => tab.eyes.see(Sight.Visible))
      tab.eyes.see(Sight.Hidden)
      yield
      expect([tab.state, tab.holder]).toEqual(["OPEN", MINE])
    })(),
  )
  await Bun.sleep(0)
  expect(tab.story).toEqual([Fate.Away, Fate.Back])
  expect(tab.locks.requested).toEqual([LOCK])
})

const SHARED = ["load", "store", "add", "exchange", "compareExchange"] as const
const BUFFERS_END = MEMORY_OBJECT_BASE + MAX_MEMORY_OBJECTS * MEMORY_OBJECT_WORDS
/** In a row for the buffer of a mapped file. */
function isOfBuffer({ byteOffset, BYTES_PER_ELEMENT }: Int32Array, index: number): boolean {
  const word = (byteOffset + index * BYTES_PER_ELEMENT) / Int32Array.BYTES_PER_ELEMENT
  return word >= MEMORY_OBJECT_BASE && word < BUFFERS_END
}
/**
 * Calls `then` once, just before the disk Worker looks at a shared word, or changes one, for the `step`-th time from now. Nobody has mapped
 * a file here. So its looks at those thousand empty rows are no steps: it is the same moment before each of them.
 */
function beforeStep(step: number, then: () => void): void {
  let steps = 0
  const spies = SHARED.map((name) => {
    const real = Atomics[name].bind(Atomics) as (...given: unknown[]) => never
    return spyOn(Atomics, name).mockImplementation((...given: unknown[]) => {
      const [words, index] = given as [Int32Array, number]
      if (!isOfBuffer(words, index) && ++steps === step) then()
      return real(...given)
    })
  })
  ends.push(() => {
    for (const spy of spies) spy.mockRestore()
  })
}
/** What becomes of a tab that is seen again at that step after it was hidden. Nothing if its disk Worker sleeps for good before that. */
async function seenAgainAt(step: number, isOtherInLine: boolean): Promise<string | undefined> {
  const tab = new Tab()
  let end: string | undefined
  await tab.live(
    (function* () {
      if (isOtherInLine) tab.takenByAnother()()
      tab.write()
      let isSeen = false
      tab.eyes.see(Sight.Hidden)
      beforeStep(step, () => {
        isSeen = true
        tab.eyes.see(Sight.Visible)
      })
      const isOver = (): boolean => tab.sleepsForGood || (isSeen && tab.state === "OPEN")
      do {
        yield
      } while (!isOver())
      if (isSeen) end = `${tab.state}, held by ${tab.holder}`
    })(),
  )
  for (const stop of ends.splice(0)) stop()
  return end
}
test.each([
  { others: "nobody else waits for it", isOtherInLine: false },
  { others: "another one waits for it", isOtherInLine: true },
])(
  "a page that is seen again has its volume, whatever its last save has just done, when $others",
  async ({ isOtherInLine }) => {
    const wrong: string[] = []
    let step = 1
    for (; ; step++) {
      const end = await seenAgainAt(step, isOtherInLine)
      if (end === undefined) break
      if (end !== `OPEN, held by ${MINE}`) wrong.push(`step ${step}: ${end}`)
    }
    expect(wrong).toEqual([])
    expect(step).toBeGreaterThan(FEWEST_STEPS)
  },
  HANG_MS,
)

test("a tab that is hidden once more before it has its volume back leaves the line for it", async () => {
  const tab = new Tab()
  const seen: unknown[] = []
  const seeLine = (): unknown => seen.push(tab.locks.queued(LOCK))
  await tab.live(
    (function* () {
      tab.eyes.see(Sight.Hidden)
      yield
      const giveBack = tab.takenByAnother()
      void tab.locks.whenQueued(LOCK).then(() => {
        seen.push([tab.state, tab.locks.queued(LOCK)])
        whenSaying(FileState.CLOSED, "before", seeLine)
        tab.eyes.see(Sight.Hidden)
      })
      tab.eyes.see(Sight.Visible)
      yield
      seen.push([tab.state, tab.holder])
      giveBack()
      void tab.locks.whenFree(LOCK).then(() => seen.push("free"))
      tab.eyes.see(Sight.Visible)
      yield
      seen.push([tab.state, tab.holder])
    })(),
  )
  expect(seen).toEqual([["RETURNING", [MINE]], [], ["CLOSED", OTHER], "free", ["OPEN", MINE]])
})
test("a lock that comes just as the tab is hidden once more goes back, and nobody opens the file for that", async () => {
  const tab = new Tab()
  await tab.live(
    (function* () {
      tab.eyes.see(Sight.Hidden)
      yield
      tab.onLock = () => tab.eyes.see(Sight.Hidden)
      whenSaying(FileState.CLOSED, "before", () => tab.story.push(`held by ${tab.holder}`))
      tab.eyes.see(Sight.Visible)
      yield
      expect(tab.state).toBe("CLOSED")
    })(),
  )
  expect(tab.story).toEqual([Fate.Away, "file closed", Fate.Away, "held by undefined"])
})
test("a page that is left hears at once that its disk Worker has left the line, also when the browser does not answer", async () => {
  const tab = new Tab()
  const page = Promise.withResolvers<void>()
  tab.pageHasTime = page.promise
  let hasAnswered = false
  const heard: object[] = []
  const hear = (): void => {
    const { state, w } = tab
    heard.push({ state, hasAnswered, isClosed: isClosed(w), isAway: isAway(w) })
  }
  const goOn = async (): Promise<void> => {
    hear()
    whenSaying(FileState.CLOSED, "after", hear)
    // Longer than the Worker needs for the rest.
    await Bun.sleep(20)
    hasAnswered = true
    page.resolve()
  }
  const leaveTheLine = (): void => {
    tab.eyes.see(Sight.Hidden)
    whenSaying(FileState.LEAVING, "after", () => void goOn())
  }
  const course = (function* () {
    tab.eyes.see(Sight.Hidden)
    yield
    tab.takenByAnother()
    void tab.locks.whenQueued(LOCK).then(leaveTheLine)
    tab.eyes.see(Sight.Visible)
    yield
    // Others can have the volume only when the browser has answered. For programs and the app that is no difference.
    const forAll = { isClosed: true, isAway: true }
    expect(heard).toEqual([
      { state: "LEAVING", hasAnswered: false, ...forAll },
      { state: "CLOSED", hasAnswered: true, ...forAll },
    ])
  })()
  await tab.live(course)
})
test("a disk Worker whose file opens just as it leaves the line calls it closed only when others can have the volume", async () => {
  const tab = new Tab()
  const holders: (string | undefined)[] = []
  const left = Promise.withResolvers<void>()
  const openTheFile = (): void => {
    whenSaying(FileState.CLOSED, "before", () => holders.push(tab.holder))
    left.resolve()
  }
  await tab.live(
    (function* () {
      tab.eyes.see(Sight.Hidden)
      yield
      tab.onReopen = () => {
        whenSaying(FileState.LEAVING, "after", openTheFile)
        tab.eyes.see(Sight.Hidden)
        return left.promise
      }
      tab.eyes.see(Sight.Visible)
      yield
      expect([tab.state, tab.holder]).toEqual(["CLOSED", undefined])
    })(),
  )
  expect(holders).toEqual([undefined])
})
test("a tab that is hidden once more before its disk Worker gets in line does not get in line at all", async () => {
  const tab = new Tab()
  await tab.live(
    (function* () {
      tab.eyes.see(Sight.Hidden)
      yield
      whenSaying(FileState.RETURNING, "before", () => tab.eyes.see(Sight.Hidden))
      tab.eyes.see(Sight.Visible)
      yield
      expect(tab.state).toBe("CLOSED")
    })(),
  )
  expect(tab.locks.requested).toEqual([LOCK])
})
test("a tab that is hidden once more while its file opens closes it again", async () => {
  const tab = new Tab()
  const opening: string[] = []
  await tab.live(
    (function* () {
      tab.eyes.see(Sight.Hidden)
      yield
      tab.onReopen = () => {
        opening.push(tab.state)
        tab.eyes.see(Sight.Hidden)
      }
      tab.eyes.see(Sight.Visible)
      yield
      expect([tab.state, tab.holder]).toEqual(["CLOSED", undefined])
    })(),
  )
  expect(opening).toEqual(["RETURNING"])
  expect(tab.story).toEqual([Fate.Away, "file closed", Fate.Away, "file open", "file closed"])
})
test("a tab that is hidden once more while the browser still keeps the file from it gives the lock back", async () => {
  const tab = new Tab()
  await tab.live(
    (function* () {
      tab.eyes.see(Sight.Hidden)
      yield
      // The Worker that had the file has just ended.
      tab.onReopen = (signal) => {
        tab.onReopen = () => {}
        setTimeout(() => tab.eyes.see(Sight.Hidden), 1)
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason))
        })
      }
      tab.eyes.see(Sight.Visible)
      yield
      expect([tab.state, tab.holder]).toEqual(["CLOSED", undefined])
      tab.eyes.see(Sight.Visible)
      yield
      expect([tab.state, tab.holder]).toEqual(["OPEN", MINE])
    })(),
  )
})

/** Calls `then` once, in the middle of the next save. */
function inNextSave(tab: Tab, then: () => void): void {
  tab.onFlush = () => {
    tab.onFlush = () => {}
    then()
  }
}
test.each<{ way: string; isSeen: boolean; leaves: (tab: Tab) => void }>([
  { way: "is seen again and ends its runtime", isSeen: true, leaves: (tab) => letGo(tab.w) },
  { way: "is seen again and is left", isSeen: true, leaves: (tab) => tab.eyes.see(Sight.Left) },
  { way: "ends its runtime while it is hidden", isSeen: false, leaves: (tab) => letGo(tab.w) },
])(
  "what a tab changes during its last save is saved too when it $way",
  async ({ isSeen, leaves }) => {
    const tab = new Tab()
    await tab.live(
      (function* () {
        tab.write()
        inNextSave(tab, () => {
          if (isSeen) tab.eyes.see(Sight.Visible)
          tab.write()
          leaves(tab)
        })
        tab.eyes.see(Sight.Hidden)
        yield
        expect([tab.state, tab.holder]).toEqual(["CLOSED", undefined])
        expect(isAllSaved(tab)).toBe(true)
      })(),
    )
    expect(tab.story.at(-1)).toBe("file closed")
  },
)
test("a shutdown requested just before a hidden tab closes its file gets its own save", async () => {
  const tab = new Tab()
  let saved: boolean | undefined
  const end = (): void => {
    tab.eyes.see(Sight.Visible)
    tab.write(2)
    letGoOnceSaved(tab.w)
  }
  await tab.live(
    (function* () {
      tab.write()
      whenSaying(FileState.CLOSING, "before", end)
      tab.eyes.see(Sight.Hidden)
      yield
      expect([tab.state, tab.holder]).toEqual(["CLOSED", undefined])
      saved = isAllSaved(tab)
    })(),
  )
  const reopen = flushedReader({ inodes: SIZES.rows, pages: SIZES.pages })
  expect([saved, valueOf(reopen(tab.data), "/new")]).toEqual([true, 2])
})

test("what a tab changes while its file closes is not taken for saved, and is saved once it has its file back", async () => {
  const tab = new Tab()
  await tab.live(
    (function* () {
      tab.write()
      // The disk Worker has looked for the last time whether there is more to save.
      tab.onClose = () => {
        tab.onClose = () => {}
        tab.write()
        letGo(tab.w)
      }
      tab.eyes.see(Sight.Hidden)
      yield
      expect([tab.state, isAllSaved(tab)]).toEqual(["CLOSED", false])
      tab.eyes.see(Sight.Visible)
      yield
      tab.eyes.see(Sight.Hidden)
      yield
      expect([tab.state, isAllSaved(tab)]).toEqual(["CLOSED", true])
    })(),
  )
})
test("a tab that lets go once more and has changed nothing writes nothing for that", async () => {
  const tab = new Tab()
  let flushes = 0
  await tab.live(
    (function* () {
      tab.write()
      inNextSave(tab, () => {
        tab.onFlush = () => void flushes++
        tab.eyes.see(Sight.Left)
      })
      tab.eyes.see(Sight.Hidden)
      yield
      expect([tab.state, isAllSaved(tab), flushes]).toEqual(["CLOSED", true, 0])
    })(),
  )
})
