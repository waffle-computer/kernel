/**
 * Does the contract test notice mistakes? Each line here puts one into the fast TypeScript version, in a copy of the
 * lab, and the test has to fail. Usage: bun wrong.ts [AT_ONCE]
 */
import { cp, mkdtemp, rm, symlink } from "node:fs/promises"
import { SCRATCH } from "../places.ts"
import { PARTS } from "./parts.ts"

type Mistake = readonly [what: string, file: "fast" | "paths", from: string, to: string, parts?: readonly string[]]
/** What the undo list lacks shows only when a Worker ends in the middle. */
const ENDS = PARTS.filter((part) => part.startsWith("stops"))
const fast = await Bun.file(`${import.meta.dir}/fast.ts`).text()
/** Each word that a new file notes, left out, and the last word of every other change. */
const unnoted: readonly Mistake[] = Array.from(fast.matchAll(/^ +count = note\(\w+, (.+)\)\n/gm), ([line, address]): Mistake => [`not noted for a new file: ${address}`, "fast", line, "", ENDS]).concat([
  ["not noted for a new file: the first", "fast", "    let count = note(OPENING, At.HEAD + Head.NAMES)\n", "    let count = OPENING\n", ENDS],
  ["the last word of an open", "fast", "mark(OPENING)", "mark(OPENING - 1)", ENDS],
  ["the last word of a dup", "fast", "      mark(2)\n      w[refs]", "      mark(1)\n      w[refs]", ENDS],
  ["the last word of a dup onto another", "fast", "mark(3)", "mark(2)", ENDS],
  ["the last word of a close", "fast", "      mark(2)\n      w[at]", "      mark(1)\n      w[at]", ENDS],
  ["the last word of the last close", "fast", "mark(6)", "mark(5)", ENDS],
])
const mistakes: readonly Mistake[] = unnoted.concat([
  ["a mark that comes too late", "fast", "      mark(2)\n      w[at] = 0\n", "      w[at] = 0\n      mark(2)\n"],
  ["names that are not closed again", "fast", "    w[At.HEAD + Head.NAMES] = names + 2\n", "    w[At.HEAD + Head.NAMES] = names + 1\n"],
  ["a remembered error that a new name does not end", "paths", "(ino > 0 || w[At.HEAD + Head.NAMES] === kept[entry + Entry.NAMES])", "(ino !== 0 || w[At.HEAD + Head.NAMES] === kept[entry + Entry.NAMES])"],
  ["a remembered path that a rename does not end", "paths", "if (w[At.HEAD + Head.MOVED] === moved && (", "if (moved !== 1 && ("],
  ["a remembered path for another user", "paths", " && kept[entry + Entry.UID] === who[Who.UID]", ""],
  ["a remembered link", "paths", "who[Who.ENDS_IN_LINK] = 1", "who[Who.ENDS_IN_LINK] = 0"],
  ["a remembered stat of an inode that changed", "fast", "records[record + Record.SEQ] === w[At.INODES + ino * I.WORDS + I.SEQ]", "records[record + Record.SEQ] !== 0"],
  ["a file that is opened without permission", "fast", "(isWriting ? May.WRITE : 0)", "0"],
  ["a file that stays open after its last close", "fast", "    w[r + I.OPENS] = opens - 1\n", ""],
  ["a mask that misses a signal which is due", "fast", "if ((w[row + P.Pending]! & ~next) !== 0) return SLOW", ""],
  ["a mask that blocks KILL", "fast", "      next &= ~NEVER_BLOCKED\n", ""],
  ["dup2 that forgets who was there", "fast", "    w[oldRefs] = w[oldRefs]! - 1\n", ""],
  ["the last name of a path cut short", "paths", "if (i === count - 1 && (own & 3) !== 0) word &= low(own & 3)", "if (i === count - 1 && (own & 3) !== 0) word &= low((own & 3) - 1)"],
  ["a new file that the disk does not hear of", "fast", "    w[At.HEAD + Head.DIRTY_INODES] = ino\n", ""],
  ["the umask left out", "fast", "mode & ~w[row + P.Umask]! & PERMISSIONS", "mode & PERMISSIONS"],
])
const LAB = `${import.meta.dir}/../..`
const atOnce = Number(process.argv[2] ?? 4)
/** Far more than a whole test takes. A mistake may well make it hang, and `timeout` ends the test's processes with it. */
const LIMIT_S = 180

/** The first line in which the test complains, or `undefined` when it saw nothing. */
async function complaint([, file, from, to, parts = []]: Mistake): Promise<string | undefined> {
  const home = await mkdtemp(`${SCRATCH}/wrong-`)
  await cp(LAB, `${home}/lab`, { recursive: true, filter: (path) => !path.endsWith("/target") })
  await Promise.all(["packages", "node_modules"].map((name) => symlink(`${LAB}/../${name}`, `${home}/${name}`)))
  const path = `${home}/lab/combined/core/${file}.ts`
  const text = await Bun.file(path).text()
  await Bun.write(path, text.replace(from, () => to))
  const test = Bun.spawn(["timeout", "-k", "5", String(LIMIT_S), "bun", `${home}/lab/combined/core/contract.ts`, "ts", ...parts], { stdout: "pipe", stderr: "pipe" })
  const [out, error, status] = await Promise.all([new Response(test.stdout).text(), new Response(test.stderr).text(), test.exited])
  await rm(home, { recursive: true, force: true })
  if (status === 0) return undefined
  return `${out}\n${error}`.split("\n").find((line) => line && !/^ts \w+ \d+ ok/.test(line)) ?? `status ${status}`
}

for (const [what, file, from] of mistakes) {
  const text = await Bun.file(`${import.meta.dir}/${file}.ts`).text()
  if (text.split(from).length !== 2) throw new Error(`"${what}" is not in ${file}.ts any more`)
}
const waiting = mistakes.slice()
let missed = 0
await Promise.all(Array.from({ length: atOnce }, async () => {
  for (let mistake = waiting.shift(); mistake; mistake = waiting.shift()) {
    const found = await complaint(mistake)
    if (!found) missed++
    console.log(`${found ? "found " : "MISSED"} ${mistake[0]}: ${(found ?? "").slice(0, 220)}`)
  }
}))
console.log(`${mistakes.length - missed} of ${mistakes.length} mistakes found`)
process.exit(missed === 0 ? 0 : 1)
