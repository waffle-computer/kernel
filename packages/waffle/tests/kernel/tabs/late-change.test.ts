/** A hidden page whose program changes something while the disk Worker, on another thread, closes the file. */
import { afterAll, afterEach, expect } from "bun:test"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { OpenFlag } from "../../../kernel/tables/files.ts"
import { Errno } from "../../../kernel/tables/layout.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { FileState, Head, LOCK_NUMBER, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Losses } from "../../../kernel/tabs/unsaved.ts"
import { hasUnsaved, lastChange } from "../../../store/disk/unsaved.ts"
import { Programs } from "../../store/programs.ts"
import { unix } from "../core/socket-steps.ts"
import { Sockets } from "../page/sockets.ts"
import { programTask } from "../processes.ts"
import { ALL_STEPS_HANG_MS, chooseForFile, testSteps } from "../scene.ts"
import { newWorker, OTHER, WORKER, type World } from "../world.ts"
import { type HeldVolume, letOn, newSigns, NOTHING_REFUSED, Sign } from "./held-disk.ts"
import { PlayedBrowser } from "./played-browser.ts"
import { memoryOf, newVolume, openNew, programsOf, writeFile } from "./two-threads.ts"

await chooseForFile(afterAll)

let worker: Worker
afterEach(() => worker.terminate())

const HANG_MS = 20_000
/** This thread gets no message meanwhile, as a program in the middle of a call. */
function waitUntil(isSo: () => boolean): void {
  const end = performance.now() + HANG_MS
  while (!isSo()) {
    if (performance.now() > end) throw new Error("it never came")
    Bun.sleepSync(1)
  }
}

/** Answers 0 or a negative errno. */
type Change = (programs: Programs) => number
/** The steps of a change at which a page that looks finds everything saved. */
interface Missed {
  /** One that hears the disk Worker, and would note nothing. */
  readonly hearing: number[]
  /** One that has a note already and is left, and would take the note away. */
  readonly leaving: number[]
  /** One that looks for the time of the last change. */
  readonly timing: number[]
}

/** The page, a program and what they see of the disk Worker. */
class Hidden {
  /** Runs around every change that the program makes. */
  private step = (): void => {}
  private readonly signs = newSigns()
  private readonly volume = newVolume()
  private world!: World
  private programs!: Programs
  private handle = 0
  private browser = new PlayedBrowser()
  private losses = new Losses(this.browser.notes, "v")
  private heard = 0

  async mount(): Promise<void> {
    const { volume } = this
    worker = new Worker(new URL("held-disk.ts", import.meta.url))
    const mounted = new Promise((resolve) => worker.addEventListener("message", resolve))
    worker.postMessage({ volume, signs: this.signs } satisfies HeldVolume)
    await mounted
    this.world = newWorker(memoryOf(volume), volume.at, WORKER, [], () => this.step())
    this.programs = new Programs(this.world)
    this.handle = openNew(this.programs, "/more")
  }
  private get w(): Int32Array {
    return this.programs.w
  }
  private sign(which: Sign): number {
    return Atomics.load(this.signs, which)
  }

  /** Everything is saved, and nobody has been told anything of the page's new life. */
  hide(): void {
    const ticket = this.programs.askSync()
    waitUntil(() => Atomics.load(this.w, Head.SYNC_DONE) === ticket)
    const held = this.sign(Sign.HELD)
    letGo(this.w)
    waitUntil(() => this.sign(Sign.HELD) !== held)
    this.browser = new PlayedBrowser()
    this.losses = new Losses(this.browser.notes, "v")
    this.losses.begin(this.words)
    this.heard = this.sign(Sign.TOLD)
  }
  /** The disk Worker says that the file is closed, and looks whether something has changed. */
  private letOn(): void {
    letOn(this.signs)
    waitUntil(() => fileState(this.w) === FileState.CLOSED)
    this.settle()
  }
  /**
   * The program's Worker ends at step `end` of a write. The disk Worker looks for changes before anybody knows of that, and the page hears
   * only afterwards what it says. Then a program of another Worker writes. Answers whether that one had the lock, and nothing when the
   * write has fewer steps.
   */
  async endWriter(end: number): Promise<{ hadLock: boolean } | undefined> {
    const { memory, at } = this.programs
    const all = new Uint8Array(memory)
    let steps = 0
    let left: Uint8Array | undefined
    this.step = () => {
      if (++steps === end) left = all.slice()
    }
    expect(this.programs.write(this.handle, new Uint8Array([8]), 0)).toBe(1)
    this.step = () => {}
    if (!left) return undefined
    // The disk Worker is held, so nobody else has changed anything.
    all.set(left)
    const hadLock = this.lockHolder === WORKER + 1
    letOn(this.signs)
    waitUntil(() => (hadLock ? this.isWaitedFor : this.isAsleep))
    await newWorker(memory, at, OTHER, []).kernel.recover(WORKER)
    this.settle()
    const others = programsOf(this.volume, OTHER)
    expect(others.write(others.open("/more", OpenFlag.WRITE, 0), new Uint8Array([9]), 0)).toBe(1)
    this.settle()
    return { hadLock }
  }
  /** The disk Worker does no more before something else happens. The page hears what it has said. */
  private settle(): void {
    waitUntil(() => this.isAsleep || this.isWaitedFor)
    const told = this.sign(Sign.TOLD)
    if (told === this.heard) return
    this.heard = told
    const refusal = this.sign(Sign.REFUSAL)
    this.losses.hear(refusal === NOTHING_REFUSED ? undefined : refusal)
  }
  private get isAsleep(): boolean {
    return this.sign(Sign.SLEEPS_AT) === Atomics.load(this.w, Head.DISK_WAKE)
  }
  /** The program is in the middle of a change, and the disk Worker waits for its end. */
  private get isWaitedFor(): boolean {
    const isWaiting = (Atomics.load(this.w, Head.LOCK) & LOCK_WAITERS) !== 0
    return isWaiting && this.lockHolder === WORKER + 1
  }
  private get lockHolder(): number {
    return Atomics.load(this.w, Head.LOCK) & LOCK_NUMBER
  }
  /**
   * The program makes a call, and at step `at` of that the disk Worker goes on. Answers how many steps there are, and whether a part of
   * a change was there to see.
   */
  callUntil(at: number, call: () => void): { steps: number; sawPart: boolean } {
    let steps = 0
    let sawPart = false
    this.step = () => {
      if (++steps !== at) return
      sawPart = hasUnsaved(this.words)
      this.letOn()
    }
    call()
    this.step = () => {}
    if (steps < at) this.letOn()
    this.settle()
    return { steps, sawPart }
  }
  write(): void {
    expect(this.programs.write(this.handle, new Uint8Array([8]), 0)).toBe(1)
  }
  /** The program writes, and the page hears what the disk Worker says of that. */
  writeAfter(): void {
    this.write()
    this.settle()
  }
  /** A call that makes a file and is refused after that, which takes the file back. */
  newRefused(): () => void {
    const sockets = new Sockets(this.world, programTask(this.world.kernel))
    const fd = sockets.open(Domain.UNIX)
    expect(sockets.bind(fd, unix("/first"))).toBe(0)
    return () => expect(sockets.bind(fd, unix("/second"))).toBe(-Errno.INVAL)
  }
  /**
   * The program makes its first change. The page looks only when the disk Worker's message arrives, and by then the program is in the
   * middle of the `next` one. That is tried for each step of it.
   */
  changeTwice(first: Change, next: Change): Missed & { steps: number } {
    this.letOn()
    expect(this.note).toBe("")
    expect(first(this.programs)).toBe(0)
    waitUntil(() => this.sign(Sign.TOLD) !== this.heard)
    const missed: Missed = { hearing: [], leaving: [], timing: [] }
    const before = this.heardNow()
    expect(before.browser.note).not.toBe("")
    let steps = 0
    this.step = () => {
      steps++
      if (this.heardNow().browser.note === "") missed.hearing.push(steps)
      if (before.losses.left() || before.browser.note === "") missed.leaving.push(steps)
      const { time, saved } = lastChange(this.words, "tmp")
      if (time <= saved) missed.timing.push(steps)
    }
    expect(next(this.programs)).toBe(0)
    this.step = () => {}
    this.settle()
    return { ...missed, steps }
  }
  private get words() {
    return { w: this.w, at: this.programs.at }
  }
  /** A page of its own that hears the disk Worker's last message at this moment. */
  private heardNow() {
    const browser = new PlayedBrowser()
    const losses = new Losses(browser.notes, "v")
    losses.begin(this.words)
    losses.hear(this.sign(Sign.REFUSAL))
    return { browser, losses }
  }
  /** A program makes something, and it is saved before the page is hidden. */
  make(what: Change): void {
    expect(what(this.programs)).toBe(0)
  }
  get note(): string {
    return this.browser.note
  }
  show(): void {
    takeBack(this.w)
    waitUntil(() => fileState(this.w) === FileState.OPEN)
  }
}

testSteps(
  "the page hears of the first change after the file was given up, at whatever step of it the disk Worker looks",
  async () => {
    const hidden = new Hidden()
    await hidden.mount()
    const silent: number[] = []
    let steps = 0
    // In the last round the disk Worker looks when the write is over.
    for (let at = 1; at <= steps + 1; at++) {
      hidden.hide()
      steps = hidden.callUntil(at, () => hidden.write()).steps
      if (hidden.note === "") silent.push(at)
      hidden.show()
    }
    expect(steps).toBeGreaterThan(10)
    expect(silent).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)

testSteps(
  "the page hears of the first change after a call that was refused, although the disk Worker has seen a part of that",
  async () => {
    const hidden = new Hidden()
    await hidden.mount()
    const refused = hidden.newRefused()
    const silent: number[] = []
    let steps = 0
    let parts = 0
    for (let at = 1; at <= steps + 1; at++) {
      hidden.hide()
      const seen = hidden.callUntil(at, refused)
      steps = seen.steps
      parts += Number(seen.sawPart)
      hidden.writeAfter()
      if (hidden.note === "") silent.push(at)
      hidden.show()
    }
    expect(parts).toBeGreaterThan(10)
    expect(silent).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)

testSteps(
  "the page hears of the first change after a write that was taken back, although the disk Worker has seen a part of that",
  async () => {
    const silent: number[] = []
    let locked = 0
    for (let end = 1; ; end++) {
      const hidden = new Hidden()
      await hidden.mount()
      hidden.hide()
      const ended = await hidden.endWriter(end)
      worker.terminate()
      if (!ended) break
      locked += Number(ended.hadLock)
      if (hidden.note === "") silent.push(end)
    }
    expect(locked).toBeGreaterThan(10)
    expect(silent).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)

const removals: Readonly<Record<string, readonly [made: Change, first: Change, next: Change]>> = {
  "a file is removed": [
    (programs) => (writeFile(programs, "/file"), 0),
    (programs) => programs.chmod("/file", 0o600),
    (programs) => programs.unlink("/file"),
  ],
  "a folder is removed": [
    (programs) => programs.mkdir("/folder", 0o755),
    (programs) => programs.chmod("/folder", 0o700),
    (programs) => programs.rmdir("/folder"),
  ],
  "another file takes the place of a file": [
    (programs) => (writeFile(programs, "/file"), writeFile(programs, "/other"), 0),
    (programs) => programs.chmod("/file", 0o600),
    (programs) => programs.rename("/other", "/file"),
  ],
}
for (const [what, [made, first, next]] of Object.entries(removals))
  testSteps(
    `${what} right after the only change that isn't saved, and at each step of that a page finds that something is unsaved`,
    async () => {
      const hidden = new Hidden()
      await hidden.mount()
      hidden.make(made)
      hidden.hide()
      const { steps, ...missed } = hidden.changeTwice(first, next)
      expect(steps).toBeGreaterThan(10)
      expect(missed).toEqual({ hearing: [], leaving: [], timing: [] })
      expect(hidden.note).not.toBe("")
    },
    ALL_STEPS_HANG_MS,
  )
