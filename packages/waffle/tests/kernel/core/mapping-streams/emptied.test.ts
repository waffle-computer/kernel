/** `O_TRUNC` of a file that is too long for one step. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { EBADF, EFBIG, EIO } from "../../../../core/control/errno.ts"
import { Open } from "../../../../kernel/abi/wire.ts"
import { LockMode } from "../../../../kernel/tables/file-locks.ts"
import { PageFilesInRust } from "../../../../kernel/core/page-files-in-rust.ts"
import { ActsAs } from "../../../../kernel/core/shared-numbers.ts"
import { OpenFlag } from "../../../../kernel/tables/files.ts"
import { STEP_PAGES } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import type { RustCore } from "../../core.ts"
import { broken, makeWorld } from "../../world.ts"
import { Command } from "../added.ts"
import { Core } from "../builds.ts"
import { CREATE } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { coreOf, pageBeside, pageProcess } from "../page-world.ts"
import { BUFFER, Program } from "../program.ts"
import { childOf, secondThread } from "../relatives.ts"
import { type HomeOfFile, Take } from "./homes.ts"
import { BOTH, filled, mappedAt, OTHER_PATH, PART, sizeOf } from "./mapped-file.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const STORE_PAGE = 4096
/** One step takes `STEP_PAGES` away, and this is left after it. */
const REST = 128 * STORE_PAGE
const SIZE = STEP_PAGES * STORE_PAGE + REST

/** A file that has all its pages. */
function written() {
  const h = new Hand(false).with(makeWorld(false, 1024))
  const fd = h.open(PATH, CREATE)
  const program = new Program(h)
  program.fill(1, PART)
  program.list([BUFFER, PART])
  for (let at = 0; at < SIZE; at += PART) expect(program.writeAt(fd, at)).toBe(0)
  expect(h.look(PATH).size).toBe(SIZE)
  return { h, fd }
}
function mapped(): HomeOfFile {
  const { h, fd } = written()
  return mappedAt(h, fd, SIZE)
}
/** The next descriptor that the program gets. */
function nextOf({ program, file: { h } }: HomeOfFile): number {
  expect(program.open(OTHER_PATH, BOTH, 0, Open.CREAT)).toBe(0)
  const fd = program.opened!
  expect(h.world.by.close(h.task, fd)).toBe(0)
  return fd
}

inRust("an open empties a long file with a mapped part", () => {
  const homes = mapped()
  expect(homes.program.open(PATH, BOTH, 0, Open.TRUNC)).toBe(0)
  expect(sizeOf(homes)).toBe(0)
  expect(homes.file.home).toEqual(filled(PART, 0))
  homes.over()
})

inRust("an open fails without a descriptor when a later step does", () => {
  const ends = [
    (homes: HomeOfFile, errno: number) => {
      homes.refuses = () => errno
    },
    (homes: HomeOfFile, errno: number) => {
      homes.refuses = () => Take.IN_USE
      homes.onWait = () => errno
    },
  ]
  for (const [index, errno] of [EIO, EBADF].entries()) {
    const homes = mapped()
    const { program } = homes
    const next = nextOf(homes)
    homes.onFinish = () => ends[index]!(homes, errno)
    expect(program.open(PATH, BOTH, 0, Open.TRUNC)).toBe(errno)
    // The first step has been made.
    expect(sizeOf(homes)).toBe(REST)
    expect(nextOf(homes)).toBe(next)
    homes.over()
  }
})

/** Which file that is, or the errno. */
function fileAt({ program }: HomeOfFile, fd: number): string | number | undefined {
  const errno = program.fstat(fd)
  return errno === 0 ? program.facts.file : errno
}
/** The first step has been made, and the second one gets no part. Before the open hears that, others do something. What they have opened
 * of the same file goes in the end. */
function failsAfterStep(homes: HomeOfFile, meanwhile: () => void, inTheEnd = () => {}): void {
  homes.onFinish = () => {
    homes.refuses = () => {
      meanwhile()
      return EIO
    }
  }
  const before = broken(homes.file.h.world)
  expect(homes.program.open(PATH, BOTH, 0, Open.TRUNC)).toBe(EIO)
  expect(sizeOf(homes)).toBe(REST)
  inTheEnd()
  // The file of the open is closed, and nobody counts it any more.
  expect(broken(homes.file.h.world)).toEqual(before)
}
inRust("an open that fails leaves what another thread has put at its number", () => {
  const homes = mapped()
  const { h } = homes.file
  const { by } = h.world
  const other = h.open(OTHER_PATH, CREATE)
  const next = nextOf(homes)
  const second = secondThread(h)
  failsAfterStep(homes, () => expect(by.dup(second, other, next, true, false)).toBe(next))
  expect(fileAt(homes, next)).toBe(fileAt(homes, other)!)
  homes.over()
})
inRust("an open that fails takes only its own number away", () => {
  for (const isCopied of [false, true]) {
    const homes = mapped()
    const { h, fd } = homes.file
    const { by } = h.world
    const next = nextOf(homes)
    const copy = next + 1
    const second = secondThread(h)
    failsAfterStep(
      homes,
      () => {
        if (isCopied) expect(by.dup(second, next, copy, true, false)).toBe(copy)
        else expect(by.close(second, next)).toBe(0)
      },
      () => {
        expect(fileAt(homes, copy)).toBe(isCopied ? fileAt(homes, fd)! : EBADF)
        expect(by.close(second, copy)).toBe(isCopied ? 0 : -EBADF)
      },
    )
    expect(nextOf(homes)).toBe(next)
    homes.over()
  }
})
inRust("an open that fails leaves what a handler has put at its number", () => {
  const homes = mapped()
  const { h } = homes.file
  const other = h.open(OTHER_PATH, CREATE)
  const next = nextOf(homes)
  const core = h.world.kernel.core as RustCore
  const { let_go } = core.kernel as unknown as Record<"let_go", (caller: number) => number>
  failsAfterStep(homes, () => {
    let_go(core.caller(h.task.slot))
    expect(h.world.by.dup(h.task, other, next, true, false)).toBe(next)
  })
  expect(fileAt(homes, next)).toBe(fileAt(homes, other)!)
  homes.over()
})
inRust("an open that fails leaves the process what it has locked in the file", () => {
  const { h, fd } = written()
  const { task } = h
  const child = childOf(h, task)
  const homes = mappedAt(h, fd, SIZE)
  const { program } = homes
  expect(program.lock(fd, Command.SET, LockMode.WRITE)).toBe(0)
  failsAfterStep(homes, () => {})
  program.by = child
  expect(program.lock(fd, Command.GET, LockMode.WRITE)).toBe(0)
  expect(program.found).toBe(`${LockMode.WRITE} ${task.pid} 0 0`)
  program.by = task
  homes.over()
})

/** The page beside the program, and the number that its next open file gets. */
function page({ world }: Hand) {
  const beside = pageBeside(world)
  const files = new PageFilesInRust(coreOf(beside), pageProcess(beside))
  const open = (flags: number): number | undefined =>
    files.open(PATH, flags, 0, { acts: ActsAs.Itself })
  const nextFd = (): number => {
    const handle = open(OpenFlag.READ)!
    const { fd } = files.descriptorOf(handle)!
    expect(files.close(handle)).toBe(0)
    return fd
  }
  return { files, nextFd, empty: () => open(OpenFlag.WRITE | OpenFlag.TRUNC) }
}

inRust("an open of the page empties a long file in one go", () => {
  const { h } = written()
  const { files, nextFd, empty } = page(h)
  const next = nextFd()
  const handle = empty()!
  expect(files.descriptorOf(handle)!.fd).toBe(next)
  expect(h.look(PATH).size).toBe(0)
  expect(files.close(handle)).toBe(0)
})

inRust("on the page it is refused for a file in two mapped parts, and leaves no descriptor", () => {
  const homes = mapped()
  const { h, fd } = homes.file
  const second = new File(h, fd, PART, PART, 3 * PART)
  const { nextFd, empty } = page(h)
  const next = nextFd()
  expect([empty(), empty(), empty()]).toEqual([-EFBIG, -EFBIG, -EFBIG])
  expect(nextFd()).toBe(next)
  expect(sizeOf(homes)).toBe(SIZE)
  second.retire()
  homes.over()
})
