/**
 * Chromium stops the Workers of a page wherever they are, and what one of them writes after that can come too late: the page may have
 * ended, and another tab may have the volume. So nothing may reach the file from when the page says that it is stopped until it goes on.
 */
import { afterAll, expect, spyOn, test } from "bun:test"
import { DiskHold, FileState, Head, PAGE } from "../../../kernel/tables/store.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { isAllSaved } from "../../../kernel/page/own-disk.ts"
import { ToldFile } from "../../../kernel/page/disk-progress.ts"
import { type DiskFile, HandleLost, VolumeFile } from "../../../store/disk/disk-file.ts"
import {
  fileState,
  isStopped,
  letGo,
  letGoOnceSaved,
  takeBack,
  tellStopped,
} from "../../../store/disk/disk-hold.ts"
import { LOSSES_MOST, runDisk } from "../../../store/disk/disk-loop.ts"
import { FakeStorage } from "../fake-storage.ts"
import { mounted } from "../mounted.ts"
import { put, valueOf } from "../one-value.ts"
import { MemoryFile } from "../memory-file.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import type { Programs } from "../programs.ts"

await chooseForFile(afterAll)

const SIZES = { inodes: 256, pages: 2048 }
/** Together 3 MiB, which go to the file in more than one piece. */
const paths = Array.from({ length: 12 }, (_, i) => `/file${i}`)
const PAGES = 64
const Value = { OLD: 1, NEW: 2, OTHERS: 3 } as const
const FINISHED = "the program has finished"
/** Longer than a disk Worker that waits needs for its next look. */
const LOOKS_MS = 600
/** The disk Worker waits by then. */
const LATER_MS = 20

/** Tells of each change of a file once it is done, and of each time that a file was closed. */
class WatchedStorage extends FakeStorage {
  onChange = (): void => {}
  onClose = (): void => {}
  override handle(name: string): DiskFile {
    const handle = super.handle(name)
    return {
      ...handle,
      write: (from, options) => {
        const count = handle.write(from, options)
        this.onChange()
        return count
      },
      truncate: (size) => {
        handle.truncate(size)
        this.onChange()
      },
      close: () => {
        handle.close()
        this.onClose()
      },
    }
  }
}
async function openFile() {
  const storage = new WatchedStorage()
  const data = new MemoryFile()
  storage.files.set("main.one", data)
  const file = await VolumeFile.open("main", await VolumeFile.root(storage), storage)
  return { storage, data, file }
}
function writeAll(store: Programs, value: number): void {
  for (const path of paths) expect(put(store, path, value, PAGES)).toBe(PAGES * PAGE)
}
/** What a tab that opens the volume after a crash finds in each file, if that is the same everywhere. */
function foundIn(data: MemoryFile): number {
  const { store } = mounted(
    data.crashed(() => false),
    SIZES,
  )
  const [first, ...others] = paths.map((path) => valueOf(store, path))
  return others.every((value) => value === first) ? first! : NaN
}

type Then = (scene: Scene) => Generator<void>
/** All files of a volume are saved with `OLD` in them, and then get `NEW`, which a program wants to have saved too. */
class Scene {
  readonly locks: string[] = []
  /** Changes of the file since the page was told. */
  changes = 0
  /** Of the last sync that somebody has asked for. */
  private ticket = NaN
  private constructor(
    readonly storage: WatchedStorage,
    readonly data: MemoryFile,
    readonly store: Programs,
    private readonly run: (program: Generator<void>, locks: string[]) => Promise<string>,
  ) {}
  static async open(): Promise<Scene> {
    const { storage, data, file: opened } = await openFile()
    // As the disk Worker has it.
    const file = new ToldFile(opened, () => {})
    const { store, disk } = mounted(file, SIZES)
    const { w, at } = store
    expect(disk.loader.names(ROOT_INO)).toBe(0)
    store.loader = undefined
    store.onSync = () => {
      throw new Error("the disk is busy")
    }
    opened.isStopped = () => isStopped(w)
    const run = (program: Generator<void>, locks: string[]): Promise<string> => {
      const sleep = (): void => {
        if (program.next().done) throw new Error(FINISHED)
      }
      const takeLock = async (): Promise<void> => void locks.push("taken")
      const giveLockBack = async (): Promise<void> => void locks.push("given")
      const job = { w, at, owner: disk.lock.owner, disk, file, sleep, takeLock, giveLockBack }
      return runDisk(job).catch((error: Error) => error.message)
    }
    return new Scene(storage, data, store, run)
  }
  get w(): Int32Array {
    return this.store.w
  }
  askSync(): void {
    this.ticket = this.store.askSync()
  }
  get isSaved(): boolean {
    return Atomics.load(this.w, Head.SYNC_DONE) - this.ticket >= 0
  }
  *untilSaved(): Generator<void> {
    while (!this.isSaved) yield
    expect(this.store.waitSync(this.ticket)).toBe(0)
  }
  *sync(): Generator<void> {
    this.askSync()
    yield* this.untilSaved()
  }
  /** The page is stopped after so many changes of the file. `tell` comes right before the disk Worker begins to save. */
  play(after: number, tell: (scene: Scene) => void, then: Then): Promise<string> {
    return this.run(this.program(after, tell, then), this.locks)
  }
  private *program(after: number, tell: (scene: Scene) => void, then: Then): Generator<void> {
    const { storage, store, w } = this
    writeAll(store, Value.OLD)
    yield* this.sync()
    writeAll(store, Value.NEW)
    storage.onChange = () => {
      if (++this.changes === after) tellStopped(w, true)
    }
    tell(this)
    if (after === 0) tellStopped(w, true)
    yield
    yield* then(this)
  }
}
const askSync = (scene: Scene): void => scene.askSync()
/** The page is left. */
const leave = ({ w }: Scene): void => letGo(w)
function* comeBack(scene: Scene): Generator<void> {
  const { w } = scene
  tellStopped(w, false)
  takeBack(w)
  while (fileState(w) !== FileState.OPEN) yield
  yield* scene.sync()
}
/** After how many changes of the file a save that nothing stops has come `until` there. */
async function changesUntil(tell: (scene: Scene) => void, until: Then): Promise<number> {
  const scene = await Scene.open()
  let changes = NaN
  await scene.play(Infinity, tell, function* (at) {
    yield* until(at)
    changes = at.changes
  })
  return changes
}
const momentsOf = (changes: number): number[] =>
  Array.from({ length: changes }, (_, after) => after)
const ofLastSave = momentsOf(
  await changesUntil(leave, function* ({ w }) {
    while (fileState(w) !== FileState.CLOSED) yield
  }),
)

test("a last save changes the file more than once", () => {
  expect(ofLastSave.length).toBeGreaterThan(3)
})
test.each(ofLastSave)(
  "a page that was left and is stopped after %p changes of its last save makes no other one, and saves the rest once it is back",
  async (after) => {
    const scene = await Scene.open()
    let changes = NaN
    let found = NaN
    const how = await scene.play(after, leave, function* (at) {
      expect(fileState(at.w)).toBe(FileState.CLOSED)
      changes = at.changes
      found = foundIn(at.data)
      yield* comeBack(at)
    })
    expect({ how, changes, locks: scene.locks }).toEqual({
      how: FINISHED,
      changes: after,
      locks: ["given", "taken"],
    })
    expect<readonly number[]>([Value.OLD, Value.NEW]).toContain(found)
    expect(foundIn(scene.data)).toBe(Value.NEW)
  },
)
test.each(ofLastSave)(
  "what another tab saves after such a page was stopped after %p changes stays as it is",
  async (after) => {
    const scene = await Scene.open()
    const how = await scene.play(after, leave, function* (at) {
      const { store } = mounted(at.data, SIZES)
      writeAll(store, Value.OTHERS)
      expect(store.sync()).toBe(0)
      yield* comeBack(at)
    })
    expect(how).toContain("somebody else has written to this volume")
    expect(fileState(scene.w)).toBe(FileState.CHANGED)
    expect(foundIn(scene.data)).toBe(Value.OTHERS)
  },
)
test("a page that is left and stopped in the middle of an ordinary save gives its volume away too", async () => {
  const scene = await Scene.open()
  const { storage, locks } = scene
  const leaveInSave = (at: Scene): void => {
    at.askSync()
    storage.onChange = () => {
      storage.onChange = () => {}
      leave(at)
      tellStopped(at.w, true)
    }
  }
  const how = await scene.play(Infinity, leaveInSave, function* (at) {
    expect<unknown>([fileState(at.w), locks]).toEqual([FileState.CLOSED, ["given"]])
    yield* comeBack(at)
  })
  expect({ how, locks }).toEqual({ how: FINISHED, locks: ["given", "taken"] })
  expect(foundIn(scene.data)).toBe(Value.NEW)
})
/** A tab in the background that keeps its volume, and one whose runtime ends and waits until everything is saved. Somebody waits for a sync. */
const KEEPERS: Readonly<Record<string, (scene: Scene) => void>> = {
  "keeps its volume": askSync,
  ends(scene) {
    scene.askSync()
    letGoOnceSaved(scene.w)
  },
}
const ofKeepers: (readonly [who: string, after: number])[] = []
for (const [who, tell] of Object.entries(KEEPERS))
  for (const after of momentsOf(await changesUntil(tell, (scene) => scene.untilSaved())))
    ofKeepers.push([who, after])
test("the save of a sync changes the file more than once", () => {
  expect(ofKeepers.length).toBeGreaterThan(3 * Object.keys(KEEPERS).length)
})
test.each(ofKeepers)(
  "a tab that %s and is stopped after %p changes writes nothing and says nothing until it goes on, and then saves",
  async (who, after) => {
    const scene = await Scene.open()
    const { w, data, locks } = scene
    const seen = Promise.withResolvers<unknown>()
    const tell = (): void => {
      KEEPERS[who]!(scene)
      // The disk Worker sleeps in its event loop while the page is stopped, and not where the program has its turn.
      setTimeout(() => {
        seen.resolve([scene.changes, scene.isSaved, fileState(w), locks.length])
        tellStopped(w, false)
      }, LOOKS_MS)
    }
    const how = await scene.play(after, tell, function* () {
      yield* scene.untilSaved()
      expect(foundIn(data)).toBe(Value.NEW)
    })
    expect(await seen.promise).toEqual([after, false, FileState.OPEN, 0])
    expect(how).toBe(FINISHED)
  },
)
test.each([
  { who: "a page that was left", tell: leave, locks: ["given", "taken"] },
  { who: "a tab that keeps its volume", tell: askSync, locks: [] },
])("$who and goes on right after its file was closed saves everything", async ({ tell, locks }) => {
  const scene = await Scene.open()
  const { w, storage } = scene
  storage.onClose = () => tellStopped(w, false)
  const how = await scene.play(1, tell, function* (at) {
    expect(foundIn(at.data)).toBe(Value.NEW)
    yield* comeBack(at)
  })
  expect<unknown>({ how, locks: scene.locks }).toEqual({ how: FINISHED, locks })
})
test("a page that comes back while its file is being closed keeps the lock, and loses nothing", async () => {
  const scene = await Scene.open()
  const { w, storage } = scene
  storage.onClose = () => {
    storage.onClose = () => {}
    tellStopped(w, false)
    takeBack(w)
  }
  const how = await scene.play(1, leave, comeBack)
  expect({ how, locks: scene.locks }).toEqual({ how: FINISHED, locks: [] })
  expect(foundIn(scene.data)).toBe(Value.NEW)
})
/** Resume on either side of the Worker's acknowledgement of the earlier request to let go. */
function resumeAtClose({ w, store }: Scene, before: boolean) {
  const exchange = Atomics.compareExchange.bind(Atomics)
  const resume = (): void => {
    tellStopped(w, false)
    takeBack(w)
    writeAll(store, Value.OTHERS)
    letGoOnceSaved(w)
  }
  const hear = (words: Int32Array, at: number, expected: number, next: number): number => {
    if (words !== w || at !== Head.DISK_HOLD || next !== DiskHold.HEARD || !isStopped(w))
      return exchange(words, at, expected, next)
    spy.mockRestore()
    if (before) resume()
    const seen = exchange(words, at, expected, next)
    if (!before) resume()
    return seen
  }
  const spy = spyOn(Atomics, "compareExchange").mockImplementation(
    hear as typeof Atomics.compareExchange,
  )
  return () => spy.mockRestore()
}
test.each([true, false])(
  "a stopped page that resumes, writes and ends gets a new save even just before acknowledgement: %p",
  async (before) => {
    const scene = await Scene.open()
    const restore = resumeAtClose(scene, before)
    let saved = false
    try {
      const how = await scene.play(1, leave, function* (at) {
        while (fileState(at.w) !== FileState.CLOSED) yield
        saved = isAllSaved(at.store)
      })
      expect(how).toBe(FINISHED)
    } finally {
      restore()
    }
    expect([saved, foundIn(scene.data), scene.locks]).toEqual([true, Value.OTHERS, ["given"]])
  },
)

const oftenStopped = [
  { who: "a tab that keeps its volume", isLeft: false },
  { who: "a page that is left and gone back to", isLeft: true },
].flatMap((page) => [
  { ...page, when: "at once", isAtOnce: true },
  { ...page, when: "a while later", isAtOnce: false },
])
test.each(oftenStopped)(
  "$who, is stopped in the middle of many saves in a row and goes on $when, saves everything in the end",
  async ({ isLeft, isAtOnce }) => {
    const scene = await Scene.open()
    const { w, storage } = scene
    const most = 2 * LOSSES_MOST
    let stops = 0
    const stop = (): void => {
      if (stops === most || isStopped(w)) return
      if (isLeft) letGo(w)
      tellStopped(w, true)
    }
    const goOn = (): void => {
      tellStopped(w, false)
      if (isLeft) takeBack(w)
    }
    const stopEachSave = (at: Scene): void => {
      at.askSync()
      storage.onChange = stop
      storage.onClose = () => {
        stops++
        if (isAtOnce) goOn()
        // One that has given its volume away sleeps where the program has its turn.
        else if (!isLeft) setTimeout(goOn, LATER_MS)
      }
    }
    const how = await scene.play(Infinity, stopEachSave, function* (at) {
      while (!at.isSaved) {
        if (isStopped(w) && fileState(w) === FileState.CLOSED) goOn()
        yield
      }
      yield* at.untilSaved()
    })
    expect({ how, stops }).toEqual({ how: FINISHED, stops: most })
    expect(foundIn(scene.data)).toBe(Value.NEW)
  },
)
test("a file that ends at every change is given up, also after its page was stopped and went on", async () => {
  const scene = await Scene.open()
  const { w, storage } = scene
  const most = LOSSES_MOST + 1
  let ends = 0
  const endFile = (): void => {
    // That is one too many already. The file stays from then on, so that the save gets through and the test comes to its end.
    if (ends > most) return
    ends++
    storage.run++
  }
  const stopOnce = (at: Scene): void => {
    at.askSync()
    storage.onChange = () => tellStopped(w, true)
    storage.onClose = () => {
      storage.onClose = () => {}
      storage.onChange = endFile
      tellStopped(w, false)
    }
  }
  const how = await scene.play(Infinity, stopOnce, (at) => at.untilSaved())
  const state = fileState(w)
  expect<unknown>({ how, state, ends }).toEqual({
    how: "the volume's file ends again and again",
    state: FileState.BROKEN,
    ends: most,
  })
})
test("the file of a page that is stopped closes once, in place of a change, and gives what is in it before that", async () => {
  const { storage, data, file } = await openFile()
  let closed = 0
  storage.onClose = () => void closed++
  const bytes = new Uint8Array([1, 2, 3])
  file.write(bytes, { at: 0 })
  file.isStopped = () => true
  expect(file.read(new Uint8Array(3), { at: 0 })).toBe(3)
  file.flush()
  expect([file.isLost, storage.opened]).toEqual([false, 1])
  for (const change of [() => file.write(bytes, { at: 3 }), () => file.truncate(0)]) {
    expect(change).toThrow(HandleLost)
    expect([file.isLost, storage.opened, data.getSize()]).toEqual([true, 0, 3])
  }
  file.close()
  expect(closed).toBe(1)
})
