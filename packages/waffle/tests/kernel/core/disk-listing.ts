/**
 * Listings of a directory whose names are partly only on the disk. The disk Worker answers each part, and every answer is compared with a
 * plain list, whoever makes, renames and removes names meanwhile, and whoever asks and is gone before it can read.
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/disk-listing.ts [CASE...]`, with `SEED` for other random calls.
 */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { Signal } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import type { PagesInRust } from "../../../kernel/core/disk/pages.ts"
import { ActsAs, Leaving } from "../../../kernel/core/shared-numbers.ts"
import { Errno, OpenFlag } from "../../../kernel/tables/files.ts"
import { fileAt, Head, InodeField as I } from "../../../kernel/tables/store.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { linksBehind } from "../../../store/disk/saved-names.ts"
import { endDisk } from "../../../../../lab/combined/core/stops.ts"
import { stopClock } from "../world.ts"
import { DIRECTORY, Folder } from "./away-folder.ts"
import { coreNamed } from "./builds.ts"
import { Dice } from "./dice.ts"
import { CREATE, isLeftOutIn, isSaved, PAGE } from "./disk-volume.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, runCases } from "./findings.ts"
import { AfterSave, inSave } from "./listing-save.ts"
import { KINDS, ListedFolder, MOST_ROOM } from "./listed-folder.ts"
import { namesIn } from "./listed-names.ts"
import { OwnPage } from "./own-page.ts"
import { BUFFER, Program } from "./program.ts"
import { fillAt, mkdir, rmdir, unlink } from "./programs.ts"
import { childOf, secondThread } from "./relatives.ts"
import { cacheOf, chooseCore } from "./version.ts"

const SEED = Number(process.env.SEED ?? 1)
const SEEDS = 4
/** Buffers of programs: some have less room than a step of the kernel gives, one as much, and some more. */
const ROOMS = [300, 1000, 4096, AREA.STAGE_BYTES, AREA.STAGE_BYTES + 1, 20_000, MOST_ROOM] as const
/** So many names have several answers in the largest buffer. */
const MANY = 900
/** The question is never read. */
class Gone extends Error {}
function isGone(call: () => unknown): boolean {
  try {
    call()
    return false
  } catch (error) {
    if (error instanceof Gone) return true
    throw error
  }
}

/** One thing that somebody does beside the listing. */
function changes(all: ListedFolder, dice: Dice): void {
  const { here, folder } = all
  const names = Array.from(here)
  const files = names.filter((name) => all.names.get(name)!.type === KINDS[0]![0])
  const acts: readonly (() => void)[] = [
    () => void all.add(dice.below(KINDS.length), dice.below(200)),
    () => void all.add(dice.below(KINDS.length)),
    () => names.length > 0 && all.remove(dice.of(names)),
    () => names.length > 0 && all.rename(dice.of(names)),
    () => files.length > 1 && all.rename(files[0]!, files.at(-1)),
    () => all.f.equal("a save", all.disk.commit(), 0),
    () => folder.letPagesGo(),
    () => folder.make(),
  ]
  dice.of(acts)()
}
/** A plain list, and a listing in parts of any size, between which names come and go. */
function besideAList(f: Findings, looks: number): void {
  for (let seed = SEED; seed < SEED + SEEDS && f.wrong.length === 0; seed++) {
    const dice = new Dice(seed)
    const all = new ListedFolder(f, 150, { limits: { listedAtOnce: looks }, dice })
    let next = 0
    for (let step = 0; step < 300 && f.wrong.length === 0; step++) {
      if (dice.below(3) > 0) changes(all, dice)
      else next = all.list(next, dice.of(ROOMS))
      if (step % 50 === 0) all.isRight(`seed ${seed}, step ${step}`)
    }
    all.listAll(AREA.STAGE_BYTES)
    f.equal("the last save", all.disk.commit(), 0)
    all.isRight(`seed ${seed}`)
    isSaved(f, all.folder.volume)
  }
}
/** Names come and go while the call waits for each of its parts. Those that are there all the time are in it once, and in order. */
function whileItWaits(f: Findings, looks: number): void {
  for (let seed = SEED; seed < SEED + SEEDS && f.wrong.length === 0; seed++) {
    const dice = new Dice(seed)
    const all = new ListedFolder(f, 300, { limits: { listedAtOnce: looks }, dice })
    for (let i = 0; i < 100; i++) all.add(dice.below(KINDS.length), dice.below(200))
    all.meanwhile = () => {
      for (let i = 0; i < 5; i++) changes(all, dice)
    }
    const before = new Set(all.names.keys())
    const got = all.call(0, MOST_ROOM)
    if (!(got instanceof Uint8Array)) return f.equal("the call", got, 0)
    const listed = namesIn(got)
    const what = `seed ${seed}`
    f.isTrue(`${what}: several parts, ${all.waits}`, all.waits > 2)
    const cookies = listed.map(({ cookie }) => cookie)
    f.isTrue(
      `${what}: in order, none twice`,
      cookies.every((cookie, i) => i === 0 || cookie > cookies[i - 1]!),
    )
    const last = cookies.at(-1)!
    const told = new Set(listed.map(({ name }) => name))
    const stayed = Array.from(all.names.values()).filter(
      ({ name, cookie }) => before.has(name) && cookie <= last,
    )
    const missing = stayed.filter(({ name }) => !told.has(name))
    f.equal(
      `${what}: names that were there all the time`,
      missing.map(({ name }) => name).join(" "),
      "",
    )
    all.isRight(what)
  }
}

/** How somebody who has asked is gone. Answers who has the same row after that. */
const GOES = {
  process: (all: ListedFolder) => {
    const first = childOf(all.h, all.h.task)
    return { first, end: () => all.kill(first), next: () => childOf(all.h, all.h.task) }
  },
  thread: (all: ListedFolder) => {
    const main = childOf(all.h, all.h.task)
    const first = secondThread(all.h, main)
    return { first, end: () => all.endThread(first), next: () => secondThread(all.h, main) }
  },
} as const
/** It is gone before the disk Worker answers, or after that. A name is removed, and the next one in the same row asks for the same. */
function nextInItsRow(f: Findings, who: keyof typeof GOES, isAnswered: boolean): void {
  const all = new ListedFolder(f, 100)
  const name = all.add()
  const { first, end, next } = GOES[who](all)
  const program = all.another(() => {
    if (isAnswered) all.serve()
    throw new Gone()
  }, first)
  f.isTrue(
    "it waits",
    isGone(() => program.readdir(all.fd)),
  )
  f.equal("it still asks", all.isAsked(first), !isAnswered)
  end()
  all.remove(name)
  if (!isAnswered) all.serve()
  const heir = next()
  f.equal("the row of the next one", heir.slot, first.slot)
  all.listAll(AREA.STAGE_BYTES, all.another(all.program.onPark, heir))
  all.serve()
  all.isRight("after that")
}
/**
 * No page is free but those that are kept for answers, and somebody has an answer there. Whoever asks then waits until that one has read
 * it, is stopped or is gone.
 */
function withAFullCache(f: Findings, how: "reads" | "stops" | "is killed"): void {
  const all = new ListedFolder(f, 300)
  const { h } = all
  const holder = childOf(h, h.task)
  const other = childOf(h, h.task)
  const asks = all.another(() => {
    all.serve()
    throw new Gone()
  }, other)
  const listsAgain = (): void => {
    all.serve()
    f.isTrue("now there is one", !all.isAsked(other))
    const again = all.another(all.program.onPark, other)
    all.listAll(AREA.STAGE_BYTES, again)
  }
  let woken = 0
  const first = all.another(() => {
    all.serve()
    f.isTrue("the first one has its answer", !all.isAsked(holder))
    f.isTrue(
      "the other one waits",
      isGone(() => asks.readdir(all.fd)),
    )
    f.isTrue("there is no answer for it", all.isAsked(other))
    woken = all.wakes
    if (how === "reads") return
    if (how === "is killed") all.kill(holder)
    else h.world.signals.kill(holder.pid, Signal.STOP)
    f.isTrue("the disk Worker is woken", all.wakes !== woken)
    listsAgain()
    if (how === "is killed") throw new Gone()
    h.world.signals.kill(holder.pid, Signal.CONT)
    first.onPark = all.program.onPark
  }, holder)
  all.withoutPages(() => {
    if (how === "is killed")
      f.isTrue(
        "it is gone",
        isGone(() => first.readdir(all.fd)),
      )
    else all.list(0, AREA.STAGE_BYTES, first)
    if (how === "reads") {
      f.isTrue("the disk Worker is woken", all.wakes !== woken)
      listsAgain()
    }
  })
  all.isRight("after that")
}

/** From now on the disk has nothing of the names to give. Answers what repairs it. */
function breaks(
  { disk: { index } }: ListedFolder,
  error = new Error("this place cannot be read"),
): () => void {
  const { tree } = index
  const { scanFile } = tree
  tree.scanFile = () => {
    throw error
  }
  return () => {
    tree.scanFile = scanFile
  }
}
/** What the page's own `readdir` answers at this cookie, without the names. */
const pageAsks = (page: OwnPage, handle: number, after: number): number | undefined =>
  page.rust.readdir(handle, after, () => true)
function openByPage(
  f: Findings,
  all: ListedFolder,
  step?: () => void,
): { page: OwnPage; handle: number } {
  const page = new OwnPage(all.h.world, step)
  const flags = OpenFlag.READ | OpenFlag.DIRECTORY
  const handle = page.rust.open(DIRECTORY, flags, 0, { acts: ActsAs.Itself })!
  f.isTrue("the page has it open", handle > 0)
  return { page, handle }
}

/** The page lists it in parts as a program does, but it goes away while it waits and makes the same call once more. */
function byThePage(f: Findings): void {
  const all = new ListedFolder(f, MANY)
  const { page, handle } = openByPage(f, all)
  const there = Array.from(all.names.keys())
  const listed: string[] = []
  let waits = 0
  const part = (after: number): number => {
    for (;;) {
      const next = page.rust.readdir(handle, after, (name) => listed.push(name) > 0)!
      if (next !== BLOCK) return next
      if (++waits > 2 * MANY) throw new Error("the page asks for ever")
      // It has a name of its own in between, and another one goes.
      if (waits % 2 === 0) all.add()
      if (waits % 3 === 0) all.remove(Array.from(all.here)[0]!)
      all.serve()
    }
  }
  let [parts, next] = [0, 0]
  do {
    next = part(next)
    parts++
    page.rust.over()
    if (next < 0) return f.equal("a part", next, 0)
  } while (next !== 0)
  f.isTrue(`several parts, ${parts}`, parts > 2)
  f.isTrue(`each asks once, ${waits} times`, waits <= parts)
  const old = listed.filter((name) => all.names.has(name) && !all.here.has(name))
  f.equal("names that were there all the time", old.join(" "), there.join(" "))
  f.equal("the handle", page.rust.close(handle), 0)
  all.isRight("after that")
}
/** A successful retry with no table must retire the previous part in this
 * program's answer row, even if that part came from a different directory. */
function tableBack(f: Findings, other: boolean): void {
  const all = new ListedFolder(f, 300)
  const { h, folder, disk } = all
  const { core, away, at } = folder.volume
  const program = new Program(h)
  program.onPark = () => all.serve()
  const room = 2000
  let cookie = 0
  if (other) {
    const path = "/other"
    f.equal("another directory", mkdir(h, path), 0)
    for (let i = 0; i < 300; i++) h.world.five.close(h.open(`${path}/other${i}`, CREATE))
    f.equal("the save", disk.commit(), 0)
    const row = h.world.rowOf(path)
    f.equal(
      "its names leave",
      core.letNamesGo(row, fileAt(all.w, at, row), 0).leaving,
      Leaving.Gone,
    )
    f.equal("its table", away.make(row), 0)
    f.equal("the other listing", program.readdir(h.open(path), room), 0)
  } else {
    cookie = all.list(0, room, program)
    f.isTrue("there is another part", cookie > 0)
  }
  const { onPark } = program
  let replaced = false
  program.onPark = () => {
    program.onPark = onPark
    f.equal("the table goes", folder.letTableGo(), Leaving.Gone)
    all.serve()
    folder.make()
    replaced = true
  }
  all.list(cookie, room, program)
  f.isTrue("the table came back before the reply was read", replaced)
  all.isRight("after the retry")
}

const cases: Cases = {
  "a new table cannot reuse the previous part of this listing": (f) => tableBack(f, false),
  "a new table cannot reuse an answer for another directory": (f) => tableBack(f, true),
  "a save answers a listing before the next part": (f) => inSave(f, AfterSave.NEXT),
  "a save answers a listing before a name is removed": (f) => inSave(f, AfterSave.REMOVED),
  "a save answers a listing before a rewind": (f) => inSave(f, AfterSave.REWIND),
  "a save answers a listing before another process gets the row": (f) =>
    inSave(f, AfterSave.REUSED),
  "a save answers a listing before a request for rows": (f) => inSave(f, AfterSave.ROOM),
  "a listing beside a plain list": (f) => besideAList(f, 256),
  "the same with few names in each hold of the lock": (f) => besideAList(f, 3),
  "names come and go while a long call waits": (f) => whileItWaits(f, 256),
  "the same with few names in each hold": (f) => whileItWaits(f, 3),
  "a name goes where the disk Worker looks at those in memory"(f) {
    const all = new ListedFolder(f, 10, { limits: { listedAtOnce: 4 } })
    const names = Array.from({ length: 20 }, () => all.add())
    const { core } = all.folder.volume
    const { namesBehind } = core
    let parts = 0
    core.namesBehind = (...given) => {
      const part = namesBehind.apply(core, given)
      const copy = { ...part, entries: part.entries.slice() }
      // The one at which it has looked last, so it has to begin anew. That one is in the answer all the same.
      if (++parts === 2) all.remove(names[7]!)
      return copy
    }
    const got = all.call(0, AREA.STAGE_BYTES)
    if (!(got instanceof Uint8Array)) return f.equal("the call", got, 0)
    f.equal("parts", parts, 3)
    const listed = namesIn(got).map(({ name }) => name)
    const wanted = [".", ".."].concat(Array.from({ length: 30 }, (_, i) => String(i)))
    f.equal("what it shows", listed.join(" "), wanted.join(" "))
    all.isRight("after that")
  },
  "a directory that is whole and has a table shows what it has shown before"(f) {
    const folder = new Folder(f, 5)
    const { h, disk } = folder.volume
    mkdir(h, `${DIRECTORY}/volume`)
    h.world.root.mount(`${DIRECTORY}/volume`, 16)
    const fd = h.open(DIRECTORY)
    const program = new Program(h)
    let waits = 0
    program.onPark = () => {
      waits++
      disk.serveLoads()
    }
    const list = (): string => {
      f.equal("the list", program.readdir(fd), 0)
      return program.bytes.slice(BUFFER, BUFFER + program.moved!).join()
    }
    const before = list()
    f.equal("it is in memory", waits, 0)
    folder.make()
    f.equal("with a table", list(), before)
    f.equal("it has asked", waits, 1)
  },
  "a removed directory that is still open lists nothing, with a table or without"(f) {
    const folder = new Folder(f, 3)
    const { h } = folder.volume
    folder.make()
    const fd = h.open(DIRECTORY)
    for (let i = 0; i < 3; i++) f.equal(`unlink ${i}`, unlink(h, `${DIRECTORY}/${i}`), 0)
    f.equal("rmdir", rmdir(h, DIRECTORY), 0)
    const program = new Program(h)
    f.equal("the list", program.readdir(fd), 0)
    f.equal("its bytes", program.moved, 0)
    f.equal("the save", folder.volume.disk.commit(), 0)
    f.equal("the list after the save", program.readdir(fd), 0)
    f.equal("its bytes then", program.moved, 0)
  },
  "the directory has lost its table when the disk Worker answers"(f) {
    const all = new ListedFolder(f, 50)
    let isLost = false
    all.meanwhile = () => {
      if (isLost) return
      isLost = true
      f.equal("the table goes", all.folder.letTableGo(), Leaving.Gone)
      // From here on all of its names have to come, and that is another question.
      all.waits = 0
    }
    all.listAll(AREA.STAGE_BYTES)
    f.equal("no table", all.folder.word(I.AWAY), 0)
    all.isRight("after that")
  },
  "a directory has no table when the disk Worker answers, and a new one before that is read"(f) {
    const all = new ListedFolder(f, 50)
    const { program, folder } = all
    const { onPark } = program
    program.onPark = () => {
      program.onPark = onPark
      f.equal("the table goes", folder.letTableGo(), Leaving.Gone)
      all.serve()
      folder.make()
    }
    all.listAll(AREA.STAGE_BYTES)
    f.isTrue("it has a table", folder.word(I.AWAY) > 0)
    all.isRight("after that")
  },
  "the tree gets what a save has taken before it is listed, and a program hears that it can't"(f) {
    const all = new ListedFolder(f, 50)
    const name = all.add()
    const { index } = all.disk
    const { apply } = index
    index.apply = () => {
      throw new Damaged("a node")
    }
    f.equal("the save", all.disk.commit(), -Errno.IO)
    f.equal("the call", all.call(0, 1000), Errno.IO)
    index.apply = apply
    const { cookie } = all.names.get(name)!
    const inTree = (): number => linksBehind(index, all.folder.file, cookie - 1, 1).length
    f.equal("the tree before the next one", inTree(), 0)
    all.listAll(AREA.STAGE_BYTES)
    f.equal("the tree after that", inTree(), 1)
    f.isWhole(all.h)
  },
  ...Object.fromEntries(
    (["process", "thread"] as const).flatMap((who) =>
      [false, true].map((isAnswered) => [
        `a ${who} is gone ${isAnswered ? "after" : "before"} its answer, and the next one in its row asks the same`,
        (f: Findings) => nextInItsRow(f, who, isAnswered),
      ]),
    ),
  ),
  "without free pages one waits for the other, which reads": (f) => withAFullCache(f, "reads"),
  "without free pages one waits for the other, which stops": (f) => withAFullCache(f, "stops"),
  "without free pages one waits for the other, which is killed": (f) =>
    withAFullCache(f, "is killed"),
  "saved pages leave for an answer when somebody still has to read the kept ones"(f) {
    const all = new ListedFolder(f, 300)
    const { h } = all
    const filler = h.open("/filler", CREATE)
    for (let i = 0; i < 20; i++) f.equal("the write", fillAt(h, filler, i * PAGE, PAGE), 0)
    f.equal("the save", all.disk.commit(), 0)
    const [first, second] = [childOf(h, h.task), childOf(h, h.task)]
    const other = all.another(() => {
      // In the middle of a save, so no other one can make room for it.
      all.disk.serveLoads(false)
      f.isTrue("the first one still has its own", !all.isAsked(first))
      if (all.isAsked(second)) throw new Error("it waits for the other one")
    }, second)
    const holder = all.another(() => {
      all.serve()
      all.list(0, AREA.STAGE_BYTES, other)
    }, first)
    all.withNoneFree(() => void all.list(0, AREA.STAGE_BYTES, holder))
    all.isRight("after that")
  },
  "two programs have their answers at once, and each reads its own"(f) {
    const all = new ListedFolder(f, 300)
    const first = all.program.by!
    const second = childOf(all.h, all.h.task)
    const other = all.another(() => {
      all.serve()
      f.isTrue("both have an answer", !all.isAsked(first) && !all.isAsked(second))
    }, second)
    // That one is short, and lies in front of the other one.
    all.program.onPark = () => void all.list(280, AREA.STAGE_BYTES, other)
    all.list(0, AREA.STAGE_BYTES)
    all.isRight("after that")
  },
  "an answer stays until it is read, and leaves for others when nobody will"(f) {
    const all = new ListedFolder(f, 300)
    const { folder } = all
    const cache = cacheOf<PagesInRust>(all.disk)
    folder.letPagesGo()
    const { free } = folder
    const asks = childOf(all.h, all.h.task)
    const program = all.another(() => {
      all.serve()
      throw new Gone()
    }, asks)
    f.isTrue(
      "it has an answer",
      isGone(() => program.readdir(all.fd)),
    )
    const taken = free - folder.free
    f.isTrue(`that has ${taken} pages`, taken > 0)
    f.isTrue("they stay", !cache.hasRoom(free))
    f.isTrue("whoever needs them waits", cache.keepsSome)
    all.kill(asks)
    f.isTrue("then they leave", cache.hasRoom(free))
    f.equal("free pages", folder.free, free)
    all.isRight("after that")
  },
  "the page lists it in parts, and names come and go between its tries": byThePage,
  "the page reads an answer that comes at any step of the call that asks"(f) {
    const all = new ListedFolder(f, MANY)
    const { page, handle } = openByPage(f, all, () => {
      if (all.w[Head.LOCK] === 0) all.disk.serveLoads()
    })
    const { core } = all.folder.volume
    const { putAnswer } = core
    let answers = 0
    core.putAnswer = (...given) => {
      answers++
      return putAnswer.apply(core, given)
    }
    f.isTrue("the call gives the first part", pageAsks(page, handle, 0)! > 0)
    f.equal("answers", answers, 1)
    page.rust.over()
    f.equal("the handle", page.rust.close(handle), 0)
    all.isRight("after that")
  },
  "an answer that the page never read is not for another part"(f) {
    const all = new ListedFolder(f, 300)
    const { page, handle } = openByPage(f, all)
    f.equal("it waits", pageAsks(page, handle, 0), BLOCK)
    all.serve()
    f.equal("another part", pageAsks(page, handle, 280), BLOCK)
    all.serve()
    const listed: string[] = []
    const add = (name: string): boolean => listed.push(name) > 0
    f.equal("that one", page.rust.readdir(handle, 280, add), 0)
    const behind = Array.from(all.names.values()).filter(({ cookie }) => cookie > 280)
    f.equal("its names", listed.join(" "), behind.map(({ name }) => name).join(" "))
    page.rust.over()
    f.equal("the handle", page.rust.close(handle), 0)
  },
  "an error that the page never heard of is not about another part"(f) {
    const all = new ListedFolder(f, 300)
    const { page, handle } = openByPage(f, all)
    f.equal("it waits", pageAsks(page, handle, 0), BLOCK)
    const repair = breaks(all)
    all.serve()
    repair()
    f.equal("another part", pageAsks(page, handle, 280), BLOCK)
    all.serve()
    f.equal("that one", pageAsks(page, handle, 280), 0)
    f.equal("the handle", page.rust.close(handle), 0)
  },
  "a program hears that the disk cannot be read, also when it has listed some names"(f) {
    const all = new ListedFolder(f, MANY)
    let left = 2
    all.meanwhile = () => {
      if (left-- === 0) breaks(all)
    }
    f.equal("the call", all.call(0, MOST_ROOM), Errno.IO)
    f.equal("how often it has asked", all.waits, 3)
    f.equal("the next one", all.call(0, 1000), Errno.IO)
  },
  "the disk ends at a name twice, and everybody else goes on"(f) {
    const all = new ListedFolder(f, 10)
    breaks(all, new HandleLost("a test"))
    let ends = 0
    all.program.onPark = () => {
      try {
        all.serve()
      } catch (error) {
        if (!(error instanceof HandleLost)) throw error
        ends++
      }
    }
    f.equal("the call", all.call(0, 1000), Errno.IO)
    f.equal("how often the disk has ended", ends, 2)
  },
  "the disk ends at one part, and then at another one, which is tried again"(f) {
    const all = new ListedFolder(f, 300)
    const first = childOf(all.h, all.h.task)
    const isLost = (): boolean => {
      try {
        all.serve()
        return false
      } catch (error) {
        if (error instanceof HandleLost) return true
        throw error
      }
    }
    const gone = all.another(() => {
      const repair = breaks(all, new HandleLost("a test"))
      f.isTrue("the disk has ended", isLost())
      repair()
      throw new Gone()
    }, first)
    f.isTrue(
      "it waits",
      isGone(() => gone.readdir(all.fd)),
    )
    all.kill(first)
    const heir = childOf(all.h, all.h.task)
    f.equal("the row of the next one", heir.slot, first.slot)
    const next = all.another(() => {
      const repair = breaks(all, new HandleLost("a test"))
      f.isTrue("the disk has ended again", isLost())
      repair()
      all.serve()
    }, heir)
    all.list(280, AREA.STAGE_BYTES, next)
    all.isRight("after that")
  },
  "nobody waits for a disk Worker that is gone"(f) {
    const all = new ListedFolder(f, 300)
    all.add()
    all.program.onPark = () => {
      all.serve()
      // With an answer that nobody has read, and with pages for one more table.
      f.isTrue("pages for a table", all.folder.volume.core.expectAway(4) > 0)
      endDisk(all.h.world)
      f.isWhole(all.h)
      all.program.onPark = () => {
        throw new Error("it waits for nobody")
      }
    }
    f.equal("who has waited", all.call(0, 1000), Errno.IO)
    f.equal("who asks after that", all.call(0, 1000), Errno.IO)
    f.isWhole(all.h)
  },
}

const chosen = coreNamed(process.env.LAB_CORE)
stopClock()
await chooseCore(chosen, coreFile)
await runCases(cases, isLeftOutIn(chosen))
