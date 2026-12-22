/**
 * Does the contract test notice mistakes? Each line here puts one into the calls, in a copy of the lab, and the
 * test has to fail. Usage: bun wrong.ts [AT_ONCE]
 */
import { cp, mkdtemp, rm, symlink } from "node:fs/promises"
import { SCRATCH } from "../places.ts"
import { PARTS } from "./parts.ts"

type File = "fast" | "lookup" | "shared-store"
const PLACES: Readonly<Record<File, string>> = { fast: "combined/core/fast.ts", lookup: "files/src/shared/lookup.ts", "shared-store": "files/src/shared/shared-store.ts" }
/** `from` is in the file once. */
type Mistake = readonly [what: string, file: File, from: string, to: string, parts?: readonly string[]]
const LAB = `${import.meta.dir}/../..`
/** What the undo list lacks shows only when a Worker ends in the middle. */
const ENDS = PARTS.filter((part) => part.startsWith("stops"))
const store = await Bun.file(`${LAB}/${PLACES["shared-store"]}`).text()
/** Every word that these methods of the store note, stored without a note. The whole method is what is replaced. */
const NOTING = [
  "take", "newInode", "dirtyInode", "add", "attach", "countName", "putName", "putSlots", "dirtyDentry", "touch", "setTime", "releaseHandle", "detach", "unlinked", "symlinkStep", "renameStep",
  "linkStep", "chmodStep",
]
const unnoted: readonly Mistake[] = NOTING.flatMap((name) => {
  const [method] = new RegExp(`^  (?:private |protected )?${name}\\(.*?^  }\\n`, "ms").exec(store) ?? []
  if (!method) throw new Error(`no method ${name}`)
  const noted = Array.from(method.matchAll(/this\.set\((.+), (.+)\)(?=\n| )/g))
  return noted.map(([line, address, value], i): Mistake => {
    const at = method.split(line)[0]!.length
    return [`not noted in ${name}, ${i + 1}: ${address}`, "shared-store", method, `${method.slice(0, at)}this.w[${address}] = ${value}${method.slice(at + line.length)}`, ENDS]
  })
})
const mistakes: readonly Mistake[] = unnoted.concat([
  ["the last word of an open", "fast", "mark(noted + OPENING)", "mark(noted + OPENING - 1)", ENDS],
  ["the last word of a dup", "fast", "      mark(3)\n      w[refs]", "      mark(2)\n      w[refs]", ENDS],
  ["the last word of a dup onto another", "fast", "    mark(3)\n    // Both", "    mark(2)\n    // Both", ENDS],
  ["the last word of a close", "fast", "      mark(2)\n      w[at]", "      mark(1)\n      w[at]", ENDS],
  ["the last word of the last close", "fast", "mark(6)", "mark(5)", ENDS],
  ["a mark that comes too late", "fast", "      mark(2)\n      w[at] = 0\n", "      w[at] = 0\n      mark(2)\n", ENDS],
  ["readers that are not let in again", "shared-store", "this.w[version]! += 1", "this.w[version]! += 2"],
  ["a new file that is ended as if it were an old one", "fast", "if (noted === 0) end()", "if (noted >= 0) end()"],
  ["a remembered error that a new name does not end", "lookup", "(ino > 0 || w[HEAD + Head.NAMES] === kept[slot + Entry.NAMES])", "(ino !== 0 || w[HEAD + Head.NAMES] === kept[slot + Entry.NAMES])"],
  ["a remembered path that a rename does not end", "lookup", "if (w[HEAD + Head.MOVED] === moved && (", "if (moved !== 1 && ("],
  ["a remembered path for another user", "lookup", " && kept[slot + Entry.UID] === who[Who.UID]", ""],
  ["a remembered path for another group", "lookup", " && kept[slot + Entry.GID] === who[Who.GID]", ""],
  ["a remembered link", "lookup", "who[Who.ENDS_IN_LINK] = 1", "who[Who.ENDS_IN_LINK] = 0"],
  ["a remembered stat of an inode that changed", "fast", "records[record + Record.SEQ] === w[INODES + ino * I.WORDS + I.SEQ]", "records[record + Record.SEQ] !== 0"],
  ["a path that is not looked at again with the lock", "fast", "ino > 0 && w[HEAD + Head.MOVED] === who[Who.MOVED] && !changesFile", "ino > 0 && !changesFile"],
  ["a directory that others are shut out of", "shared-store", "((old ^ mode) & SEARCH_BITS) !== 0) this.openMoved()", "old === mode) this.openMoved()"],
  ["a file that is opened without permission", "lookup", "(isChange ? May.WRITE : 0)", "0"],
  ["a directory that is searched without permission", "lookup", "if (!may(ino, mode, May.SEARCH)) return -Errno.ACCES\n    const own", "const own"],
  ["a file that stays open after its last close", "fast", "    w[r + I.OPENS] = opens - 1\n", ""],
  ["a mask that misses a signal which is due", "fast", "if (((w[row + P.Pending]! | w[process + P.Shared]!) & ~next) !== 0) return SLOW", ""],
  ["a mask that blocks KILL", "fast", "      next &= ~NEVER_BLOCKED\n", ""],
  ["dup2 that forgets who was there", "fast", "    w[oldRefs] = w[oldRefs]! - 1\n", ""],
  ["the last name of a path cut short", "lookup", "word &= low(length & 3)", "word &= low((length & 3) - 1)"],
  ["a new file that the disk does not hear of", "shared-store", "    this.dirtyInode(ino)\n    return ino\n", "    return ino\n"],
  ["a new name that the disk does not hear of", "shared-store", "    this.dirtyDentry(d)\n    return d\n", "    return d\n"],
  ["a file's number that another file had", "shared-store", "this.set(Head.NEXT_FILE, file + 1)", "this.set(Head.NEXT_FILE, file)"],
  ["two changes at the same time", "shared-store", "isLater ? low : lastLow + 1", "isLater ? low : lastLow"],
  ["a name that is not counted", "shared-store", "    this.countName(ino, 1)\n    this.dirtyDentry(d)", "    this.dirtyDentry(d)"],
  ["the highest descriptor after an open", "fast", "    if (fd >= w[row + P.FdHigh]!) w[row + P.FdHigh] = fd + 1\n", ""],
  ["the highest descriptor after a dup", "fast", "      if (to >= high) w[row + P.FdHigh] = to + 1\n", ""],
  ["the umask left out", "fast", "mode & ~w[row + P.Umask]!", "mode"],
  ["O_TRUNC left out", "shared-store", "if ((flags & OpenFlag.TRUNC) !== 0 && this.f", "if (flags < 0 && this.f"],
  ["O_EXCL left out", "shared-store", "if ((flags & OpenFlag.EXCL) !== 0) return -Errno.EXIST\n", ""],
  ["O_EXCL for a file that is known", "fast", "(OpenFlag.EXCL | OpenFlag.DIRECTORY)", "OpenFlag.DIRECTORY"],
  ["a link that is followed though it should not be", "shared-store", "if (type !== FileType.LINK || (flags & OpenFlag.NOFOLLOW) !== 0) return ino", "if (type !== FileType.LINK) return ino"],
  ["a slash behind a new file", "shared-store", " || paths.who[Who.SLASH_BEHIND] !== 0) return", ") return"],
  ["a descriptor's name that opens for more than it was opened for", "fast", ">> FILE_ACCESS) & access) !== access", ">> FILE_ACCESS) & access) > access"],
  ["the limit of descriptors left out", "fast", "    const limit = Math.min(MAX_FDS, w[row + P.FileLimit]! || MAX_FDS)\n    for", "    const limit = MAX_FDS\n    for"],
])
const atOnce = Number(process.argv[2] ?? 4)
/** Far more than a whole test takes. A mistake may well make it hang, and `timeout` ends the test's processes with it. */
const LIMIT_S = 180

/** The first line in which the test complains, or `undefined` when it saw nothing. */
async function complaint([, file, from, to, parts = []]: Mistake): Promise<string | undefined> {
  const home = await mkdtemp(`${SCRATCH}/wrong-`)
  await cp(LAB, `${home}/lab`, { recursive: true, filter: (path) => !path.endsWith("/target") })
  await Promise.all(["packages", "node_modules"].map((name) => symlink(`${LAB}/../${name}`, `${home}/${name}`)))
  const path = `${home}/lab/${PLACES[file]}`
  const text = await Bun.file(path).text()
  await Bun.write(path, text.replace(from, () => to))
  const test = Bun.spawn(["timeout", "-k", "5", String(LIMIT_S), "bun", `${home}/lab/combined/core/contract.ts`, ...parts], { stdout: "pipe", stderr: "pipe" })
  const [out, error, status] = await Promise.all([new Response(test.stdout).text(), new Response(test.stderr).text(), test.exited])
  await rm(home, { recursive: true, force: true })
  if (status === 0) return undefined
  return `${out}\n${error}`.split("\n").find((line) => line && !/^bun \w+ \d+ ok/.test(line)) ?? `status ${status}`
}

for (const [what, file, from] of mistakes) {
  const text = await Bun.file(`${LAB}/${PLACES[file]}`).text()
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
