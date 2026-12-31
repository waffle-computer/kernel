/** Programs behind lanes whose files somebody has mapped. The room, the module and the kernel are the real ones. The test has the
 * buffers, and says who uses a part. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Open, RIGHT_READ, RIGHT_WRITE, Signal } from "../../../../kernel/abi/wire.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { EIO } from "../../../../core/control/errno.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { chooseForFile } from "../../scene.ts"
import { AT_CWD, WORKER } from "../../world.ts"
import { BUFFER, FS, Lanes, OUT, PATH as PATH_AT, WASI } from "../behind-lanes.ts"
import { Core } from "../builds.ts"
import { PATH } from "../mapping-pages/file.ts"
import { childOf } from "../relatives.ts"
import { HOME, PART, Program, REST } from "./shared.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const NEW = 0x21
const BOTH = RIGHT_READ | RIGHT_WRITE

/** The program that has mapped the file, and another one of the same Worker. */
function scene() {
  const h = new Hand(false)
  // Nobody forks once the file is mapped.
  const child = childOf(h, h.task, WORKER)
  const shared = new Program(Program.full(h))
  const { file, imports } = shared
  const lanes = new Lanes(false, h, imports)
  const [program, other] = [lanes.program(), lanes.program(child)]
  /** Ends when the call has come to its wait, and answers whether it is over. */
  const waits = async (answer: number | Promise<number>): Promise<boolean> => {
    let isOver = false
    const over = (): void => void (isOver = true)
    void Promise.resolve(answer).then(over, over)
    await lanes.settle()
    return !isOver
  }
  const { fd } = file
  return {
    shared,
    file,
    lanes,
    program,
    other,
    waits,
    readAt: (from: number, bytes: number) =>
      program.call(WASI, "fd_pread", fd, ...program.list([BUFFER, bytes]), BigInt(from), OUT),
    writeAt(from: number, bytes: number) {
      program.bytes.fill(NEW, BUFFER, BUFFER + bytes)
      return program.call(
        WASI,
        "fd_pwrite",
        fd,
        ...program.list([BUFFER, bytes]),
        BigInt(from),
        OUT,
      )
    },
    take: () => file.busy(Busy.Take, file.page),
    free: () => file.busy(Busy.Release, file.page),
  }
}

inRust("a program behind a lane reads what others have stored in the mapped part", async () => {
  const { lanes, program, readAt, file } = scene()
  expect(await lanes.through(readAt(PART - 3, 3 + REST.length))).toBe(0)
  expect(program.out).toBe(3 + REST.length)
  const read = program.bytes.slice(BUFFER, BUFFER + program.out)
  expect(Array.from(read.subarray(0, 3))).toEqual([HOME, HOME, HOME])
  expect(new TextDecoder().decode(read.subarray(3))).toBe(REST)
  file.free()
})

inRust("its writes reach the part, and are published there", async () => {
  const { lanes, program, writeAt, shared, file } = scene()
  expect(await lanes.through(writeAt(PART - 2, 4))).toBe(0)
  expect(program.out).toBe(4)
  expect(Array.from(file.home.subarray(PART - 3))).toEqual([HOME, NEW, NEW])
  expect(shared.raised).toBe(1)
  file.free()
})

inRust("a part in use lets the other programs of the Worker go on", async () => {
  const { lanes, program, other, readAt, take, free, waits, file } = scene()
  take()
  const read = readAt(0, 5)
  expect(await waits(read)).toBe(true)
  // The same addresses, with something else in them.
  expect(await lanes.through(other.open(PATH, RIGHT_READ))).toBe(0)
  const own = other.out
  const pieces = other.list([BUFFER, 7])
  expect(await lanes.through(other.call(WASI, "fd_pread", own, ...pieces, BigInt(PART), OUT))).toBe(
    0,
  )
  expect(new TextDecoder().decode(other.bytes.slice(BUFFER, BUFFER + 7))).toBe(REST.slice(0, 7))
  free()
  expect(await lanes.through(read)).toBe(0)
  expect(program.out).toBe(5)
  expect(Array.from(program.bytes.subarray(BUFFER, BUFFER + 6))).toEqual([
    HOME,
    HOME,
    HOME,
    HOME,
    HOME,
    0,
  ])
  file.free()
})

inRust("a handler runs behind the write that waits for a part, and not inside of it", async () => {
  const { lanes, program, other, writeAt, take, free, waits, file } = scene()
  let isUsed = true
  const ran: boolean[] = []
  program.handle(Signal.INT, () => void ran.push(isUsed))
  take()
  const write = writeAt(10, 4)
  expect(await waits(write)).toBe(true)
  await lanes.through(other.kill(program.pid, Signal.INT))
  expect(await waits(write)).toBe(true)
  expect(ran).toEqual([])
  isUsed = false
  free()
  expect(await lanes.through(write)).toBe(0)
  expect(ran).toEqual([false])
  expect(Array.from(file.home.subarray(9, 15))).toEqual([HOME, NEW, NEW, NEW, NEW, HOME])
  file.free()
})

inRust("a program that is killed while it waits leaves the part alone", async () => {
  const { lanes, program, other, writeAt, take, free, waits, file } = scene()
  take()
  const write = writeAt(10, 4)
  expect(await waits(write)).toBe(true)
  await lanes.through(other.kill(program.pid, Signal.KILL))
  await expect(lanes.through(write)).rejects.toBe(LEAVE)
  free()
  expect(file.home[10]).toBe(HOME)
})

inRust("a buffer that never comes is an error of the call", async () => {
  const { lanes, shared, readAt, waits, file } = scene()
  shared.isHere = false
  const read = readAt(0, 5)
  expect(await waits(read)).toBe(true)
  shared.arrival.resolve(EIO)
  expect(await lanes.through(read)).toBe(EIO)
  shared.isHere = true
  file.free()
})

inRust("a file is emptied and cut behind a lane while its part is in use", async () => {
  const { lanes, program, take, free, waits, file } = scene()
  take()
  const cut = program.call(FS, "path_truncate", AT_CWD, ...program.text(PATH_AT, PATH), 20n)
  expect(await waits(cut)).toBe(true)
  free()
  expect(await lanes.through(cut)).toBe(0)
  expect(Array.from(file.home.subarray(19, 21))).toEqual([HOME, 0])
  take()
  const opened = program.open(PATH, BOTH, Open.TRUNC)
  expect(await waits(opened)).toBe(true)
  free()
  expect(await lanes.through(opened)).toBe(0)
  expect(file.home[0]).toBe(0)
  file.free()
})
