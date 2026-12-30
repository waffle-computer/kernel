/**
 * Somebody else changes names, links, modes and files at each step of a `stat` and of an `open`. What the call says must have been
 * right at some moment while it was made, and right afterwards the same Worker must find what is there then. It takes
 * `rust-loads`, as `between.ts` does.
 */
import { Open } from "../../../kernel/abi/wire.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { copyOf, restore, type Tables, tablesOf } from "../compared-tables.ts"
import { broken, clock, LONG, newTask, newWorker, OTHER, WORKER } from "../world.ts"
import {
  chmod,
  fill,
  fstat,
  identityOf,
  mkdir,
  modeOf,
  rename,
  rmdir,
  stat,
  symlink,
  toldOf,
  unlink,
} from "./programs.ts"
import { Dice } from "./dice.ts"

const [ROOT, OWNER, STRANGER] = [0, 1, 3] as const
/** The mode of what the program makes. The others leave the one that everybody has. */
const OWN_MODE = 0o600
const SECOND = 1000
/** How often the acts are spread over the steps by chance. */
const SPREADS = 200
/** Everything is looked through once in so many calls. */
const LOOK_EVERY = 16
const MOST_STEPS = 100_000
/** It is longer than what fits into the row of a link. */
const LONG_WAY = "./".repeat(300)

/** What somebody else does. It answers an errno. */
type Act = (other: Hand) => number
const by =
  <Args extends readonly unknown[]>(call: (h: Hand, ...args: Args) => number) =>
  (...args: Args): Act =>
  (other) =>
    call(other, ...args)
function putFile(h: Hand, path: string, size: number): number {
  const fd = h.open(path, { flags: Open.CREAT | Open.TRUNC, write: true })
  if (fd < 0) return -fd
  const errno = fill(h, fd, size)
  h.world.five.close(fd)
  return errno
}
const does = {
  chmod: by(chmod),
  mkdir: by(mkdir),
  put: by(putFile),
  rename: by(rename),
  rmdir: by(rmdir),
  symlink: by(symlink),
  unlink: by(unlink),
} as const

interface Walk {
  readonly path: string
  /** With this it is opened. */
  readonly open?: { readonly flags?: number; readonly nofollow?: boolean; readonly write?: boolean }
  readonly who?: number
  /** Where the program is when it begins. */
  readonly from?: string
  readonly before?: readonly Act[]
  readonly acts: readonly Act[]
}
const TWO_DIRECTORIES = [
  does.mkdir("/open/p"),
  does.mkdir("/open/q"),
  does.put("/open/p/x", 10),
  does.put("/open/q/x", 20),
] as const
const NEW = { flags: Open.CREAT, write: true } as const
const WALKS: Readonly<Record<string, Walk>> = {
  "two directories change places": {
    path: "/open/p/x",
    before: TWO_DIRECTORIES,
    acts: [
      does.rename("/open/p", "/open/r"),
      does.rename("/open/q", "/open/p"),
      does.rename("/open/r", "/open/q"),
    ],
  },
  "up from a directory that moves": {
    path: "/open/p/../mark",
    before: [does.mkdir("/open/p"), does.put("/open/mark", 10), does.put("/home/v/mark", 20)],
    acts: [does.rename("/open/p", "/home/v/p"), does.symlink("/home/v/p", "/open/p")],
  },
  "up twice from where the program is, which moves": {
    path: "../../mark",
    from: "/open/p/s",
    before: [
      does.mkdir("/open/p"),
      does.mkdir("/open/p/s"),
      does.put("/open/mark", 10),
      does.put("/home/mark", 20),
    ],
    acts: [does.rename("/open/p/s", "/home/v/s"), does.rename("/home/mark", "/home/other")],
  },
  "a link gets another text": {
    path: "/open/way/x",
    before: TWO_DIRECTORIES.concat(does.symlink("p", "/open/way"), does.symlink("q", "/open/way2")),
    acts: [
      does.rename("/open/way2", "/open/way"),
      does.unlink("/open/way"),
      does.symlink("../open/p", "/open/way"),
    ],
  },
  "a link with a long text gets another one": {
    path: "/open/way",
    before: [
      does.put("/open/p", 10),
      does.put("/open/q", 20),
      does.symlink(`${LONG_WAY}p`, "/open/way"),
      does.symlink(`${LONG_WAY}./q`, "/open/way2"),
    ],
    acts: [
      does.rename("/open/way2", "/open/way"),
      does.symlink(`${LONG_WAY}none`, "/open/way3"),
      does.rename("/open/way3", "/open/way"),
    ],
  },
  "a directory goes and comes again": {
    path: "/open/p/x",
    before: [does.mkdir("/open/p"), does.put("/open/p/x", 10)],
    acts: [
      does.unlink("/open/p/x"),
      does.rmdir("/open/p"),
      does.mkdir("/open/p"),
      does.put("/open/p/x", 30),
    ],
  },
  "a file goes, and another one has its row": {
    path: "/open/p/x",
    before: [does.mkdir("/open/p"), does.put("/open/p/x", 10)],
    acts: [does.unlink("/open/p/x"), does.put("/open/other", 77), does.put("/open/another", 78)],
  },
  "a long name goes, and others have its rows": {
    path: `/open/${LONG}${LONG}`,
    before: [does.put(`/open/${LONG}${LONG}`, 10)],
    acts: [
      does.unlink(`/open/${LONG}${LONG}`),
      does.put(`/open/${LONG}${LONG.slice(0, -1)}+`, 11),
      does.put(`/open/${LONG}${LONG}`, 12),
    ],
  },
  "a directory is a file, and then a link": {
    path: "/open/p/",
    before: [does.mkdir("/open/p")],
    acts: [
      does.rmdir("/open/p"),
      does.put("/open/p", 5),
      does.unlink("/open/p"),
      does.symlink("/etc", "/open/p"),
    ],
  },
  "a directory closes before the one in it opens": {
    path: "/open/p/q/x",
    who: STRANGER,
    before: [
      does.mkdir("/open/p"),
      does.mkdir("/open/p/q"),
      does.put("/open/p/q/x", 10),
      does.chmod("/open/p/q", 0o700),
    ],
    acts: [
      does.chmod("/open/p", 0o700),
      does.chmod("/open/p/q", 0o755),
      does.chmod("/open/p", 0o755),
    ],
  },
  "a file changes while somebody looks at it": {
    path: "/open/a",
    acts: [
      does.put("/open/a", 5000),
      does.chmod("/open/a", 0o600),
      does.unlink("/open/a"),
      does.put("/open/a", 7),
    ],
  },
  "open: two directories change places": {
    path: "/open/p/x",
    open: {},
    before: TWO_DIRECTORIES,
    acts: [
      does.rename("/open/p", "/open/r"),
      does.rename("/open/q", "/open/p"),
      does.unlink("/open/r/x"),
    ],
  },
  "open: a new file in a directory that moves": {
    path: "/open/p/new",
    open: NEW,
    before: [does.mkdir("/open/p"), does.mkdir("/open/q"), does.put("/open/q/new", 20)],
    acts: [
      does.rename("/open/p", "/open/r"),
      does.rename("/open/q", "/open/p"),
      does.rmdir("/open/r"),
    ],
  },
  "open: a new file in a directory that goes": {
    path: "/open/p/new",
    open: NEW,
    before: [does.mkdir("/open/p")],
    acts: [does.rmdir("/open/p"), does.mkdir("/open/p")],
  },
  "open: somebody else makes it first": {
    path: "/open/first",
    open: { flags: Open.CREAT | Open.EXCL, write: true },
    acts: [
      does.put("/open/first", 3),
      does.unlink("/open/first"),
      does.symlink("a", "/open/first"),
    ],
  },
  "open: a new file behind a link": {
    path: "/open/new",
    open: NEW,
    acts: [
      does.unlink("/open/new"),
      does.symlink("/home/v/there", "/open/new"),
      does.put("/home/v/there", 9),
    ],
  },
  "open: another file gets the name of one that is emptied": {
    path: "/open/a",
    open: { flags: Open.TRUNC, write: true },
    before: [does.put("/open/c", 6000)],
    acts: [does.rename("/open/c", "/open/a"), does.put("/open/c", 50)],
  },
  "open: the last name is a link": {
    path: "/open/a",
    open: { nofollow: true },
    acts: [does.unlink("/open/a"), does.symlink("b", "/open/a")],
  },
  "open: nobody else may read it any more": {
    path: "/open/a",
    who: OWNER,
    open: {},
    acts: [
      does.chmod("/open/a", 0o600),
      does.unlink("/open/a"),
      does.put("/open/a", 12),
      does.chmod("/open/a", 0o644),
    ],
  },
}

interface Outcome {
  readonly said: string
  readonly steps: number
  /** What the same `stat` says once all acts are done. */
  readonly last: string | undefined
}
class Stage {
  readonly wrong = new Set<string>()
  private readonly live: Tables
  private readonly start: Tables
  private readonly began = clock.now
  private readonly other: Hand
  private readonly caller: Hand
  private atStep = (): void => {}
  private runs = 0
  constructor(private readonly walk: Walk) {
    const { who = ROOT, from, before = [] } = walk
    const { world } = new Hand(false)
    const { at, tasks } = world
    const { memory } = world.kernel
    const other = newWorker(memory, at, OTHER, tasks)
    // The others are a process of their own, so that the program stays where it is.
    other.seat.proc = newTask(other, { uid: 0, gid: 0 })
    this.other = new Hand(false).with(other)
    for (const act of before) this.must(act(this.other), "before")
    if (from !== undefined) this.must(world.by.chdir(tasks[who]!, from), from)
    const caller = newWorker(memory, at, WORKER, tasks, () => this.atStep())
    this.caller = new Hand(false).with(caller).as(who)
    this.live = tablesOf(world)
    this.start = copyOf(this.live)
  }
  /** Before the call the first `before` acts are made, then each of the next at its step or once the lock is free, and the rest after the call. */
  run(before: number, steps: readonly number[]): Outcome {
    const { acts } = this.walk
    const { words, at } = this.caller.world
    restore(this.live, this.start)
    clock.now = this.began
    const isFree = (): boolean => words[at.base + Head.LOCK] === 0
    let [step, done] = [0, 0]
    const act = (): void => {
      clock.now += SECOND
      this.must(acts[done++]!(this.other), `act ${done} with ${steps.join()}`)
    }
    while (done < before) act()
    this.atStep = () => {
      const now = step++
      while (done - before < steps.length && now >= steps[done - before]! && isFree()) act()
    }
    const result = this.call()
    this.atStep = () => {}
    const said = this.look(result)
    while (done < acts.length) act()
    const last = this.walk.open ? undefined : this.look(this.call())
    if (!isFree()) this.wrong.add(`somebody has the lock after ${steps.join()}`)
    if (this.runs++ % LOOK_EVERY === 0) this.lookThrough(steps)
    clock.now = this.began
    return { said, steps: step, last }
  }
  /** While the program makes a file, an act can find it. Otherwise each does what it is for. */
  private must(errno: number, what: string): void {
    if (errno !== 0 && !this.makes) this.wrong.add(`${what}: errno ${errno}`)
  }
  private get makes(): boolean {
    return ((this.walk.open?.flags ?? 0) & Open.CREAT) !== 0
  }
  /** The new descriptor, or below 0 an errno. */
  private call(): number {
    const { path, open } = this.walk
    return open ? this.caller.open(path, { mode: OWN_MODE, ...open }) : -stat(this.caller, path)
  }
  /** What a call has told, as a text. */
  private look(result: number): string {
    if (result < 0) return `errno ${-result}`
    if (!this.walk.open) return toldOf(this.caller)
    fstat(this.caller, result)
    this.caller.world.five.close(result)
    // A new file can have any row, and its mode tells whose it is.
    return this.makes ? `mode ${modeOf(this.caller)}` : `file ${identityOf(this.caller)}`
  }
  private lookThrough(steps: readonly number[]): void {
    for (const line of broken(this.caller.world).slice(0, 2))
      this.wrong.add(`${line}, after ${steps.join()}`)
  }
}

function tryWalk(name: string, walk: Walk, spreads: number, bad: string[]): string {
  const stage = new Stage(walk)
  const { acts } = walk
  // What is right before the first act, after it, and so on.
  const states = Array.from({ length: acts.length + 1 }, (_, made) => stage.run(made, []).said)
  const right = states.at(-1)
  let [runs, longest] = [0, 0]
  const tryAt = (steps: readonly number[]): number => {
    const got = stage.run(0, steps)
    if (!states.includes(got.said)) bad.push(`${name}, at ${steps.join()}: ${got.said}`)
    if (!walk.open && got.last !== right) bad.push(`${name}, after ${steps.join()}: ${got.last}`)
    runs++
    longest = Math.max(longest, got.steps)
    return got.steps
  }
  // All acts at one step, and then only the first few of them.
  for (let count = acts.length; count > 0; count--) {
    let step = 0
    while (step < tryAt(Array.from({ length: count }, () => step))) step++
    if (step > MOST_STEPS) throw new Error(`${name}: it never ends`)
  }
  const dice = new Dice(runs)
  for (let i = 0; i < spreads; i++)
    tryAt(acts.map(() => dice.below(longest)).toSorted((a, b) => a - b))
  bad.push(...Array.from(stage.wrong, (line) => `${name}: ${line}`))
  return `${name}: ${runs} times, up to ${longest} steps, ${new Set(states).size} answers`
}

export function walks(spreads = SPREADS, wanted = ""): PartResult {
  const bad: string[] = []
  const said = Object.entries(WALKS)
    .filter(([name]) => name.includes(wanted))
    .map(([name, each]) => tryWalk(name, each, spreads, bad))
  return { text: said.join("\n"), bad }
}
