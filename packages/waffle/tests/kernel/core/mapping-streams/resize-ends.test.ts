/** A resize over several parts that ends, or lets go of its file, between two of its steps. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { EAGAIN } from "../../../../core/control/errno.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import { LockTaken } from "../../../../kernel/core-ts/files/src/shared/lock.ts"
import { Head, P, type RustCore, STEP_PAGES } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { makeWorld } from "../../world.ts"
import { Core } from "../builds.ts"
import { CREATE, PAGE } from "../disk-volume.ts"
import { PART } from "../mapping-resize/host.ts"
import { BUFFER, Program } from "../program.ts"
import { rename } from "../programs.ts"
import { BOTH, filled, OTHER_PATH } from "./mapped-file.ts"
import {
  allInUse,
  type Mappings,
  mappedAt,
  NEW,
  OLD,
  PATH,
  SIZE,
  toWrite,
  two,
} from "./mapped-parts.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const GAP_END = PART + 50
const GROWN = GAP_END + 4
type Way = readonly [bytes: number, make: (file: Mappings) => number | undefined]
/** Each makes the file so long, and the last four bytes are these. */
const WAYS: Readonly<Record<string, Way>> = {
  ftruncate: [0, ({ program, fd }) => program.resize(fd, GROWN)],
  truncate: [0, ({ program }) => program.truncate(PATH, GROWN)],
  "a write behind a gap": [NEW, ({ program, fd }) => program.writeAt(fd, GAP_END)],
  "an allocation": [0, ({ program, fd }) => program.allocate(fd, GAP_END, 4)],
}
const leftOf = ({ h }: Mappings): number => h.world.store[Head.PAGES_LEFT]!
const keeps = ({ h }: Mappings): boolean => h.world.kernel.proc(h.task.slot, P.Cuts) !== 0
/** What comes at the end of any other call of the thread, and before a handler. */
function letGo({ h }: Mappings): void {
  const core = h.world.kernel.core as RustCore
  const { let_go } = core.kernel as unknown as Record<"let_go", (caller: number) => number>
  expect(let_go(core.caller(h.task.slot))).toBe(0)
}
function hasGrown(file: Mappings, bytes: number): void {
  expect(file.size()).toBe(GROWN)
  expect(file.bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
  expect(file.bytesAt(SIZE, GAP_END)).toEqual(filled(GAP_END - SIZE, 0))
  expect(file.bytesAt(GAP_END, GROWN)).toEqual(filled(4, bytes))
}
/** The caller may not sleep, and somebody else has the lock after the step that charges pages. */
function stopAtLock(file: Mappings, call: Way[1]): void {
  const { h, homes } = file
  const { mutex } = h.other.kernel
  let steps = 0
  homes.maySleep = h.world.kernel.mutex.mayPark = false
  homes.after = (name) => {
    if (name !== "mapping_resize" || ++steps !== 2) return
    homes.after = () => {}
    expect(mutex.tryTake()).toBe(true)
    homes.otherHolder = h.world.lockHolder
  }
  toWrite(homes, 4)
  expect(() => call(file)).toThrow(LockTaken)
  homes.otherHolder = 0
  mutex.drop()
  expect(keeps(file)).toBe(true)
  expect(file.size()).toBe(SIZE)
}

for (const [name, [bytes, call]] of Object.entries(WAYS)) {
  inRust(`${name} that has stopped at a taken lock can be made again`, () => {
    const undisturbed = two()
    toWrite(undisturbed.homes, 4)
    expect(call(undisturbed)).toBe(0)
    const file = two()
    const before = leftOf(file)
    stopAtLock(file, call)
    expect(leftOf(file)).toBeLessThan(before)
    expect(call(file)).toBe(0)
    hasGrown(file, bytes)
    expect(leftOf(file)).toBe(leftOf(undisturbed))
    file.homes.over()
  })
  inRust(`${name} that has stopped at a taken lock leaves nothing behind the next call`, () => {
    const file = two()
    const before = leftOf(file)
    stopAtLock(file, call)
    letGo(file)
    expect(leftOf(file)).toBe(before)
    expect(file.size()).toBe(SIZE)
    file.homes.over()
  })
}

inRust("a truncate begins anew when a handler has let go of its file", () => {
  const file = two()
  const { homes, program, parts } = file
  const waited = allInUse(file)
  const { onWait } = homes
  homes.onWait = (part) => {
    onWait(part)
    letGo(file)
  }
  expect(program.truncate(PATH, GROWN)).toBe(0)
  expect(waited).toEqual(parts.map(({ part }) => part))
  hasGrown(file, 0)
  homes.over()
})

inRust("a truncate that begins anew goes by what its path leads to then", () => {
  const file = two()
  const { h, homes, program, fd } = file
  expect(h.open(OTHER_PATH, CREATE)).toBeGreaterThan(0)
  const before = leftOf(file)
  const waited = allInUse(file)
  const { onWait } = homes
  homes.onWait = (part) => {
    onWait(part)
    if (waited.length > 1) return
    letGo(file)
    expect(rename(h, OTHER_PATH, PATH)).toBe(0)
  }
  expect(program.truncate(PATH, GROWN)).toBe(0)
  expect(h.look(PATH).size).toBe(GROWN)
  expect(program.fstat(fd)).toBe(0)
  expect(program.size).toBe(SIZE)
  expect(leftOf(file)).toBe(before)
})

/** So many pages that one step can't free them. */
const LONG_SIZE = (STEP_PAGES + 128) * PAGE
function fill(h: Hand, fd: number, size: number): void {
  const program = new Program(h)
  program.fill(OLD, PART)
  program.list([BUFFER, PART])
  for (let at = 0; at < size; at += PART) expect(program.writeAt(fd, at)).toBe(0)
}
inRust(
  "a long file with two mapped parts keeps its bytes, and whoever empties it hears that",
  () => {
    const h = new Hand(false).with(makeWorld(false, 1024))
    const file = mappedAt([0, PART], LONG_SIZE, { h, fill })
    const { homes, program, fd, bytesAt, size } = file
    const next = (): number => {
      expect(program.open(PATH, BOTH)).toBe(0)
      const { opened } = program
      expect(h.world.by.close(h.task, opened!)).toBe(0)
      return opened!
    }
    const free = next()
    expect(program.resize(fd, 0)).toBe(EAGAIN)
    expect(program.truncate(PATH, 0)).toBe(EAGAIN)
    expect(program.open(PATH, BOTH, 0, Open.TRUNC)).toBe(EAGAIN)
    expect(size()).toBe(LONG_SIZE)
    expect(bytesAt(0, 2 * PART)).toEqual(filled(2 * PART, OLD))
    expect(next()).toBe(free)
    homes.over()
  },
)
