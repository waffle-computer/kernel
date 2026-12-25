/**
 * Another thread goes to another directory at every step of a call with a relative path, and somebody else gets the rows that are
 * free then. The path may start in the old directory or in the new one, and nowhere else. It takes `rust-loads`, as `between.ts` does.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import { ROOT_INO } from "../../../kernel/core-ts/files/src/store.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { Errno, P, Task } from "../core.ts"
import { AT_CWD } from "../world.ts"
import { atEachStep } from "./between.ts"
import { thread } from "./relatives.ts"
import { bytesOf, read } from "./programs.ts"

const [OLD, NEXT, FOREIGN] = ["/open/old", "/open/next", "/open/foreign"] as const
const FILE = "file"
const MADE = "made"
/** The size of `file` in each of the three. */
const SIZE = { [OLD]: 1, [NEXT]: 2, [FOREIGN]: 3 } as const
const OWN = 0
/** The descriptors of the two directories, for calls that start at one. */
const [FROM, TO] = [0, 1] as const
const MANY = 200
const NONE = -Errno.NOENT

/** A call with a relative path. It answers the size of the file, or a negative number. */
const calls: Readonly<Record<string, (h: Hand, dir: number) => number>> = {
  stat: (h, dir) => {
    const result = h.stat(FILE, { dir })
    return result < 0 ? result : h.look(FILE, { dir }).size
  },
  open: (h, dir) => {
    const fd = h.open(FILE, { dir })
    if (fd < 0) return fd
    const errno = read(h, fd, MANY)
    return errno === 0 ? bytesOf(h).length : -errno
  },
  make: (h, dir) => {
    const fd = h.open(MADE, { dir, flags: Open.CREAT, write: true })
    const places = Object.entries(SIZE).filter(([path]) => h.stat(`${path}/${MADE}`) === 0)
    return fd < 0 ? fd : (places[0]?.[1] ?? 0)
  },
}
interface Way {
  readonly dir: number
  /** From here on the path starts in the old directory. */
  readonly begin: (h: Hand) => number
  readonly go: (other: Hand, task: Task) => number
  /** One more than the open file of the directory, whose row is free afterwards. */
  readonly file: (h: Hand, task: Task) => number
}
const ways: Readonly<Record<string, Way>> = {
  "the working directory": {
    dir: AT_CWD,
    begin: ({ world: { calls }, task }) => calls.chdir(task, OLD),
    go: ({ world: { calls } }, task) => calls.chdir(task, NEXT),
    file: ({ world: { kernel } }, task) => kernel.proc(task.home, P.Cwd),
  },
  "a descriptor": {
    dir: FROM,
    begin: (h) => Math.min(h.open(OLD) - FROM, h.open(NEXT) - TO),
    go: ({ world: { calls } }, task) => calls.dup(task, TO, FROM, true, false),
    file: ({ world: { kernel } }, task) => kernel.file(task.home, FROM) + 1,
  },
}

/** Opens the directory of somebody else until the open file has this row. */
function takeRow(other: Hand, row: number): void {
  const { kernel } = other.world
  for (let i = 0; i < MANY; i++) {
    const fd = other.open(FOREIGN)
    if (kernel.file(other.task.slot, fd) + 1 === row) return
  }
  throw new Error("somebody still has the row")
}
/** A directory with a file as long as its name in `SIZE` says. */
function furnish({ world: { files } }: Hand, path: keyof typeof SIZE): void {
  files.makeDirs(path)
  files.chmod(ROOT_INO, path, 0o777)
  files.putNow(`${path}/${FILE}`, new Uint8Array(SIZE[path]), 0o666)
}
/** The old directory goes, and one of somebody else gets the row of its inode. */
function replace(other: Hand, ino: number): void {
  const {
    task,
    world: { files, calls },
  } = other
  if (calls.unlink(task, AT_CWD, `${OLD}/${FILE}`) !== 0) throw new Error("unlink")
  if (calls.rmdir(task, AT_CWD, OLD) !== 0) throw new Error("rmdir")
  furnish(other, FOREIGN)
  if (files.find(ROOT_INO, FOREIGN, true) !== ino) throw new Error("another row")
}
function tryWay(call: string, name: string, isGone: boolean, bad: string[]): string {
  const h = new Hand(false)
  for (const path of isGone ? [OLD, NEXT] : ([OLD, NEXT, FOREIGN] as const)) furnish(h, path)
  const { dir, begin, go, file } = ways[name]!
  if (begin(h) !== 0) throw new Error("no directory to begin in")
  const helper = new Task(thread(h, h.task, true), h.task.pid, h.task.slot)
  h.task.threaded = true
  const ino = h.world.files.find(ROOT_INO, OLD, true)
  const title = `${call} while another thread changes ${name}${isGone ? ", which goes" : ""}`
  const act = (other: Hand): void => {
    // The call has made its file and is about to return, and a directory with a file in it can't go.
    if (isGone && other.stat(`${OLD}/${MADE}`) === 0) return
    const row = file(other, helper)
    if (go(other, helper) !== 0) throw new Error("it stays")
    if (isGone) replace(other, ino)
    takeRow(other, row)
  }
  const allowed: readonly number[] = isGone ? [1, 2, NONE] : [1, 2]
  return atEachStep(title, h, OWN, act, (step) => {
    const got = calls[call]!(h, dir)
    if (!allowed.includes(got)) bad.push(`${title}, at step ${step}: ${got}`)
  })
}

/** One of so many shares of the ways, because each of them takes a while. */
export function elsewhere(share = 0, shares = 1): PartResult {
  const bad: string[] = []
  const all = Object.keys(calls).flatMap((call) =>
    Object.keys(ways).flatMap((way) => [false, true].map((isGone) => ({ call, way, isGone }))),
  )
  const said = all
    .filter((_, at) => at % shares === share)
    .map(({ call, way, isGone }) => tryWay(call, way, isGone, bad))
  return { text: said.join("\n"), bad }
}
