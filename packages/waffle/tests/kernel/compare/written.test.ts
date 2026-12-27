/** The written answers are complete, and a case that does something else than what is written is found. The faults are in the case. */
import { afterAll, describe, expect, test } from "bun:test"
import { G, Head, P, WORD_BYTES } from "../core.ts"
import { chooseForFile, testSteps } from "../scene.ts"
import { answering, stopClock } from "../world.ts"
import { differences, type Tables } from "../compared-tables.ts"
import {
  formatAnswers,
  notAsPrepared,
  notAsWritten,
  parseAnswers,
  readAnswers,
  readPrepared,
} from "./answers.ts"
import { type Case, joined, open } from "./case.ts"
import { CASES, GROUPS } from "./cases.ts"
import { Fields } from "./look/fields.ts"
import { callIn } from "./look/results.ts"
import { see } from "./look/see.ts"
import { type Program, UNTOUCHED } from "./program.ts"
import { comparable, NOW, Side, THEN, type Version, type Way, waysOf } from "./side.ts"
import { aboutLinux, ON_LINUX } from "./linux/about.ts"
import { beforeOf } from "./untold.ts"
import { Scene, tell } from "./written.ts"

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
    expect(Array.from((await readPrepared()).keys())).toEqual(Array.from(CASES.keys()))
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
  const badFor = (...lines: readonly string[]): readonly string[] =>
    aboutLinux(varies, ["fd_write → 0, 50"], { lines }).bad
  test("may take another part of the bytes, or none", () => {
    for (const answer of ["0, 50", "0, 99", "0, 100", "EAGAIN"])
      expect(badFor(`fd_write → ${answer}`)).toEqual([])
  })
  test("may do nothing else", () => {
    for (const answer of ["EIO", "0, 0", "0, 101", "waits"])
      expect(badFor(`fd_write → ${answer}`)).toEqual([`Linux: fd_write → ${answer}`])
    const more = "root: umask 022 → 077"
    expect(badFor("fd_write → 0, 60", more)).toEqual([`Linux: ${more}`])
  })
  test("may have other names of a directory behind a place", () => {
    const names = { unlikeLinux: "for a reason", linuxVaries: { names: ["a", "bc"] } }
    const listed = (answer: string): readonly string[] =>
      aboutLinux(names, ["fd_readdir → 0, 5 a (4), 25"], { lines: [`fd_readdir → ${answer}`] }).bad
    for (const answer of ["0, 0", "0, 1 bc (3), 26", "0, 7 a (4), 9 bc (3), 51"])
      expect(listed(answer)).toEqual([])
    for (const answer of ["0, 1 d (4), 25", "0, 1 bc (3), 25", "EBADF"])
      expect(listed(answer)).toHaveLength(1)
  })
})

const umask = (p: Program, mask: number): void => p.kernel.setProc(p.task.slot, P.Umask, mask)
/** What the case shows with `call` in place of its own, against what it shows as it is. */
async function found(name: string, call: Case["call"]): Promise<string> {
  const tried = CASES.get(name)!
  const { lines } = await tell(tried, version)
  const { lines: others, bad } = await tell({ ...tried, call }, version)
  return bad.concat(notAsWritten(lines, others)).join("\n")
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
/** The case with one byte that is 0 in the result of its first call. */
const without =
  (name: string, at: number): Case["call"] =>
  (p) => {
    const { around } = p
    let isFirst = true
    p.around = (called, make) =>
      around(called, () => {
        const answer = make()
        if (isFirst) p.bytes[p.rooms[0]!.at + at] = 0
        isFirst = false
        return answer
      })
    try {
      return callOf(name)(p)
    } finally {
      p.around = around
    }
  }
/** Where the number of a file is in what `stat` answers, and in the entry of a directory that is cut off after 100 bytes. */
const [OF_STAT, OF_ENTRY] = [8, 100 - 22 + 8] as const
/** A word of the first ring, in which nothing is. */
const UNREAD = 5
type Fault = readonly [name: string, call: Case["call"], RegExp]
const FAULTS: Readonly<Record<string, Fault>> = {
  "nothing, when nothing is wrong": ["make a pipe", pipe.call, /^$/],
  "another answer": [
    "make a pipe",
    (p) => p.call("pipe2", { at: p.bytes.length }, 0),
    /^now: +pipe2 → EFAULT/m,
  ],
  "another word in the tables": [
    "make a pipe",
    (p) => {
      umask(p, OTHER_MASK)
      return pipe.call(p)
    },
    /^now: +root: umask 022 → 077$/m,
  ],
  "somebody who was not woken": [
    "send a signal",
    (p) => {
      const answer = CASES.get("send a signal")!.call(p)
      const [child] = p.children
      p.kernel.setProc(child!.slot, P.Wake, p.kernel.proc(child!.slot, P.Wake) - 1)
      return answer
    },
    /^written: wakes child 1 and Worker 2$/m,
  ],
  "a change that a stop does not take back": [
    "make a pipe",
    withMask,
    /^now: +may stop with: root: umask 022 → 077/m,
  ],
  "the same only with threads": [
    "make a pipe",
    (p) => (p.isShared ? withMask : pipe.call)(p),
    /^now: +with threads:\nnow: +\+ may stop with: root: umask 022 → 077/m,
  ],
  "a number that no process gets": [
    "spawn a child that is as its parent",
    (p) => {
      const answer = callOf("spawn a child that is as its parent")(p)
      p.world.words[G.NextPid]!++
      return answer
    },
    /^now: +the system: next pid \d+ → \d+/m,
  ],
  "the number of a file that has no name": [
    "look at an open file that has no name any more",
    without("look at an open file that has no name any more", OF_STAT),
    /^now: .*of file 0 without a name/m,
  ],
  "a number in an entry that is cut off": [
    "list a directory in pieces",
    without("list a directory in pieces", OF_ENTRY),
    /^now: .*22 bytes more: place 4 file 0 /m,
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
    /^now: +\+ does not tell the disk that something has changed/m,
  ],
  "a word that means nothing now": [
    "make a pipe",
    (p) => {
      p.kernel.setProc(p.task.slot, P.SavedMask, OTHER_MASK)
      return pipe.call(p)
    },
    /^now: +in the tables: process \d+ SavedMask 0 → 63\b/m,
  ],
  "a byte that nobody reads": [
    "make a pipe",
    (p) => {
      const { at, words } = p.world
      words[at.ringBytes / WORD_BYTES + UNREAD] = OTHER_MASK
      return pipe.call(p)
    },
    /^now: +in the tables: ring 0 Bytes 5 0 → 63$/m,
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
    expect(notAsPrepared(as.prepared, as.prepared)).toEqual([])
    expect(notAsPrepared(as.prepared, other.prepared)).toHaveLength(1)
    const WAYS = 3
    expect(other.prepared.split(" ")).toHaveLength(WAYS)
  })
})
/** Each kind of result that is told in words of its own, and one of numbers. */
const RESULTS = [
  "look at a file, as Preview 1 has it",
  "look at an open file, as Preview 1 has it",
  "look at an open device",
  "list a directory in pieces",
  "the room of a file",
  "make a pipe",
] as const
/** The bytes of the results of a case that could have another value, and the line would be the same. */
async function untoldBytes(name: string): Promise<string[]> {
  const [side, untold] = [new Side(version, CASES.get(name)!, false), [] as string[]]
  const { program } = side
  const { files } = see(program.world, WHEN, () => undefined)
  program.around = (called, make) => {
    const before = program.bytes.slice()
    const answer = make()
    const text = (): string => callIn(called, answer, program, before, files)
    const right = text()
    for (const { at, length } of program.rooms)
      for (let byte = at; byte < at + length; byte++) {
        const now = program.bytes[byte]!
        // Nobody has written these.
        if (now === UNTOUCHED) continue
        program.bytes[byte] = now ^ 1
        if (text() === right) untold.push(`${called}: byte ${byte - at}`)
        program.bytes[byte] = now
      }
    return answer
  }
  await side.call()
  return untold
}
const WHEN = { prepared: THEN, called: NOW, nextFile: 0, nextInMemory: 0 }
describe("a result", () => {
  for (const name of RESULTS)
    test(`has no byte that nobody tells: ${name}`, async () =>
      expect(await untoldBytes(name)).toEqual([]))
})
/** A word of the tables, and what it is called. */
interface Word {
  readonly name: string
  readonly words: Int32Array
  readonly at: number
}
/** Whoever looks takes this lock, and would wait for whoever has it now. */
const OF_THE_LOCK = ["store LOCK", "store AT_WORK"]
/** Two words of each field, one in a row where something is and one in a row where nothing is. */
function twoOfEach({ kernel, store, at }: Tables): readonly Word[] {
  const [fields, found] = [new Fields(at), new Map<string, Word>()]
  for (const [part, words] of [["kernel", kernel] as const, ["store", store] as const])
    for (let word = 0; word < words.length; word++) {
      const { table, field, all } = fields.at(part, words, word)
      const name = `${table} ${field}`
      const key = `${name}, ${all.some((some) => some !== 0) ? "used" : "clear"}`
      if (!found.has(key) && !OF_THE_LOCK.includes(name)) found.set(key, { name, words, at: word })
    }
  return Array.from(found.values())
}
const FEWEST_WORDS = 500
describe("a wrong word", () => {
  const [plain] = waysOf(pipe) as [Way]
  const scene = new Scene(version, pipe, plain)
  const { side } = scene
  const [before, { look }] = [beforeOf(side), scene.look()]
  /** What an answer says now, or `undefined` when a rule is broken. A list that has no end ends the case too. */
  const answer = (): string | undefined => {
    if (side.broken().length > 0) return undefined
    try {
      return scene.changesSince(before, look).join("\n")
    } catch {
      return undefined
    }
  }
  /** What `compare` and an answer see of a call that leaves this there. */
  const seen = ({ words, at }: Word, value: number): { tables: Tables; text?: string } => {
    const was = words[at]!
    words[at] = value
    try {
      return { tables: comparable(side.live), text: answer() }
    } finally {
      words[at] = was
    }
  }
  const isSilent = (word: Word): boolean => {
    const now = word.words[word.at]!
    const [right, one, two] = [seen(word, now), seen(word, now + 1), seen(word, now + 2)]
    const pairs = [
      [right, one],
      [right, two],
      [one, two],
    ] as const
    return pairs.some(
      ([a, b]) =>
        a.text !== undefined && a.text === b.text && differences(a.tables, b.tables).length > 0,
    )
  }
  test("in any field is told if `compare` sees it, and another one in another way", () => {
    const words = twoOfEach(side.live)
    expect(words.length).toBeGreaterThan(FEWEST_WORDS)
    expect(words.filter(isSilent).map(({ name }) => name)).toEqual([])
  })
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
  for (const [what, [name, call, text]] of Object.entries(FAULTS))
    testSteps(what, async () => expect(await found(name, call)).toMatch(text), HANG_MS)
  test("a preparation that fails", async () => {
    const prepare: Case["prepare"] = (p) => open(p, "/open/nothing")
    const told = tell({ ...pipe, prepare }, version)
    await expect(told).rejects.toThrow("path_open_mode answers ENOENT")
  })
})
