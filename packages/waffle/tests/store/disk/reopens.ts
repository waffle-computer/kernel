/** Repeated mounts after power cuts. Only the last mount is live. Use mounted() for tabs that coexist. */
import type { Volume } from "../../../store/disk/disk.ts"
import { readVolume, showVolume } from "../../../store/disk/volume.ts"
import { expect } from "bun:test"
import { Open } from "../../../kernel/abi/wire.ts"
import { Ended, Program } from "../../kernel/compare/program.ts"
import { programTask } from "../../kernel/processes.ts"
import { Access, DISK_OWNER } from "../../../kernel/tables/layout.ts"
import { begin, kernelLayout } from "../../../kernel/tables/memory.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { diskSide } from "../../kernel/disk-side.ts"
import {
  AT_CWD,
  newProgramMemory,
  newWorker,
  newWorkerWith,
  OTHER,
  tablesFor,
  WORKER,
} from "../../kernel/world.ts"
import type { MemoryFile } from "../memory-file.ts"
import type { Mounted, Sizes } from "../mounted.ts"
import { Programs } from "../programs.ts"

/** Run fd_sync between turns on a snapshot so its request cannot answer or supersede a pending ticket. */
export function expectSyncWait({ memory, at }: Programs, waits: boolean): void {
  const copy = tablesFor(at)
  new Uint8Array(copy).set(new Uint8Array(memory))
  const world = newWorker(copy, at, OTHER, [])
  const task = programTask(world.kernel)
  const fd = world.by.open(task, AT_CWD, "/", true, Open.DIRECTORY, Access.Read, 0, 0)
  expect(fd).toBeGreaterThanOrEqual(0)
  const program = new Program(world, false).as(task)
  const before = world.store[Head.SYNC_WANT]!
  const answer = program.call("fd_sync", fd)
  expect(answer).toBe(waits ? Ended.WAITS : 0)
  expect(world.store[Head.SYNC_WANT]! - before).toBe(waits ? 1 : 0)
}

/** Keep the two Wasm memories across cuts. Start each mount with empty tables, a new disk and a new process. */
export function reopens({ pages, inodes }: Sizes): (volume: Volume) => Mounted {
  const at = kernelLayout({ processes: 32, pipes: 16, blocks: 32, rows: inodes, pages })
  const memory = tablesFor(at)
  const guest = newProgramMemory()
  const bytes = new Uint8Array(memory)
  return (volume) => {
    bytes.fill(0)
    begin(memory)
    new Uint8Array(guest.buffer).fill(0)
    const { make } = diskSide(memory, at)
    const disk = showVolume(memory, at, DISK_OWNER + 1, volume, undefined, make)
    const world = newWorkerWith(guest, memory, at, WORKER, [])
    return { store: new Programs(world, disk), disk }
  }
}

/** Inspect a successful save before another attempt can repair it. Each call replaces the preceding snapshot. */
export function flushedReader(sizes: Sizes): (file: MemoryFile) => Programs {
  const reopen = reopens(sizes)
  return (file) => reopen(readVolume(file.crashed(() => false))).store
}
