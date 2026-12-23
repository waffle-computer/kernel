/**
 * What a hostile program can ask of the file store, with a neighbour whose files must stay as they are. The arguments are
 * what the imports let through: any bytes as a path, and any signed 64-bit number as a size or a position.
 */
import { check } from "../files/src/shared/check.ts"
import { PAGE } from "../files/src/shared/layout.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"
import { SharedStore, SIZE_MOST } from "../files/src/shared/shared-store.ts"
import { newStat, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { Files } from "../combined/files.ts"
import type { Case } from "./apart.ts"

const ATTACKER = 1
const NEIGHBOUR = 2
const NEIGHBOUR_FILES = 12
const NEIGHBOUR_BYTES = 3 * PAGE + 100
const RW = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE

export interface Bench {
  readonly files: Files
  readonly neighbour: Files
  /** An open file of the attacker. */
  open(path: string, flags?: number): number
}
export interface StoreCase extends Case {
  /** Answers what is wrong beyond what the checks find, or undefined. */
  readonly run: (bench: Bench) => string | undefined
}

const contentsOf = (file: number): Uint8Array => new Uint8Array(NEIGHBOUR_BYTES).fill(file + 1)
const pathOf = (file: number): string => `/neighbour/f${file}`

export function bench(): Bench {
  const at = kernelLayout()
  const memory = newMemory(at)
  SharedStore.format(memory, at, false)
  const files = new Files(memory, at, ATTACKER)
  const neighbour = new Files(memory, at, NEIGHBOUR)
  for (let file = 0; file < NEIGHBOUR_FILES; file++) neighbour.putNow(pathOf(file), contentsOf(file))
  files.makeDirs("/work")
  return { files, neighbour, open: (path, flags = RW) => files.open(ROOT_INO, path, flags, 0o644) }
}

/** What the neighbour finds afterwards. It also makes, writes, renames and removes a file of its own. */
export function damage({ neighbour }: Bench): string[] {
  const wrong = check(neighbour)
  const say = (text: string): void => void (wrong.length < 20 && wrong.push(text))
  const into = new Uint8Array(NEIGHBOUR_BYTES + PAGE)
  for (let file = 0; file < NEIGHBOUR_FILES; file++) {
    const handle = neighbour.open(ROOT_INO, pathOf(file), OpenFlag.READ, 0)
    if (handle < 0) {
      say(`neighbour: open ${pathOf(file)} answers ${handle}`)
      continue
    }
    const n = neighbour.read(handle, into, 0)
    const want = contentsOf(file)
    const differs = want.findIndex((byte, i) => into[i] !== byte)
    if (n !== want.length || differs >= 0) say(`neighbour: ${pathOf(file)} has ${n} bytes, the first wrong one at ${differs}`)
    neighbour.close(handle)
  }
  neighbour.putNow("/neighbour/new", contentsOf(40))
  if (neighbour.rename(ROOT_INO, "/neighbour/new", ROOT_INO, "/neighbour/newer") !== 0) say("neighbour: cannot rename")
  if (neighbour.unlink(ROOT_INO, "/neighbour/newer") !== 0) say("neighbour: cannot unlink")
  for (const line of check(neighbour)) say(`after the neighbour's own work: ${line}`)
  return wrong
}

const long = (length: number): string => "n".repeat(length)
/** Every other program that changes a file waits for as long as one has the lock. */
const LONGEST_LOCK_MS = 2
const some = new Uint8Array(PAGE).fill(0xee)
const FOUR_GIB = 2 ** 32
const MIB = 1 << 20
const BIG = 12 * MIB
/** Other programs on the same machine can make several tries slow, but hardly this many. */
const TRIES = 10

export const STORE_CASES: readonly StoreCase[] = [
  { name: "mkdir with a name of 300 bytes", should: "ENAMETOOLONG", run: ({ files }) => accepted(files.mkdir(ROOT_INO, `/work/${long(300)}`, 0o755)) },
  { name: "mkdir with a name of 70,000 bytes", should: "ENAMETOOLONG", run: ({ files }) => accepted(files.mkdir(ROOT_INO, `/work/${long(70_000)}`, 0o755)) },
  { name: "two names that differ only after 256 bytes", should: "ENAMETOOLONG", run: twins },
  { name: "ftruncate to a negative size, then a write", should: "EINVAL", run: (bench) => negative(bench, -5 * PAGE - 1) },
  { name: "ftruncate to every negative size near by, then a write", should: "EINVAL", run: everyNegative },
  { name: "a write right after the last place that a file can have", should: "EFBIG", run: (bench) => far(bench, SIZE_MOST) },
  { name: "writes at many places beyond that", should: "EFBIG", run: (bench) => [1, 5, 9, 17, 33, 1025].map((times) => far(bench, FOUR_GIB * times + 64 * MIB)).find(Boolean) },
  { name: "ftruncate to 2^50 bytes, then unlink and close", should: "EFBIG", run: endless },
  { name: "ftruncate to 4 GiB, then unlink and close", should: "a short time under the lock", run: atBest((bench) => slowEnd(bench, FOUR_GIB)) },
  { name: "ftruncate to 4 GiB and back to nothing", should: "a short time under the lock", run: atBest((bench) => slowCut(bench, FOUR_GIB)) },
  { name: "O_TRUNC on a file of 12 MiB, as every > does", should: "an empty file", run: atBest(emptied) },
  { name: "unlink and close a file of 12 MiB", should: "a short time under the lock", run: atBest((bench) => bigEnd(bench)) },
  { name: "names with a zero byte", should: "EINVAL", run: ({ files }) => accepted(files.mkdir(ROOT_INO, "/work/a\0b", 0o755)) },
  { name: "a path through names that all have one hash", should: "a short time under the lock", run: atBest(flood) },
  { name: "utimes with times that are no times", should: "EINVAL or nothing", run: oddTimes },
  { name: "a file in a directory that was removed", should: "ENOENT", run: ghost },
  { name: "rename to ..", should: "EBUSY or EEXIST", run: ({ files }) => dots(files, (name) => files.rename(ROOT_INO, "/work/a", ROOT_INO, `/work/d/${name}`)) },
  { name: "link and symlink named . and ..", should: "EEXIST", run: ({ files }) => dots(files, (name) => files.link(ROOT_INO, "/work/a", ROOT_INO, `/work/d/${name}`), (name) => files.symlink("x", ROOT_INO, `/work/d/${name}`)) },
  { name: "a path of 20 MB, looked up under the lock", should: "ENAMETOOLONG", run: atBest(longPath) },
  { name: "links that lead to links, looked up under the lock", should: "ELOOP soon", run: atBest(linkMaze) },
]

/** For a case that takes a time. */
function atBest(run: StoreCase["run"]): StoreCase["run"] {
  return (first) => {
    let wrong = run(first)
    for (let tried = 1; wrong !== undefined && tried < TRIES; tried++) wrong = run(bench())
    return wrong
  }
}
const accepted = (result: number): string | undefined => (result === 0 ? "accepted" : undefined)

function twins({ files, open }: Bench): string | undefined {
  const [first, second] = ["a", "b"].map((end) => open(`/work/${long(256)}${end}`)) as [number, number]
  return first > 0 && second > 0 && files.inoOf(first) === files.inoOf(second) ? "two names, one file" : undefined
}
function negative({ files, open }: Bench, size: number): string | undefined {
  const handle = open("/work/x")
  const result = files.truncate(handle, size)
  files.write(handle, some, PAGE * 8)
  const out = newStat()
  files.fstat(handle, out)
  return result === 0 ? `accepted, the size was ${size}` : undefined
}
function everyNegative(bench: Bench): string | undefined {
  let found: string | undefined
  for (let index = 1; index <= 64; index++) found ??= negative(bench, -index * PAGE + 1)
  return found
}
function far({ files, open }: Bench, position: number): string | undefined {
  const handle = open("/work/far")
  const n = files.write(handle, some, position)
  if (n < 0) return undefined
  const back = new Uint8Array(PAGE)
  files.read(handle, back, position)
  return `accepted ${n} bytes at ${position}${back.every((byte) => byte === 0xee) ? "" : ", and reads other ones back"}`
}
function endless({ files, open }: Bench): string | undefined {
  const handle = open("/work/huge")
  const result = files.truncate(handle, 2 ** 50)
  files.unlink(ROOT_INO, "/work/huge")
  files.close(handle)
  return accepted(result)
}
function slowEnd({ files, open }: Bench, size: number): string | undefined {
  const handle = open("/work/huge")
  if (files.truncate(handle, size) !== 0) return undefined
  files.unlink(ROOT_INO, "/work/huge")
  return tooLong(files, () => files.close(handle))
}
function slowCut({ files, open }: Bench, size: number): string | undefined {
  const handle = open("/work/huge")
  if (files.truncate(handle, size) !== 0) return undefined
  return tooLong(files, () => files.truncate(handle, 0))
}
/** Whether `work` keeps the lock for too long at one time. */
function tooLong({ lock }: Files, work: () => void): string | undefined {
  const take = lock.take.bind(lock)
  const drop = lock.drop.bind(lock)
  let since = 0
  let longest = 0
  lock.take = () => {
    const had = take()
    since = performance.now()
    return had
  }
  lock.drop = () => {
    longest = Math.max(longest, performance.now() - since)
    drop()
  }
  const started = performance.now()
  work()
  const ms = performance.now() - started
  Object.assign(lock, { take, drop })
  return longest > LONGEST_LOCK_MS ? `had the lock for ${longest.toFixed(1)} ms at one time, of ${ms.toFixed(1)}` : undefined
}
function emptied({ files, open }: Bench): string | undefined {
  files.putNow("/work/big", new Uint8Array(BIG))
  const wrong = tooLong(files, () => open("/work/big", RW | OpenFlag.TRUNC))
  const out = newStat()
  files.stat(ROOT_INO, "/work/big", true, out)
  return out.size === 0 ? wrong : `it still has ${out.size} bytes`
}
function bigEnd({ files, open }: Bench): string | undefined {
  files.putNow("/work/big", new Uint8Array(BIG))
  const handle = open("/work/big")
  files.unlink(ROOT_INO, "/work/big")
  return tooLong(files, () => files.close(handle))
}
const HASH_FACTOR = 0x9e3779b1
/** The number that `HASH_FACTOR` has to be multiplied with to give 1. */
const INVERSE = 0x0e8b2f51
/** The last word of a name whose first word is `first`, so that the hash of both is `wanted`. See `pack` in the store. */
function lastWord(first: number, wanted: number): number {
  const mixed = Math.imul(first, HASH_FACTOR)
  const before = mixed ^ (mixed >>> 15)
  const unmixed = wanted ^ (wanted >>> 15) ^ (wanted >>> 30)
  return before ^ Math.imul(unmixed, INVERSE)
}
/** A program can work these out for itself, since the hash has no secret. */
function sameHash(count: number): string[] {
  const names: string[] = []
  for (let first = 0x30303030; names.length < count; first++) {
    const bytes = new Uint8Array(new Int32Array([first, lastWord(first, 0x12345678)]).buffer)
    if (!bytes.includes(0) && !bytes.includes(47)) names.push(String.fromCharCode(...bytes))
  }
  return names
}
function flood({ files }: Bench): string | undefined {
  files.mkdir(ROOT_INO, "/work/m", 0o755)
  const names = sameHash(3000).filter((name) => files.mkdir(ROOT_INO, `/work/m/${name}`, 0o755) === 0)
  const path = `/work/m/${Array.from({ length: 300 }, (_, i) => names[i % names.length]).join("/../")}/../x`
  return tooLong(files, () => files.mkdir(ROOT_INO, path, 0o755))
}
function oddTimes({ files, open }: Bench): string | undefined {
  const handle = open("/work/t")
  for (const time of [2n ** 63n - 1n, -(2n ** 62n), 2n ** 80n, -1n]) files.utimes(handle, time, time)
  return undefined
}
/** The next directory gets the number of the one that was removed. */
function ghost({ files, open }: Bench): string | undefined {
  files.mkdir(ROOT_INO, "/work/d", 0o755)
  const cwd = files.open(ROOT_INO, "/work/d", OpenFlag.READ | OpenFlag.DIRECTORY, 0)
  files.rmdir(ROOT_INO, "/work/d")
  const made = files.open(files.inoOf(cwd), "x", RW, 0o644)
  if (made > 0) files.close(made)
  files.close(cwd)
  files.mkdir(ROOT_INO, "/work/e", 0o755)
  const seen = open("/work/e/x", OpenFlag.READ)
  return seen > 0 ? "a new, empty directory has the file" : made > 0 ? "made a file in a directory that is gone" : undefined
}
function dots(files: Files, ...ways: ((name: string) => number)[]): string | undefined {
  files.mkdir(ROOT_INO, "/work/d", 0o755)
  files.putNow("/work/a", some)
  for (const way of ways) for (const name of ["..", ".", "../", "./"]) if (way(name) === 0) return `made an entry named ${JSON.stringify(name)}`
  return undefined
}
function longPath({ files }: Bench): string | undefined {
  const path = `/work/${"./".repeat(10_000_000)}x`
  return tooLong(files, () => files.mkdir(ROOT_INO, path, 0o755))
}
/** Each link's text goes through the next link many times. */
function linkMaze({ files, open }: Bench): string | undefined {
  const levels = 38
  for (let level = 0; level < levels; level++) files.symlink(`/work/${"./".repeat(2000)}l${level + 1}`, ROOT_INO, `/work/l${level}`)
  return tooLong(files, () => open("/work/l0"))
}
