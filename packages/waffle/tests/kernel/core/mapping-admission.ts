/**
 * Run with LAB_CORE=rust and rust-checked, using scripts/build-kernel.ts output. `mapping-admission-faults.ts` plants a fault that one
 * of the cases has to notice.
 */
import { strict as assert } from "node:assert"
import { ENODEV, EOVERFLOW } from "../../../core/control/errno.ts"
import { AREA, WANTED_NAME } from "../../../kernel/core/area.ts"
import { Answer, Wants } from "../../../kernel/core/shared-numbers.ts"
import { Making } from "../../../kernel/core/making.ts"
import { ENOTSUP, FT_DIR, FT_FILE, Open } from "../../../kernel/abi/wire.ts"
import {
  MAX_MEMORY_OBJECTS,
  MemoryMap,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { OTHER } from "../workers.ts"
import { Access, Errno, G, Job, M, P } from "../../../kernel/tables/layout.ts"
import { PartRows } from "../../../kernel/tables/part-rows.ts"
import { owes } from "../../../kernel/shared-memory/delivery/table.ts"
import { WaitResult } from "../../../kernel/tables/process.ts"
import { InodeField, ModeFlag } from "../../../kernel/tables/store.ts"
import { giveMemory } from "../given-memory.ts"
import { endProcess, forkProcess } from "../processes.ts"
import { FURNITURE } from "../world.ts"
import { Flags, State } from "./mapping-table.ts"
import { NOW } from "./memory-groups/workers.ts"
import { coreToTest } from "./files.ts"
import { addKind, mountOutside, openInFolder } from "./outside.ts"
import {
  BufferAction,
  FREE,
  Guest,
  mapAt,
  NONE,
  Operation,
  PAGE,
  PAGES,
  partAt,
  READ,
  Work,
} from "./mapping-fixture.ts"
import { interruptions } from "./mapping-stops.ts"
import { Core } from "./builds.ts"
import { runCases } from "./findings.ts"
import { chooseCore } from "./version.ts"

const SEAL_WRITE = 8
const SEAL_FUTURE_WRITE = 16
const TORN = 1
/** The first descriptor for what is in a folder of the computer. */
const IN_FOLDER = 20
/** Further than any file of the kernel's own store can reach. */
const FAR = BigInt(5 * 1024 ** 3)
const BASE = 2 * PAGE
const TWIN = 9 * PAGE
const fresh = { copy: BASE, twin: TWIN, capacity: PAGE }
const readOnly = { copy: BASE, prot: READ, capacity: PAGE }
const old = { fd: NONE, old: BASE, oldLength: PAGE }
const grow = { ...old, op: Operation.Remap, length: 2 * PAGE }
const larger = { ...grow, copy: 4 * PAGE, twin: 12 * PAGE, capacity: 2 * PAGE }
const protect = { ...old, op: Operation.Protect }
/** A mapping, and then the end of it that has to wait once. */
const EXCHANGED_AGAIN = [Work.Prepare, Work.Exchange, Work.Wait, Work.Exchange, Work.Sweep]

function invalid(): void {
  const g = new Guest()
  assert.equal(g.request({ length: 0 }), Errno.INVAL)
  assert.equal(g.request({ length: PAGE - 1 }), Errno.INVAL)
  assert.equal(g.request({ offset: -1n }), Errno.INVAL)
  assert.equal(g.request({ offset: 1n }), Errno.INVAL)
  // The C library asks without a file whether a program can share memory.
  assert.equal(g.request({ fd: NONE }), Errno.BADF)
  assert.equal(g.request({ offset: FAR }), EOVERFLOW)
  assert.equal(g.request({ op: 99 }), Errno.INVAL)
  assert.equal(g.request({ prot: 0 }), Errno.INVAL)
  assert.equal(g.request({ prot: 4 }), Errno.INVAL)
  assert.equal(g.request({ ...fresh, copy: BASE + 1 }), Errno.INVAL)
  assert.equal(g.request({ ...fresh, twin: BASE }), Errno.INVAL)
  assert.equal(g.request({ ...fresh, twin: TWIN + 2 }), Errno.INVAL)
  assert.equal(g.request({ ...fresh, copy: PAGES * PAGE }), Errno.FAULT)
  assert.equal(g.request({ ...fresh, twin: 0xffff0000 }), Errno.FAULT)
  assert.equal(g.request({ ...fresh, out: PAGES * PAGE - 19 }), Errno.FAULT)
  assert.equal(g.request({ ...old, op: Operation.Unmap, length: 0, prot: 0 }), Errno.INVAL)
  assert.equal(g.first, 0)
  assert.deepEqual(g.work, [])
  for (const how of [{}, { fd: NONE }]) assert.equal(new Guest(false).request(how), ENOTSUP)
}

function seals(): void {
  const g = new Guest()
  assert.equal(g.request(), 0)
  assert.deepEqual(Array.from(g.output), [PAGE, 0, 0, 0, 0])
  assert.equal(g.first, 0)
  assert.equal(g.seal(SEAL_WRITE), 0)
  assert.equal(g.request(fresh), Errno.PERM)
  assert.equal(g.request(readOnly), 0)
  assert.equal(g.request(protect), Errno.ACCES)
  g.release(BASE)
  assert.equal(g.first, 0)
}

function duplicate(): void {
  const g = new Guest()
  const attempts: number[] = []
  g.beforeFill = () => {
    attempts.push(g.seal(SEAL_WRITE), g.request())
    return 0
  }
  assert.equal(g.request(readOnly), 0)
  assert.deepEqual(attempts, [-Errno.BUSY, Errno.AGAIN])
  const first = g.first
  assert.ok(first > 0)
  assert.equal(g.request(), 0)
  assert.deepEqual(Array.from(g.output), [PAGE, 0, BASE, 0, 0])
  assert.equal(g.request(fresh), 0)
  assert.deepEqual(attempts, [-Errno.BUSY, Errno.AGAIN, -Errno.BUSY, Errno.AGAIN])
  assert.equal(g.first, first)
  assert.equal(g.words[mapAt(first) + MemoryMap.Count], 2)
  g.release(BASE)
  assert.equal(g.output[4], 0)
  assert.equal(g.seal(SEAL_WRITE), -Errno.BUSY)
  g.release(BASE)
  assert.equal(g.output[4], 1)
  assert.equal(g.first, 0)
  assert.equal(g.seal(SEAL_WRITE), 0)
}

function permissions(): void {
  const g = new Guest()
  const fd = g.open("/etc/passwd")
  assert.ok(fd >= 0)
  assert.equal(g.request({ fd }), Errno.ACCES)
  assert.equal(g.request({ fd, offset: FAR }), Errno.ACCES)
  assert.equal(g.request({ ...readOnly, fd }), 0)
  assert.equal(g.world.five.close(fd), 0)
  assert.equal(g.request(protect), Errno.ACCES)
  g.release(BASE)
  const writable = g.open("/open/mapped", Open.CREAT, true)
  assert.ok(writable >= 0)
  assert.equal(g.request({ ...fresh, fd: writable }), 0)
  g.release(BASE)
  assert.equal(g.world.five.close(writable), 0)
}

const TO_READ = [{ prot: READ }, readOnly, { prot: READ, offset: FAR }]
const TO_CHANGE = [{}, fresh, { offset: FAR }]

/** Of a file on the computer the kernel has no bytes to share, and a reader can have a copy. What isn't a file nobody can map. */
function folderOfComputer(): void {
  const g = new Guest()
  addKind(g.world.kernel)
  const folder = mountOutside(g.world)
  const both = Access.Read | Access.Write
  const opened = [
    { type: FT_FILE, access: both, reads: ENOTSUP, changes: ENOTSUP },
    { type: FT_FILE, access: Access.Read, reads: ENOTSUP, changes: Errno.ACCES },
    { type: FT_FILE, access: Access.Write, reads: Errno.ACCES, changes: Errno.ACCES },
    { type: FT_DIR, access: Access.Read, reads: ENOTSUP, changes: Errno.ACCES },
  ]
  for (const [index, { type, access, reads, changes }] of opened.entries()) {
    const ticket = index + 1
    const fd = IN_FOLDER + index
    openInFolder(g.world, folder, { fd, ticket, number: ticket, type, access })
    for (const how of TO_READ) assert.equal(g.request({ ...how, fd }), reads)
    for (const how of TO_CHANGE) assert.equal(g.request({ ...how, fd }), changes)
    assert.equal(g.request({ prot: READ, offset: 1n, fd }), Errno.INVAL)
    assert.equal(g.world.five.close(fd), 0)
    assert.equal(g.request({ ...readOnly, fd }), Errno.BADF)
  }
  const directory = g.open("/open")
  for (const how of TO_READ) assert.equal(g.request({ ...how, fd: directory }), ENODEV)
  for (const how of TO_CHANGE) assert.equal(g.request({ ...how, fd: directory }), Errno.ACCES)
  assert.equal(g.first, 0)
  assert.deepEqual(g.work, [])
}

function lazySource(): void {
  const g = new Guest()
  const image = FURNITURE.find((entry) => entry.kind === Making.LATER && entry.isOfImage)
  assert.ok(image?.kind === Making.LATER)
  const fd = g.open(image.path)
  assert.ok(fd >= 0)
  const { stage } = g.core
  const start = stage.byteOffset - AREA.STAGE + AREA.WANTED
  const wanted = new Int32Array(stage.buffer, start, WANTED_NAME.WORDS)
  const begin = (file: number) =>
    g.kernel.mapping_begin(g.caller, Operation.Map, file, 0n, PAGE, READ, 0, 0, BASE, 0, PAGE)
  assert.equal(begin(fd), Answer.FROM_PAGE)
  assert.equal(wanted[WANTED_NAME.WHAT], Wants.TO_CHANGE)
  assert.equal(g.first, 0)
  const ordinary = g.open(image.path, 0, true)
  assert.ok(ordinary >= 0)
  assert.equal(g.request({ ...readOnly, fd }), 0)
  g.release(BASE)
  assert.equal(g.request({ fd: ordinary }), 0)
  g.world.make([image])
  assert.equal(begin(ordinary), Answer.FROM_PAGE)
  assert.equal(wanted[WANTED_NAME.WHAT], Wants.TO_CHANGE)
  assert.equal(g.first, 0)
}

function changeProtection(): void {
  const g = new Guest()
  assert.equal(g.request(readOnly), 0)
  assert.equal(g.seal(SEAL_FUTURE_WRITE), 0)
  assert.equal(g.request(fresh), Errno.PERM)
  assert.equal(g.world.five.close(g.fd), 0)
  assert.equal(g.request(protect), 0)
  assert.deepEqual(Array.from(g.output), [PAGE, 0, BASE, 0, 0])
  assert.equal(g.request({ ...protect, ...fresh }), 0)
  const at = mapAt(g.first) + MemoryMap.Flags
  assert.equal(g.words[at]! & Flags.Write, Flags.Write)
  assert.equal(g.request({ ...protect, ...fresh, prot: READ }), 0)
  assert.equal(g.words[at]! & Flags.Write, 0)
  assert.equal(g.output[3], TWIN)
  g.release(BASE, PAGE, Operation.Sync)
  assert.equal(g.work.at(-1), Work.Sync)
  g.release(BASE)
  assert.equal(g.first, 0)
}

function rollback(): void {
  const g = new Guest()
  g.beforeFill = () => Errno.NOMEM
  assert.equal(g.request(fresh), Errno.NOMEM)
  assert.equal(g.first, 0)
  assert.deepEqual(g.work, [Work.Prepare, Work.Sweep])
  g.beforeFill = () => 0
  assert.equal(g.request(readOnly), 0)
  const at = mapAt(g.first)
  g.beforeFill = () => Errno.NOSPC
  assert.equal(g.request(fresh), Errno.NOSPC)
  assert.equal(g.words[at + MemoryMap.Count], 1)
  assert.equal(g.words[at + MemoryMap.Twin], 0)
  assert.equal(g.words[at + MemoryMap.Flags]! & Flags.Write, 0)
  g.release(BASE)
  assert.equal(g.seal(SEAL_WRITE), 0)
}

/** A sibling can enter after the host finishes its last exchange. */
function holdUntilWait(g: Guest, part: number, inspect: () => void): void {
  const busy = partAt(part) + MemoryPart.Busy
  const other = OTHER + 1
  assert.equal(Atomics.compareExchange(g.words, busy, FREE, other), FREE)
  g.onWait = (held) => {
    assert.equal(held, part)
    inspect()
    assert.equal(Atomics.compareExchange(g.words, busy, other, FREE), other)
  }
}

function rollbackDuringExchange(): void {
  const g = new Guest()
  assert.equal(g.request(readOnly), 0)
  const first = g.first
  const row = mapAt(first)
  const part = g.words[row + MemoryMap.Part]!
  g.beforeFill = () => {
    holdUntilWait(g, part, () => {
      assert.equal(g.words[row + MemoryMap.Count], 2)
      assert.equal(g.words[row + MemoryMap.Twin], TWIN)
      assert.equal(g.request(), Errno.AGAIN)
      assert.equal(g.kernel.mapping_copy(g.caller, 0), first)
    })
    return Errno.NOSPC
  }
  assert.equal(g.request(fresh), Errno.NOSPC)
  assert.deepEqual(g.work, [Work.Prepare, Work.Prepare, Work.Wait, Work.Sweep])
  assert.equal(g.words[row + MemoryMap.Count], 1)
  assert.equal(g.words[row + MemoryMap.Twin], 0)
  assert.equal(g.words[row + MemoryMap.Flags], Flags.Filled | Flags.MayWrite | Flags.Last)
  g.release(BASE)
  assert.equal(g.seal(SEAL_WRITE), 0)
}

function resize(): void {
  const g = new Guest()
  assert.equal(g.request(fresh), 0)
  const first = g.first
  const original = g.words[mapAt(first) + MemoryMap.Part]
  assert.equal(g.world.five.close(g.fd), 0)
  assert.equal(g.request(grow), 0)
  assert.deepEqual(Array.from(g.output), [2 * PAGE, 0, 0, 0, 0])
  let fills = 0
  g.beforeFill = () => (++fills === 2 ? Errno.IO : 0)
  assert.equal(g.request(larger), Errno.IO)
  assert.equal(fills, 2)
  assert.equal(g.first, first)
  assert.equal(g.words[mapAt(first) + MemoryMap.Count], 1)
  assert.equal(g.request(larger), 0)
  assert.deepEqual(Array.from(g.output), [2 * PAGE, 0, larger.copy, larger.twin, 1])
  assert.equal(g.words[mapAt(g.first) + MemoryMap.Part], original)
  const next = g.words[mapAt(g.first) + MemoryMap.NextOfMemory]!
  assert.equal(g.words[mapAt(next) + MemoryMap.Address], larger.copy + PAGE)
  assert.equal(g.words[mapAt(next) + MemoryMap.Twin], larger.twin + PAGE)
  assert.equal(g.words[mapAt(next) + MemoryMap.NextOfMemory], 0)
  const shrink = { ...old, old: larger.copy, oldLength: 2 * PAGE, op: Operation.Remap }
  assert.equal(g.request({ ...shrink, ...fresh }), 0)
  assert.equal(g.output[4], 1)
  g.release(BASE)
  assert.equal(g.first, 0)
}

function partHigh(): void {
  const g = new Guest()
  const rows = new PartRows(g.words.buffer, g.world.at)
  const due = () => owes(g.words, g.core.worker, () => false)
  assert.equal(g.words[G.PartHigh], 0)
  assert.equal(g.request(fresh), 0)
  const first = g.words[mapAt(g.first) + MemoryMap.Part]!
  assert.ok(first > 0)
  assert.equal(g.words[G.PartHigh], first)
  assert.ok(rows.hasAny && due())
  g.release(BASE)
  assert.deepEqual(rows.unmapped(), [first])
  assert.equal(g.buffer(first, BufferAction.Drop, g.core.worker), 0)
  assert.equal(g.buffer(first, BufferAction.Free), 0)
  assert.equal(g.words[G.PartHigh], first)
  assert.equal(rows.hasAny, false)
  assert.equal(due(), false)

  // The file takes the old part's row. Its part needs a higher one.
  const fd = g.kernel.memfd_create(g.caller, 0, 0)
  assert.ok(fd >= 0)
  assert.equal(g.words[partAt(first) + MemoryObject.Kind], MemoryObjectKind.File)
  assert.equal(g.request({ ...fresh, fd }), 0)
  const second = g.words[mapAt(g.first) + MemoryMap.Part]!
  assert.ok(second > first)
  assert.equal(g.words[G.PartHigh], second)
  assert.ok(rows.hasAny && due())
  g.release(BASE)
  assert.deepEqual(rows.unmapped(), [second])
}

function poolExhaustion(): void {
  const g = new Guest()
  // The page has yet to collect any Leaving buffers. Leave two slots
  // beside the file, then consume one with the middle part.
  for (let i = 0; i < MAX_MEMORY_OBJECTS - 3; i++) {
    assert.equal(g.request(fresh), 0)
    g.release(BASE)
  }
  assert.equal(g.request({ ...fresh, offset: BigInt(PAGE) }), 0)
  const middle = g.first
  const copy = 4 * PAGE
  const twin = 14 * PAGE
  const capacity = 3 * PAGE
  assert.equal(g.request({ copy, twin, length: capacity, capacity }), Errno.NOMEM)
  assert.equal(g.first, middle)
  assert.equal(g.words[mapAt(middle) + MemoryMap.NextOfMemory], 0)
  // The failed request inserted the first gap before running out at
  // the second. The single free slot must be available again.
  assert.equal(g.request({ copy, twin, capacity: PAGE }), 0)
  g.release(copy)
  g.release(BASE)
  assert.equal(g.seal(SEAL_WRITE), 0)
}

function exchangeDuringUnmap(): void {
  const g = new Guest()
  assert.equal(g.request(fresh), 0)
  const first = g.first
  const part = g.words[mapAt(first) + MemoryMap.Part]!
  g.beforeFinish = () => {
    delete g.beforeFinish
    holdUntilWait(g, part, () => {
      assert.equal(g.first, first)
      assert.equal(g.kernel.mapping_copy(g.caller, 0), first)
      assert.equal(g.seal(SEAL_WRITE), -Errno.BUSY)
    })
  }
  g.release(BASE)
  assert.deepEqual(g.work, EXCHANGED_AGAIN)
  assert.deepEqual(Array.from(g.output), [PAGE, 0, BASE, TWIN, 1])
  assert.equal(g.first, 0)
  assert.equal(g.seal(SEAL_WRITE), 0)
}

function tornAfterWait(): void {
  const g = new Guest()
  assert.equal(g.request(fresh), 0)
  const row = mapAt(g.first)
  const part = g.words[row + MemoryMap.Part]!
  const flags = g.words[row + MemoryMap.Flags]
  g.beforeFinish = () => {
    delete g.beforeFinish
    holdUntilWait(g, part, () => {
      // Recovery invalidates the memory before it releases the dead holder.
      Atomics.store(g.words, g.memoryAt + M.Torn, TORN)
    })
  }
  assert.equal(g.request({ ...old, op: Operation.Unmap, length: 0, prot: 0 }), Errno.INTR)
  assert.deepEqual(g.work, EXCHANGED_AGAIN)
  assert.equal(g.words[row + MemoryMap.Part], part)
  assert.equal(g.words[row + MemoryMap.Flags], flags)
  assert.equal(g.request(), Errno.INTR)
  assert.equal(g.kernel.mapping_next(g.caller, 0), -Errno.INTR)
  assert.equal(g.seal(SEAL_WRITE), -Errno.BUSY)
}

function sibling(g: Guest): number {
  g.core.beReady()
  const program = 0
  assert.equal(g.kernel.add_program(g.caller, program, Job.Thread), 0)
  assert.ok(g.kernel.spawn_thread(g.caller, program, 0, 0, 0, NOW) > 1)
  const slot = g.world.kernel.proc(g.world.seat.proc.slot, P.NextThread) - 1
  assert.ok(slot >= 0)
  assert.equal(g.kernel.next_job(g.caller, 1, NOW), slot + 1)
  const caller = g.core.caller(slot)
  assert.equal(g.kernel.finish_job(caller), 0)
  return caller
}

function refusedBesideWaiter(): void {
  const g = new Guest()
  const path = "/open/a"
  const fd = g.open(path, 0, true)
  assert.ok(fd >= 0)
  const { store, at } = g.world
  const inode = at.inode + g.world.rowOf(path) * InodeField.WORDS
  const seq = inode + InodeField.SEQ
  const opens = inode + InodeField.OPENS
  const mode = inode + InodeField.MODE
  const before = store[seq]!
  const original = store[opens]!
  assert.equal(g.request({ ...fresh, fd }), 0)
  const installed = store[seq]!
  assert.notEqual(installed, before)
  assert.equal(installed & 1, 0)
  assert.ok(store[mode]! & ModeFlag.MEMORY_OBJECT)
  const part = g.words[mapAt(g.first) + MemoryMap.Part]!
  const file = partAt(g.words[partAt(part) + MemoryPart.OfFile]!)
  const waiter = sibling(g)
  assert.equal(g.kernel.enter_wait(waiter, BASE), part)
  assert.equal(g.words[file + MemoryObject.Waiters], 1)
  let refused = 0
  g.beforeFill = (_, pending) => {
    refused = pending
    assert.notEqual(pending, part)
    assert.equal(g.buffer(pending, BufferAction.Refuse), 0)
    assert.equal(g.kernel.mapping_retire(g.caller, pending, 0), 0)
    return Errno.NOMEM
  }
  assert.equal(
    g.request({ fd, offset: BigInt(PAGE), copy: 4 * PAGE, twin: 12 * PAGE, capacity: PAGE }),
    Errno.NOMEM,
  )
  assert.ok(refused > 0)
  assert.equal(g.words[partAt(refused) + MemoryPart.State], State.Leaving)
  assert.equal(g.buffer(refused, BufferAction.Free), 0)
  assert.equal(g.words[file + MemoryObject.Writers], 1)
  g.release(BASE)
  assert.equal(g.words[file + MemoryObject.Parts], part)
  assert.equal(g.words[file + MemoryObject.Writers], 0)
  assert.equal(g.words[file + MemoryObject.Waiters], 1)
  assert.equal(store[opens], original + 1)
  const wake = g.words[G.OverWake]
  assert.equal(g.kernel.leave_wait(waiter), WaitResult.Changed)
  assert.notEqual(g.words[G.OverWake], wake)
  assert.equal(g.words[file + MemoryObject.Waiters], 0)
  assert.equal(g.kernel.mapping_retire(g.caller, part, 0), -Errno.BUSY)
  g.sweep()
  assert.equal(g.buffer(part, BufferAction.Free), -Errno.BUSY)
  assert.equal(g.buffer(part, BufferAction.Drop, g.core.worker), 0)
  assert.equal(g.buffer(part, BufferAction.Free), 0)
  assert.equal(g.words[file + MemoryObject.Kind], MemoryObjectKind.Free)
  assert.equal(store[opens], original)
  assert.equal(store[mode]! & ModeFlag.MEMORY_OBJECT, 0)
  assert.notEqual(store[seq], installed)
  assert.equal(store[seq]! & 1, 0)
}

function inheritedFill(): void {
  const g = new Guest()
  const { kernel, seat } = g.world
  assert.equal(g.request(fresh), 0)
  assert.equal(g.request(fresh), 0)
  const part = g.words[mapAt(g.first) + MemoryMap.Part]!
  const child = forkProcess(kernel, seat.proc.slot)
  assert.ok(child >= 0)
  const caller = g.core.caller(child)
  assert.equal(g.kernel.mapping_split(g.caller, child), 0)
  const moved = -kernel.proc(child, P.Memory)
  assert.ok(moved > 0)
  assert.equal(g.kernel.mapping_fill(caller, moved), -ENOTSUP)
  g.release(BASE)
  g.release(BASE)
  assert.equal(g.first, 0)
  assert.equal(g.seal(SEAL_WRITE), -Errno.BUSY)
  giveMemory(kernel, child, PAGES, PAGES)
  assert.equal(g.kernel.mapping_copy(caller, 0), moved)
  assert.equal(g.kernel.mapping_next(caller, 0), 0)
  assert.equal(g.kernel.mapping_fill(caller, moved), -Errno.BUSY)
  const row = mapAt(moved)
  assert.equal(g.words[row + MemoryMap.Count], 2)
  assert.equal(g.words[row + MemoryMap.Address], BASE)
  assert.equal(g.words[row + MemoryMap.Twin], TWIN)
  assert.equal(g.words[row + MemoryMap.Flags], Flags.Write | Flags.MayWrite | Flags.Last)
  g.withBusy(part, () => {
    assert.equal(g.kernel.mapping_fill(g.caller, moved), -Errno.INVAL)
    assert.equal(g.kernel.mapping_fill(caller, moved), 0)
  })
  assert.equal(g.kernel.mapping_next(caller, 0), moved)
  assert.equal(
    g.words[row + MemoryMap.Flags],
    Flags.Filled | Flags.Write | Flags.MayWrite | Flags.Last,
  )
  assert.equal(g.words[row + MemoryMap.Brought], g.words[g.memoryAt + M.Turn]! - 1)
  endProcess(kernel, child, 0)
  assert.equal(g.seal(SEAL_WRITE), 0)
  g.sweep()
  assert.equal(g.words[partAt(part) + MemoryPart.State], State.Leaving)
}

function overlap(): void {
  const g = new Guest()
  const small = { offset: BigInt(PAGE * 2) }
  assert.equal(g.request(small), 0)
  assert.equal(g.output[0], PAGE)
  const middle = { ...fresh, offset: BigInt(PAGE), length: 2 * PAGE, capacity: 2 * PAGE }
  assert.equal(g.request(middle), 0)
  assert.equal(
    g.request({ ...small, copy: 7 * PAGE, twin: 13 * PAGE, capacity: PAGE }),
    Errno.AGAIN,
  )
  assert.equal(g.request(small), 0)
  assert.deepEqual(Array.from(g.output), [2 * PAGE, PAGE, BASE, TWIN, 0])
  const big = { copy: 4 * PAGE, twin: 14 * PAGE, length: 4 * PAGE, capacity: 4 * PAGE }
  assert.equal(g.request(big), 0)
  assert.equal(g.parts.size, 3)
  const pieces = Array.from(g.parts, (id) => g.words[partAt(id) + MemoryPart.Pieces]!).toSorted()
  assert.deepEqual(pieces, [4, 4, 8])
  g.release(BASE, 2 * PAGE)
  assert.ok(g.first > 0)
  g.release(big.copy, big.length)
  assert.equal(g.first, 0)
  assert.equal(g.seal(SEAL_WRITE), 0)
}

await chooseCore(process.env.LAB_CORE, coreToTest)
const cases = {
  invalid,
  seals,
  duplicate,
  permissions,
  "a folder of the computer": folderOfComputer,
  lazySource,
  refusedBesideWaiter,
  inheritedFill,
  rollbackDuringExchange,
  changeProtection,
  rollback,
  resize,
  overlap,
  exchangeDuringUnmap,
  tornAfterWait,
  partHigh,
  poolExhaustion,
}
if (process.env.LAB_CORE === Core.CHECKED) await runCases({ ...cases, interruptions }, () => false)
await runCases(cases, () => false)
