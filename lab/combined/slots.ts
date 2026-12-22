/**
 * Keep the instances of programs that have ended, so that the next run needs no new one. One slot belongs to one running
 * program at a time, and only the same program gets it again. Before that it is put back to how a new instance is, when
 * its Worker has nothing else to do or at the latest when it is taken.
 */
import { GLOBAL_PREFIX } from "./first-memory.ts"
import { type Image, PAGE, type Program, sizeOf } from "./program.ts"

export interface SlotLimits {
  /** How many instances a Worker keeps, and how many pages they have together. */
  readonly slots: number
  readonly pages: number
  /** How many pages larger than a new memory a kept one may be. It cannot shrink. */
  readonly grown: number
}
/** The small programs of a script, and two or three shells. */
const LIMITS: SlotLimits = { slots: 12, pages: 480, grown: 32 }

export interface SlotCounts {
  /** New instances, runs in a kept one, and instances that were given up. */
  made: number
  reused: number
  dropped: number
  /** Comparisons with an instance that never ran, and what they found. */
  checked: number
  readonly wrong: string[]
}

export class Slots {
  /** The one used last is at the end. */
  private readonly idle: Image[] = []
  private pages = 0
  /** Instances let go since the last collection that this Worker asked for. */
  private dead = 0
  readonly counts: SlotCounts = { made: 0, reused: 0, dropped: 0, checked: 0, wrong: [] }
  /** With `fresh`, which makes an instance that nobody runs, every kept one is compared with it. */
  constructor(private readonly most = LIMITS, private readonly fresh?: (program: Program) => Image, private readonly onDrop: (pages: number) => void = () => {}) {}

  /** What they have, in pages. */
  get held(): number {
    return this.pages
  }
  take(program: Program): Image | undefined {
    const at = this.idle.findLastIndex((image) => image.program === program)
    if (at < 0) return undefined
    const [image] = this.idle.splice(at, 1) as [Image]
    this.pages -= sizeOf(image)
    if (image.used) this.putBack(image)
    if (this.fresh) this.check(image, "taken")
    this.counts.reused++
    return image
  }
  /** The program in `image` is gone. */
  give(image: Image): void {
    if (this.idle.includes(image) || image.lenders.length > 0) throw new Error(`${image.program.name} is not free`)
    const { program, spoiled } = image
    if (spoiled || !program.again || sizeOf(image) > program.first.pages + this.most.grown) return this.drop(image)
    image.used = true
    this.idle.push(image)
    this.pages += sizeOf(image)
    while (this.idle.length > this.most.slots || this.pages > this.most.pages) {
      const oldest = this.idle.shift()!
      this.pages -= sizeOf(oldest)
      this.drop(oldest)
    }
  }
  /** The Worker has nothing else to do. */
  tidy(): void {
    for (const image of this.idle) if (image.used) this.putBack(image)
  }
  private putBack(image: Image): void {
    putBack(image)
    image.used = false
    if (this.fresh) this.check(image, "put back")
  }
  private drop(image: Image): void {
    this.onDrop(sizeOf(image))
    this.counts.dropped++
    this.dead++
  }
  /** Another Worker cannot get a memory. No engine has a call to collect, but V8 does it when a new one is asked for in vain. */
  makeRoom(): void {
    for (const image of this.idle.splice(0)) this.drop(image)
    this.pages = 0
    if (this.dead === 0) return
    this.dead = 0
    try {
      new WebAssembly.Memory({ initial: 1, maximum: 1 })
      this.dead = 1
    } catch {
      // Collected, and still no room.
    }
  }
  private check(image: Image, when: string): void {
    this.counts.checked++
    const found = difference(image, this.fresh!(image.program))
    if (found && this.counts.wrong.length < 20) this.counts.wrong.push(`${image.program.name} ${when}: ${found}`)
  }
}

function putBack({ exports, place: { guest }, program: { first }, resetCopies }: Image): void {
  const all = guest.bytes.length
  const used = exports.__waffle_reset() * PAGE
  resetCopies?.()
  exports.__waffle_clear(0, first.from)
  guest.bytes.set(first.bytes, first.from)
  exports.__waffle_clear(first.from + first.bytes.length, used)
  // A program that keeps to its size left nothing here.
  if (all > used) exports.__waffle_clear(used, all)
}

/** The first byte or global that is not as in an instance that never ran. */
function difference(image: Image, fresh: Image): string | undefined {
  const [mine, theirs] = [image, fresh].map(({ place: { guest: { bytes } } }) => new Int32Array(bytes.buffer)) as [Int32Array, Int32Array]
  for (let i = 0; i < mine.length; i++) if (mine[i] !== (i < theirs.length ? theirs[i] : 0)) return `${mine[i]} at address ${i * Int32Array.BYTES_PER_ELEMENT}`
  const [values, first] = [image, fresh].map(({ exports }) => exports as unknown as Record<string, () => unknown>) as [Record<string, () => unknown>, Record<string, () => unknown>]
  const names = Object.keys(values).filter((name) => name.startsWith(GLOBAL_PREFIX))
  if (names.length === 0) return "no globals to compare"
  const other = names.find((name) => !Object.is(values[name]!(), first[name]!()))
  return other && `${other} is ${String(values[other]!())} and not ${String(first[other]!())}`
}
