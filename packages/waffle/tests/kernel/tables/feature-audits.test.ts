import { afterAll, expect, test } from "bun:test"
import { isolationRules } from "../audit/isolation.ts"
import { holderOf, LockKeeper } from "../lock-keeper.ts"
import { brokenRules, brokenRulesIn, brokenRulesLocked } from "../audit/rules.ts"
import { Change, InotifyState } from "../../../kernel/tables/watches.ts"
import {
  DentryField as D,
  stayBit,
  stayWord,
  Head,
  InodeField as I,
} from "../../../kernel/tables/store.ts"
import { F, FILE_BASE, WORD_BYTES, P, PROC_BASE, T } from "../../../kernel/tables/layout.ts"
import { Kind } from "../../../kernel/tables/kinds.ts"
import { L as LineWord, Y as TerminalRow } from "../../../kernel/tables/terminal.ts"
import { LockKind } from "../../../kernel/tables/file-locks.ts"
import { ModuleRows as R, TERMINAL_BASE } from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"
import { auditFifos, auditLocks } from "../audit/features.ts"
import { auditEpolls } from "../audit/epolls.ts"
import { auditTerminals } from "../audit/terminals.ts"
import { auditWatches } from "../audit/watches.ts"

await chooseForFile(afterAll)

test("a lock needs a live owner and a place in the total", () => {
  const { kernel, words } = makeWorld()
  expect(auditLocks(kernel)).toEqual([])
  words[R.LOCK_BASE + R.Lock.Kind] = LockKind.PROCESS
  words[R.LOCK_BASE + R.Lock.Inode] = 12
  expect(auditLocks(kernel)).toEqual(["a lock on 12 is of nobody", "1 locks, 0 noted"])
})

test("a kept FIFO needs an open file", () => {
  const { kernel, words } = makeWorld()
  expect(auditFifos(kernel)).toEqual([])
  words[R.FIFO_BASE + R.Fifo.Inode] = 7
  expect(auditFifos(kernel)).toEqual(["FIFO 0 is kept, but nobody has it open"])
})

test("an epoll counts its watches and checks both ends of its ready list", () => {
  const { kernel, words } = makeWorld()
  expect(auditEpolls(kernel)).toEqual([])
  words[R.EPOLL_BASE + R.Epoll.State] = 1
  words[R.EPOLL_BASE + R.Epoll.Count] = 1
  words[R.EPOLL_BASE + R.Epoll.FirstReady] = 1
  expect(auditEpolls(kernel)).toEqual([
    "epoll 0 counts 1 of 0",
    "epoll 0 has a broken list",
    "epoll 0 ends in the wrong place",
  ])
})

test("each open file counts its watches", () => {
  const { kernel, words } = makeWorld()
  const [file, other] = [30, 31]
  const count = (row: number): number => FILE_BASE + row * F.WORDS + F.Watches
  words[R.EPOLL_BASE + R.Epoll.State] = 1
  words[R.EPOLL_BASE + R.Epoll.Count] = 2
  for (const watch of [0, 1]) {
    const row = R.WATCH_BASE + watch * R.Watch.WORDS
    words[row + R.Watch.Epoll] = 1
    words[row + R.Watch.File] = file
  }
  for (const row of [file, other]) words[FILE_BASE + row * F.WORDS + F.Kind] = Kind.EVENT
  words[count(file)] = 2
  expect(auditEpolls(kernel)).toEqual([])
  words[count(file)] = 1
  words[count(other)] = 1
  expect(auditEpolls(kernel)).toEqual([
    `file ${file} counts 1 of 2 watches`,
    `file ${other} counts 1 of 0 watches`,
  ])
})

test("the terminal audit checks slave counts and signed ring distances", () => {
  const { kernel, words } = makeWorld()
  expect(auditTerminals(kernel)).toEqual([])
  words[TERMINAL_BASE + T.State] = 1
  words[TERMINAL_BASE + TerminalRow.Slaves] = 1
  words[TERMINAL_BASE + T.Rules + LineWord.RawTail] = 1
  expect(auditTerminals(kernel)).toEqual([
    "terminal 0: 1 files noted, 0 open",
    "terminal 0: waiting -1, visible 0, room 32768, readable 0",
  ])
})

test("the inotify audit accounts for names, requested changes and watches", () => {
  const { kernel, words, store } = makeWorld()
  expect(auditWatches(kernel)).toEqual([])
  words[R.WATCHING_BASE + R.Watching.Names] = 1
  words[R.WATCHING_BASE + R.Watching.Count] = 1
  store[Head.WATCHED] = 1
  expect(auditWatches(kernel)).toEqual([
    "names of files are kept, and nobody watches",
    "changes 1 noted, 0 wanted",
    "1 watches on files noted, 0 there, 0 leaving",
  ])
})

test("isolation checks report a missing parent and a forbidden directory entry", () => {
  const world = makeWorld()
  const { kernel, files, at, words, tasks, store } = world
  const { slot } = tasks[0]!
  const dir = world.rowOf("/home")
  const name = store[at.inode + dir * I.WORDS + I.FIRST]!
  expect(name).toBeGreaterThan(0)
  const entry = at.dentry + name * D.WORDS
  words[PROC_BASE + slot * P.WORDS + P.Parent] = at.processes
  store[entry + D.LENGTH] = 1
  store[entry + D.NAME] = "/".charCodeAt(0)
  const broken = brokenRules(kernel, files)
  expect(broken).toContain(
    `P3: process row ${slot} has parent ${at.processes}, which does not live`,
  )
  expect(broken).toContain(`S1: name ${name} is "/"`)
})

test("the epoll audit terminates when a ready watch points to itself", () => {
  const { kernel, words } = makeWorld()
  words[R.EPOLL_BASE + R.Epoll.State] = 1
  words[R.EPOLL_BASE + R.Epoll.FirstReady] = 1
  words[R.WATCH_BASE + R.Watch.IsReady] = 1
  words[R.WATCH_BASE + R.Watch.NextReady] = 1
  words[R.WATCH_BASE + R.Watch.PreviousReady] = 1
  expect(auditEpolls(kernel)).toContain("epoll 0 has a cyclic ready list")
})

test("a watch can leave its file before its owner, and an owner cycle is reported", () => {
  const { kernel, words, at } = makeWorld()
  const row = at.blockBytes / WORD_BYTES
  words[R.WATCHING_BASE + R.Watching.Blocks] = 1
  words[R.WATCHING_BASE + R.Watching.Count] = 1
  words[R.INOTIFY_BASE + R.Inotify.State] = InotifyState.DESCRIPTOR
  words[R.INOTIFY_BASE + R.Inotify.Watches] = 1
  words[row + R.FileWatch.Owner] = 1
  expect(auditWatches(kernel)).toEqual([])
  words[row + R.FileWatch.Next] = 1
  expect(auditWatches(kernel)).toContain("inotify 0 has a cyclic list")
})

test("the simulator reads the same isolation diagnostics without a kernel, and the live check returns the lock", () => {
  const { kernel, files, at, words, tasks } = makeWorld()
  const slot = tasks[0]!.slot
  words[PROC_BASE + slot * P.WORDS + P.Critical] = -1
  const wrong = brokenRulesIn(kernel.memory, at)
  expect(wrong).toEqual(brokenRules(kernel, files))
  const message = `P9: process row ${slot} is to end by 0, depth -1`
  expect(wrong).toContain(message)
  const lock = new LockKeeper(kernel, kernel.worker)
  lock.take()
  expect(brokenRulesLocked(kernel, { memory: kernel.memory, at, w: files.w, lock })).toContain(
    message,
  )
  expect(holderOf(kernel)).toBe(0)
})

test("an inotify cannot replace its last watch with a link outside the tables", () => {
  const world = makeWorld()
  const { kernel, words, at, store } = world
  const first = at.blockBytes / WORD_BYTES
  const last = first + R.FileWatch.WORDS
  const ino = world.rowOf("/home")
  words[R.WATCHING_BASE + R.Watching.Blocks] = 1
  words[R.WATCHING_BASE + R.Watching.Count] = 2
  words[R.INOTIFY_BASE + R.Inotify.State] = InotifyState.DESCRIPTOR
  words[R.INOTIFY_BASE + R.Inotify.Watches] = 1
  words[first + R.FileWatch.Owner] = 1
  words[first + R.FileWatch.Next] = 2
  words[last + R.FileWatch.Owner] = 1
  words[last + R.FileWatch.Inode] = ino
  words[R.WATCH_LIST_BASE + (ino & (R.WATCH_LISTS - 1))] = 2
  store[stayWord(at, ino)]! |= stayBit(ino)
  store[Head.WATCHED] = Change.GONE
  expect(auditWatches(kernel)).toEqual([])
  words[first + R.FileWatch.Next] = -2147483648
  expect(auditWatches(kernel)).toContain("inotify 0 does not own watch -2147483648")
})

test("F1 accepts every module file kind and reports a gap in the kind numbers", () => {
  const { kernel, files, words } = makeWorld()
  const unknown = (): string[] =>
    isolationRules(kernel, files, true).filter((line) => line.startsWith("F1:"))
  for (const kind of Object.values(Kind)) {
    if (typeof kind !== "number") continue
    words[FILE_BASE + F.Kind] = kind
    expect(unknown()).toEqual([])
  }
  words[FILE_BASE + F.Kind] = 3
  expect(unknown()).toEqual(["F1: file row 0 is of kind 3"])
})

test("a live audit that throws still gives the lock back", () => {
  const { kernel, files, at } = makeWorld()
  const unreadable = {
    at,
    get words(): Int32Array {
      throw new Error("cannot read the kernel")
    },
  }
  const lock = new LockKeeper(kernel, kernel.worker)
  lock.take()
  expect(() =>
    brokenRulesLocked(unreadable, { memory: kernel.memory, at, w: files.w, lock }),
  ).toThrow("cannot read the kernel")
  expect(holderOf(kernel)).toBe(0)
})
