/** Visits to a file that a program has opened while its bytes were still in the system image. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Open, Whence } from "../../../../kernel/abi/wire.ts"
import { Making } from "../../../../kernel/core/making.ts"
import { Busy, MappingCalls, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { RustCore } from "../../core.ts"
import { Errno, F, FileKind } from "../../../../kernel/tables/layout.ts"
import { chooseForFile } from "../../scene.ts"
import { FURNITURE, TOOL } from "../../world.ts"
import { Core } from "../builds.ts"
import { close } from "../programs.ts"
import { File } from "./file.ts"

const inRust = test.skipIf((await chooseForFile(afterAll)) === Core.TYPESCRIPT)
const PATH = "/bin/tool"
const PAGE = 4096
/** Behind the three numbers that a visit leaves on the stage. */
const BYTES = 3 * BigUint64Array.BYTES_PER_ELEMENT
const PLACE = 100

function visitor() {
  const h = new Hand(false)
  const { world, task } = h
  const { core } = world.kernel
  if (!(core instanceof RustCore)) throw new Error("visits are only in Rust")
  const calls = new MappingCalls(core)
  const caller = core.caller(task.slot)
  const { stage } = core
  const slots = new BigUint64Array(stage.buffer, stage.byteOffset, 3)
  const file = h.open(PATH)
  expect(world.by.seek(task, file, PLACE, Whence.SET)).toBe(PLACE)
  return {
    h,
    file,
    visit: (offset: number, length: number, fd = file, write = false): number =>
      calls.call("mapping_visit", caller, fd, BigInt(offset), length, write),
    /** Of the last visit. */
    found: () => ({ count: Number(slots[0]), at: Number(slots[1]), size: Number(slots[2]) }),
    lent: (count: number): Uint8Array => stage.slice(BYTES, BYTES + count),
    kind: () => world.kernel.fileWord(world.kernel.file(task.slot, file), F.Kind),
    position: () => world.by.seek(task, file, 0, Whence.CUR),
    /** Whoever opens it to write needs its bytes in the store. */
    store(): number {
      const fd = h.open(PATH, { write: true })
      expect(fd).toBeGreaterThanOrEqual(0)
      return fd
    },
  }
}

inRust("a file from the image is visited as soon as its bytes are in the store", () => {
  const { visit, found, lent, kind, position, store } = visitor()
  expect(kind()).toBe(FileKind.Image)
  expect([visit(0, 0), visit(0, 10)]).toEqual([-Errno.INVAL, -Errno.INVAL])
  store()
  expect(visit(0, 0)).toBe(0)
  expect(found()).toEqual({ count: 0, at: 0, size: TOOL.length })
  expect(visit(PAGE - 2, 10)).toBe(0)
  expect(found()).toEqual({ count: 2, at: 0, size: TOOL.length })
  expect(lent(2)).toEqual(TOOL.slice(PAGE - 2, PAGE))
  expect(visit(TOOL.length, 10)).toBe(0)
  expect(found().count).toBe(0)
  // A visit changes neither what is open nor where it is.
  expect(kind()).toBe(FileKind.Image)
  expect(position()).toBe(PLACE)
})

inRust("a file that gets other contents from the image is refused until they are here", () => {
  const { h, visit, found, store } = visitor()
  const ordinary = store()
  expect(visit(0, 10)).toBe(0)
  h.world.make(FURNITURE.filter((entry) => entry.kind === Making.LATER))
  expect([visit(0, 0), visit(0, 10)]).toEqual([-Errno.INVAL, -Errno.INVAL])
  // An ordinary open file still tells its size, and has no bytes to give.
  expect(visit(0, 0, ordinary)).toBe(0)
  expect(found().size).toBe(TOOL.length)
  expect(visit(0, 10, ordinary)).toBe(-Errno.IO)
  store()
  expect(visit(0, 10)).toBe(0)
  expect(found().count).toBe(10)
})

inRust("a mapped part of it is lent only to who has the part", () => {
  const { h, visit, found, kind, store } = visitor()
  const mapped = new File(h, store())
  mapped.run(Pages.Load)
  expect(kind()).toBe(FileKind.Image)
  expect(visit(PLACE, 10)).toBe(mapped.part)
  expect(found()).toEqual({ count: 0, at: 0, size: TOOL.length })
  mapped.busy(Busy.Take)
  expect(visit(PLACE, 10)).toBe(mapped.part)
  expect(found()).toEqual({ count: 10, at: PLACE, size: TOOL.length })
  expect(mapped.home.slice(PLACE, PLACE + 10)).toEqual(TOOL.slice(PLACE, PLACE + 10))
  mapped.busy(Busy.Release)
  mapped.retire()
})

inRust("rights, places and other kinds of files are refused as before", () => {
  const { h, file, visit, store } = visitor()
  store()
  expect(visit(0, 10, file, true)).toBe(-Errno.BADF)
  expect(visit(-1, 10)).toBe(-Errno.INVAL)
  for (const [path, flags] of [
    ["/dev/null", 0],
    ["/bin", Open.DIRECTORY],
  ] as const)
    expect(visit(0, 10, h.open(path, { flags })), path).toBe(-Errno.INVAL)
  expect(close(h, file)).toBe(0)
  expect(visit(0, 10)).toBe(-Errno.BADF)
})
