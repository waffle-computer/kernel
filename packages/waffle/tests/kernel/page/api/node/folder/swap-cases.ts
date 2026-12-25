/**
 * Walks in a folder that another process changes all the time, with a secret beside it. Whatever happens in between, a walk may
 * fail, but it never gets to anything that hasn't been in the folder.
 */
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import {
  type Computer,
  computer,
  isSame,
  type Seen,
  Type,
  typeOf,
} from "../../../../../../kernel/node/folder/computer.ts"
import type { Entry, Walk } from "../../../../../../kernel/node/folder/walk.ts"
import type { PageCase } from "../../case.ts"
import { Swapper } from "./swapper.ts"
import { inTree, INSIDE, type Tree, Walked } from "./tree.ts"

const WALKS = 40_000
/** With each held directory so many paths are walked. */
const PER_HOLD = 20
/** The other process needs some turns too. */
const TURN = 500
const MOST_NAMES = 6
/** More than this has to happen of each kind, or the case has shown nothing. */
const ENOUGH = 200
const NAMES = ["a", "b", "c", "a", "b", "c", "file", "..", "..", ".", "aside", "moved", "crate"]

/** Repeats itself, so that a failure can be looked at again as far as the other process allows. */
function randomFrom(seed: number): () => number {
  let state = seed
  return () => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9
    return ((state ^ (state >>> 13)) >>> 0) / 0x1_0000_0000
  }
}
/** Everything around the folder. None of it ever gets into it, and all of it stays, so no inode number is used again. */
function around(tree: Tree): readonly Seen[] {
  const files = fs.readdirSync(tree.outside, { recursive: true, encoding: "utf8" })
  const paths = files.map((file) => join(tree.outside, file))
  for (let path = tree.outside; path !== dirname(path); path = dirname(path)) paths.push(path)
  paths.push("/", join(tree.scratch, "file"), join(tree.scratch, "crate/nest"))
  return paths.map((path) => fs.lstatSync(path, { bigint: true }))
}
/** What a case has seen. */
class Findings {
  /** Ways out of the folder. */
  readonly escapes: string[] = []
  found = 0
  outs = 0
  errors = 0
  constructor(private readonly forbidden: readonly Seen[]) {}
  /** Looks at what a walk has come to, while that is open. */
  note(path: string, end: ReturnType<Walk["to"]>, calls: Computer): void {
    if (typeof end === "number") return void this.errors++
    if ("out" in end) return void this.outs++
    this.found++
    const isSecret = this.forbidden.some((one) => isSame(one, end.seen))
    if (isSecret || this.textIn(end, calls) !== INSIDE) this.escapes.push(path)
  }
  private textIn({ file, seen }: Entry, calls: Computer): string {
    if (typeOf(seen) !== Type.FILE) return INSIDE
    const data = calls.openData(file)
    try {
      return fs.readFileSync(data, "utf8")
    } finally {
      calls.close(data)
    }
  }
  /** What is right to see: no way out, and enough of all the rest. */
  get told(): unknown {
    const counts = [this.found, this.outs, this.errors]
    return [this.escapes.slice(0, 5), counts.every((count) => count > ENOUGH) || counts]
  }
}
/** One walk after the other, some from the folder itself and some from directories that are held for a while. */
async function wander(walked: Walked, findings: Findings, random: () => number): Promise<void> {
  const { calls, start } = walked
  const pathOf = (): string =>
    Array.from(
      { length: 1 + Math.floor(random() * MOST_NAMES) },
      () => NAMES[Math.floor(random() * NAMES.length)],
    ).join("/")
  let held = start
  const letGo = (): void => {
    if (held !== start) calls.close(held.file)
    held = start
  }
  try {
    for (let i = 0; i < WALKS; i++) {
      const path = pathOf()
      const walk = walked.walk(held)
      const end = walk.to(path, random() < 0.8)
      findings.note(path, end, calls)
      walk.close()
      if (i % PER_HOLD === 0) letGo()
      if (i % PER_HOLD === 0) held = hold(walked, findings) ?? start
      if (i % TURN === 0) await new Promise((resolve) => setImmediate(resolve))
    }
  } finally {
    letGo()
  }
}
const DEEPEST = "a/b/c"
/** The deepest directory, if it is there right now. */
function hold(walked: Walked, findings: Findings): Entry | undefined {
  const { calls } = walked
  const walk = walked.walk()
  try {
    const end = walk.to(DEEPEST, false)
    findings.note(DEEPEST, end, calls)
    if (typeof end === "number" || "out" in end) return undefined
    if (typeOf(end.seen) !== Type.DIRECTORY) return undefined
    return { ...end, file: calls.openAgain(end.file) }
  } finally {
    walk.close()
  }
}

export const swapCases: readonly PageCase[] = [
  {
    name: "walk: nobody gets out of a folder in which another process swaps directories, links and files",
    right: [[[], true], true],
    got: () =>
      inTree(async (tree) => {
        fs.mkdirSync(join(tree.scratch, "crate/nest"), { recursive: true })
        const seed = 1 + Math.floor(Math.random() * 1_000_000)
        const findings = new Findings(around(tree))
        const walked = new Walked(tree, computer)
        const swapper = new Swapper(tree.scratch, seed)
        try {
          await swapper.said()
          await wander(walked, findings, randomFrom(seed))
          return [findings.told, (await swapper.made()) > ENOUGH]
        } finally {
          walked.close()
          await swapper.end()
        }
      }),
  },
]
