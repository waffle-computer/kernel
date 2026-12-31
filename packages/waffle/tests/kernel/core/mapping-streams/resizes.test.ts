import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EINTR, EIO } from "../../../../core/control/errno.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { PART } from "../mapping-resize/host.ts"
import { Take } from "./homes.ts"
import { BOTH, filled } from "./mapped-file.ts"
import {
  allInUse,
  LONG,
  type Mappings,
  NEW,
  OLD,
  one,
  PATH,
  SIZE,
  steps,
  toWrite,
  two,
} from "./mapped-parts.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

inRust("a file grows over two parts, and what was behind its end is gone", () => {
  const ways = [
    ({ program, fd }: Mappings, size: number) => program.resize(fd, size),
    ({ program }: Mappings, size: number) => program.truncate(PATH, size),
  ]
  for (const resizeTo of ways) {
    const file = two()
    const size = 2 * PART - 5
    expect(resizeTo(file, size)).toBe(0)
    expect(file.size()).toBe(size)
    expect(file.bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
    expect(file.bytesAt(SIZE, size)).toEqual(filled(size - SIZE, 0))
    expect(steps(file.homes)).toBeGreaterThan(2)
    expect(file.homes.log.filter((name) => name === "truncate").length).toBeLessThan(2)
    file.homes.over()
  }
})

inRust("a file grows inside its only part, and what was behind its end is gone", () => {
  const ways = [
    ({ program, fd }: Mappings, size: number) => program.resize(fd, size),
    ({ program }: Mappings, size: number) => program.truncate(PATH, size),
    ({ program, fd }: Mappings, size: number) => program.allocate(fd, 2 * SIZE, size - 2 * SIZE),
  ]
  for (const grow of ways)
    for (const size of [3 * SIZE, PART - 5])
      for (const isInUse of [false, true]) {
        const file = one()
        const { homes, parts, bytesAt } = file
        const waited = isInUse ? allInUse(file) : []
        expect(grow(file, size)).toBe(0)
        expect(waited).toEqual(isInUse ? parts.map(({ part }) => part) : [])
        expect(file.size()).toBe(size)
        expect(bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
        expect(bytesAt(SIZE, size)).toEqual(filled(size - SIZE, 0))
        expect(steps(homes)).toBeGreaterThan(2)
        expect(homes.log.filter((name) => name === "truncate").length).toBeLessThan(2)
        homes.over()
      }
})

inRust("a write with a gap inside the only part gets it ready, and writes once", () => {
  for (const count of [4, LONG])
    for (const isInUse of [false, true]) {
      const file = one()
      const { homes, program, fd, parts, bytesAt } = file
      const at = 3 * SIZE
      const waited = isInUse ? allInUse(file) : []
      toWrite(homes, count)
      expect(program.writeAt(fd, at)).toBe(0)
      expect(program.moved).toBe(count)
      expect(waited).toEqual(isInUse ? parts.map(({ part }) => part) : [])
      expect(file.size()).toBe(at + count)
      expect(bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
      expect(bytesAt(SIZE, at)).toEqual(filled(at - SIZE, 0))
      expect(bytesAt(at, at + count)).toEqual(filled(count, NEW))
      expect(steps(homes)).toBeGreaterThan(2)
      homes.over()
    }
})

inRust("a write that waits for its part gets a gap ready that is new since then", () => {
  for (const count of [4, LONG]) {
    const file = one(10 * SIZE)
    const { homes, program, fd, bytesAt, resizeBeside } = file
    const at = 5 * SIZE
    const waited = allInUse(file)
    const { onWait } = homes
    homes.onWait = (part) => {
      onWait(part)
      resizeBeside(SIZE)
    }
    toWrite(homes, count)
    expect(program.writeAt(fd, at)).toBe(0)
    expect(program.moved).toBe(count)
    expect(waited.length).toBe(1)
    expect(file.size()).toBe(at + count)
    expect(bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
    expect(bytesAt(SIZE, at)).toEqual(filled(at - SIZE, 0))
    expect(bytesAt(at, at + count)).toEqual(filled(count, NEW))
    expect(steps(homes)).toBeGreaterThan(2)
    homes.over()
  }
})

inRust("a file is cut over two parts by its size, its path and an open", () => {
  const ways = [
    ({ program, fd }: Mappings) => program.resize(fd, 0),
    ({ program }: Mappings) => program.truncate(PATH, 0),
    ({ program }: Mappings) => program.open(PATH, BOTH, 0, Open.TRUNC),
  ]
  for (const cut of ways) {
    const file = two(PART + SIZE)
    expect(cut(file)).toBe(0)
    expect(file.size()).toBe(0)
    expect(file.bytesAt(0, PART + SIZE)).toEqual(filled(PART + SIZE, 0))
    file.homes.over()
  }
})

inRust("a write with a gap over two parts gets it ready, and writes once", () => {
  for (const count of [4, 200, LONG]) {
    const { homes, program, fd, bytesAt, size } = two()
    const at = PART + 50
    toWrite(homes, count)
    expect(program.writeAt(fd, at)).toBe(0)
    expect(program.moved).toBe(count)
    expect(size()).toBe(at + count)
    expect(bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
    expect(bytesAt(SIZE, at)).toEqual(filled(at - SIZE, 0))
    expect(bytesAt(at, at + count)).toEqual(filled(count, NEW))
    homes.over()
  }
})

inRust("a long write at the position goes on behind its gap", () => {
  const { homes, program, fd, bytesAt } = two()
  const at = PART + 50
  expect(program.seekTo(fd, at)).toBe(0)
  toWrite(homes, LONG)
  expect(program.write(fd)).toBe(0)
  expect(program.moved).toBe(LONG)
  toWrite(homes, 1)
  expect(program.write(fd)).toBe(0)
  expect(bytesAt(at, at + LONG + 1)).toEqual(filled(LONG + 1, NEW))
  homes.over()
})

inRust("an allocation behind the end gets its gap ready, also when it has to wait", () => {
  const file = two()
  const { homes, program, fd, bytesAt, parts, size } = file
  const [at, end] = [PART + 50, PART + 150]
  const waited = allInUse(file)
  expect(program.allocate(fd, at, end - at)).toBe(0)
  expect(waited.length).toBe(parts.length)
  expect(size()).toBe(end)
  expect(bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
  expect(bytesAt(SIZE, end)).toEqual(filled(end - SIZE, 0))
  homes.over()
})

inRust("the steps wait for a part with nothing in their hands, and lose nothing", () => {
  for (const count of [4, LONG]) {
    const file = two()
    const { homes, program, fd, bytesAt, parts, size } = file
    const at = PART + 50
    const waited = allInUse(file)
    toWrite(homes, count)
    expect(program.writeAt(fd, at)).toBe(0)
    expect(waited).toEqual(parts.map(({ part }) => part))
    expect(size()).toBe(at + count)
    expect(bytesAt(SIZE, at)).toEqual(filled(at - SIZE, 0))
    expect(bytesAt(at, at + count)).toEqual(filled(count, NEW))
    homes.over()
  }
})

inRust("who may not sleep begins anew after a wait that was over at once", () => {
  const ways = [
    ({ program, fd }: Mappings) => program.resize(fd, PART + 54),
    ({ program }: Mappings) => program.truncate(PATH, PART + 54),
    ({ program, fd }: Mappings) => program.writeAt(fd, PART + 50),
    ({ program, fd }: Mappings) => program.allocate(fd, PART + 50, 4),
  ]
  for (const [index, call] of ways.entries()) {
    const file = two()
    const { homes, parts, bytesAt } = file
    const waited = allInUse(file)
    homes.maySleep = false
    toWrite(homes, 4)
    expect(call(file)).toBe(0)
    expect(waited).toEqual(parts.map(({ part }) => part))
    expect(file.size()).toBe(PART + 54)
    expect(bytesAt(0, SIZE)).toEqual(filled(SIZE, OLD))
    expect(bytesAt(SIZE, PART + 50)).toEqual(filled(PART + 50 - SIZE, 0))
    expect(bytesAt(PART + 50, PART + 54)).toEqual(filled(4, index === 2 ? NEW : 0))
    homes.over()
  }
})

inRust("a call that ends in the middle of its steps leaves the length as it was", () => {
  const ways = [
    ({ program, fd }: Mappings) => program.resize(fd, 2 * PART),
    ({ program }: Mappings) => program.truncate(PATH, 2 * PART),
    ({ program, fd }: Mappings) => program.writeAt(fd, PART + 50),
    ({ program, fd }: Mappings) => program.allocate(fd, PART + 50, 100),
  ]
  const left = ({ h }: Mappings): number => h.world.store[Head.PAGES_LEFT]!
  for (const [index, call] of ways.entries()) {
    const count = index === 2 ? LONG : 4
    const undisturbed = two()
    toWrite(undisturbed.homes, count)
    expect(call(undisturbed)).toBe(0)
    const leftAtOnce = left(undisturbed)
    for (const maySleep of [true, false]) {
      const file = two()
      const { homes, parts } = file
      toWrite(homes, count)
      homes.maySleep = maySleep
      const refusal = maySleep ? EIO : Take.IN_USE
      homes.refuses = (part) => (part === parts[1]!.part ? refusal : Take.HELD)
      homes.onWait = () => EINTR
      expect(call(file)).toBe(maySleep ? EIO : EINTR)
      expect(file.size()).toBe(SIZE)
      // The last batch of pages has gone back.
      expect(left(file)).toBeGreaterThan(leftAtOnce)
      homes.over()
      // And it can be made again.
      homes.refuses = () => Take.HELD
      expect(call(file)).toBe(0)
      expect(left(file)).toBe(leftAtOnce)
      homes.over()
    }
  }
})
