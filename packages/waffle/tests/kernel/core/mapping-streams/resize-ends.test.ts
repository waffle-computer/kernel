/** A resize over several parts that ends, or lets go of its file, between two of its steps. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { EINTR, EIO } from "../../../../core/control/errno.ts"
import { FdFlag, Open } from "../../../../kernel/abi/wire.ts"
import { AREA, ASKED } from "../../../../kernel/core/area.ts"
import { LockTaken } from "../../../../kernel/tables/lock.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { Head, STEP_PAGES } from "../../../../kernel/tables/store.ts"
import type { RustCore } from "../../core.ts"
import { chooseForFile } from "../../scene.ts"
import { makeWorld, newWorker, OTHER } from "../../world.ts"
import { Core } from "../builds.ts"
import { ColdFile } from "../cold-file.ts"
import { CREATE, PAGE } from "../disk-volume.ts"
import { PART } from "../mapping-resize/host.ts"
import { BUFFER, Program } from "../program.ts"
import { rename } from "../programs.ts"
import { secondThread } from "../relatives.ts"
import { Take } from "./homes.ts"
import { BOTH, filled, OTHER_PATH } from "./mapped-file.ts"
import {
  allInUse,
  LONG,
  type Mappings,
  mappedAt,
  NEW,
  OLD,
  one,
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

inRust(
  "a write that comes with fewer bytes than its gap was made for leaves nothing charged",
  () => {
    for (const count of [2 * PAGE, LONG]) {
      const undisturbed = two()
      toWrite(undisturbed.homes, 4)
      expect(undisturbed.program.writeAt(undisturbed.fd, GAP_END)).toBe(0)
      const file = two()
      const { homes, program, fd } = file
      toWrite(homes, count)
      const waited = allInUse(file)
      const { onWait } = homes
      homes.onWait = (part) => {
        onWait(part)
        // Another thread changes the list.
        program.list([BUFFER, 4])
      }
      expect(program.writeAt(fd, GAP_END)).toBe(0)
      expect(program.moved).toBe(4)
      expect(waited.length).toBeGreaterThan(0)
      hasGrown(file, NEW)
      expect(leftOf(file)).toBe(leftOf(undisturbed))
      homes.over()
    }
  },
)

/** The call waits for the disk without a part, the lock or the pages of a write. Answers how often. */
function waitsForDisk({ h, homes, program }: Mappings, page: number): () => number {
  const cold = new ColdFile(h, PATH, page)
  let waits = 0
  program.onPark = () => {
    waits++
    const of = (name: string): number => homes.log.filter((one) => one === name).length
    expect(of("take")).toBe(of("finish"))
    expect(homes.loan).toBe(0)
    expect(h.world.lockHolder).toBe(0)
    cold.answer()
  }
  return () => waits
}
for (const [name, [bytes, call]] of Object.entries(WAYS))
  inRust(`${name} waits for the last page, which only the disk has`, () => {
    const file = two()
    const waits = waitsForDisk(file, 0)
    toWrite(file.homes, 4)
    expect(call(file)).toBe(0)
    expect(waits()).toBe(1)
    hasGrown(file, bytes)
    file.homes.over()
  })
inRust("an append waits for the last page, which only the disk has", () => {
  const size = 2 * PAGE + 100
  for (const count of [4, 2 * PAGE, LONG]) {
    const file = one(size)
    const { homes, program } = file
    expect(program.open(PATH, BOTH, FdFlag.APPEND)).toBe(0)
    const fd = program.opened!
    const waits = waitsForDisk(file, 2)
    toWrite(homes, count)
    expect(program.write(fd)).toBe(0)
    expect(program.moved).toBe(count)
    expect(waits()).toBe(1)
    expect(file.size()).toBe(size + count)
    expect(file.bytesAt(0, size)).toEqual(filled(size, OLD))
    expect(file.bytesAt(size, size + count)).toEqual(filled(count, NEW))
    homes.over()
  }
})

const OPEN = "an open with O_TRUNC"
const CUTS: Readonly<Record<string, Way[1]>> = {
  ftruncate: ({ program, fd }) => program.resize(fd, 0),
  truncate: ({ program }) => program.truncate(PATH, 0),
  [OPEN]: ({ program }) => program.open(PATH, BOTH, 0, Open.TRUNC),
}
/** What somebody else adds as soon as the file is empty. */
const ADDED = 4
/** The first step only begins, and the second one gives the file its length. */
const CUT_STEP = 2
function atStep({ homes }: Mappings, step: number, then: () => void): void {
  const { after } = homes
  let made = 0
  homes.after = (name) => {
    after(name)
    if (name === "mapping_resize" && ++made === step) then()
  }
}
/** The parts are free again, and the file shows nothing of what the cut may have left in them. */
function growsClean(file: Mappings): void {
  file.homes.maySleep = true
  file.homes.after = () => {}
  file.homes.refuses = () => Take.HELD
  expect(file.program.resize(file.fd, PART + SIZE)).toBe(0)
  expect(file.bytesAt(0, PART + SIZE)).toEqual(filled(PART + SIZE, 0))
  file.homes.over()
}
for (const [name, cut] of Object.entries(CUTS)) {
  inRust(`${name} that waits for a part keeps what came after its cut`, () => {
    const file = two(PART + SIZE)
    const { homes, parts, busy, resizeBeside } = file
    const { part } = parts[1]!
    busy(part, Busy.Take)
    let waits = 0
    homes.onWait = () => {
      waits++
      busy(part, Busy.Release)
    }
    atStep(file, CUT_STEP, () => resizeBeside(ADDED))
    expect(cut(file)).toBe(0)
    expect(waits).toBe(1)
    expect(file.size()).toBe(ADDED)
    homes.over()
    growsClean(file)
  })
  inRust(`${name} that gets no part after its cut is over, and keeps what came after that`, () => {
    const file = two(PART + SIZE)
    const { homes, resizeBeside } = file
    refuseSecond(file, EIO)
    atStep(file, CUT_STEP, () => resizeBeside(ADDED))
    expect(cut(file)).toBe(0)
    expect(file.size()).toBe(ADDED)
    homes.over()
    growsClean(file)
  })
  inRust(`${name} that may not wait is over with its cut, and keeps what came after it`, () => {
    for (const refusal of [Take.IN_USE, EIO]) {
      const file = two(PART + SIZE)
      const { homes, parts, resizeBeside } = file
      homes.maySleep = false
      homes.refuses = (part) => (part === parts[1]!.part ? refusal : Take.HELD)
      // Whoever begins anew gets the part then.
      homes.onWait = () => {
        homes.refuses = () => Take.HELD
      }
      atStep(file, CUT_STEP, () => resizeBeside(ADDED))
      expect(cut(file)).toBe(0)
      expect(file.size()).toBe(ADDED)
      homes.over()
      growsClean(file)
    }
  })
  inRust(`${name} that finds the lock taken after its cut keeps what came after that`, () => {
    // Free again for the end of the call, or only after it. An open needs the lock at its end, to let go of its file. Only the page
    // can't wait for that, and it is refused before such an open has begun.
    for (const isShort of name === OPEN ? [true] : [true, false]) {
      const file = two(PART + SIZE)
      const { h, homes, resizeBeside } = file
      const { mutex } = h.other.kernel
      const drop = (): void => {
        homes.otherHolder = 0
        mutex.drop()
      }
      homes.maySleep = h.world.kernel.mutex.mayPark = false
      atStep(file, CUT_STEP, () => {
        resizeBeside(ADDED)
        expect(mutex.tryTake()).toBe(true)
        homes.otherHolder = h.world.lockHolder
      })
      if (isShort) atStep(file, CUT_STEP + 1, drop)
      expect(cut(file)).toBe(0)
      if (!isShort) drop()
      expect(file.size()).toBe(ADDED)
      homes.over()
      growsClean(file)
    }
  })
}

/** How the steps of a call can end, beside at once. The answer is that of a file which grows, and of one that is cut: that has its length
 * before it needs the first part, and nothing can fail any more. */
const ENDS: readonly (readonly [grown: number, cut: number, prepare: (file: Mappings) => void])[] =
  [
    [0, 0, () => {}],
    [0, 0, (file) => void allInUse(file)],
    [EIO, 0, (file) => refuseSecond(file, EIO)],
    [
      EIO,
      0,
      (file) => {
        file.homes.onWait = () => EIO
        refuseSecond(file, Take.IN_USE)
      },
    ],
    [
      EINTR,
      0,
      (file) => {
        file.homes.maySleep = false
        file.homes.onWait = () => EINTR
        refuseSecond(file, Take.IN_USE)
      },
    ],
  ]
function refuseSecond({ homes, parts }: Mappings, refusal: number): void {
  homes.refuses = (part) => (part === parts[1]!.part ? refusal : Take.HELD)
}
const GROWS = Object.entries(WAYS).map(([name, [, call]]): [string, Way[1]] => [
  `${name} that grows`,
  call,
])
for (const [name, call] of GROWS.concat(Object.entries(CUTS)))
  inRust(`${name} keeps no file of a thread, however its steps end`, () => {
    const isCut = Object.hasOwn(CUTS, name)
    for (const [grown, cut, prepare] of ENDS) {
      const file = two(isCut ? PART + SIZE : SIZE)
      const { h, homes } = file
      secondThread(h)
      prepare(file)
      let hasKept = false
      homes.after = (step) => {
        if (step === "mapping_resize") hasKept ||= h.world.kernel.proc(h.task.slot, P.Uses) !== 0
      }
      toWrite(homes, 4)
      expect(call(file)).toBe(isCut ? cut : grown)
      if (isCut) expect(file.size()).toBe(0)
      // A path has its file in another place.
      expect(hasKept).toBe(!name.startsWith("truncate"))
      homes.over()
    }
  })

inRust("the steps begin with what the page has said beside the truncate", () => {
  const file = two()
  const { h, homes, program, fd } = file
  const { stage } = h.world.kernel.core as RustCore
  const at = stage.byteOffset - AREA.STAGE + AREA.ASKED
  const asked = new Int32Array(stage.buffer, at, ASKED.WORDS)
  const said = asked.map((_, index) => index + 1)
  const seen: Int32Array[] = []
  homes.after = (call) => {
    if (call === "truncate") asked.set(said)
    if (call !== "mapping_resize") return
    // The first step reads them, and leaves them there.
    seen.push(asked.slice())
    asked.fill(0)
  }
  expect(program.resize(fd, GROWN)).toBe(0)
  expect(seen[0]).toEqual(said)
  hasGrown(file, 0)
})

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

/** What the page throws where it would have to wait. */
class WouldWait extends Error {}
/** So many bytes of a write are in front of the edge of a part, and as many behind it. */
const HALF = 100
/** Writes all of it as the page does: a call that has thrown is made again as it was, and a short one goes on behind its bytes. */
function writeOnPage({ program, fd }: Mappings, free: () => void): void {
  for (let done = 0; done < 2 * HALF;) {
    program.list([BUFFER + done, 2 * HALF - done])
    try {
      expect(program.write(fd)).toBe(0)
      done += program.moved!
    } catch (error) {
      if (!(error instanceof WouldWait) && !(error instanceof LockTaken)) throw error
      free()
    }
  }
}
/** Where the page finds somebody in its way, once the file is shorter than its position. It answers what lets it go on. */
const IN_THE_WAY: Readonly<Record<string, (file: Mappings) => () => void>> = {
  "the lock is taken": (file) => {
    const { h, homes } = file
    const { mutex } = h.other.kernel
    atStep(file, 1, () => {
      expect(mutex.tryTake()).toBe(true)
      homes.otherHolder = h.world.lockHolder
    })
    return () => {
      homes.otherHolder = 0
      mutex.drop()
    }
  },
  "the part is in use": ({ homes }) => {
    homes.refuses = () => Take.IN_USE
    homes.onWait = () => {
      throw new WouldWait()
    }
    return () => {
      homes.refuses = () => Take.HELD
    }
  },
}
for (const [what, stop] of Object.entries(IN_THE_WAY))
  inRust(`the page writes each byte once when its file gets shorter and ${what}`, () => {
    const file = two(2 * PART)
    const { h, homes, program, fd, resizeBeside } = file
    homes.maySleep = h.world.kernel.mutex.mayPark = false
    expect(program.seekTo(fd, PART - HALF)).toBe(0)
    program.fill(NEW, HALF)
    program.bytes.fill(NEW + 1, BUFFER + HALF, BUFFER + 2 * HALF)
    let free = (): void => {
      throw new Error("nobody is in the way")
    }
    // The first half is in the file, and its part is free again.
    homes.onFinish = () => {
      homes.onFinish = () => {}
      resizeBeside(0)
      const goOn = stop(file)
      free = () => {
        free = () => {
          throw new Error("somebody is in the way again")
        }
        goOn()
      }
    }
    writeOnPage(file, () => free())
    expect(file.size()).toBe(PART + HALF)
    // Whoever has made the file shorter has taken the first half away.
    expect(file.bytesAt(0, PART)).toEqual(filled(PART, 0))
    expect(file.bytesAt(PART, PART + HALF)).toEqual(filled(HALF, NEW + 1))
    homes.over()
  })

inRust("an allocation counts anew when somebody has cut the file between its steps", () => {
  const END = 2 * PART
  // This one has a page everywhere. A resize gives a mapped part all of its pages, so the second one isn't mapped.
  const written = mappedAt([0], END, { fill })
  for (const size of [0, SIZE]) {
    let hasCut = true
    let at = 1
    for (; hasCut; at++) {
      const file = one(PART)
      const { homes, program, fd, resizeBeside } = file
      let made = 0
      hasCut = false
      homes.after = (name) => {
        const isHeld = homes.log.lastIndexOf("take") > homes.log.lastIndexOf("finish")
        if (name !== "allocate" || isHeld || ++made !== at) return
        // The last step of all is no step between two.
        hasCut = file.size() < END
        if (hasCut) resizeBeside(size)
      }
      expect(program.allocate(fd, 0, END)).toBe(0)
      expect(file.size()).toBe(END)
      // The last time nobody has cut it.
      const kept = hasCut ? size : PART
      expect(file.bytesAt(0, kept)).toEqual(filled(kept, OLD))
      expect(file.bytesAt(kept, END)).toEqual(filled(END - kept, 0))
      expect(leftOf(file)).toBe(leftOf(written))
      homes.over()
    }
    // At least the first time somebody has.
    expect(at).toBeGreaterThan(2)
  }
})

/** So many pages that one step can't free them. */
const LONG_SIZE = (STEP_PAGES + 128) * PAGE
function fill(h: Hand, fd: number, size: number): void {
  const program = new Program(h)
  program.fill(OLD, PART)
  program.list([BUFFER, PART])
  for (let at = 0; at < size; at += PART) expect(program.writeAt(fd, at)).toBe(0)
}
function long(): Mappings {
  const h = new Hand(false).with(makeWorld(false, 1024))
  return mappedAt([0, PART], LONG_SIZE, { h, fill })
}
for (const [name, cut] of Object.entries(CUTS))
  inRust(`${name} empties a long file with two mapped parts`, () => {
    for (const isInUse of [false, true]) {
      const file = long()
      const waited = isInUse ? allInUse(file) : []
      expect(cut(file)).toBe(0)
      expect(waited).toEqual(isInUse ? file.parts.map(({ part }) => part) : [])
      expect(file.size()).toBe(0)
      file.homes.over()
      growsClean(file)
    }
  })
for (const name of ["ftruncate", "truncate"])
  inRust(`${name} that finds the lock taken at a length in between is not over`, () => {
    // Free again as soon as the call has seen it, or only after the call.
    for (const isShort of [true, false]) {
      const cut = CUTS[name]!
      const file = long()
      const { h, homes } = file
      const { kernel, at, tasks } = h.world
      // `h.other` still has the tables that the hand began with.
      const { mutex } = newWorker(kernel.memory, at, OTHER, tasks).kernel
      const drop = (): void => {
        homes.otherHolder = 0
        mutex.drop()
      }
      let between = 0
      homes.maySleep = kernel.mutex.mayPark = false
      atStep(file, CUT_STEP, () => {
        expect(mutex.tryTake()).toBe(true)
        homes.otherHolder = h.world.lockHolder
      })
      atStep(file, CUT_STEP + 1, () => {
        if (!isShort) return
        drop()
        between = file.size()
      })
      if (!isShort) {
        expect(() => cut(file)).toThrow(LockTaken)
        drop()
        between = file.size()
      }
      expect(cut(file)).toBe(0)
      expect(between).toBeGreaterThan(0)
      expect(between).toBeLessThan(LONG_SIZE)
      expect(file.size()).toBe(0)
      growsClean(file)
    }
  })
