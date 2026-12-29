import { afterAll, expect, test } from "bun:test"
import { addedTo } from "../../../kernel/core-install.ts"
import { brokenRules } from "../audit/rules.ts"
import {
  DentryField as D, Head, InodeField as I, LineWord, LockKind, ModuleRows as R,
  P, PROC_BASE, T, TERMINAL_BASE, TerminalRow,
} from "../core.ts"
import { chooseForFile } from "../scene.ts"
import { makeWorld } from "../world.ts"

await chooseForFile(afterAll)

test("a lock needs a live owner and a place in the total", () => {
  const { kernel, words } = makeWorld()
  const { locks } = addedTo(kernel)
  expect(locks.audit()).toEqual([])
  words[R.LOCK_BASE + R.Lock.Kind] = LockKind.PROCESS
  words[R.LOCK_BASE + R.Lock.Inode] = 12
  expect(locks.audit()).toEqual(["a lock on 12 is of nobody", "1 locks, 0 noted"])
})

test("a kept FIFO needs an open file", () => {
  const { kernel, words } = makeWorld()
  const { fifos } = addedTo(kernel)
  expect(fifos.audit()).toEqual([])
  words[R.FIFO_BASE + R.Fifo.Inode] = 7
  expect(fifos.audit()).toEqual(["FIFO 0 is kept, but nobody has it open"])
})

test("an epoll counts its watches and checks both ends of its ready list", () => {
  const { kernel, words } = makeWorld()
  const { epolls } = addedTo(kernel)
  expect(epolls.audit()).toEqual([])
  words[R.EPOLL_BASE + R.Epoll.State] = 1
  words[R.EPOLL_BASE + R.Epoll.Count] = 1
  words[R.EPOLL_BASE + R.Epoll.FirstReady] = 1
  expect(epolls.audit()).toEqual([
    "epoll 0 counts 1 of 0", "epoll 0 has a broken list", "epoll 0 ends in the wrong place",
  ])
})

test("the terminal audit checks slave counts and signed ring distances", () => {
  const { kernel, words } = makeWorld()
  const { terminals } = addedTo(kernel)
  expect(terminals.audit()).toEqual([])
  words[TERMINAL_BASE + T.State] = 1
  words[TERMINAL_BASE + TerminalRow.Slaves] = 1
  words[TERMINAL_BASE + T.Rules + LineWord.RawTail] = 1
  expect(terminals.audit()).toEqual([
    "terminal 0: 1 files noted, 0 open",
    "terminal 0: waiting -1, visible 0, room 32768, readable 0",
  ])
})

test("the inotify audit accounts for names, requested changes and watches", () => {
  const { kernel, words, store } = makeWorld()
  const { watches } = addedTo(kernel)
  expect(watches!.audit()).toEqual([])
  words[R.WATCHING_BASE + R.Watching.Names] = 1
  words[R.WATCHING_BASE + R.Watching.Count] = 1
  store[Head.WATCHED] = 1
  expect(watches!.audit()).toEqual([
    "names of files are kept, and nobody watches",
    "changes 1 noted, 0 wanted",
    "1 watches on files noted, 0 there, 0 leaving",
  ])
})

test("isolation checks report a missing parent and a forbidden directory entry", () => {
  const world = makeWorld()
  const {kernel, files, at, words, tasks, store} = world
  const {slot}=tasks[0]!
  const dir = world.rowOf("/home")
  const name = store[at.inode + dir * I.WORDS + I.FIRST]!
  expect(name).toBeGreaterThan(0)
  const entry = at.dentry + name * D.WORDS
  words[PROC_BASE + slot * P.WORDS + P.Parent] = at.processes
  store[entry+D.LENGTH] = 1
  store[entry+D.NAME] = "/".charCodeAt(0)
  const broken=brokenRules(kernel,files)
  expect(broken).toContain(`P3: process row ${slot} has parent ${at.processes}, which does not live`)
  expect(broken).toContain(`S1: name ${name} is "/"`)
})
