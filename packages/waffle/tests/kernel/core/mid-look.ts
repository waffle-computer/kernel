/**
 * A Worker is lost in the middle of a change while somebody is in the middle of a look, without the lock. Another one takes the change
 * back during that look, in Rust or in TypeScript. The look must tell what was there before, or what is there now when the change was
 * over. `walks.ts` and `between.ts` do the same with whole changes. The build that pauses before loads too stops a look everywhere:
 * `LAB_CORE=rust-loads bun packages/waffle/tests/kernel/core/mid-look.ts [TIMES]`, with `SEED`.
 */
import { Doomed, inTypeScript, loadInRust } from "./lost.ts"
import { positiveCount } from "./counts.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { copyOf, restore, type Tables, tablesOf } from "../compared-tables.ts"
import { broken, clock, newWorker, OTHER, stopClock, WORKER } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { coreFile } from "./files.ts"
import {
  bytesOf,
  chmod,
  fillAt,
  fstat,
  link,
  open,
  readAt,
  rename,
  resize,
  stat,
  toldOf,
  truncate,
  unlink,
} from "./programs.ts"
import { Dice } from "./dice.ts"
import { chooseCore } from "./version.ts"

const [TAKER, LATE] = [OTHER + 1, OTHER + 2]
/** How often each change meets each look. */
const TIMES = positiveCount(process.argv[2] ?? 20, "repetition count")
/** One change in so many is over before anybody is lost. */
const OVER_EVERY = 9
/** Everything is looked through once in so many times. */
const LOOK_EVERY = 16
const SECOND = 1000

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
const inRust = await loadInRust()

type Look = (h: Hand) => string
/** It answers an errno. */
type Act = (h: Hand) => number
interface Change {
  readonly before?: readonly Act[]
  readonly act: Act
}
const { world } = new Hand(false)
const { at, tasks } = world
const { memory } = world.kernel
const live = tablesOf(world)
const isFree = (): boolean => world.words[at.base + Head.LOCK] === 0
const [readers, changers, others] = [new Hand(false), new Hand(false), new Hand(false)]
/** Somebody who has just come. The tables go back again and again, so whatever anybody remembers of them could be wrong. */
const newcomer = (): Hand => others.with(newWorker(memory, at, LATE, tasks))

function must(errno: number): void {
  if (errno !== 0) throw new Error(`a step before the look fails with ${errno}`)
}
function made(path: string, bytes: number): number {
  const h = newcomer()
  const fd = open(h, path, Open.CREAT)
  must(fillAt(h, fd, 0, bytes))
  return fd
}
const kept = made("/open/f", 7000)
made("/open/g", 300)
made("/open/d/in", 77)

const said = (errno: number, tell: () => string): string =>
  errno === 0 ? tell() : `errno ${errno}`
const statOf =
  (path: string): Look =>
  (h) =>
    said(stat(h, path), () => toldOf(h))
const LOOKS: Readonly<Record<string, Look>> = {
  "stat of a file": statOf("/open/f"),
  "stat below a directory": statOf("/open/d/in"),
  fstat: (h) => said(fstat(h, kept), () => toldOf(h)),
  read: (h) => said(readAt(h, kept, 0, 7500), () => `bytes ${Bun.hash(bytesOf(h))}`),
}
const makes =
  (path: string): Act =>
  (h) =>
    Math.max(-open(h, path, Open.CREAT), 0)
const removes: Act = (h) => unlink(h, "/open/f")
const CHANGES: Readonly<Record<string, Change>> = {
  "remove a file": { act: removes },
  "a new file with its name, maybe in its row": { before: [removes], act: makes("/open/f") },
  "another file takes its place": { act: (h) => rename(h, "/open/g", "/open/f") },
  "the directory above it moves": { act: (h) => rename(h, "/open/d", "/open/e/d") },
  "a second name": { act: (h) => link(h, "/open/f", "/open/h") },
  "another mode": { act: (h) => chmod(h, "/open/f", 0o600) },
  "cut it": { act: (h) => resize(h, kept, 100) },
  "make it longer by its name": { act: (h) => truncate(h, "/open/f", 9000) },
  "write more pages than one": { act: (h) => fillAt(h, kept, 50, 20_000) },
}

/** How often everything happened that this is about. */
const happened = { lost: 0, over: 0, old: 0, fresh: 0 }
let runs = 0

/** One change that meets one look. */
class Meeting {
  readonly wrong = new Set<string>()
  private readonly start: Tables
  /** What the look tells before the change and after it. */
  private readonly old: string
  private readonly fresh: string
  private readonly steps: number
  private readonly stepsOfChange: number
  private atStep = (): void => {}
  private readonly doomed = new Doomed(live, (step) => newWorker(memory, at, WORKER, tasks, step))
  constructor(
    private readonly look: Look,
    private readonly act: Act,
    /** Whoever looks has looked before, so it remembers the way. */
    private readonly isWarm: boolean,
  ) {
    this.start = copyOf(live)
    this.old = look(newcomer())
    clock.now += SECOND
    must(act(newcomer()))
    this.fresh = look(newcomer())
    restore(live, this.start)
    this.stepsOfChange = this.doomed.stepsOf((world) => act(changers.with(world)))
    restore(live, this.start)
    let steps = 0
    this.tell(this.reader(), () => void steps++)
    this.steps = steps
  }
  private reader(): Hand {
    const other = newWorker(memory, at, OTHER, tasks, () => this.atStep())
    const reader = readers.with(other.with({ isForOneCall: false }))
    for (const lock of [reader.world.kernel.mutex, reader.world.files.lock]) lock.mayPark = false
    if (this.isWarm) this.look(reader)
    restore(live, this.start)
    return reader
  }
  /** What the look tells while `atStep` runs at each of its steps. */
  private tell(reader: Hand, atStep: () => void): string {
    this.atStep = atStep
    try {
      return this.look(reader)
    } finally {
      this.atStep = () => {}
    }
  }
  run(dice: Dice): void {
    const reader = this.reader()
    const [from, stop, after] = [
      dice.below(this.steps),
      dice.below(Math.ceil((this.stepsOfChange * OVER_EVERY) / (OVER_EVERY - 1))),
      1 + dice.below(this.steps),
    ]
    const takeOver = dice.of([inRust, inTypeScript])
    let step = 0
    let isLost = false
    let takeAt: number | undefined
    const takeBack = (): void => {
      if (isLost) takeOver(newWorker(memory, at, TAKER, tasks), WORKER)
      isLost = false
    }
    const got = this.tell(reader, () => {
      const now = step++
      if (takeAt !== undefined) return now >= takeAt ? takeBack() : undefined
      if (now < from || !isFree()) return undefined
      takeAt = now + after
      isLost = this.doomed.isLostAt(stop, (world) => this.act(changers.with(world)))
      happened[isLost ? "lost" : "over"]++
    })
    takeBack()
    if (takeAt === undefined) return
    this.judge(got, this.look(reader), `from step ${from}, stop ${stop}, ${after} later`)
  }
  private judge(got: string, again: string, where: string): void {
    const { old, fresh, wrong } = this
    const late = newcomer()
    const now = this.look(late)
    if (got === old) happened.old++
    else if (got === fresh) happened.fresh++
    else wrong.add(`${where}: half of the change is seen: ${got}`)
    if (got === fresh && got !== old && now === old)
      wrong.add(`${where}: it was told of a change that was taken back`)
    if (now !== old && now !== fresh) wrong.add(`${where}: a new Worker sees half: ${now}`)
    if (again !== now) wrong.add(`${where}: long after that it is still told ${again}`)
    if (runs++ % LOOK_EVERY === 0)
      for (const line of broken(late.world).slice(0, 2)) wrong.add(`${where}: ${line}`)
  }
}

const cold = copyOf(live)
const dice = new Dice(Number(process.env.SEED ?? 7))
const wrong: string[] = []
function meet(name: string, look: Look, { before = [], act }: Change, isWarm: boolean): void {
  restore(live, cold)
  for (const each of before) must(each(newcomer()))
  const meeting = new Meeting(look, act, isWarm)
  for (let i = 0; i < TIMES; i++) meeting.run(dice)
  wrong.push(...Array.from(meeting.wrong, (line) => `${name}, ${line}`))
}
for (const [how, look] of Object.entries(LOOKS))
  for (const [what, change] of Object.entries(CHANGES))
    for (const isWarm of [false, true])
      meet(`${how}${isWarm ? " once more" : ""}, ${what}`, look, change, isWarm)
for (const [what, times] of Object.entries(happened))
  if (times === 0) wrong.push(`it never came to that: ${what}`)
for (const line of wrong.slice(0, 25)) console.log(`WRONG: ${line.slice(0, 400)}`)
console.log(`${runs} looks, ${JSON.stringify(happened)}, ${wrong.length} wrong`)
process.exit(wrong.length === 0 ? 0 : 1)
