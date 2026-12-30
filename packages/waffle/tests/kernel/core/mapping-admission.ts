/** Run with LAB_CORE=rust and rust-checked, using scripts/build-kernel.ts output. */
import { strict as assert } from "node:assert"
import { Open } from "../../../kernel/abi/wire.ts"
import { MAX_MEMORY_OBJECTS, MemoryMap, MemoryPart } from "../../../kernel/core/regions.ts"
import { OTHER } from "../workers.ts"
import { Errno } from "../core.ts"
import { coreFile } from "./files.ts"
import {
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
const NOT_SUPPORTED = 58
const WRITABLE = 2
const BASE = 2 * PAGE
const TWIN = 9 * PAGE
const fresh = { copy: BASE, twin: TWIN, capacity: PAGE }
const readOnly = { copy: BASE, prot: READ, capacity: PAGE }
const old = { fd: NONE, old: BASE, oldLength: PAGE }
const grow = { ...old, op: Operation.Remap, length: 2 * PAGE }
const larger = { ...grow, copy: 4 * PAGE, twin: 12 * PAGE, capacity: 2 * PAGE }
const protect = { ...old, op: Operation.Protect }

function invalid(): void {
  const g = new Guest()
  assert.equal(g.request({ length: 0 }), Errno.INVAL)
  assert.equal(g.request({ length: PAGE - 1 }), Errno.INVAL)
  assert.equal(g.request({ offset: -1n }), Errno.INVAL)
  assert.equal(g.request({ offset: 1n }), Errno.INVAL)
  assert.equal(g.request({ fd: NONE }), Errno.BADF)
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
  assert.equal(new Guest(false).request(), NOT_SUPPORTED)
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
  g.beforeFill = () => {
    assert.equal(g.seal(SEAL_WRITE), -Errno.BUSY)
    assert.equal(g.request(), Errno.AGAIN)
    return 0
  }
  assert.equal(g.request(readOnly), 0)
  const first = g.first
  assert.ok(first > 0)
  assert.equal(g.request(), 0)
  assert.deepEqual(Array.from(g.output), [PAGE, 0, BASE, 0, 0])
  assert.equal(g.request(fresh), 0)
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
  assert.equal(g.words[at]! & WRITABLE, WRITABLE)
  assert.equal(g.request({ ...protect, ...fresh, prot: READ }), 0)
  assert.equal(g.words[at]! & WRITABLE, 0)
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
  assert.equal(g.words[at + MemoryMap.Flags]! & WRITABLE, 0)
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
  const busy = partAt(part) + MemoryPart.Busy
  const other = OTHER + 1
  g.beforeFinish = () => {
    assert.equal(Atomics.compareExchange(g.words, busy, 0, other), 0)
  }
  g.onWait = (held) => {
    assert.equal(held, part)
    assert.equal(g.first, first)
    assert.equal(g.seal(SEAL_WRITE), -Errno.BUSY)
    assert.equal(Atomics.compareExchange(g.words, busy, other, 0), other)
  }
  g.release(BASE)
  assert.deepEqual(g.work, [Work.Prepare, Work.Exchange, Work.Wait, Work.Sweep])
  assert.equal(g.first, 0)
  assert.equal(g.seal(SEAL_WRITE), 0)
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

await chooseCore(process.env.LAB_CORE, coreFile)
const cases = {
  invalid,
  seals,
  duplicate,
  permissions,
  changeProtection,
  rollback,
  resize,
  overlap,
  exchangeDuringUnmap,
  poolExhaustion,
}
if (process.env.LAB_CORE === Core.CHECKED) await runCases({ ...cases, interruptions }, () => false)
await runCases(cases, () => false)
