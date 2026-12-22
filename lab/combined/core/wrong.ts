/**
 * Does the contract test notice mistakes? Each line here puts one into the fast TypeScript version, in a copy of the
 * lab, and the test has to fail. Usage: bun wrong.ts [AT_ONCE]
 */
import { cp, mkdtemp, rm, symlink } from "node:fs/promises"
import { SCRATCH } from "../places.ts"

type Mistake = readonly [what: string, file: "fast" | "paths", from: string, to: string]
const mistakes: readonly Mistake[] = [
  ["a mark that comes too late", "fast", "      mark(2)\n      w[at] = 0\n", "      w[at] = 0\n      mark(2)\n"],
  ["a word that is not in the log", "fast", "    count = note(count, p + I.COUNT)\n", ""],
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
]
const LAB = `${import.meta.dir}/../..`
const atOnce = Number(process.argv[2] ?? 4)

/** The first line in which the test complains, or `undefined` when it saw nothing. */
async function complaint([, file, from, to]: Mistake): Promise<string | undefined> {
  const home = await mkdtemp(`${SCRATCH}/wrong-`)
  await cp(LAB, `${home}/lab`, { recursive: true, filter: (path) => !path.endsWith("/target") })
  await Promise.all(["packages", "node_modules"].map((name) => symlink(`${LAB}/../${name}`, `${home}/${name}`)))
  const path = `${home}/lab/combined/core/${file}.ts`
  const text = await Bun.file(path).text()
  await Bun.write(path, text.replace(from, () => to))
  const test = Bun.spawn(["bun", `${home}/lab/combined/core/contract.ts`, "ts"], { stdout: "pipe", stderr: "pipe" })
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
