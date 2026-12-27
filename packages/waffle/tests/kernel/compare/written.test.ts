/** The written answers are complete, and a case that does something else than what is written is found. The faults are in the case. */
import { afterAll, describe, expect, test } from "bun:test"
import {
  BLOCK_BYTES,
  G,
  Head,
  LineWord,
  ModuleRows,
  P,
  T,
  TERMINAL_BASE,
  WORD_BYTES,
} from "../core.ts"
import { chooseForFile, testSteps } from "../scene.ts"
import { answering, stopClock } from "../world.ts"
import { differences, type Tables } from "../compared-tables.ts"
import {
  BEGINNING,
  formatAnswers,
  notAsWritten,
  parseAnswers,
  readAnswers,
  readDigests,
} from "./answers.ts"
import { type Case, joined, open, OWNER, stat } from "./case.ts"
import { CASES, GROUPS } from "./cases.ts"
import {
  linesOfBeginnings,
  linesOfWays,
  notAsBegun,
  notAsDigested,
  type State,
  stateLeft,
  stateOf,
  unlikeIn,
} from "./digests.ts"
import { Fields } from "./look/fields.ts"
import { type Program, UNTOUCHED } from "./program.ts"
import { comparable, type Seen, Side, type Version, WAYS } from "./side.ts"
import { aboutLinux, ON_LINUX } from "./linux/about.ts"
import { tell } from "./written.ts"

await chooseForFile(afterAll)
const HANG_MS = 120_000
const version: Version = { name: "this one", core: { ...answering } }
const OTHER_MASK = 0o77
afterAll(stopClock())

describe("the files", () => {
  test("have an answer for each case and no other", async () => {
    const answers = await readAnswers()
    expect(Array.from(CASES.keys()).filter((name) => !answers.has(name))).toEqual([])
    expect(Array.from(answers.keys()).filter((name) => !CASES.has(name))).toEqual([])
    expect(Array.from((await readDigests()).keys())).toEqual(
      [BEGINNING].concat(Array.from(CASES.keys())),
    )
  })
  test("have no name twice, and neither have the cases", () => {
    expect(() => parseAnswers("a case\n  → EIO\n\na case\n  → 0\n")).toThrow(/a case.*twice/)
    expect(() => joined({ "make a pipe": pipe }, { "make a pipe": pipe })).toThrow(/make a pipe/)
  })
  test("say why Linux does something else, where a case says so", async () => {
    const answers = await readAnswers()
    for (const [name, { unlikeLinux }] of CASES) {
      const reasons = answers.get(name)!.linux.filter((line) => line.startsWith(ON_LINUX))
      expect(reasons).toEqual(unlikeLinux ? [ON_LINUX + unlikeLinux] : [])
    }
  })
  test("are read as they were written", () => {
    const [one, other] = Object.keys(GROUPS.process!) as [string, string]
    const answers = new Map([
      [
        one,
        {
          lines: ["pipe2 → 0", "with a disk:", "  + something more"],
          linux: [`${ON_LINUX}for a reason`, "  here:  one", "  Linux: another"],
        },
      ],
      [other, { lines: [], linux: [] }],
    ])
    expect(parseAnswers(formatAnswers("process", answers))).toEqual(answers)
  })
})

describe("a case that varies on Linux", () => {
  const varies = { unlikeLinux: "for a reason", linuxVaries: { takesOf: 100 } }
  const OURS = "fd_write → 0, 50"
  const badFor = (...lines: readonly string[]): readonly string[] =>
    aboutLinux(varies, [OURS], { lines }).bad
  test("may take another part of the bytes, or none", () => {
    for (const answer of ["0, 50", "0, 99", "0, 100", "EAGAIN"])
      expect(badFor(`fd_write → ${answer}`)).toEqual([])
  })
  test("may do nothing else", () => {
    for (const answer of ["EIO", "0, 0", "0, 101", "waits"])
      expect(badFor(`fd_write → ${answer}`)).toEqual([
        `here:  ${OURS}`,
        `Linux: fd_write → ${answer}`,
      ])
    const more = "root: umask 022 → 077"
    expect(badFor("fd_write → 0, 60", more)).toEqual([`Linux: ${more}`])
    expect(badFor("fd_pwrite → 0, 60")).toHaveLength(2)
  })
  test("makes each call there too, and no other", () => {
    expect(badFor()).toEqual([`here:  ${OURS}`])
    expect(badFor("fd_write → 0, 60", "fd_write → EAGAIN")).toEqual(["Linux: fd_write → EAGAIN"])
    expect(badFor("fd_write → 0, 60 (2 times)")).toEqual(["Linux: fd_write → 0, 60"])
  })
  test("may have other entries of a directory behind a place", () => {
    const some = { unlikeLinux: "for a reason", linuxVaries: { entries: ["a (4)", "bc (3)"] } }
    const listed = (answer: string): readonly string[] =>
      aboutLinux(some, ["fd_readdir → 0, 5 a (4), 25"], { lines: [`fd_readdir → ${answer}`] }).bad
    for (const answer of ["0, 0", "0, 1 bc (3), 26", "0, 7 a (4), 9 bc (3), 51"])
      expect(listed(answer)).toEqual([])
    const [OTHER_NAME, OTHER_TYPE, OTHER_LENGTH, TWICE] = [
      "0, 1 d (4), 25",
      "0, 1 bc (4), 26",
      "0, 1 bc (3), 25",
      "0, 5 a (4), 7 a (4), 50",
    ]
    for (const answer of [OTHER_NAME, OTHER_TYPE, OTHER_LENGTH, TWICE, "EBADF"])
      expect(listed(answer)).toHaveLength(2)
  })
  test("is wrong without any answer of Linux", async () => {
    const answers = await readAnswers()
    const varying = Array.from(CASES).filter(([, { linuxVaries }]) => linuxVaries)
    expect(varying).not.toEqual([])
    for (const [name, tried] of varying)
      expect(aboutLinux(tried, answers.get(name)!.lines, { lines: [] }).bad).not.toEqual([])
  })
})

const umask = (p: Program, mask: number): void => p.kernel.setProc(p.task.slot, P.Umask, mask)
/** What `written` says of the case with `call` in place of its own, in each of its halves. */
async function found(
  name: string,
  call: Case["call"],
  faulty = version,
): Promise<{ lines: string; digests: string }> {
  const tried = CASES.get(name)!
  const right = await tell(tried, version)
  const { lines, ways, bad } = await tell({ ...tried, call }, faulty)
  return {
    lines: notAsWritten(right.lines, lines).join("\n"),
    digests: bad.concat(notAsDigested(linesOfWays(right.ways), ways)).join("\n"),
  }
}
const pipe = CASES.get("make a pipe")!
const callOf = (name: string): Case["call"] => CASES.get(name)!.call
/** Beside the call the process has another mask for a while, so only a stop shows it. */
const withMask: Case["call"] = (p) => {
  const mask = p.kernel.proc(p.task.slot, P.Umask)
  umask(p, OTHER_MASK)
  const answer = pipe.call(p)
  umask(p, mask)
  return answer
}
/** The case, and its first call writes something else. `at` is where the result of that is. */
const rewriting =
  (name: string, rewrite: (p: Program, at: number) => void): Case["call"] =>
  (p) => {
    const { around } = p
    let isFirst = true
    p.around = (called, make) =>
      around(called, () => {
        const answer = make()
        if (isFirst) rewrite(p, p.rooms[0]!.at)
        isFirst = false
        return answer
      })
    try {
      return callOf(name)(p)
    } finally {
      p.around = around
    }
  }
/** With one byte that is 0 in that result. */
const without = (name: string, byte: number): Case["call"] =>
  rewriting(name, ({ bytes }, at) => void (bytes[at + byte] = 0))
/** Where the number of a file is in what `stat` answers, and in the entry of a directory that is cut off after 100 bytes. */
const [OF_STAT, OF_ENTRY] = [8, 100 - 22 + 8] as const
/** A word of the first ring, in which nothing is. */
const UNREAD = 5
/** Behind the entries of the directory itself and of the one above, which have names of one and two bytes. */
const FIRST_ENTRY = 24 + 1 + 24 + 2
/** In the block of an inotify, behind the name in its first record. Nothing should be there. */
const BEHIND_NAME = 32
const OTHER_GROUP = 77
/** A Worker that looks after another one also gives another group to whoever has something open as 0. */
const mendsWrongly: Version = {
  ...version,
  core: {
    ...version.core,
    maker: (world) => {
      const { kernel, files } = world
      const right = files.orphansOf.bind(files)
      files.orphansOf = (worker) => {
        for (let slot = 0; slot < kernel.at.processes; slot++)
          if (kernel.file(slot, 0) >= 0) kernel.setProc(slot, P.Gid, OTHER_GROUP)
        return right(worker)
      }
      return version.core.maker(world)
    },
  },
}
/** The text is what the digests alone say of it. Without `m` nothing else is said before that. */
type Fault = readonly [name: string, call: Case["call"], RegExp, faulty?: Version]
const FAULTS: Readonly<Record<string, Fault>> = {
  "nothing, when nothing is wrong": ["make a pipe", pipe.call, /^$/],
  "another answer": [
    "make a pipe",
    (p) => p.call("pipe2", { at: p.bytes.length }, 0),
    /^after, calls: .*\n {2}pipe2 -21, /,
  ],
  "another word in the tables": [
    "make a pipe",
    (p) => {
      umask(p, OTHER_MASK)
      return pipe.call(p)
    },
    /^after, processes: (.*\n)+ {2}process \d+ Umask 0: 18 → 63$/m,
  ],
  "somebody who was not woken": [
    "send a signal",
    (p) => {
      const answer = callOf("send a signal")(p)
      const [child] = p.children
      p.kernel.setProc(child!.slot, P.Wake, p.kernel.proc(child!.slot, P.Wake) - 1)
      return answer
    },
    /^after, woken: nothing new, /,
  ],
  "a change that a stop does not take back": [
    "make a pipe",
    withMask,
    /^stopped between 1, processes: \w+, and written is nothing new\n {2}process \d+ Umask 0: 18 → 63$/m,
  ],
  "the same only with threads": [
    "make a pipe",
    (p) => (p.isShared ? withMask : pipe.call)(p),
    /^with threads, stopped between 1, processes: /,
  ],
  "a number that no process gets": [
    "spawn a child that is as its parent",
    (p) => {
      const answer = callOf("spawn a child that is as its parent")(p)
      p.world.words[G.NextPid]!++
      return answer
    },
    /^after, rest: (.*\n)+ {2}system 0 NextPid 0: /,
  ],
  "the number of a file that has no name": [
    "look at an open file that has no name any more",
    without("look at an open file that has no name any more", OF_STAT),
    /^after, calls: .*\n.*\n.*\nafter, memory: /,
  ],
  "a number in an entry that is cut off": [
    "list a directory in pieces",
    without("list a directory in pieces", OF_ENTRY),
    /^after, calls: /,
  ],
  "a change that the disk doesn't hear of": [
    "make a directory",
    (p) => {
      const { store } = p.world
      const changes = store[Head.CHANGES]!
      const answer = callOf("make a directory")(p)
      store[Head.CHANGES] = changes
      return answer
    },
    /^with a disk, after, woken: nothing new, /m,
  ],
  "a word that means nothing now": [
    "make a pipe",
    (p) => {
      p.kernel.setProc(p.task.slot, P.SavedMask, OTHER_MASK)
      return pipe.call(p)
    },
    /^after, processes: (.*\n)+ {2}process \d+ SavedMask 0: 0 → 63$/m,
  ],
  "a byte that nobody reads": [
    "make a pipe",
    (p) => {
      const { at, words } = p.world
      words[at.ringBytes / WORD_BYTES + UNREAD] = OTHER_MASK
      return pipe.call(p)
    },
    /^after, pipes: (.*\n)+ {2}ring 0 word 5: 0 → 63$/m,
  ],
  "half of a number": [
    "tell the place",
    rewriting("tell the place", ({ bytes }, at) => void bytes.fill(UNTOUCHED, at + 4, at + 8)),
    /^after, calls: (.*\n)+after, memory: /,
  ],
  "the number of a file with the same name in another directory": [
    "list names of every length",
    rewriting("list names of every length", (p, at) => {
      const number = BigInt(p.world.rowOf("/open/a"))
      new DataView(p.bytes.buffer).setBigUint64(at + FIRST_ENTRY + 8, number, true)
    }),
    /^after, calls: (.*\n)+after, memory: /,
  ],
  "a byte behind the name in a notice": [
    "rename a file that somebody watches onto another",
    (p) => {
      const answer = callOf("rename a file that somebody watches onto another")(p)
      const block = p.world.words[ModuleRows.INOTIFY_BASE + ModuleRows.Inotify.First]! - 1
      if (block >= 0) p.kernel.data(block, BLOCK_BYTES)[BEHIND_NAME] = 1
      return answer
    },
    /^after, pipes: /,
  ],
  "a flag that is neither 0 nor 1": [
    "turn to raw mode right behind a quote",
    (p) => {
      const answer = callOf("turn to raw mode right behind a quote")(p)
      p.world.words[TERMINAL_BASE + T.Rules + LineWord.Literal] = 2
      return answer
    },
    /^after, terminals: /,
  ],
  "two results in another order, only with threads": [
    "work in a directory",
    (p) => {
      p.as(OWNER)
      const names = ["file", ".."]
      if (p.isShared) names.reverse()
      return [p.call("chdir", "/home/u")].concat(names.map((name) => stat(p, name))).join()
    },
    /^with threads, after, calls: /,
  ],
  "what goes wrong after each Worker that ended": [
    "make a pipe",
    pipe.call,
    /^stopped after, processes: .*\n {2}process \d+ Gid 0: 0 → 77\nwith threads, stopped after, processes: /,
    mendsWrongly,
  ],
  "tables that break a rule": [
    "make a pipe",
    (p) => {
      p.kernel.setProc(p.task.slot, P.Session, OTHER_MASK)
      return pipe.call(p)
    },
    /./,
  ],
}
describe("a preparation", () => {
  testSteps("that leaves something else is found, also when the call shows nothing", async () => {
    const changed: Case = { ...pipe, prepare: (p) => umask(p, OTHER_MASK) }
    const [as, other] = [await tell(pipe, version), await tell(changed, version)]
    expect(notAsWritten(as.lines, other.lines)).toEqual([])
    const [first] = notAsDigested(linesOfWays(as.ways), other.ways)
    expect(first).toStartWith("before, processes: ")
  })
  testSteps("begins with a world that is written down too", async () => {
    const { beginnings } = await tell(pipe, version)
    const written = linesOfBeginnings(beginnings)
    expect(notAsBegun(written, beginnings)).toEqual([])
    expect(notAsBegun(written.slice(1), beginnings)).not.toEqual([])
    expect(written).toHaveLength(WAYS.length)
  })
})
describe("the lines for a reader", () => {
  testSteps("say what a call has changed, and that it was not to", async () => {
    const other: Case["call"] = (p) => {
      umask(p, OTHER_MASK)
      return pipe.call(p)
    }
    const { lines } = await found("make a pipe", other)
    expect(lines).toMatch(/^now: +root: umask 022 → 077$/m)
  })
  testSteps("say what a stop leaves, and in which way", async () => {
    const other: Case["call"] = (p) => (p.isShared ? withMask : pipe.call)(p)
    const { lines } = await found("make a pipe", other)
    expect(lines).toMatch(/^now: +with threads:\nnow: +\+ may stop with: root: umask 022 → 077/m)
  })
})
/** A word of a system, and what it is called. */
interface Word {
  readonly name: string
  readonly words: Int32Array
  readonly at: number
}
/** Of a long text or a page the first words and the last one. */
const MOST_PLACES = 64
/** Each word of each kind of row: of one in which something is, and of one in which nothing is. */
function wordsOfEachKind({ kernel, store, watches, at }: Tables): readonly Word[] {
  const [fields, found] = [new Fields(at), new Map<string, Word>()]
  const parts: (readonly [part: "kernel" | "store" | "watches", words: Int32Array])[] = [
    ["kernel", kernel],
    ["store", store],
  ]
  for (const block of watches) parts.push(["watches", block])
  for (const [part, words] of parts)
    for (let word = 0; word < words.length; word++) {
      const { table, field, place, all } = fields.at(part, words, word)
      const name = `${table} ${field} ${Math.min(place, MOST_PLACES)}`
      const key = `${name}, ${all.some((some) => some !== 0) ? "used" : "clear"}`
      if (!found.has(key)) found.set(key, { name, words, at: word })
    }
  return Array.from(found.values())
}
const FEWEST_WORDS = 2000
describe("another word in the tables", () => {
  const { live } = new Side(
    version,
    CASES.get("rename a file that somebody watches onto another")!,
    false,
  )
  const onTerminals = new Int32Array(0)
  const asItIs = (tables: Tables): State =>
    stateOf({ tables, memory: onTerminals, blocks: onTerminals, woken: [], hasChanged: false })
  const afterStop = (tables: Tables): State => stateLeft({ tables, onTerminals })
  for (const [what, state, undone] of [
    ["", asItIs, false],
    [", also after a stop", afterStop, true],
  ] as const)
    test(
      `has another digest just when somebody who compares finds it${what}`,
      () => {
        const [right, other] = [comparable(live), comparable(live)]
        const before = state(right)
        const isWrong = ({ words, at }: Word): boolean => {
          words[at]!++
          const [isFound, isOther] = [
            differences(right, other, undone).length > 0,
            unlikeIn(before, state(other)).length > 0,
          ]
          words[at]!--
          return isFound !== isOther
        }
        const words = wordsOfEachKind(other)
        expect(words.length).toBeGreaterThan(FEWEST_WORDS)
        expect(words.filter(isWrong).map(({ name }) => name)).toEqual([])
      },
      HANG_MS,
    )
})
/** With another number somewhere. */
const another = (words: Int32Array): Int32Array =>
  words.map((word, at) => word + (at === 5 ? 1 : 0))
test("whatever is compared beside the tables has another digest too", () => {
  const side = new Side(version, pipe, false)
  const [seen, onTerminals] = [side.seen(), Int32Array.of(1, 2, 3, 4, 5, 6)]
  const calls = ["one", "other"]
  const others: Readonly<Record<Exclude<keyof Seen, "tables"> | "calls" | "order", State>> = {
    memory: stateOf({ ...seen, memory: another(seen.memory) }, calls),
    blocks: stateOf({ ...seen, blocks: another(seen.blocks) }, calls),
    woken: stateOf({ ...seen, woken: [1] }, calls),
    hasChanged: stateOf({ ...seen, hasChanged: !seen.hasChanged }, calls),
    calls: stateOf(seen, calls.slice(1)),
    order: stateOf(seen, calls.toReversed()),
  }
  for (const state of Object.values(others))
    expect(unlikeIn(stateOf(seen, calls), state)).toHaveLength(1)
  const { tables } = side.left()
  const [left, other] = [onTerminals, another(onTerminals)].map((typed) =>
    stateLeft({ tables, onTerminals: typed }),
  ) as [State, State]
  expect(unlikeIn(left, left)).toEqual([])
  expect(unlikeIn(left, other)).toHaveLength(1)
})
describe("a call", () => {
  test("that changes nothing says so", async () => {
    const { lines } = await tell({ call: () => undefined }, version)
    expect(lines).toEqual(["changes nothing"])
  })
  test("that never asks the core is found", async () => {
    const { bad } = await tell({ call: () => undefined }, { ...version, answered: () => 0 })
    expect(bad).toEqual(["this one was not asked"])
  })
})
describe("finds", () => {
  // Each case is stopped at its steps too, and without them it would say that it can't be.
  for (const [what, [name, call, text, faulty]] of Object.entries(FAULTS))
    testSteps(
      what,
      async () => expect((await found(name, call, faulty)).digests).toMatch(text),
      HANG_MS,
    )
  test("a preparation that fails", async () => {
    const prepare: Case["prepare"] = (p) => open(p, "/open/nothing")
    const told = tell({ ...pipe, prepare }, version)
    await expect(told).rejects.toThrow("path_open_mode answers ENOENT")
  })
})
