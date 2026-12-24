/** The room on the device that a volume keeps in Firefox, and gives back before its page goes. */
import { expect, test } from "bun:test"
import type { DiskFile } from "../../../store/disk/disk-file.ts"
import { fileState, letGo, takeBack } from "../../../store/disk/disk-hold.ts"
import { SpareRoom } from "../../../store/disk/spare-room.ts"
import { FileState } from "../../kernel/core.ts"
import { liveDay, LoopFile, put, synced } from "../disk-day.ts"
import { MemoryFile } from "../memory-file.ts"

const MIB = 2 ** 20
const PART = 4096
const LONG_MS = 1000

/** Says how often it is open. */
class CountedFile extends MemoryFile {
  opened = 0
  writes = 0
  readonly open = async (): Promise<DiskFile> => {
    this.opened++
    return this
  }
  override write(from: Uint8Array, options: { at: number }): number {
    this.writes++
    return super.write(from, options)
  }
  override close(): void {
    this.opened--
  }
}

test("spare room is written with what no file system makes smaller, and only when it is not there", async () => {
  const file = new CountedFile()
  const spare = new SpareRoom(file.open)
  await spare.take()
  const bytes = new Uint8Array(MIB)
  expect(file.read(bytes, { at: 0 })).toBe(MIB)
  expect(Bun.gzipSync(bytes).length).toBeGreaterThan(MIB)
  const parts = Array.from({ length: MIB / PART }, (_, i) =>
    Bun.hash(bytes.subarray(i * PART, (i + 1) * PART)),
  )
  expect(new Set(parts).size).toBe(parts.length)
  // As after a Worker that was stopped.
  const next = new SpareRoom(file.open)
  await next.take()
  expect(file.writes).toBe(1)
  next.giveBack()
  expect(file.getSize()).toBe(0)
})

test("a file that opens only after the volume was closed does not stay open", async () => {
  const file = new CountedFile()
  const spare = new SpareRoom(file.open)
  const taking = spare.take()
  spare.close()
  await taking
  expect(file.opened).toBe(0)
  expect(file.writes).toBe(0)
  await spare.take()
  expect(file.opened).toBe(1)
  await spare.take()
  expect(file.opened).toBe(1)
})

test("a volume does without spare room on a device that is full or fails", async () => {
  const file = new CountedFile()
  file.isDiskFull = true
  const spare = new SpareRoom(file.open)
  await spare.take()
  spare.close()
  expect(file.opened).toBe(0)
  const broken = new SpareRoom(async () => {
    throw new DOMException("Unknown failure", "UnknownError")
  })
  await broken.take()
  broken.giveBack()
  broken.close()
})

/** A volume with spare room, on a browser that says how much it stores. */
class SparingFile extends LoopFile {
  readonly room = new CountedFile()
  readonly spare = new SpareRoom(this.room.open)
  async bytesLeft(): Promise<number> {
    return 100 * MIB
  }
  override close(): void {
    this.spare.close()
    super.close()
  }
}

test("the room is given back before the page hears that it can go, and taken again with the volume", async () => {
  const file = new SparingFile()
  const { room } = file
  const states: FileState[] = []
  await liveDay(file, function* (day) {
    const { store, w } = day
    const truncate = room.truncate.bind(room)
    room.truncate = (size) => {
      states.push(fileState(w))
      truncate(size)
    }
    put(store, "/a", 1)
    expect(yield* synced(day)).toBe(0)
    yield LONG_MS
    expect(room.getSize()).toBe(MIB)
    letGo(w)
    while (fileState(w) !== FileState.CLOSED) yield 1
    expect(states[0]).toBe(FileState.OPEN)
    expect([room.getSize(), room.opened]).toEqual([0, 0])
    takeBack(w)
    while (fileState(w) !== FileState.OPEN) yield 1
    put(store, "/a", 2)
    expect(yield* synced(day)).toBe(0)
    yield LONG_MS
    expect([room.getSize(), room.opened]).toEqual([MIB, 1])
  })
})
