/** A Worker ends in the middle of a change while the disk Worker sleeps, and another one takes the lock over. */
import { afterAll, expect, test } from "bun:test"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { ROOT_INO } from "../../../kernel/tables/files.ts"
import { DiskState, Head } from "../../../kernel/tables/store.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { Core } from "../core/builds.ts"
import { diskSide } from "../disk-side.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../scene.ts"
import { newWorker, OTHER, WORKER } from "../world.ts"
import { memoryOf, newVolume, openNew, programsOf } from "./two-threads.ts"

const core = await chooseForFile(afterAll)

/**
 * A program writes, and at step `end` of that its Worker is gone. Undefined when the write has fewer steps. The disk Worker sleeps as it
 * does without its file: until `DISK_WAKE` changes, and for as long as that takes.
 */
async function endAt(end: number) {
  const volume = newVolume()
  const { at } = volume
  const memory = memoryOf(volume)
  const { make } = diskSide(memory, at)
  const disk = openVolume(memory, at, new MemoryFile(), undefined, undefined, make)
  disk.loader.names(ROOT_INO)
  let step = (): void => {}
  const programs = programsOf(volume, WORKER, () => step())
  const { w } = programs
  const handle = openNew(programs, "/file")
  disk.save(true, true)
  expect(isDirty(w)).toBe(false)
  Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
  const asleep = Atomics.load(w, Head.DISK_WAKE)

  const all = new Uint8Array(memory)
  let steps = 0
  let left: Uint8Array | undefined
  step = () => {
    if (++steps === end) left = all.slice()
  }
  expect(programs.write(handle, new Uint8Array([8]), 0)).toBe(1)
  if (!left) return undefined
  all.set(left)
  const isWoken = (): boolean => Atomics.load(w, Head.DISK_WAKE) !== asleep
  /** It has said that the disk Worker is awake, and hasn't woken it. */
  const isBetween = Atomics.load(w, Head.DISK_IDLE) === DiskState.AWAKE && !isWoken()
  const { heldLock } = await newWorker(memory, at, OTHER, []).kernel.recover(WORKER)
  return { heldLock, isBetween, sleepsOn: isDirty(w) && !isWoken() }
}

/**
 * Only the checked build can stop between these two instructions. The plain one has no steps.
 */
test.skipIf(core !== Core.CHECKED)(
  "the disk Worker is woken for a change whose Worker has ended, at whatever step of it that was",
  async () => {
    const asleep: number[] = []
    let [held, between] = [0, 0]
    for (let end = 1; ; end++) {
      const left = await endAt(end)
      if (!left) break
      held += Number(left.heldLock)
      between += Number(left.isBetween)
      if (left.sleepsOn) asleep.push(end)
    }
    expect(held).toBeGreaterThan(10)
    expect(between).toBeGreaterThan(0)
    expect(asleep).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)
