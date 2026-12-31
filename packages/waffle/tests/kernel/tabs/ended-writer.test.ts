/** A Worker ends in the middle of a call while the disk Worker sleeps, and another one buries it. */
import { afterAll, expect, test } from "bun:test"
import { isDirty } from "../../../kernel/tables/disk.ts"
import { OpenFlag, ROOT_INO } from "../../../kernel/tables/files.ts"
import { DiskState, Head } from "../../../kernel/tables/store.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import type { Programs } from "../../store/programs.ts"
import { Core } from "../core/builds.ts"
import { memories } from "../core/version.ts"
import { diskSide } from "../disk-side.ts"
import { ALL_STEPS_HANG_MS, chooseForFile } from "../scene.ts"
import { newWorker, OTHER, WORKER } from "../world.ts"
import { DISK, newVolume, openNew, programsOf, writeFile } from "./two-threads.ts"

const core = await chooseForFile(afterAll)

const BYTE = new Uint8Array([8])
interface Scene {
  /** Opens the file for the call. */
  readonly prepare: (programs: Programs) => number
  /** Something has to be saved before the call, but nothing would be lost: the file has no name. */
  readonly isChanged?: true
  /** The Worker ends in the middle of this. */
  readonly call: (programs: Programs, handle: number) => number
  /** What the whole call answers. */
  readonly answer: number
}
const WRITE: Scene = {
  prepare: (programs) => openNew(programs, "/file"),
  call: (programs, handle) => programs.write(handle, BYTE, 0),
  answer: BYTE.length,
}
const SYNC: Scene = {
  prepare: (programs) => {
    writeFile(programs, "/file")
    const handle = openNew(programs, "/gone")
    programs.unlink("/gone")
    return handle
  },
  isChanged: true,
  call: (programs) => programs.sync(),
  answer: 0,
}

/**
 * A program makes its call, and at step `end` of that its Worker is gone. Undefined when the call has fewer steps. The disk Worker sleeps
 * as it does without its file: until `DISK_WAKE` changes, and for as long as that takes.
 */
async function endAt(end: number, { prepare, isChanged, call, answer }: Scene) {
  const volume = newVolume()
  const { at } = volume
  const memory = volume.tables.buffer as unknown as SharedArrayBuffer
  memories.set(memory, volume)
  const disk = openVolume(
    memory,
    at,
    DISK,
    new MemoryFile(),
    undefined,
    undefined,
    diskSide(memory, at).make,
  )
  disk.loader.names(ROOT_INO)
  let step = (): void => {}
  const programs = programsOf(volume, WORKER, () => step())
  const { w } = programs
  const handle = prepare(programs)
  disk.save(true, true)
  expect(isDirty(w)).toBe(false)
  if (isChanged) programs.write(handle, BYTE, 0)
  Atomics.store(w, Head.DISK_IDLE, DiskState.IDLE)
  const asleep = Atomics.load(w, Head.DISK_WAKE)

  const all = new Uint8Array(memory)
  let steps = 0
  let left: Uint8Array | undefined
  step = () => {
    if (++steps === end) left = all.slice()
  }
  expect(call(programs, handle)).toBe(answer)
  if (!left) return undefined
  all.set(left)
  const isWoken = (): boolean => Atomics.load(w, Head.DISK_WAKE) !== asleep
  /** It has said that the disk Worker is awake, and hasn't woken it. */
  const isBetween = Atomics.load(w, Head.DISK_IDLE) === DiskState.AWAKE && !isWoken()
  const { heldLock } = await newWorker(memory, at, OTHER, []).kernel.recover(WORKER)
  return { volume, heldLock, isBetween, sleepsOn: () => isDirty(w) && !isWoken() }
}

/**
 * Both only with the checked build in Rust. The plain one has no steps, and the core in TypeScript has none between the word that says that
 * the disk Worker is awake and the wake. By its code that one can lose the wake too. It stays so, because the core in Rust takes its place.
 */
test.skipIf(core !== Core.CHECKED)(
  "the disk Worker is woken for a change whose Worker has ended, at whatever step of it that was",
  async () => {
    const asleep: number[] = []
    let [held, between] = [0, 0]
    for (let end = 1; ; end++) {
      const left = await endAt(end, WRITE)
      if (!left) break
      held += Number(left.heldLock)
      between += Number(left.isBetween)
      if (left.sleepsOn()) asleep.push(end)
    }
    expect(held).toBeGreaterThan(10)
    expect(between).toBeGreaterThan(0)
    expect(asleep).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)

test.skipIf(core !== Core.CHECKED)(
  "the disk Worker is woken for the first write after a Worker has ended in the middle of a sync, at whatever step of that",
  async () => {
    const asleep: number[] = []
    let end = 1
    for (; ; end++) {
      const left = await endAt(end, SYNC)
      if (!left) break
      const programs = programsOf(left.volume, OTHER)
      expect(programs.write(programs.open("/file", OpenFlag.WRITE, 0), BYTE, 0)).toBe(1)
      if (left.sleepsOn()) asleep.push(end)
    }
    expect(end).toBeGreaterThan(3)
    expect(asleep).toEqual([])
  },
  ALL_STEPS_HANG_MS,
)
