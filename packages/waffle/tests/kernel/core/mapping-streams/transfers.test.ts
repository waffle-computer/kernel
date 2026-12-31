import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { EBADF, EINTR, EIO } from "../../../../core/control/errno.ts"
import { FdFlag, Open } from "../../../../kernel/abi/wire.ts"
import { COLD_MAP, InodeField } from "../../../../kernel/core-ts/files/src/shared/layout.ts"
import { MemoryPart } from "../../../../kernel/core/regions.ts"
import { Answer, Step } from "../../../../kernel/core/shared-numbers.ts"
import { Busy, Pages, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { FileTransfer } from "../../../../kernel/shared-memory/transfer.ts"
import { Head } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { Core } from "../builds.ts"
import { CREATE } from "../disk-volume.ts"
import { answerAll, fileRow } from "../findings.ts"
import { partAt } from "../mapping-fixture.ts"
import { File, heldOff, PATH } from "../mapping-pages/file.ts"
import { resize } from "../programs.ts"
import { secondThread } from "../relatives.ts"
import { heldPart, HomeOfFile, Take } from "./homes.ts"
import {
  BOTH,
  filled,
  HOME,
  mapped,
  NEW,
  OTHER_PATH,
  PART,
  sizeOf,
  toRead,
  toWrite,
} from "./mapped-file.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** Over the stage, and still in the part. */
const LONG = 20_000

const marksOf = ({ file }: HomeOfFile): string => file.marks.join()

inRust("a read takes the part once, also at a boundary and at the end of the file", () => {
  const homes = mapped(PART + 3)
  const { program, file } = homes
  toWrite(homes, 3)
  expect(program.writeAt(file.fd, PART)).toBe(0)
  expect(homes.told()).toBe("write")
  toRead(homes, 8)
  expect(program.readAt(file.fd, PART - 2)).toBe(0)
  expect(program.moved).toBe(5)
  expect(homes.bytes(6)).toEqual(Uint8Array.of(HOME, HOME, NEW, NEW, NEW, 0xcc))
  const first = "read_at need read_at need take read_at finish"
  expect(homes.told()).toBe(`${first} read_at let_go`)
  expect(homes.answers).toEqual([Answer.DONE])
  expect(marksOf(homes)).toBe("0,0,0,0")
  homes.over()
})

inRust("a read at the position moves it by all that it brings", () => {
  const homes = mapped(PART + 3)
  const { program, file } = homes
  expect(program.seekTo(file.fd, PART - 2)).toBe(0)
  toRead(homes, 8)
  expect(program.read(file.fd)).toBe(0)
  expect(program.moved).toBe(5)
  expect(homes.bytes(6)).toEqual(Uint8Array.of(HOME, HOME, 0, 0, 0, 0xcc))
  toRead(homes, 8)
  expect(program.read(file.fd)).toBe(0)
  expect(program.moved).toBe(0)
  expect(homes.answers).toEqual([Answer.DONE])
  homes.over()
})

inRust("a write waits for the part, puts its bytes on the stage again and commits once", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  const waits = homes.inUse()
  toWrite(homes, 4)
  expect(program.writeAt(file.fd, 10)).toBe(0)
  expect(program.moved).toBe(4)
  expect(waits()).toBe(1)
  expect(homes.told()).toBe("write need write need in use wait write need take write finish let_go")
  expect(file.home.slice(9, 15)).toEqual(Uint8Array.of(HOME, NEW, NEW, NEW, NEW, HOME))
  expect(marksOf(homes)).toBe("1,0,0,0")
  homes.over()
})

inRust("a call that finds the lock taken gives the part back and commits only later", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  const { mutex } = file.h.other.kernel
  homes.onTake = () => {
    expect(mutex.tryTake()).toBe(true)
    homes.otherHolder = file.h.world.lockHolder
    homes.onTake = () => {}
    homes.onFinish = () => {
      mutex.drop()
      homes.otherHolder = 0
      homes.onFinish = () => {}
    }
  }
  toWrite(homes, 4)
  expect(program.writeAt(file.fd, 10)).toBe(0)
  expect(homes.answers).toEqual([Answer.BUSY, Answer.DONE])
  expect(marksOf(homes)).toBe("1,0,0,0")
  expect(file.home.slice(10, 14)).toEqual(filled(4, NEW))
  homes.over()
})

inRust("a part that is still not enough when it is held makes the call wait, and not spin", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  const state = partAt(file.part) + MemoryPart.State
  const { words } = file.h.world
  let waits = 0
  homes.onTake = () => {
    homes.onTake = () => {}
    words[state] = PartState.Ready
  }
  homes.onWait = () => {
    waits++
    words[state] = PartState.Full
  }
  toRead(homes, 4)
  expect(program.readAt(file.fd, 0)).toBe(0)
  expect(waits).toBe(1)
  // It doesn't even try to take the part again before the wait.
  expect(homes.told()).toStartWith("read_at need read_at need take read_at finish need wait")
  expect(homes.answers).toEqual([Answer.NEEDS, Answer.DONE])
  expect(homes.bytes(4)).toEqual(filled(4, HOME))
  homes.over()
})

inRust("the disk brings what a held call misses, after the part went back", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  // Behind the pages that the row of the file names, so the write needs a map of the others.
  const at = 10 * 4096
  toWrite(homes, 4)
  const { files } = file.h.world
  const row = files.at.inode + fileRow(file.h, PATH) * InodeField.WORDS + InodeField.INDIRECT
  const kept = files.w[row]!
  files.w[row] = COLD_MAP
  let parks = 0
  program.onPark = () => {
    parks++
    file.free()
    files.w[row] = kept
    answerAll(file.h)
  }
  expect(program.writeAt(file.fd, at)).toBe(0)
  expect(parks).toBe(1)
  expect(homes.answers.length).toBe(2)
  expect(homes.answers[0]).toBeLessThan(0)
  expect(homes.answers[1]).toBe(Answer.DONE)
  expect(sizeOf(homes)).toBe(PART)
  expect(file.home.slice(at - 1, at + 5)).toEqual(Uint8Array.of(HOME, NEW, NEW, NEW, NEW, HOME))
  homes.over()
})

inRust("a write that has to be saved waits for the disk once, after the part went back", () => {
  for (const [count, isLong] of [
    [4, false],
    [LONG, true],
  ] as const)
    for (const errno of [0, EIO]) {
      const homes = mapped(PART, 0, new Hand(true))
      const { program, file } = homes
      const { w } = file.h.world.files
      expect(program.open(PATH, BOTH, FdFlag.SYNC)).toBe(0)
      const fd = program.opened!
      toWrite(homes, count)
      let parks = 0
      program.onPark = () => {
        parks++
        expect(homes.log).toContain("finish")
        homes.over()
        const wanted = Atomics.load(w, Head.SYNC_WANT)
        expect(wanted).not.toBe(Atomics.load(w, Head.SYNC_DONE))
        Atomics.store(w, Head.SYNC_ERRNO, errno)
        Atomics.store(w, Head.SYNC_DONE, wanted)
      }
      homes.told()
      expect(program.writeAt(fd, 8)).toBe(errno)
      expect(parks).toBe(1)
      expect(homes.log.includes("write_pages")).toBe(isLong)
      if (errno === 0) expect(program.moved).toBe(count)
      expect(file.home.slice(8, 8 + count)).toEqual(filled(count, NEW))
      expect([file.home[7], file.home[8 + count]]).toEqual([HOME, HOME])
      homes.over()
    }
})

inRust(
  "a call goes on in its file when another thread closes the descriptor while it waits",
  () => {
    const homes = mapped(PART)
    const { program, file } = homes
    const { h, fd } = file
    const other = h.open(OTHER_PATH, CREATE)
    const second = secondThread(h)
    const waits = homes.inUse(() => {
      expect(h.world.by.dup(second, other, fd, true, false)).toBe(fd)
    })
    toWrite(homes, 4)
    expect(program.writeAt(fd, 10)).toBe(0)
    expect(waits()).toBe(1)
    expect(file.home.slice(10, 14)).toEqual(filled(4, NEW))
    expect(h.look(OTHER_PATH).size).toBe(0)
    toWrite(homes, 2)
    expect(program.writeAt(fd, 0)).toBe(0)
    expect(h.look(OTHER_PATH).size).toBe(2)
    homes.over()
  },
)

inRust("a call goes on in its file when the descriptor changes just before the second try", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  const { h, fd } = file
  const other = h.open(OTHER_PATH, CREATE)
  const second = secondThread(h)
  const own = h.open(PATH, { flags: 0, write: true })
  const change = (to: number) => () => {
    expect(h.world.by.dup(second, to, fd, true, false)).toBe(fd)
  }
  homes.onTake = change(other)
  toWrite(homes, 4)
  expect(program.writeAt(fd, 10)).toBe(0)
  expect(file.home.slice(10, 14)).toEqual(filled(4, NEW))
  expect(h.look(OTHER_PATH).size).toBe(0)
  change(own)()
  homes.onTake = change(other)
  toRead(homes, 4)
  expect(program.readAt(fd, 11)).toBe(0)
  expect(homes.bytes(4)).toEqual(Uint8Array.of(NEW, NEW, NEW, HOME))
  change(own)()
  homes.onTake = change(other)
  expect(program.resize(fd, 20)).toBe(0)
  expect(sizeOf(homes)).toBe(20)
  expect(h.look(OTHER_PATH).size).toBe(0)
  homes.over()
})

inRust("an append goes to the end that the file has after the wait", () => {
  const homes = mapped(100)
  const { program, file } = homes
  const { page } = file
  expect(program.open(PATH, BOTH, FdFlag.APPEND)).toBe(0)
  const fd = program.opened!
  const waits = homes.inUse(() => {
    const { core, caller } = page
    const write = core.kernel.write as unknown as (...args: number[]) => bigint
    file.busy(Busy.Take, page)
    core.stage.fill(7, 0, 3)
    const answer = Number(write(caller, fd, -1, 3, Step.WHOLE) >> 32n)
    expect(answer).toBe(Answer.DONE)
    new FileTransfer(core.stage).finish(answer, file.part, heldPart(file), true)
    file.busy(Busy.Release, page)
  })
  toWrite(homes, 4)
  expect(program.write(fd)).toBe(0)
  expect(waits()).toBe(1)
  expect(sizeOf(homes)).toBe(107)
  expect(file.home.slice(99, 108)).toEqual(Uint8Array.of(HOME, 7, 7, 7, NEW, NEW, NEW, NEW, 0))
  homes.over()
})

inRust("a long write keeps its pages for a free part", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  toWrite(homes, LONG)
  expect(program.writeAt(file.fd, 5)).toBe(0)
  expect(program.moved).toBe(LONG)
  const told = homes.told()
  expect(told).toStartWith("take_pages write_pages need take write_pages finish")
  expect(told).not.toContain("give_pages_back")
  expect(file.home.slice(5, 5 + LONG)).toEqual(filled(LONG, NEW))
  expect([file.home[4], file.home[5 + LONG]]).toEqual([HOME, HOME])
  homes.over()
})

inRust("a long write gives its pages back before it waits, and goes on where it was", () => {
  const homes = mapped(PART + 10)
  const { program, file } = homes
  expect(program.seekTo(file.fd, PART - LONG)).toBe(0)
  const waits = homes.inUse()
  toWrite(homes, LONG + 10)
  expect(program.write(file.fd)).toBe(0)
  expect(program.moved).toBe(LONG + 10)
  expect(waits()).toBe(1)
  expect(homes.told()).toStartWith(
    "take_pages write_pages need in use give_pages_back wait take_pages write_pages need take write_pages finish",
  )
  expect(file.home.slice(PART - LONG)).toEqual(filled(LONG, NEW))
  toRead(homes, 11)
  expect(program.readAt(file.fd, PART)).toBe(0)
  expect(homes.bytes(10)).toEqual(filled(10, NEW))
  expect(program.moved).toBe(10)
  // The position is behind all of it.
  toWrite(homes, 1, 1)
  expect(program.write(file.fd)).toBe(0)
  expect(sizeOf(homes)).toBe(PART + 11)
  homes.over()
})

inRust("a file gets another size by its descriptor, its path and an open that empties it", () => {
  const homes = mapped(100)
  const { program, file } = homes
  const cuts = [
    () => program.resize(file.fd, 50),
    () => program.truncate(PATH, 20),
    () => program.open(PATH, BOTH, 0, Open.TRUNC),
  ]
  for (const [index, size] of [50, 20, 0].entries()) {
    const waits = homes.inUse()
    expect(cuts[index]!()).toBe(0)
    expect(waits()).toBe(1)
    expect(sizeOf(homes)).toBe(size)
    expect(file.home.slice(0, size)).toEqual(filled(size, HOME))
    expect(file.home.slice(size, 100)).toEqual(filled(100 - size, 0))
    expect(homes.told()).not.toContain("ask_disk")
    homes.over()
  }
  expect(homes.answers.every((answer) => answer >= 0)).toBe(true)
  expect(homes.answers.length).toBe(3)
})

inRust("a call with a path takes a free part without a wait", () => {
  const homes = mapped(100)
  const { program, file } = homes
  expect(program.truncate(PATH, 20)).toBe(0)
  expect(homes.told()).toBe("need take finish")
  expect(file.home.slice(20, 100)).toEqual(filled(80, 0))
  homes.over()
})

inRust("a path starts where it did, also when another thread moves its directory", () => {
  const homes = mapped(100)
  const { program, file } = homes
  const { h } = file
  const directory = h.open("/open")
  const second = secondThread(h)
  program.from = directory
  const waits = homes.inUse(() => {
    expect(h.world.by.close(second, directory)).toBe(0)
  })
  expect(program.truncate(PATH.slice("/open/".length), 20)).toBe(0)
  expect(waits()).toBe(1)
  expect(sizeOf(homes)).toBe(20)
  homes.over()
})

inRust("an errno of the host ends the call and changes nothing", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  const before = file.home.slice()
  const calls = [
    () => program.readAt(file.fd, 0),
    () => program.writeAt(file.fd, 0),
    () => program.resize(file.fd, 1),
    () => program.truncate(PATH, 1),
    () => program.open(PATH, BOTH, 0, Open.TRUNC),
  ]
  toWrite(homes, LONG)
  homes.refuses = () => EIO
  for (const call of calls) expect(call()).toBe(EIO)
  homes.refuses = () => Take.IN_USE
  homes.onWait = () => EBADF
  for (const call of calls) expect(call()).toBe(EBADF)
  expect(homes.answers).toEqual([])
  expect(file.home).toEqual(before)
  expect(sizeOf(homes)).toBe(PART)
  homes.over()
})

inRust("who may not sleep gets what is done, and waits only when that is nothing", () => {
  const homes = mapped(PART * 2)
  const { program, file } = homes
  // The first bytes are in pages, and the part comes behind them.
  const { h } = file
  const other = h.open(OTHER_PATH, CREATE)
  expect(resize(h, other, PART * 2)).toBe(0)
  const behind = new File(h, other, PART, PART)
  behind.run(Pages.Load)
  const ahead = new HomeOfFile(behind)
  ahead.maySleep = false
  toRead(ahead, 8)
  behind.busy(Busy.Take, behind.page)
  expect(ahead.program.readAt(behind.fd, PART - 3)).toBe(0)
  expect(ahead.program.moved).toBe(3)
  expect(ahead.log).not.toContain("wait")
  let waits = 0
  ahead.onWait = () => {
    waits++
    return EINTR
  }
  expect(ahead.program.readAt(behind.fd, PART)).toBe(EINTR)
  expect(waits).toBe(1)
  behind.busy(Busy.Release, behind.page)
  ahead.over()
  expect(program.resize(file.fd, 1)).toBe(0)
})

inRust("a file that nobody maps asks the host nothing", () => {
  const homes = mapped(PART)
  const { program, file } = homes
  const fd = file.h.open(OTHER_PATH, CREATE)
  toWrite(homes, LONG)
  expect(program.write(fd)).toBe(0)
  expect(program.writeAt(fd, 7)).toBe(0)
  toRead(homes, LONG)
  expect(program.readAt(fd, 0)).toBe(0)
  expect(program.resize(fd, 9)).toBe(0)
  expect(program.truncate(OTHER_PATH, 5)).toBe(0)
  expect(program.open(OTHER_PATH, BOTH, 0, Open.TRUNC)).toBe(0)
  for (const call of ["need", "take", "in use", "wait", "finish"])
    expect(homes.log).not.toContain(call)
  expect(heldOff(file.h, () => homes.log.length)).toBeGreaterThan(0)
})
