/** A call of up to 8 KiB that begins in front of a mapped part takes two steps, and another thread comes between them. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { EFAULT, EIO } from "../../../../core/control/errno.ts"
import { Whence } from "../../../../kernel/abi/wire.ts"
import type { RustCore } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { ColdFile } from "../cold-file.ts"
import { CREATE } from "../disk-volume.ts"
import { onWaits } from "../findings.ts"
import { PATH } from "../mapping-pages/file.ts"
import { BUFFER, type Program } from "../program.ts"
import { resize } from "../programs.ts"
import { secondThread } from "../relatives.ts"
import type { HomeOfFile } from "./homes.ts"
import { firstOther, HOME, mapped, NEW, OTHER_PATH, PART, toRead, toWrite } from "./mapped-file.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** So many bytes in front of the part. */
const AHEAD = 100
const START = PART - AHEAD
/** What is in the other file, and in front of the part. */
const [OTHER, FIRST] = [7, 11] as const
/** The last one is as long as the stage. */
const COUNTS = [200, 6000, 8192] as const
const STORE_PAGE = 4096

/** What another thread does with the descriptor. */
const Change = { DUP: "dup2", CLOSE: "close" } as const
type Change = (typeof Change)[keyof typeof Change]

function scene() {
  const homes = mapped(2 * PART, PART)
  const { program, file } = homes
  const { h, fd } = file
  const { by } = h.world
  const other = h.open(OTHER_PATH, CREATE)
  expect(resize(h, other, 2 * PART)).toBe(0)
  const put = (to: number, byte: number, count: number, at: number): void => {
    toWrite(homes, count, byte)
    expect(program.writeAt(to, at)).toBe(0)
    expect(program.moved).toBe(count)
  }
  put(other, OTHER, 2 * STORE_PAGE, 0)
  put(fd, FIRST, AHEAD, START)
  const second = secondThread(h)
  /** After the first of these calls of the kernel, `fd` is something else. */
  const changeAfter = (call: string, change: Change, to = fd): void => {
    homes.after = (name) => {
      if (name !== call) return
      homes.after = () => {}
      const answer =
        change === Change.DUP ? by.dup(second, other, to, true, false) : by.close(second, to)
      expect(answer).toBe(change === Change.DUP ? to : 0)
    }
  }
  /** What is in the first bytes of the other file. */
  const others = (count: number): Uint8Array => {
    toRead(homes, count)
    expect(program.readAt(other, 0)).toBe(0)
    return homes.bytes(count)
  }
  return { homes, program, h, fd, put, changeAfter, others }
}
interface Way {
  readonly kernel: string
  readonly make: (program: Program, fd: number) => number | undefined
}
function atPosition(name: "read" | "write"): Way["make"] {
  return (program, fd) => {
    expect(program.seekTo(fd, START)).toBe(0)
    return program[name](fd)
  }
}
const READS: Readonly<Record<string, Way>> = {
  pread: { kernel: "read_at", make: (program, fd) => program.readAt(fd, START) },
  read: { kernel: "read", make: atPosition("read") },
}
const WRITES: Readonly<Record<string, Way>> = {
  pwrite: { kernel: "write", make: (program, fd) => program.writeAt(fd, START) },
  write: { kernel: "write", make: atPosition("write") },
}
const both = Object.values(Change)

for (const [name, { kernel, make }] of Object.entries(READS))
  inRust(`a short ${name} brings all its bytes from one file`, () => {
    for (const change of both)
      for (const count of COUNTS) {
        const { homes, program, fd, changeAfter } = scene()
        toRead(homes, count)
        changeAfter(kernel, change)
        expect(make(program, fd)).toBe(0)
        expect(program.moved).toBe(count)
        expect(firstOther(homes.bytes(AHEAD), FIRST)).toBe(-1)
        expect(firstOther(homes.bytes(count).slice(AHEAD), HOME)).toBe(-1)
        homes.over()
      }
  })

for (const [name, { kernel, make }] of Object.entries(WRITES))
  inRust(`a short ${name} puts all its bytes into one file`, () => {
    for (const change of both)
      for (const count of COUNTS) {
        const { homes, program, h, fd, changeAfter, others } = scene()
        const own = h.open(PATH, { write: true })
        toWrite(homes, count)
        changeAfter(kernel, change)
        expect(make(program, fd)).toBe(0)
        expect(program.moved).toBe(count)
        expect(firstOther(homes.file.home.slice(0, count - AHEAD), NEW)).toBe(-1)
        expect(homes.file.home[count - AHEAD]).toBe(HOME)
        toRead(homes, AHEAD)
        expect(program.readAt(own, START)).toBe(0)
        expect(firstOther(homes.bytes(AHEAD), NEW)).toBe(-1)
        expect(firstOther(others(2 * STORE_PAGE), OTHER)).toBe(-1)
        homes.over()
      }
  })

for (const [name, { kernel, make }] of Object.entries(READS).concat(Object.entries(WRITES)))
  inRust(`a short ${name} answers what it has moved when its second step fails`, () => {
    const reads = Object.hasOwn(READS, name)
    for (const change of both)
      for (const count of COUNTS) {
        const { homes, program, h, fd, changeAfter, others } = scene()
        const { by } = h.world
        // It shares the position, whatever `fd` is by then.
        const same = by.dup(h.task, fd, 0, false, false)
        const isAtPosition = name === "read" || name === "write"
        if (reads) toRead(homes, count)
        else toWrite(homes, count)
        homes.refuses = () => EIO
        changeAfter(kernel, change)
        expect(make(program, fd)).toBe(0)
        expect(program.moved).toBe(AHEAD)
        expect(by.seek(h.task, same, 0, Whence.CUR)).toBe(isAtPosition ? PART : 0)
        if (!reads) {
          toRead(homes, AHEAD)
          expect(program.readAt(same, START)).toBe(0)
        }
        expect(firstOther(homes.bytes(AHEAD), reads ? FIRST : NEW)).toBe(-1)
        expect(firstOther(homes.file.home, HOME)).toBe(-1)
        expect(firstOther(others(2 * STORE_PAGE), OTHER)).toBe(-1)
        homes.over()
      }
  })

/** Only one more page can be written. */
function leaveOnePage({ program, file: { h } }: HomeOfFile): void {
  const filler = h.open("/open/filler", CREATE)
  program.list([BUFFER, STORE_PAGE])
  let size = 0
  while (program.write(filler) === 0 && program.moved === STORE_PAGE) size += STORE_PAGE
  expect(program.resize(filler, size - STORE_PAGE)).toBe(0)
}

inRust("a write that a full store has cut in two goes into one file", () => {
  for (const change of both) {
    const { homes, program, h, put, changeAfter, others } = scene()
    const path = "/open/short"
    const short = h.open(path, CREATE)
    const own = h.open(path)
    put(short, FIRST, STORE_PAGE, 0)
    leaveOnePage(homes)
    // Over two pages a write takes two new ones, and each half alone takes one at most.
    toWrite(homes, 2 * AHEAD)
    homes.told()
    changeAfter("write", change, short)
    expect(program.writeAt(short, STORE_PAGE - AHEAD)).toBe(0)
    expect(program.moved).toBe(2 * AHEAD)
    expect(homes.told().match(/write/g)).toHaveLength(2)
    toRead(homes, 2 * AHEAD)
    expect(program.readAt(own, STORE_PAGE - AHEAD)).toBe(0)
    expect(program.moved).toBe(2 * AHEAD)
    expect(firstOther(homes.bytes(2 * AHEAD), NEW)).toBe(-1)
    expect(firstOther(others(2 * STORE_PAGE), OTHER)).toBe(-1)
    homes.over()
  }
})

inRust("a read lets go of its file when its list has become too short", () => {
  const [ONE, REST] = [AHEAD - 1, AHEAD + 1]
  for (const left of [0, ONE]) {
    const { homes, program, fd } = scene()
    program.fill(0xcc, 2 * AHEAD)
    program.list([BUFFER, ONE], [BUFFER + ONE, REST])
    homes.after = (name) => {
      if (name !== "read_at") return
      homes.after = () => {}
      program.list([BUFFER, left], [BUFFER + ONE, 0])
    }
    expect(program.readAt(fd, START)).toBe(left === 0 ? EFAULT : 0)
    expect(program.moved).toBe(left === 0 ? undefined : left)
    homes.over()
  }
})

inRust(
  "a read goes on in its file after a handler, also when its pages displace each other",
  () => {
    const { homes, program, h, fd, put, changeAfter } = scene()
    put(fd, FIRST, 2 * STORE_PAGE, 0)
    const [first, last] = [new ColdFile(h, PATH, 0), new ColdFile(h, PATH, 1)]
    const core = h.world.kernel.core as RustCore
    const { let_go } = core.kernel as unknown as Record<"let_go", (caller: number) => number>
    const waits = onWaits(
      program,
      () => first.answer(),
      () => {
        first.leave()
        last.answer()
      },
      () => {
        last.leave()
        first.answer()
        // As before a handler. From then on the descriptor counts again.
        let_go(core.caller(h.task.slot))
        changeAfter("read_at", Change.DUP)
      },
      () => last.answer(),
    )
    toRead(homes, 2 * AHEAD)
    expect(program.readAt(fd, STORE_PAGE - AHEAD)).toBe(0)
    expect(waits()).toBe(4)
    expect(program.moved).toBe(2 * AHEAD)
    expect(firstOther(homes.bytes(2 * AHEAD), FIRST)).toBe(-1)
    homes.over()
  },
)
