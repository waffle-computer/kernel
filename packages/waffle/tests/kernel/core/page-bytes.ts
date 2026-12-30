/**
 * Files whose contents are elsewhere: a program of the system image, or what the page brings when somebody wants it. The test is the
 * page and has the image. In a process of its own: `LAB_CORE=rust bun packages/waffle/tests/kernel/core/page-bytes.ts [CASE...]`.
 */
import { expectProgramClosed, openedProgram } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { PageFileRows } from "../../../kernel/core/page-file-rows.ts"
import { FdFlag, Open, Whence, SignalMode } from "../../../kernel/abi/wire.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Making } from "../../../kernel/core/making.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { Unfinished, NO_PROGRAM } from "../../../kernel/worker/task/unfinished.ts"
import { Errno, Signal } from "../../../kernel/tables/layout.ts"
import { FIRST_VOLUME, Head, InodeField, MountField } from "../../../kernel/tables/store.ts"
import { mountRow } from "../../../kernel/tables/mounts.ts"
import { newStat } from "../../../kernel/tables/files.ts"
import { AT_CWD, stopClock } from "../world.ts"
import { coreFile } from "./files.ts"
import { type Case, type Findings, runCases } from "./findings.ts"
import { Image, programOf, standsFor } from "./image.ts"
import { CONTENTS, filledBy, Page, PATH, RAN } from "./late-page.ts"
import { BUFFER } from "./program.ts"
import { Rights } from "./programs.ts"
import { chooseCore } from "./version.ts"

const { IO, INTR } = Errno
const TOOL = "/open/tool"
const PAGE = 4096
/** A copy takes so many pages in a step, and each of these programs has more. */
const STEP_PAGES = 16
const LONG = 2 * STEP_PAGES * PAGE + 100
/** The mark of the page, which nobody finds in the image. */
const OF_PAGE = 7

/** A page whose system has programs, the first one of which is at `TOOL`. */
class System extends Page {
  readonly rows = new PageFileRows(this.own.kernel)
  readonly image: Image
  readonly row: number
  constructor(size = LONG, sizeOfOther = size) {
    super()
    this.image = new Image([programOf(size, 0), programOf(sizeOfOther, 1)])
    this.image.giveTo(this.h.world)
    this.install(0)
    this.row = this.look(TOOL).row
  }
  /** The file is this program from now on. */
  install(program: number): void {
    this.image.install(this.own, TOOL, program)
  }
  /** Another Worker empties this file. */
  empty(path: string): void {
    const errno = this.own.by.call(this.h.task, "path_truncate", AT_CWD, path, 0)
    if (errno !== 0) throw new Error(`it is not empty: ${errno}`)
  }
  get isElsewhere(): boolean {
    return this.rows.sourceSlot(this.row) !== 0
  }
  get pagesLeft(): number {
    return this.own.files.w[Head.PAGES_LEFT]!
  }
  /** Reads all of an open file, in reads of so many bytes. */
  readAll(fd: number, bytes = 50_000): Uint8Array {
    const { program } = this
    const read: number[] = []
    program.list([BUFFER, bytes])
    for (;;) {
      const errno = program.read(fd)
      if (errno !== 0) throw new Error(`read: ${errno}`)
      if (program.moved === 0) return Uint8Array.from(read)
      for (const byte of program.bytes.subarray(BUFFER, BUFFER + program.moved!)) read.push(byte)
    }
  }
  readFile(path = TOOL): Uint8Array {
    if (this.program.open(path) !== 0) throw new Error(`no file: ${path}`)
    const fd = this.program.opened!
    const bytes = this.readAll(fd)
    this.program.close(fd)
    return bytes
  }
  /** One of the two calls with which the part beside a program copies a program of the image. */
  step(name: "take_to_fill" | "fill", first: number, file = this.file): number {
    return Number(this.calls[name]!(this.caller, this.row, file, 1, first))
  }
  get file(): number {
    return this.rows.identityOf(this.row)
  }
  get held(): number {
    return this.h.head(Head.HELD + this.h.world.kernel.worker)
  }
  stageCopy(bytes: number): void {
    if (this.held !== 0) throw new Error("pages were held before the copy")
    const taken = this.step("take_to_fill", 0)
    if (taken !== bytes || this.held === 0) throw new Error(`staged ${taken} of ${bytes} bytes`)
  }
  /** The long program must still need a second step when the file is changed. */
  beginCopy(): number {
    const before = this.pagesLeft
    this.stageCopy(STEP_PAGES * PAGE)
    const next = this.step("fill", 0)
    if (next !== STEP_PAGES || !this.isElsewhere || this.held !== 0 || this.pagesLeft >= before)
      throw new Error(`no partial copy at page ${next}`)
    return next
  }
}
function isSame(f: Findings, what: string, got: Uint8Array, want: Uint8Array): void {
  f.equal(`${what}: size`, got.length, want.length)
  f.equal(
    `${what}: first wrong byte`,
    got.findIndex((byte, i) => byte !== want[i]),
    -1,
  )
}
/** What a program does that needs the contents of a file in the store, and the size of it afterwards. */
const CHANGES: Readonly<
  Record<string, readonly [size: number, (page: System) => number | undefined]>
> = {
  "open to write": [LONG, ({ program }) => program.open(TOOL, Rights.BOTH)],
  "open only to write": [LONG, ({ program }) => program.open(TOOL, Rights.WRITE)],
  "make it shorter": [PAGE + 1, ({ program }) => program.truncate(TOOL, PAGE + 1)],
  "make it longer": [LONG + PAGE, ({ program }) => program.truncate(TOOL, LONG + PAGE)],
}
/** The same for calls that need none of it. */
const EMPTIES: Readonly<Record<string, (page: System) => number | undefined>> = {
  "open and empty": ({ program }) => program.open(TOOL, Rights.BOTH, 0, Open.TRUNC),
  "make it empty": ({ program }) => program.truncate(TOOL, 0),
}

const cases: Record<string, Case> = {
  "a program of the image is read where it is"(f) {
    const page = new System()
    const { program, image } = page
    const before = page.pagesLeft
    for (const bytes of [1000, 8192, 50_000, LONG + 1]) {
      f.equal("open", program.open(TOOL), 0)
      const fd = program.opened!
      isSame(f, `reads of ${bytes}`, page.readAll(fd, bytes), image.programs[0]!)
      f.equal("close", program.close(fd), 0)
    }
    f.equal("pages taken", before - page.pagesLeft, 0)
    f.equal("its contents are elsewhere", page.isElsewhere, true)
    page.hasAsked(f)
  },
  "a read at a place of a program of the image leaves the position"(f) {
    const page = new System()
    const { program, image } = page
    program.open(TOOL)
    const fd = program.opened!
    program.list([BUFFER, 10])
    f.equal("seek", program.seek(fd, 5, Whence.SET), 0)
    for (const [at, count] of [
      [PAGE - 3, 10],
      [LONG - 4, 4],
      [LONG, 0],
      [LONG + 5, 0],
    ] as const) {
      f.equal(`read at ${at}`, program.readAt(fd, at), 0)
      f.equal(`bytes at ${at}`, program.moved, count)
      const got = program.bytes.slice(BUFFER, BUFFER + count)
      isSame(f, `at ${at}`, got, image.programs[0]!.slice(at, at + count))
    }
    f.equal("read", program.read(fd), 0)
    isSame(f, "after 5", program.bytes.slice(BUFFER, BUFFER + 10), image.programs[0]!.slice(5, 15))
    page.hasAsked(f)
  },
  "whoever changes a program of the image has its contents in the store first"(f) {
    for (const [what, [size, change]] of Object.entries(CHANGES)) {
      const page = new System()
      const kept = page.image.programs[0]!
      const want = new Uint8Array(size)
      want.set(kept.subarray(0, size))
      f.equal(what, change(page), 0)
      f.equal(`${what}: its contents are elsewhere`, page.isElsewhere, false)
      const { shown } = page.image
      isSame(f, what, page.readFile(), want)
      f.equal(`${what}: looks into the image afterwards`, page.image.shown - shown, 0)
      page.hasAsked(f)
    }
  },
  "whoever empties a program of the image needs none of it"(f) {
    for (const [what, empty] of Object.entries(EMPTIES)) {
      const page = new System()
      f.equal(what, empty(page), 0)
      f.equal(`${what}: looks into the image`, page.image.shown, 0)
      f.equal(`${what}: its contents are elsewhere`, page.isElsewhere, false)
      f.equal(`${what}: size`, page.look(TOOL).size, 0)
      page.hasAsked(f)
    }
  },
  "an open file of the image reads what somebody has written since"(f) {
    const page = new System()
    const { program, image } = page
    program.open(TOOL)
    const reader = program.opened!
    program.list([BUFFER, PAGE])
    f.equal("read", program.read(reader), 0)
    f.equal("open to write", program.open(TOOL, Rights.BOTH), 0)
    program.fill(1, 10)
    program.list([BUFFER, 10])
    f.equal("write", program.writeAt(program.opened!, PAGE + 5), 0)
    const want = image.programs[0]!.slice(PAGE)
    want.fill(1, 5, 15)
    isSame(f, "the rest", page.readAll(reader), want)
    page.hasAsked(f)
  },
  "a read finds what others have done while it copied bytes of the image"(f) {
    const ANOTHER = "/open/another"
    const happens: Readonly<
      Record<string, (page: System, fd: number, another: number) => readonly [string, Uint8Array]>
    > = {
      "moved its position": ({ own, h, image }, fd) => {
        own.by.seek(h.task, fd, 100, Whence.SET)
        return ["bytes from there", image.programs[0]!.slice(100, 110)]
      },
      // The contents are other ones here, so that it shows whose bytes these are.
      "given the file contents of its own": ({ own, row, image }) => {
        filledBy(own, row, standsFor(0), image.programs[1]!)
        return ["these", image.programs[1]!.slice(0, 10)]
      },
      "put another file there": ({ own, h }, fd) => {
        own.root.put("/open/other", CONTENTS, 0o666)
        const other = own.by.open(h.task, AT_CWD, "/open/other", true, 0, 1, 0, 0)
        f.equal("the file takes its place", own.by.dup(h.task, other, fd, true, false), fd)
        return ["its bytes", CONTENTS]
      },
      "put another program there": ({ own, h, image }, fd, another) => {
        f.equal("the program takes its place", own.by.dup(h.task, another, fd, true, false), fd)
        return ["its bytes", image.programs[1]!.slice(0, 10)]
      },
    }
    for (const [what, act] of Object.entries(happens)) {
      const page = new System()
      const { program, image } = page
      image.install(page.own, ANOTHER, 1)
      f.equal("open of another program", program.open(ANOTHER), 0)
      const another = program.opened!
      f.equal("open", program.open(TOOL), 0)
      const fd = program.opened!
      let want: readonly [string, Uint8Array] = ["", CONTENTS]
      image.meanwhile = () => void (want = act(page, fd, another))
      program.list([BUFFER, 10])
      f.equal(`read when somebody has ${what}`, program.read(fd), 0)
      const [whose, bytes] = want
      isSame(f, `${what}: ${whose}`, program.bytes.slice(BUFFER, BUFFER + program.moved!), bytes)
      f.isWhole(page.h)
    }
  },
  "a file that the page has replaced while it was open for writing is of no use any more"(f) {
    const page = new System()
    const { program } = page
    program.open(TOOL, Rights.BOTH)
    const fd = program.opened!
    page.install(1)
    program.list([BUFFER, 10])
    f.equal("read", program.readAt(fd, 0), IO)
    f.equal("read at the end", program.readAt(fd, LONG), 0)
    f.equal("write", program.writeAt(fd, 0), IO)
    program.list([BUFFER, 3 * 8192])
    f.equal("long write", program.writeAt(fd, 0), IO)
    f.equal("make it shorter", program.resize(fd, 1), IO)
    isSame(f, "a new one", page.readFile(), page.image.programs[1]!)
    f.equal("make it empty", program.resize(fd, 0), 0)
    program.list([BUFFER, 10])
    f.equal("write then", program.writeAt(fd, 0), 0)
    f.equal("size", page.look(TOOL).size, 10)
    page.hasAsked(f)
  },
  "an open for a child copies a program, and waits for the page"(f) {
    const page = new System()
    page.promise()
    const { slot } = page.h.task
    const core = page.h.world.kernel.core as RustCore
    const order = { flags: 0, access: 3, follow: true, fdFlags: 0, mode: 0 }
    f.equal("open of a program", core.open(slot, TOOL, order, new Unfinished(slot)), 0)
    f.equal("its contents are elsewhere", page.isElsewhere, false)
    isSame(f, "the program", page.readFile(), page.image.programs[0]!)
    const by = new Unfinished(slot)
    f.equal("open of what the page has", core.open(slot, PATH, order, by), BLOCK)
    const [question] = page.questions
    page.fill(question!)
    page.answer(question!)
    f.equal("open of what is there", core.open(slot, PATH, order, by), 1)
    page.state = 0
    page.hasAsked(f, "")
  },
  "an open file of the image stays that program when the page brings another one"(f) {
    const page = new System()
    const { program, image } = page
    program.open(TOOL)
    page.install(1)
    isSame(f, "the open one", page.readAll(program.opened!), image.programs[0]!)
    isSame(f, "a new one", page.readFile(), image.programs[1]!)
    page.hasAsked(f)
  },
  "an open of nothing but the name needs no contents"(f) {
    const page = new System()
    page.promise()
    for (const path of [TOOL, PATH]) {
      f.equal(`open of ${path}`, page.program.open(path, Rights.NONE, 0, Open.PATH), 0)
      const isElsewhere = page.rows.sourceSlot(page.look(path).row) !== 0
      f.equal(`the contents of ${path} are elsewhere`, isElsewhere, true)
    }
    f.equal("looks into the image", page.image.shown, 0)
    page.hasAsked(f)
  },
  "a call waits for contents that the page brings"(f) {
    for (const [what, call] of Object.entries({
      open: ({ program }: Page) => program.open(PATH),
      "open to write": ({ program }: Page) => program.open(PATH, Rights.BOTH),
      "make it longer": ({ program }: Page) => program.truncate(PATH, CONTENTS.length),
    })) {
      const page = new System()
      page.promise()
      page.act = (question) => {
        f.equal(`${what}: the lock meanwhile`, page.h.world.lockHolder, 0)
        f.equal(`${what}: which file`, question.ino, page.look(PATH).row)
        f.equal(
          `${what}: what stands for it`,
          question.source!.join(),
          newStat().source.fill(7).join(),
        )
        page.fill(question)
        page.answer(question)
      }
      f.equal(what, call(page), 0)
      f.equal(`${what}: waits`, page.waits, 1)
      isSame(f, what, page.readFile(PATH), CONTENTS)
      page.state = 0
      page.hasAsked(f, "")
    }
  },
  "the page cannot bring the contents, or nobody asks it"(f) {
    const page = new System()
    page.promise()
    for (const errno of [IO, Errno.NOENT]) {
      page.act = (question) => void page.answer(question, errno)
      f.equal("open", page.program.open(PATH), errno)
      f.equal("truncate", page.program.truncate(PATH, 1), errno)
    }
    page.hears(undefined)
    f.equal("open when nobody asks", page.program.open(PATH), IO)
    f.equal("open for nothing but to empty it", page.program.truncate(PATH, 0), 0)
    f.equal("size", page.look(PATH).size, 0)
    page.hasAsked(f, "", "", "", "")
  },
  "a file is emptied while a call waits for its contents"(f) {
    const page = new System()
    page.promise()
    page.act = (question) => {
      page.empty(PATH)
      page.fill(question)
      page.answer(question)
    }
    f.equal("open", page.program.open(PATH), 0)
    f.equal("size", page.look(PATH).size, 0)
    page.state = 0
    page.hasAsked(f, "")
  },
  "SIGINT ends the wait for contents, and another signal does not"(f) {
    for (const [signal, answer] of [
      [Signal.INT, INTR],
      [Signal.CHLD, 0],
    ] as const) {
      const page = new System()
      page.promise()
      page.own.by.setSignal(page.h.task, signal, SignalMode.HANDLE)
      page.interrupt(
        () => {},
        (question) => {
          page.fill(question)
          page.answer(question)
        },
        signal,
        RAN,
      )
      f.equal(`open with signal ${signal}`, page.program.open(PATH), answer)
      page.state = 0
      page.hasAsked(f, "")
    }
  },
  "a copy counts only with its last step"(f) {
    const page = new System()
    const before = page.pagesLeft
    const next = page.beginCopy()
    f.equal("the next step", next, STEP_PAGES)
    f.equal("its contents are elsewhere", page.isElsewhere, true)
    f.isWhole(page.h)
    isSame(f, "read meanwhile", page.readFile(), page.image.programs[0]!)
    // Whoever comes then begins anew, with pages of its own.
    f.equal("open to write", page.program.open(TOOL, Rights.BOTH), 0)
    f.equal("its contents are elsewhere", page.isElsewhere, false)
    f.equal("the step of the first one", page.step("take_to_fill", next), 0)
    isSame(f, "read afterwards", page.readFile(), page.image.programs[0]!)
    f.equal("pages of the file", before - page.pagesLeft, Math.ceil(LONG / PAGE) + 1)
    f.isWhole(page.h)
  },
  "the page starts over when a new image discards the pages it already copied"(f) {
    // A shorter one ends before the page where the copy would go on.
    for (const [latest, sizeOfOther] of [
      [1, LONG],
      [0, LONG],
      [1, PAGE],
    ] as const) {
      const page = new System(LONG, sizeOfOther)
      const { row, file } = page
      let first = page.beginCopy()
      page.install(1)
      if (latest === 0) page.install(0)
      const bytes = page.image.programs[latest]!
      const source = standsFor(latest)
      let steps = 0
      while (first > 0) {
        steps++
        const filling = { row, file, first, program: NO_PROGRAM }
        first = page.page.rust.fill(filling, { bytes, source })!
      }
      f.equal("the last step", first, 0)
      f.equal("steps, all from the start", steps, Math.ceil(bytes.length / (STEP_PAGES * PAGE)))
      f.equal("it still waits", page.isElsewhere, false)
      isSame(f, "all bytes", page.readFile(), bytes)
      f.isWhole(page.h)
    }
  },
  "a program starts over when its source comes back during a copy"(f) {
    const page = new System()
    const { image, program } = page
    const steps = Math.ceil(LONG / (STEP_PAGES * PAGE))
    image.meanwhile = () => {
      image.meanwhile = () => {
        page.install(1)
        page.install(0)
      }
    }
    f.equal("open", program.open(TOOL, Rights.BOTH), 0)
    f.equal("copies, two of them for nothing", image.shown, 2 + steps)
    f.equal("it still waits", page.isElsewhere, false)
    isSame(f, "all bytes", page.readFile(), image.programs[0]!)
    f.isWhole(page.h)
  },
  "a copy that nobody ends goes with the file"(f) {
    const page = new System()
    const before = page.pagesLeft
    const next = page.beginCopy()
    f.equal("unlink", page.own.root.unlink(TOOL), 0)
    f.equal("the next step", page.step("take_to_fill", next), 0)
    f.equal("held after unlink", page.held, 0)
    f.isWhole(page.h)
    f.isTrue(`pages kept: ${before - page.pagesLeft}`, before <= page.pagesLeft)
  },
  "two copy the same program, and the second one gives its pages back"(f) {
    const page = new System(PAGE + 1)
    page.stageCopy(PAGE + 1)
    filledBy(page.own, page.row, standsFor(0), page.image.programs[0]!)
    const before = page.pagesLeft
    f.equal("fill", page.step("fill", 0), 0)
    f.equal("held after the second copy", page.held, 0)
    f.equal("pages given back", page.pagesLeft - before, 2)
    isSame(f, "read", page.readFile(), page.image.programs[0]!)
    f.isWhole(page.h)
  },
  "a copy that finds another file or other contents changes nothing"(f) {
    const happens: Readonly<Record<string, (page: System) => void>> = {
      "is another program": (page) => page.install(1),
      "is empty": (page) => page.empty(TOOL),
      "is gone": (page) => f.equal("unlink", page.own.root.unlink(TOOL), 0),
    }
    for (const [what, act] of Object.entries(happens)) {
      const page = new System(PAGE + 1)
      const { file } = page
      const before = page.pagesLeft
      page.stageCopy(PAGE + 1)
      act(page)
      f.equal(`fill when it ${what}`, page.step("fill", 0, file), 0)
      f.equal(`held when it ${what}`, page.held, 0)
      f.isTrue(`pages kept when it ${what}`, before <= page.pagesLeft)
      f.isWhole(page.h)
    }
    const page = new System(PAGE + 1)
    const before = page.pagesLeft
    f.equal("take for another file", page.step("take_to_fill", 0, page.file + 1), 0)
    f.equal("no pages taken", page.pagesLeft, before)
    page.stageCopy(PAGE + 1)
    f.equal("fill of another file", page.step("fill", 0, page.file + 1), 0)
    f.equal("the Worker gave up its pages", page.held, 0)
    f.equal("free pages after a different file", page.pagesLeft, before)
    f.equal("its contents are elsewhere", page.isElsewhere, true)
    f.isWhole(page.h)
  },
  "in a volume with its own room, a copy and a cut count only there"(f) {
    const HOME = "/open/d"
    const path = `${HOME}/tool`
    /** The first page that is not in the row of a file, but on a page of the map. */
    const FIRST_MAPPED = 7
    const NEEDS = Math.ceil(LONG / PAGE) + 1
    for (const [room, errno] of [
      [NEEDS, 0],
      [NEEDS - 1, Errno.NOSPC],
    ] as const) {
      const page = new System()
      const { program, own } = page
      const { w, at } = own.files
      const kind = Making.MOUNT
      own.root.make({ kind, path: HOME, mode: 0o755, pages: room, hasOwnRoom: true })
      page.image.install(own, path, 0)
      const volume = w[at.inode + own.rowOf(path) * InodeField.WORDS + InodeField.VOLUME]!
      const [its, all] = [mountRow(volume), mountRow(FIRST_VOLUME)]
      f.isTrue("it is a volume of its own", its !== all)
      const before = w[all + MountField.PAGES]!
      // The others have all that they may. When the volume itself is full, that they have room is no help.
      w[all + MountField.LIMIT] = before + (errno === 0 ? 0 : 2 * NEEDS)
      const counts = (what: string, pages: number): void => {
        f.equal(`room for ${room}, ${what}: pages`, w[its + MountField.PAGES], pages)
        f.equal(`room for ${room}, ${what}: of all`, w[all + MountField.PAGES], before)
        f.isWhole(page.h)
      }
      f.equal(`room for ${room}: open to write`, program.open(path, Rights.BOTH), errno)
      // What fits of a copy that finds no room stays with the file until somebody ends it, or empties the file.
      counts("the copy", room)
      const isElsewhere = page.rows.sourceSlot(own.rowOf(path)) !== 0
      f.equal(`room for ${room}: its contents are elsewhere`, isElsewhere, errno !== 0)
      if (errno !== 0) {
        f.equal("make it empty", program.truncate(path, 0), 0)
        counts("empty after a part", 0)
        continue
      }
      isSame(f, "the copy", page.readFile(path), page.image.programs[0]!)
      f.equal("make it shorter", program.truncate(path, PAGE + 1), 0)
      counts("shorter", 2)
      f.equal("make it longer", program.truncate(path, FIRST_MAPPED * PAGE), 0)
      f.equal("open at the end", program.open(path, Rights.WRITE, FdFlag.APPEND), 0)
      program.list([BUFFER, 2 * PAGE])
      f.equal("write", program.write(program.opened!), 0)
      counts("two pages and the map", 5)
      f.equal("make it empty", program.truncate(path, 0), 0)
      counts("empty", 0)
    }
  },
  "a file that is not as long as its program stays as it was"(f) {
    const page = new System()
    const [size, source] = [LONG - PAGE, standsFor(0)]
    page.own.root.make({
      kind: Making.LATER,
      path: TOOL,
      mode: 0o755,
      size,
      source,
      isOfImage: true,
    })
    f.equal("the size that it says", page.look(TOOL).size, size)
    const before = page.pagesLeft
    f.equal("open to write", page.program.open(TOOL, Rights.BOTH), IO)
    f.equal("pages taken", before - page.pagesLeft, 0)
    f.equal("its contents are elsewhere", page.isElsewhere, true)
    page.hasAsked(f)
  },
  "a start reads a program of the image, and waits for one of the page"(f) {
    const page = new System()
    page.promise()
    const { task, world } = page.h
    const files = programsFor(world.calls)
    const first = new Unfinished(task.slot)
    const tool = openedProgram(world.calls, files.open(task, TOOL, first))
    f.equal("what stands for it", tool.source!.join(), standsFor(0).join())
    const part = new Uint8Array(100)
    f.equal("read", files.read(task.slot, tool.handle, part, 5, new Unfinished(task.slot)), 100)
    isSame(f, "at 5", part, page.image.programs[0]!.slice(5, 105))
    f.equal(
      "read at the end",
      files.read(task.slot, tool.handle, part, LONG, new Unfinished(task.slot)),
      0,
    )
    files.close(task.slot, tool.handle, first)
    expectProgramClosed(world.calls, tool.handle)

    const own = files.open(task, PATH, new Unfinished(task.slot))
    // Nobody may execute what the page has promised here.
    f.equal("open of a file without the right", own, -Errno.ACCES)
    f.equal("make executable", page.own.root.chmod(PATH, 0o777), 0)
    const by = new Unfinished(task.slot)
    const late = openedProgram(world.calls, files.open(task, PATH, by))
    f.equal("bring", files.bring(late.handle, by), BLOCK)
    f.equal("bring without an answer", files.bring(late.handle, by), BLOCK)
    const [question] = page.questions
    page.fill(question!)
    page.answer(question!)
    f.equal("bring what is there", files.bring(late.handle, by), 0)
    f.equal("read", files.read(task.slot, late.handle, part, 0, by), CONTENTS.length)
    isSame(
      f,
      "what the page has",
      part.slice(0, CONTENTS.length),
      new Uint8Array(CONTENTS.length).fill(OF_PAGE),
    )
    files.close(task.slot, late.handle, by)
    expectProgramClosed(world.calls, late.handle)
    page.state = 0
    page.hasAsked(f, "")
  },
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await runCases(cases, () => false)
