/** A hidden page whose program changes something while the disk Worker, on another thread, closes the file. */
import { afterAll, afterEach, expect } from "bun:test"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { FileState, Head, LOCK_NUMBER, LOCK_WAITERS } from "../../../kernel/tables/store.ts"
import { Losses } from "../../../kernel/tabs/unsaved.ts"
import type { Programs } from "../../store/programs.ts"
import { ALL_STEPS_HANG_MS, chooseForFile, testSteps } from "../scene.ts"
import { WORKER } from "../world.ts"
import { type HeldVolume, NOTHING_REFUSED, Sign } from "./held-disk.ts"
import { PlayedBrowser } from "./played-browser.ts"
import { newVolume, openNew, programsOf } from "./two-threads.ts"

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

/** The page, a program and what they see of the disk Worker. */
class Hidden {
  /** Runs around every change that the program makes. */
  private step = (): void => {}
  private readonly signs = new Int32Array(
    new SharedArrayBuffer(Sign.COUNT * Int32Array.BYTES_PER_ELEMENT),
  )
  private programs!: Programs
  private handle = 0
  private browser = new PlayedBrowser()
  private losses = new Losses(this.browser.notes, "v")
  private heard = 0

  async mount(): Promise<void> {
    const volume = newVolume()
    worker = new Worker(new URL("held-disk.ts", import.meta.url))
    const mounted = new Promise((resolve) => worker.addEventListener("message", resolve))
    worker.postMessage({ ...volume, signs: this.signs } satisfies HeldVolume)
    await mounted
    this.programs = programsOf(volume, WORKER, () => this.step())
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
    this.losses.begin({ w: this.w, at: this.programs.at })
    this.heard = this.sign(Sign.TOLD)
  }
  /** The disk Worker says that the file is closed, and looks whether something has changed. */
  private letOn(): void {
    Atomics.add(this.signs, Sign.LET_ON, 1)
    Atomics.notify(this.signs, Sign.LET_ON)
    waitUntil(() => fileState(this.w) === FileState.CLOSED)
    this.settle()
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
    const lock = Atomics.load(this.w, Head.LOCK)
    return (lock & LOCK_NUMBER) === WORKER + 1 && (lock & LOCK_WAITERS) !== 0
  }
  /** The program writes, and at step `at` of that the disk Worker goes on. Answers how many steps there are. */
  writeUntil(at: number): number {
    let steps = 0
    this.step = () => {
      if (++steps === at) this.letOn()
    }
    expect(this.programs.write(this.handle, new Uint8Array([8]), 0)).toBe(1)
    this.step = () => {}
    if (steps < at) this.letOn()
    this.settle()
    return steps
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
      steps = hidden.writeUntil(at)
      if (hidden.note === "") silent.push(at)
      hidden.show()
    }
    expect(steps).toBeGreaterThan(10)
    expect(silent).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)
