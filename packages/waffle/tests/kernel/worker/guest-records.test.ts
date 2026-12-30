/**
 * Calls that take names, records and places for their answers. Each is made while a second thread changes all that has been read, and
 * has to do what the program had asked for: its bytes come back, and the system has changed as another program sees it. An address
 * that is not in the memory is refused, and then nothing has changed.
 */
import { afterAll, expect, test } from "bun:test"
import {
  type ExecRequest,
  FileActionKind,
  type SpawnRequest,
  type StringBlock,
} from "../../../kernel/abi/calls.ts"
import { toBits } from "../../../kernel/abi/process.ts"
import { FOLLOW, STAT_BYTES } from "../../../kernel/abi/file-calls.ts"
import { Sub } from "../../../kernel/abi/poll-wire.ts"
import {
  Clock,
  Open,
  PATH_MAX,
  RIGHT_READ,
  RIGHT_WRITE,
  Signal,
  SignalMode,
  Whence,
} from "../../../kernel/abi/wire.ts"
import { failureOf, Kind, type Part, SHAPES } from "../../../kernel/lane/shapes.ts"
import { Ctl, Flag } from "../../../kernel/tables/events.ts"
import { LockMode } from "../../../kernel/tables/file-locks.ts"
import { Access, Errno, P } from "../../../kernel/tables/layout.ts"
import { Ready } from "../../../kernel/tables/process.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { Making } from "../../../kernel/core/making.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { Command } from "../core/added.ts"
import { isInRust } from "../core/files.ts"
import { holdsTime } from "../core/findings.ts"
import { putQuestions, toRead } from "../core/polling.ts"
import { chooseForFile } from "../scene.ts"
import { AT_CWD, idle, makeWorld, newWorker, OTHER, USERS } from "../world.ts"
import type { Args } from "./guest-reads.ts"
import {
  AGAIN,
  type Case,
  CASES,
  EPOLL_BYTES,
  epollEvent,
  FAULT,
  FS,
  HERE,
  holdsBack,
  HUP,
  INFO_BYTES,
  INTR,
  INVAL,
  NAMES,
  NAMETOOLONG,
  NET,
  NOENT,
  NOTEMPTY,
  NS,
  OUTSIDE,
  OWN_MEMORY,
  PASSWD,
  PROC,
  Records,
  terminal,
  USR1,
  USR1_NUMBER,
  WASI,
  wordsIn,
} from "./guest-records.ts"

await chooseForFile(afterAll)
/** With the core in TypeScript nothing runs beside a program. */
const inRust = test.skipIf(!isInRust())

/** What a preparation, or a look at what has come of a call, needs beside the calls of the cases. */
const HELPERS = [
  `${FS}.inotify_init1`,
  `${FS}.getcwd`,
  `${FS}.fd_flock`,
  `${PROC}.itimer_get`,
  `${PROC}.timerfd_create`,
  `${PROC}.epoll_create1`,
  `${PROC}.epoll_pwait`,
  `${PROC}.eventfd`,
  `${PROC}.sigsuspend`,
  `${PROC}.sigtimedwait`,
  `${PROC}.clock_nanosleep`,
  `${PROC}.exec`,
  `${PROC}.spawn`,
  `${FS}.path_access`,
  `${NET}.listen`,
  `${NET}.recvfrom`,
  `${WASI}.fd_write`,
  `${PROC}.tty_open_peer`,
]
const IMPORTS = Array.from(new Set(CASES.map(({ name }) => name).concat(HELPERS)))
const titleOf = ({ name, what }: Case): string => (what ? `${name} ${what}` : name)

for (const one of CASES)
  inRust(`${titleOf(one)}, while what it has read changes`, () =>
    holdsTime(() => {
      const { name, given } = one
      const s = new Records(IMPORTS)
      const { args, through = [], answer = 0, tells, leaves } = given(s)
      expect(tells()).not.toEqual(leaves)
      const outcome = s.reads.call(name, args, { through })
      const left = outcome.reached.filter((call) => call.startsWith("slow."))
      expect({ answer: outcome.answer, left, faults: s.faults() }).toEqual({
        answer,
        left: [],
        faults: [],
      })
      expect(tells()).toEqual(leaves)
    }),
  )

/** The first number may be in its place before the second one has none. */
const TWO_ANSWERS: ReadonlySet<string> = new Set(
  ["args_sizes_get", "environ_sizes_get"].map((name) => `${WASI}.${name}`),
)
/** Which arguments are addresses. No other argument is as large. */
function pointersIn(s: Records, args: Args): readonly number[] {
  const at = new Set(s.args.leadTo(args, []).map((part) => part.at))
  return args.flatMap((value, i) => (typeof value === "number" && at.has(value) ? [i] : []))
}
function refusedIn(s: Records, name: string, args: Args): ReturnType<Records["refused"]> {
  const { answer, changes } = s.refused(name, args)
  return {
    answer,
    changes: changes.filter((change) => !TWO_ANSWERS.has(name) || change !== OWN_MEMORY),
  }
}
for (const one of CASES)
  inRust(`${titleOf(one)}, with an address outside the memory`, () => {
    const { name, given, errno = FAULT } = one
    const s = new Records(IMPORTS, false)
    const { args } = given(s)
    const pointers = pointersIn(s, args)
    expect(pointers.length).toBeGreaterThan(0)
    const refusal = { answer: failureOf(name, errno), changes: [] }
    for (const i of pointers)
      for (const address of OUTSIDE)
        expect({ i, address, ...refusedIn(s, name, args.with(i, address)) }).toEqual({
          i,
          address,
          ...refusal,
        })
  })

// Names

/** It changes nothing, so it isn't among the cases, which look at what a call leaves. */
const ACCESS = `${FS}.path_access`
const asksForPasswd = (s: Records): Args => [AT_CWD, ...s.path(PASSWD), 4, FOLLOW]
inRust("access says what the mode of the named file allows", () => {
  const [, owner] = USERS
  const [READS, RUNS] = [4, 1]
  for (const [path, how, answer] of [
    [PASSWD, READS, 0],
    ["/etc/shadow", READS, Errno.ACCES],
    [PASSWD, RUNS, Errno.ACCES],
    ["/bin/tool", RUNS, 0],
    ["/etc/none", READS, NOENT],
  ] as const) {
    const world = makeWorld()
    world.seat.proc = world.tasks[1]!
    const s = new Records(IMPORTS, true, world)
    expect(owner.uid).toBeGreaterThan(0)
    const outcome = s.reads.call(ACCESS, [AT_CWD, ...s.path(path), how, FOLLOW])
    expect([path, how, outcome.answer]).toEqual([path, how, answer])
  }
})
inRust("access with a path outside the memory is refused", () => {
  const s = new Records(IMPORTS, false)
  const args = asksForPasswd(s)
  for (const address of OUTSIDE)
    expect([address, s.refused(ACCESS, args.with(1, address))]).toEqual([
      address,
      { answer: failureOf(ACCESS, FAULT), changes: [] },
    ])
})
inRust("a directory with something in it stays", () => {
  const s = new Records(IMPORTS)
  const args = [AT_CWD, ...s.path("/list")]
  expect(s.reads.call(`${WASI}.path_remove_directory`, args).answer).toBe(NOTEMPTY)
  expect(s.world.root.names("/list").map(({ name }) => name)).toEqual(["seen"])
})
/** The bytes that are there when a second thread has changed all of these. None of them is a slash or a zero. */
const flipped = (bytes: Uint8Array): Uint8Array => bytes.map((byte) => byte ^ 0xff)
inRust(
  "a program that changes a path finds each time the file that the path named, and so do others",
  () => {
    const s = new Records(IMPORTS)
    const { by } = s.world
    const make = (path: Uint8Array, size: number): void => {
      const rights = RIGHT_READ | RIGHT_WRITE
      const given = [AT_CWD, 0, path, Open.CREAT, rights, 0, 0, 0o644, undefined] as const
      expect(by.call(s.task, "path_open_mode", ...given)).toBe(0)
      expect(by.call(s.task, "path_truncate", AT_CWD, path, size)).toBe(0)
    }
    for (let i = 0; i < 20; i++) {
      const text = `/open/a${String(i).padStart(2, "0")}`
      const bytes = new TextEncoder().encode(text)
      make(bytes, 1)
      make(flipped(bytes), 2)
      const path = s.args.text("path", text)
      const out = s.room("facts", STAT_BYTES)
      // Each look changes all of the path, so the next one is for the other file.
      for (const [round, size] of [1n, 2n, 1n, 2n, 1n].entries()) {
        const args = [AT_CWD, FOLLOW, ...path, out, STAT_BYTES]
        expect(s.reads.call(`${FS}.path_filestat_ext`, args).answer).toBe(0)
        expect([text, round, s.long(out + 32)]).toEqual([text, round, size])
        expect(s.facts(text)).toMatchObject({ size: 1 })
      }
    }
    expect(s.faults()).toEqual([])
  },
)
inRust("a path that is too long is refused, and no more of it is read than of the longest", () => {
  const LONG = 0x10000
  const calls = NAMES.map(({ name, given }) => ({ name, given: (s: Records) => given(s).args }))
  for (const { name, given } of calls.concat({ name: ACCESS, given: asksForPasswd })) {
    const s = new Records(IMPORTS, false)
    const args = given(s)
    const at = 0x8000
    s.args.bytes.fill(0x61, at, at + LONG)
    const places = args.flatMap((value, i) => (s.paths.has(Number(value)) ? [i] : []))
    expect(places.length).toBeGreaterThan(0)
    for (const i of places) {
      const long = args.with(i, at).with(i + 1, LONG)
      expect([name, i, s.refused(name, long)]).toEqual([
        name,
        i,
        { answer: failureOf(name, NAMETOOLONG), changes: [] },
      ])
      const read = s.reads.look(name, long).reads.filter((one) => one.at >= at)
      expect(read.reduce((sum, { bytes }) => sum + bytes, 0)).toBeLessThanOrEqual(PATH_MAX)
    }
  }
})
/** The last byte is another one, so a name that has lost its end is a different name. */
const LONG_NAME = `${"n".repeat(199)}z`
const [OPEN, STAT] = [`${FS}.path_open_mode`, `${FS}.path_filestat_ext`]
const OPENS_NEW = { open: 0, stat: 0, ino: true, again: 0 }
/**
 * Opens a file that isn't there yet, looks at it and opens it again, each time with a fresh copy of its path. The names that are new,
 * in the working directory and in the root, say where it is then.
 */
function opensNew(changes: boolean, path: string): unknown {
  const s = new Records(IMPORTS, changes)
  const { root } = s.world
  const inRoot = (): readonly string[] => root.names("/").map(({ name }) => name)
  const before = new Set(inRoot())
  const [out, facts] = [s.room("descriptor"), s.room("facts", STAT_BYTES)]
  const open = (name: string): number => {
    const rights = BigInt(RIGHT_READ)
    const args = [AT_CWD, FOLLOW, ...s.path(path, name), Open.CREAT, rights, 0n, 0, 0o644, out]
    return seenOnce(s, OPEN, args)
  }
  const added = (): unknown => ({
    here: s.changedNames(),
    inRoot: inRoot().filter((name) => !before.has(name)),
  })
  const first = open("path")
  const made = s.fileOf(s.word(out))
  const names = added()
  const stat = seenOnce(s, STAT, [
    AT_CWD,
    FOLLOW,
    ...s.path(path, "second path"),
    facts,
    STAT_BYTES,
  ])
  const ino = s.long(facts + 8) === BigInt(made)
  const again = open("third path")
  const isSame = s.fileOf(s.word(out)) === made
  const calls = { open: first, stat, ino, again }
  return { calls, names, later: added(), isSame, faults: s.faults() }
}
/** So much of a path goes into registers. Of a longer one the kernel reads that a second time, with the rest. */
const IN_REGISTERS = 64
/** The call reads all of its path, and nothing twice but what is in registers of a long one. */
function seenOnce(s: Records, name: string, args: Args): number {
  const [, , at, bytes] = args.map(Number) as [number, number, number, number]
  const { answer, unread, repeated } = s.reads.look(name, args)
  const inBoth = bytes > IN_REGISTERS ? IN_REGISTERS : 0
  const wrong = repeated.filter((one) => one.times > 2 || one.at < at || one.at >= at + inBoth)
  expect([name, unread, wrong]).toEqual([name, [], []])
  return answer
}
const madeAs = (here: readonly string[], inRoot: readonly string[] = []): unknown => ({
  calls: OPENS_NEW,
  names: { here: here.map((name) => `+${name}`), inRoot },
  later: { here: here.map((name) => `+${name}`), inRoot },
  isSame: true,
  faults: [],
})
inRust(
  "an open makes the file that a path names, and a stat and another open find that one",
  () => {
    for (const changes of [false, true])
      for (const name of ["new-file", LONG_NAME])
        for (const path of [`/open/${name}`, name])
          expect([changes, path, opensNew(changes, path)]).toEqual([changes, path, madeAs([name])])
  },
)
/** What a second thread makes a slash of. */
const NO_SLASH = String.fromCharCode(0xd0)
const RELATIVE = NO_SLASH + LONG_NAME.slice(1)
inRust("the same for one that begins with a byte of which a slash can become", () => {
  expect(opensNew(false, RELATIVE)).toEqual(madeAs([RELATIVE]))
})
/**
 * The kernel takes the text of such a path from the first read, and whether it begins at the root from a second one. So the file is in
 * the root now. Once the path is read once, this is a case like the others.
 */
inRust("while such a path changes, the file is made in the root", () => {
  expect(opensNew(true, RELATIVE)).toEqual(madeAs([], [RELATIVE]))
})

// Records

inRust("times that are none change nothing", () => {
  const s = new Records(IMPORTS, false)
  const fd = s.made(`${PROC}.timerfd_create`, Clock.MONOTONIC, 0)
  const wrong = [
    [-1n, 0n, 1n, 0n],
    [0n, -1n, 1n, 0n],
    [0n, NS, 1n, 0n],
    [0n, 0n, -1n, 0n],
    [0n, 0n, 0n, -1n],
    [0n, 0n, 0n, NS],
  ]
  for (const times of wrong) {
    const args = [fd, 0, s.times("times", ...times), 0]
    expect([times, s.refused(`${PROC}.timerfd_settime`, args)]).toEqual([
      times,
      { answer: -INVAL, changes: [] },
    ])
  }
  for (const time of [
    [-1n, 0n],
    [0n, -1n],
    [0n, NS],
  ]) {
    const [signal, set] = [s.room("signal"), s.args.longs("set", 1n)]
    const at = s.times("time", ...time)
    for (const [name, args] of [
      [`${PROC}.sigtimedwait`, [set, signal, 0, at]],
      [`${PROC}.clock_nanosleep`, [Clock.MONOTONIC, 0, at, 0]],
    ] as const)
      expect([name, time, s.refused(name, args)]).toEqual([
        name,
        time,
        { answer: -INVAL, changes: [] },
      ])
  }
})
inRust(
  "a sleep whose time is outside the memory is refused, also without a place for the rest",
  () => {
    const s = new Records(IMPORTS, false)
    const [name, NO_REST] = [`${PROC}.clock_nanosleep`, 0]
    for (const address of OUTSIDE)
      expect([address, s.refused(name, [Clock.MONOTONIC, 0, address, NO_REST])]).toEqual([
        address,
        { answer: -FAULT, changes: [] },
      ])
  },
)
inRust("a length that is none, or too long for an address, is refused", () => {
  const s = new Records(IMPORTS, false)
  const fd = s.socket(Domain.INET4, SocketType.STREAM)
  const address = s.args.input("address", HERE)
  for (const name of [`${NET}.bind`, `${NET}.connect`])
    for (const [length, answer] of [
      [0x10000, NAMETOOLONG],
      [-61, FAULT],
    ] as const)
      expect([name, s.refused(name, [fd, address, length])]).toEqual([
        name,
        { answer, changes: [] },
      ])
})

// Calls that sleep

interface Sleep {
  readonly name: string
  readonly args: Args
  readonly answer: number
  /** What there is to see while the call sleeps. */
  readonly asleep: () => unknown
  readonly sees: unknown
  readonly wake: () => void
  readonly tells: () => unknown
  readonly leaves: unknown
}
const deadlineIn = (s: Records): number => Math.round((s.task.deadline - performance.now()) / 1000)
const blocked = (s: Records): number => s.processWord(P.Blocked)
/** A pipe with nothing in it. */
function watchedPipe(s: Records): { readonly reads: number; readonly write: () => void } {
  const [reads, writes] = s.pipe()
  return { reads, write: () => void s.world.by.write(s.task, writes, new Uint8Array(1)) }
}
/** A handler for HUP, which a wait has to end for. */
function handlesHup(s: Records): () => void {
  s.world.by.setSignal(s.task, Signal.HUP, SignalMode.HANDLE)
  s.reads.seat.dispatch = () => (s.world.signals.claimSignal(s.task.slot) === Signal.HUP ? 1 : 0)
  return () => void s.world.signals.kill(s.task.pid, Signal.HUP)
}
const SLEEPS: Readonly<Record<string, (s: Records) => Sleep>> = {
  "sigsuspend has its mask while it sleeps, and the old one again after that"(s) {
    const wake = handlesHup(s)
    holdsBack(s)
    return {
      name: `${PROC}.sigsuspend`,
      args: [s.args.longs("mask", USR1), 8],
      answer: -INTR,
      asleep: () => blocked(s),
      sees: toBits(USR1),
      wake,
      tells: () => blocked(s),
      leaves: toBits(HUP),
    }
  },
  "clock_nanosleep sleeps for the time that was there, and says what is left of it"(s) {
    const wake = handlesHup(s)
    const rest = s.room("rest", 16)
    return {
      name: `${PROC}.clock_nanosleep`,
      args: [Clock.MONOTONIC, 0, s.times("time", 300n, 0n), rest],
      answer: -INTR,
      asleep: () => deadlineIn(s),
      sees: 300,
      wake,
      tells: () => [s.long(rest), s.word(rest + 8)],
      leaves: [300n, 0],
    }
  },
  "sigtimedwait waits for the signals and the time that were there"(s) {
    holdsBack(s, HUP | USR1)
    // This one isn't asked for.
    s.world.signals.kill(s.task.pid, USR1_NUMBER)
    const [signal, info] = [s.room("signal"), s.room("info", INFO_BYTES)]
    return {
      name: `${PROC}.sigtimedwait`,
      args: [s.args.longs("set", HUP), signal, info, s.times("time", 500n, 5n)],
      answer: 0,
      asleep: () => [deadlineIn(s), s.word(signal)],
      sees: [500, 0x7e7e_7e7e],
      wake: () => s.world.signals.kill(s.task.pid, Signal.HUP),
      tells: () => [s.word(signal), s.longs(info, 3)],
      leaves: [Signal.HUP, [0n, 0n, 0n]],
    }
  },
  "epoll_pwait has its mask while it sleeps, and tells the events"(s) {
    holdsBack(s)
    const { reads, write } = watchedPipe(s)
    const epoll = s.made(`${PROC}.epoll_create1`, 0)
    const [event] = s.given(epollEvent(Ready.In, 7n))
    s.well(`${PROC}.epoll_ctl`, epoll, Ctl.ADD, reads, event)
    const [events, count] = [s.room("events", EPOLL_BYTES * 2), s.room("count")]
    return {
      name: `${PROC}.epoll_pwait`,
      args: [epoll, events, 2, -1n, s.args.longs("mask", USR1), count],
      answer: 0,
      asleep: () => blocked(s),
      sees: toBits(USR1),
      wake: write,
      tells: () => [blocked(s), s.word(count), s.word(events), s.long(events + 8)],
      leaves: [toBits(HUP), 1, Ready.In, 7n],
    }
  },
}
/** The call goes on after `wake`, and what the program has asked for has happened once. */
function sleeps(
  s: Records,
  { name, args, answer, asleep, sees, wake, tells, leaves }: Sleep,
): void {
  const seen: unknown[] = []
  s.reads.onWait = () => {
    seen.push(asleep())
    if (seen.length > 1) throw new Error("nobody has ended the wait")
    wake()
  }
  expect(asleep()).not.toEqual(sees)
  const outcome = s.reads.look(name, args)
  expect({ answer: outcome.answer, seen, unread: outcome.unread }).toEqual({
    answer,
    seen: [sees],
    unread: [],
  })
  expect(outcome.reached.filter((call) => call.startsWith("slow."))).toEqual([])
  expect(tells()).toEqual(leaves)
  expect(s.faults()).toEqual([])
}
for (const [what, given] of Object.entries(SLEEPS))
  inRust(`${what}, while what it has read changes`, () => {
    holdsTime(() => {
      const s = new Records(IMPORTS)
      sleeps(s, given(s))
    })
  })
/** Before it sleeps, and after that, a poll asks the program for its questions again, so a program that changes them asks for something else. */
inRust("ppoll has its mask while it sleeps, and tells what has an answer", () => {
  const s = new Records(IMPORTS, false)
  holdsBack(s)
  const { reads, write } = watchedPipe(s)
  const bytes = new Uint8Array(Sub.BYTES)
  putQuestions(new DataView(bytes.buffer), 0, [toRead(reads)])
  const questions = s.args.record("questions", bytes, [0, 9], [16, 4])
  const [events, count] = [s.room("events", Sub.EVENT_BYTES), s.room("count")]
  sleeps(s, {
    name: `${PROC}.ppoll`,
    args: [questions, events, 1, count, s.args.longs("mask", USR1)],
    answer: 0,
    asleep: () => blocked(s),
    sees: toBits(USR1),
    wake: write,
    tells: () => [blocked(s), s.word(count), s.long(events), s.args.bytes[events + 10]],
    leaves: [toBits(HUP), 1, 1n, Sub.FD_READ],
  })
})

// Starting programs. The host reads the request, and whoever starts programs in the Worker gets it.

/** A Worker of the system that only writes down what it has to start. */
function starting(changes: boolean): { readonly s: Records; readonly asked: unknown[] } {
  const { kernel, at, tasks } = makeWorld()
  const asked: unknown[] = []
  const lifecycle = {
    ...idle,
    exec: (_: Task, request: ExecRequest) => asked.push(request) && 0,
    spawn: (_: Task, request: SpawnRequest) => asked.push(request) && CHILD,
  }
  const memory = kernel.words.buffer as SharedArrayBuffer
  const world = newWorker(memory, at, OTHER, tasks, undefined, lifecycle)
  return { s: new Records(IMPORTS, changes, world), asked }
}
const CHILD = 77
const [SET_GROUP, SET_SESSION] = [2, 128]
const block = (text: string): StringBlock => ({
  bytes: new TextEncoder().encode(text),
  count: text.split("\0").length - 1,
})
interface Request {
  readonly fields: readonly number[]
  readonly through: readonly number[]
}
/** The record of a start as the C library makes it, with all that it leads to. */
function requestIn({ args }: Records): Request {
  const through: number[] = []
  const led = (at: number): number => (through.push(at), at)
  const text = (name: string, value: string): number => led(args.text(name, `${value}\0`)[0])
  const list = (name: string, ...values: readonly string[]): number =>
    led(args.words(name, ...values.map((value, i) => text(`${name} ${i}`, value)), 0))
  const action = (name: string, next: number, kind: number, fd: number, path: string): number => {
    const bytes = new Uint8Array(28 + path.length + 1)
    new Int32Array(bytes.buffer, 0, 7).set([next, 0, kind, fd, 0, 7, 0o640])
    new TextEncoder().encodeInto(path, bytes.subarray(28))
    // The field behind `next` leads back, and the kernel has no use for it.
    return led(args.record(name, bytes, [0, 4], [8, bytes.length - 8]))
  }
  const fields = [
    text("path", "tool"),
    list("words", "tool", "", "x"),
    list("settings", "A=1"),
    text("search", "/bin:/usr/bin"),
    action(
      "second",
      action("first", 0, FileActionKind.OPEN, 1, "/tmp/out"),
      FileActionKind.CHDIR,
      0,
      "/home",
    ),
    led(args.longs("mask", 1n)),
    led(args.longs("defaults", 2n)),
    SET_GROUP | SET_SESSION,
    7,
  ]
  return { fields, through }
}
const WORDS = { executable: "tool", argv: block("tool\0\0x\0"), environ: block("A=1\0") }
const STARTED = {
  ...WORDS,
  search: "/bin:/usr/bin",
  signalMask: 1n,
  signalDefault: 2n,
  beginsSession: true,
  group: 7,
  fileActions: [
    { kind: FileActionKind.OPEN, path: "/tmp/out", fd: 1, oflags: 7, mode: 0o640 },
    { kind: FileActionKind.CHDIR, path: "/home" },
  ],
}
const EXEC_FIELDS = 3
inRust("a program is started as the request said when it was read", () => {
  const { s, asked } = starting(true)
  const { fields, through } = requestIn(s)
  const record = s.args.words("record", ...fields)
  expect(s.reads.call(`${PROC}.spawn`, [record, 36], { through }).answer).toBe(CHILD)
  expect(asked).toEqual([STARTED])
  const next = starting(true)
  const other = requestIn(next.s)
  const short = next.s.args.words("record", ...other.fields.slice(0, EXEC_FIELDS))
  // The rest of what was made is only for `spawn`.
  const led = other.through.slice(0, other.through.indexOf(other.fields[EXEC_FIELDS]!))
  expect(next.s.reads.call(`${PROC}.exec`, [short, 12], { through: led }).answer).toBe(0)
  expect(next.asked).toEqual([WORDS])
})
inRust("the same for the text that released programs hand over", () => {
  const text = JSON.stringify({
    executable: "tool",
    argv: ["tool", "", "x"],
    env: { A: "1" },
    exactDescriptors: true,
    searchPath: "/bin",
    signalMask: "1",
    fileActions: [{ kind: "chdir", path: "/home" }],
  })
  for (const [name, answer, request] of [
    [`${PROC}.exec`, 0, WORDS],
    [
      `${PROC}.spawn`,
      CHILD,
      {
        ...WORDS,
        search: "/bin",
        signalMask: 1n,
        signalDefault: 0n,
        beginsSession: false,
        group: undefined,
        fileActions: [{ kind: FileActionKind.CHDIR, path: "/home" }],
      },
    ],
  ] as const) {
    const { s, asked } = starting(true)
    expect([name, s.reads.call(name, s.path(text)).answer]).toEqual([name, answer])
    expect(asked).toEqual([request])
  }
})
inRust("a request that leads outside the memory starts nothing", () => {
  const { s, asked } = starting(false)
  const { bytes } = s.args
  // A zero there would end a text.
  bytes[bytes.length - 1] = 0x61
  const { fields } = requestIn(s)
  const POINTERS = 7
  for (const address of OUTSIDE) {
    for (const [name, size] of [
      [`${PROC}.exec`, 12],
      [`${PROC}.spawn`, 36],
    ] as const)
      expect([name, address, s.refused(name, [address, size])]).toEqual([
        name,
        address,
        { answer: -FAULT, changes: [] },
      ])
    for (let field = 0; field < POINTERS; field++) {
      const record = s.args.words("record", ...fields.with(field, address))
      const refused = s.refused(`${PROC}.spawn`, [record, 36])
      expect([field, address, refused]).toEqual([field, address, { answer: -FAULT, changes: [] }])
    }
  }
  expect(asked).toEqual([])
})

// The rest

inRust("a lock keeps others out, and an event has the number that it began with", () => {
  const [EXCLUSIVE, NO_WAIT] = [2, 4]
  const s = new Records(IMPORTS)
  const [, other] = s.world.tasks
  const [own, others] = [s.open("/open/a"), s.open("/open/a", Access.Read, other)]
  const tries = (): number => s.world.by.call(other!, "fd_flock", others, EXCLUSIVE | NO_WAIT)
  expect(s.reads.call(`${FS}.fd_flock`, [own, EXCLUSIVE]).answer).toBe(0)
  expect(tries()).toBe(-AGAIN)
  s.world.by.close(s.task, own)
  expect(tries()).toBe(0)
  const range = [Command.SET, LockMode.WRITE, Whence.SET, 0n, 10n] as const
  const again = s.open("/open/a")
  expect(s.reads.call(`${FS}.fd_lock`, [again, ...range, 0]).answer).toBe(0)
  const writes = s.open("/open/a", Access.Write, other)
  const asks = (start: bigint): number =>
    s.world.by.call(
      other!,
      "fd_lock",
      writes,
      Command.SET,
      LockMode.WRITE,
      Whence.SET,
      start,
      1n,
      null,
    )
  expect([asks(9n), asks(10n)]).toEqual([-AGAIN, 0])
  const { answer } = s.reads.call(`${PROC}.eventfd`, [3, Flag.NONBLOCK])
  expect(wordsIn(s, answer, 8)).toEqual([3])
  expect(s.faults()).toEqual([])
})
/** What a write takes from one piece. Its list is read twice, so this memory stays as it is. */
function writes(s: Records, fd: number, text: string): void {
  const bytes = s.args.payload("text", new TextEncoder().encode(text))
  const [list, count] = [s.args.list("list", [bytes, text.length]), s.room("count")]
  const outcome = s.reads.call(`${WASI}.fd_write`, [fd, list, 1, count], { through: [bytes] })
  expect([outcome.answer, s.word(count)]).toEqual([0, text.length])
}
inRust("a terminal gets the lines that were typed", () => {
  const s = new Records(IMPORTS, false)
  const master = terminal(s)
  s.well(`${PROC}.tty_ioctl`, master, Ioctl.TIOCSPTLCK, ...s.given(new Uint8Array(4)).slice(0, 1))
  const flags = PtyFlag.NOCTTY | PtyFlag.NONBLOCK
  const other = s.toldWord(`${PROC}.tty_open_peer`, master, flags)
  writes(s, master, "some\ttext\nand \x1b[1m more\r\n")
  const lines: string[] = []
  const into = new Uint8Array(100)
  for (let count = 1; count > 0;) {
    count = s.world.by.read(s.task, other, into)
    if (count > 0) lines.push(new TextDecoder().decode(into.subarray(0, count)))
  }
  expect(lines).toEqual(["some\ttext\n", "and \x1b[1m more\n", "\n"])
  expect(s.faults()).toEqual([])
})
inRust("a process gets the name that it writes", () => {
  const s = new Records(IMPORTS, false)
  const { root, by } = s.world
  root.mkdir("/proc")
  root.make({ kind: Making.MOUNT, path: "/proc", mode: 0o755, pages: 0, isComputed: true })
  const name = (): string => {
    const into = new Uint8Array(40)
    const fd = s.open("/proc/self/comm", Access.Read)
    const count = by.read(s.task, fd, into)
    by.close(s.task, fd)
    return new TextDecoder().decode(into.subarray(0, count))
  }
  expect(name()).not.toBe("renamed\n")
  writes(s, s.open("/proc/self/comm", Access.Write), "renamed")
  expect(name()).toBe("renamed\n")
  expect(s.faults()).toEqual([])
})

/** The first ones end the program, or give the descriptor away that all others use. The last one only answers there when it is asked who has a lock. */
const NOT_HERE: ReadonlySet<string> = new Set(
  ["proc_exit", "fd_close", "fd_renumber"].map((name) => `${WASI}.${name}`).concat(`${FS}.fd_lock`),
)
/** No program is built with these any more. */
const RETIRED = ["exec_access", "inherited_fd", "interrupted", "job_of", "kill_job", "wait_job"]
  .concat("pipe", "poll")
  .map((name) => `${PROC}.${name}`)
const isPointer = ({ kind }: Part): boolean => kind !== Kind.I32 && kind !== Kind.I64
inRust(
  "no call throws because all of its addresses are outside the memory, and each says that it fails",
  () => {
    const names = Array.from(SHAPES)
      .filter(([name, { parts }]) => parts.some(isPointer) && !RETIRED.includes(name))
      .map(([name]) => name)
      .filter((name) => !NOT_HERE.has(name))
    expect(names.length).toBeGreaterThan(70)
    const s = new Records(Array.from(new Set(names.concat(IMPORTS))), false)
    const file = s.open("/open/a")
    const wrong: string[] = []
    for (const name of names)
      for (const address of OUTSIDE) {
        const answer = s.answerOf(name, outsideOf(name, file, address))
        const isRefusal = typeof answer === "number" && failureOf(name, Math.abs(answer)) === answer
        if (!isRefusal || answer === 0) wrong.push(`${name} at ${address}: ${answer}`)
      }
    expect(wrong).toEqual([])
    expect(s.faults()).toEqual([])
  },
)
/** The file for its first argument, and the address for all that lead to memory. */
function outsideOf(name: string, file: number, address: number): Args {
  const { parts, wide } = SHAPES.get(name)!
  const args: (number | bigint)[] = wide.map((isWide) => (isWide ? 1n : 1))
  if (!wide[0]) args[0] = file
  for (const { kind, at } of parts.filter(isPointer)) {
    args[at] = address
    if (kind === Kind.Sized) args[at + 1] = address
    else if (kind !== Kind.Fixed) args[at + 1] = kind === Kind.Input ? 16 : 100
  }
  return args
}
