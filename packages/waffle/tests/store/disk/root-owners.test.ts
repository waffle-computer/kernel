import { afterAll, expect, test } from "bun:test"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { PAGE } from "../../../kernel/tables/store.ts"
import { Errno } from "../../../kernel/tables/files.ts"
import { APART } from "../../../store/disk/flushes.ts"
import { MemoryFile } from "../memory-file.ts"
import { readVolume } from "../../../store/disk/volume.ts"
import { reopens } from "./reopens.ts"
import { chooseForFile } from "../../kernel/scene.ts"
import { mounted as mount } from "../mounted.ts"
import type { Programs } from "../programs.ts"
import { createPage, expectPages } from "./checked.ts"

await chooseForFile(afterAll)

/**
 * Some owners take turns with one volume, and any write of a root record can throw with only its first bytes in the file.
 * Whatever a sync called saved must be there for whoever opens the volume next. An owner may only be told that somebody
 * else has written to it if somebody has, or if a root record is there in part.
 */
const SIZES = { inodes: 256, pages: 256 }
const PLACES = 2 * PAGE
const ROOT_BYTES = 128
/** A write ends here as often as at any other byte: right before the mark, inside it, and right after it. */
const SPECIAL_ENDS = [0, 36, 37, 40, 43, 44, ROOT_BYTES]
const OWNERS = 3
const TURNS = 14

interface Owner {
  readonly store: Programs
  readonly disk: SharedDisk
  readonly unsaved: number[]
  left: number
}

function mounted(file: MemoryFile): Owner {
  const { store, disk } = mount(file, SIZES)
  return { store, disk, unsaved: [], left: 0 }
}

/** The same numbers for the same seed. */
function numbers(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

const reopen = reopens(SIZES)
class Turns {
  readonly file = new MemoryFile()
  readonly steps: string[] = []
  private readonly owners: (Owner | undefined)[] = Array.from({ length: OWNERS }, () => undefined)
  private readonly saved: number[] = []
  private readonly next: (below: number) => number
  private made = 0
  /** How many root records that say something new were written, or begun, so far. */
  private changes = 0
  private tears = 0
  /** So many root records are written well before one is torn. */
  private wellBefore = 0
  /** The places where the last write that changed something got there in part. */
  private readonly parts = new Set<number>()
  constructor(seed: number) {
    this.next = numbers(seed)
    const { file } = this
    file.write = (from, options) => {
      if (options.at >= PLACES) return MemoryFile.prototype.write.call(file, from, options)
      return this.root(from, options)
    }
  }

  private root(from: Uint8Array, options: { at: number }): number {
    const { file } = this
    const old = file.bytesAt(options.at, from.length)
    const isTorn = this.tears > 0 && this.wellBefore-- <= 0
    const length = isTorn ? this.end() : from.length
    if (from.subarray(0, length).some((byte, i) => byte !== old[i])) this.changes++
    MemoryFile.prototype.write.call(file, from.subarray(0, length), options)
    this.note(options.at, from, old)
    if (!isTorn) return length
    this.tears--
    this.steps.push(`  torn after ${length} bytes at ${options.at}`)
    throw new DOMException("no more room", "QuotaExceededError")
  }

  private note(at: number, wanted: Uint8Array, before: Uint8Array): void {
    const now = this.file.bytesAt(at, wanted.length)
    if (now.every((byte, i) => byte === wanted[i])) this.parts.delete(at)
    else if (now.some((byte, i) => byte !== before[i])) this.parts.add(at)
  }

  private end(): number {
    return this.next(2) === 0
      ? SPECIAL_ENDS[this.next(SPECIAL_ENDS.length)]!
      : this.next(ROOT_BYTES + 1)
  }

  run(): void {
    for (let turn = 0; turn < TURNS; turn++) this.turn(this.next(OWNERS))
    expect(this.saved.length).toBeGreaterThan(0)
  }

  private turn(who: number): void {
    const owner = this.open(who)
    if (this.next(3) === 0) this.look(owner, who)
    for (let i = this.next(4); i > 0; i--) this.act(owner, who)
    owner.left = this.changes
    for (const keeps of [true, false]) {
      const { store } = reopen(readVolume(this.file.crashed(() => keeps)))
      for (const n of this.saved) expectPages(store, `/f${n}`, [n])
    }
  }

  private open(who: number): Owner {
    const back = this.owners[who]
    if (back && this.isStill(back, who)) {
      this.steps.push(`${who} is back`)
      return back
    }
    this.steps.push(back ? `${who} has to open it anew` : `${who} opens it`)
    return (this.owners[who] = mounted(this.file))
  }

  private isStill({ disk, left }: Owner, who: number): boolean {
    if (disk.isStillMine()) return true
    if (left === this.changes && this.parts.size === 0)
      throw new Error(`${who} is told of somebody else, and there was nobody`)
    return false
  }

  /** So often that the newest record is old enough, and the next one goes over the older one. */
  private look({ disk, unsaved }: Owner, who: number): void {
    if (unsaved.length > 0) return
    for (let i = 0; i < APART + 1; i++) {
      disk.save()
      if (!disk.isStillMine()) throw new Error(`${who} has only looked, and ends`)
    }
    this.steps.push(`${who} comes and goes`)
  }

  private act(owner: Owner, who: number): void {
    // A page that writes a new tree now and then, and a browser that rarely refuses something.
    owner.disk.checkpointAt = this.next(3) === 0 ? 0 : Infinity
    const injected = this.next(3) === 0 ? 1 : 0
    this.tears = injected
    this.wellBefore = this.next(2)
    if (this.next(3) > 0) this.make(owner)
    while (owner.disk.step());
    const answer = owner.store.sync()
    this.steps.push(`${who} syncs [${owner.unsaved.join()}]: ${answer}`)
    if (answer !== 0) {
      expect(injected - this.tears).toBe(1)
      expect(answer).toBe(-Errno.NOSPC)
    }
    expect(answer).toBe(owner.disk.isRefused ? -Errno.NOSPC : 0)
    this.tears = 0
    if (answer !== 0 || owner.unsaved.length === 0) return
    // Another operation in the same turn could save these files before the next owner looks.
    const { store } = reopen(readVolume(this.file.crashed(() => false)))
    for (const n of owner.unsaved) expectPages(store, `/f${n}`, [n])
    this.saved.push(...owner.unsaved.splice(0))
  }
  private make({ store, disk, unsaved }: Owner): void {
    const n = ++this.made
    const path = `/f${n}`
    if (!createPage(store, disk, path, n)) return
    unsaved.push(n)
  }
}

const [FIRST, SEEDS, LIMIT_MS] = [
  Number(process.env.FIRST ?? 1),
  Number(process.env.SEEDS ?? 60),
  Number(process.env.LIMIT_MS ?? Infinity),
]
test(`what an owner has saved stays, whoever tears root records before or after: ${SEEDS} seeds`, () => {
  const wrong = new Map<string, { seed: number; steps: readonly string[]; count: number }>()
  const started = performance.now()
  let tried = 0
  for (
    let seed = FIRST;
    seed < FIRST + SEEDS && performance.now() - started < LIMIT_MS;
    seed++, tried++
  ) {
    const turns = new Turns(seed)
    try {
      turns.run()
    } catch (error) {
      const what = String(error).replace(/\d+/, "n")
      const known = wrong.get(what)
      const shorter = !known || turns.steps.length < known.steps.length
      wrong.set(what, {
        seed: shorter ? seed : known.seed,
        steps: shorter ? turns.steps : known.steps,
        count: (known?.count ?? 0) + 1,
      })
    }
  }
  if (LIMIT_MS < Infinity) console.error(`${tried} seeds`)
  for (const [what, { seed, steps, count }] of wrong)
    console.error(`${what}: ${count} seeds, the shortest is ${seed}\n${steps.join("\n")}`)
  expect(Array.from(wrong.keys())).toEqual([])
}, 120_000)
