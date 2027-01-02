/** The last bytes of a mapped file that its program lets go, at each moment of the disk Worker's turn. Steps make the order, not the time. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { isAllSaved } from "../../../../kernel/page/own-disk.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { fileState, letGoOnceSaved } from "../../../../store/disk/disk-hold.ts"
import { hasUnsaved, hasUnsavedInFiles } from "../../../../store/disk/unsaved.ts"
import { chooseForFile } from "../../scene.ts"
import { type Mapping, PAGE, PartState } from "./fixture.ts"
import { Loop, slowClock } from "./loop.ts"
import { OTHER } from "./stored.ts"

await chooseForFile(afterAll)
const AT = 12
const NEW = 201
/** The disk waits for a quiet moment before it saves, and no longer. */
const QUIET_MOST_MS = 50
/** So often it looks by itself while a file is mapped. */
const UNTOLD_MOST_MS = 5000
/** More than any order needs. No timer runs beside a loop that only plays its sleeps, so nothing else would end one without a save. */
const SLEEPS_MOST = 20
/** An engine that collects much garbage at once has stopped a test for 6 s. */
const STOP_MS = 20_000

/** Where the disk Worker is when the program lets its file go. */
enum When {
  START = "before its turn",
  LOOK = "after it has looked for such files",
  TIRED = "just before its sleep",
  ASLEEP = "in its sleep",
  SAVE = "in the save before that one",
}

let loop: Loop
afterEach(() => loop.end())

const storeOf = ({ w, scene }: Loop) => ({ w, at: scene.world.at })

/** The loop with sleeps that are only played. The program does `leave` once, at that moment. */
class Played {
  /** How long the disk Worker meant to sleep each time while it had not saved the file, and nobody had woken it. */
  readonly idleMs: number[] = []
  /** Whoever slept when the program did `leave` was woken by that. */
  isWoken = true
  /** How many saves there were by then. */
  private left: number | undefined
  private sleeps = 0
  private readonly clock = slowClock()

  constructor(
    private readonly when: When,
    private readonly leave: () => void,
  ) {
    const { disk } = loop.stored
    const serveLoads = disk.serveLoads.bind(disk)
    disk.serveLoads = (...how) => {
      this.reached(When.LOOK)
      return serveLoads(...how)
    }
    loop.afterSave = () => this.reached(When.SAVE)
    this.reached(When.START)
  }
  get isSaved(): boolean {
    return this.left !== undefined && loop.saves > this.left
  }
  /** From the save on the loop really waits, so that everybody else has a turn. */
  async run(): Promise<void> {
    const mail = { isDue: () => this.isSaved, heard: () => new Promise<void>(() => {}) }
    loop.start({ mail, sleep: (wake, limitMs) => this.sleep(wake, limitMs) })
    await loop.until("the file is saved", () => this.isSaved)
    this.stop()
  }
  stop(): void {
    this.clock.stop()
  }

  private reached(when: When): void {
    if (when !== this.when || this.left !== undefined) return
    this.left = loop.saves
    this.leave()
  }
  private sleep(wake: number, limitMs: number): void {
    if (++this.sleeps > SLEEPS_MOST) throw new Error("sleeps again and again without a save")
    this.reached(When.TIRED)
    const isAwake = (): boolean => Atomics.load(loop.w, Head.DISK_WAKE) !== wake
    if (isAwake()) return
    if (this.when === When.ASLEEP && this.left === undefined) {
      Atomics.waitAsync(loop.w, Head.DISK_WAKE, wake)
      this.reached(When.ASLEEP)
      // It answers how many still sleep.
      this.isWoken = Atomics.notify(loop.w, Head.DISK_WAKE) === 0
      if (isAwake()) return
    }
    if (limitMs === Infinity) throw new Error("sleeps until somebody wakes it")
    if (this.left !== undefined) {
      // Who asks now must not hear that all is saved.
      expect(hasUnsaved(storeOf(loop))).toBe(true)
      this.idleMs.push(limitMs)
    }
    this.clock.pass(limitMs)
  }
}

/** Until the program has done `leave` at that moment, and the disk has the file. How long the disk Worker slept over it at most. */
async function savedAfter(when: When, leave: (mapping: Mapping) => void): Promise<number> {
  loop = new Loop()
  const { mapping } = await loop.mapped(PAGE)
  // Nothing else is left to do that would end a sleep early.
  loop.setAside()
  if (when === When.SAVE) loop.scene.open(OTHER)
  const played = new Played(when, () => leave(mapping))
  try {
    await played.run()
  } finally {
    played.stop()
  }
  expect(played.isWoken).toBe(true)
  return Math.max(0, ...played.idleMs)
}
/** The part is free, and whoever opens the volume next finds the byte. The page says so only once the file is closed. */
async function isKept(): Promise<void> {
  const { scene, stored, w } = loop
  await scene.isBack()
  expect(stored.failures).toEqual([])
  expect(stored.saved(AT)).toBe(NEW)
  expect(isAllSaved(storeOf(loop))).toBe(false)
  letGoOnceSaved(w)
  await loop.until("the file is closed", () => fileState(w) === FileState.CLOSED)
  expect(isAllSaved(storeOf(loop))).toBe(true)
}
function change(mapping: Mapping): void {
  loop.scene.write(mapping.part, AT, NEW)
  loop.scene.unmap(mapping)
}
/** And its Worker says so. */
function letGo(mapping: Mapping): void {
  const { scene } = loop
  change(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  // Its bytes are for the disk Worker.
  expect(scene.state(mapping.part)).toBe(PartState.Full)
}

for (const when of Object.values(When))
  test(`the disk Worker saves a file that is let go ${when}, and doesn't sleep over it`, async () => {
    expect(await savedAfter(when, letGo)).toBeLessThanOrEqual(QUIET_MOST_MS)
    await isKept()
  })

test("the disk Worker finds the file by itself when the program's Worker ends before it can say so", async () => {
  const sleptMs = await savedAfter(When.TIRED, change)
  expect(sleptMs).toBeGreaterThan(QUIET_MOST_MS)
  expect(sleptMs).toBeLessThanOrEqual(UNTOLD_MOST_MS)
  await isKept()
})

/** The program, the page and the disk Worker of a test share its thread. */
test("a thread that stands still before the save ends no wait for it", async () => {
  loop = new Loop()
  const { mapping } = await loop.mapped(PAGE)
  // The quiet moment before the save is over only once the test says so.
  const clock = slowClock()
  let looks = 0
  try {
    loop.start()
    letGo(mapping)
    await loop.scene.isBack()
    await loop.until("the file is saved", () => {
      if (looks++ === 0) clock.pass(STOP_MS)
      return !hasUnsavedInFiles(storeOf(loop))
    })
  } finally {
    clock.stop()
  }
  expect(looks).toBeGreaterThan(1)
  await isKept()
})
