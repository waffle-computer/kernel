/** A sibling wakes and stores beside a word while an atomic instruction works on it, at every moment from the look at who is in. */
import "../../../../kernel/core-install.ts"
import { afterAll, expect, test } from "bun:test"
import wabt from "wabt"
import { EXCHANGE_VALUES } from "../../../../kernel/shared-memory/exchange/contract.ts"
import { loadExchange } from "../../../../kernel/shared-memory/exchange/exchange.ts"
import type { ThreadOptions } from "../../../../kernel/shared-memory/turns/part.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { AT, PAGE, run, System, type Thread } from "./fixture.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const [HERE] = AT
const VECTOR = 16
/** In the middle of a piece, with a whole vector before and behind it. */
const PLACE = 4 * VECTOR
const STRETCH = 3 * VECTOR
const SAMPLED = "local.tee 5"
const LOOK = "\n i32.const 0\n i32.const 0\n i32.const 0\n call 0\n"
/** More than an instruction has moments. */
const NEVER = 1000

/**
 * The real module, but its merge reads no bytes of the file once it has its sample of the copy. What a sibling stores at that
 * moment is what a plain write would take away. No other import is called between the sample and the write.
 */
async function withLook(): Promise<WebAssembly.Module> {
  const compiler = await wabt()
  const url = new URL("../../../../kernel/core/exchange.wasm", import.meta.url)
  const read = compiler.readWasm(await Bun.file(url).bytes(), { threads: true, simd: true })
  const text = read.toText({})
  read.destroy()
  const merge = /\(export "merge" \(func (\d+)\)\)/.exec(text)?.[1]
  const start = text.indexOf(`(func (;${merge};)`)
  const at = text.indexOf(SAMPLED, start) + SAMPLED.length
  const next = text.indexOf("(func (;", start + 1)
  if (start < 0 || at < start || at > next) throw new Error("The merge has another shape")
  const changed = text.slice(0, at) + LOOK + text.slice(at)
  const parsed = compiler.parseWat("exchange.wat", changed, { threads: true, simd: true })
  const { buffer } = parsed.toBinary({})
  parsed.destroy()
  return new WebAssembly.Module(new Uint8Array(buffer))
}
const looking = await loadExchange(() => withLook(), EXCHANGE_VALUES)

/** Counts whatever a thread does from its look at who is in, and lets the sibling act there. */
class Moments {
  at = 0
  looks = 0
  private action: ((at: number) => void) | undefined
  private isCounting = false
  private isActing = false

  watch(action: (at: number) => void): void {
    this.action = action
    this.at = 0
    this.looks = 0
    this.isCounting = false
  }
  stop(): void {
    this.action = undefined
  }
  look(): void {
    this.looks++
    this.isCounting = true
    this.happen()
  }
  happen(): void {
    if (!this.action || !this.isCounting || this.isActing) return
    this.isActing = true
    this.action(this.at++)
    this.isActing = false
  }

  readonly change = (given: ThreadOptions, { program }: Thread): ThreadOptions => {
    const { core, guest } = given
    const happen = (): void => this.happen()
    return {
      ...given,
      run: looking(guest, { program, thread: 0 }),
      core: {
        kernel: core.kernel,
        stage: core.stage,
        around: core.around,
        whole: (work) => {
          happen()
          return core.whole(work)
        },
      },
      inside: () => {
        const count = given.inside()
        this.look()
        return count
      },
      hold: (part, buffer, brings) => {
        const file = given.hold(part, buffer, brings)
        return {
          get buffer() {
            happen()
            return file.buffer
          },
          get brings() {
            return file.brings
          },
          raise: () => {
            happen()
            return file.raise()
          },
        }
      },
    }
  }
}

/** The first opcode of each family, its operands, and what a word of 1 is afterwards. */
const INSTRUCTIONS = [
  { name: "load", family: 0x10, first: 0n, second: 0n, after: 1 },
  { name: "store", family: 0x17, first: 5n, second: 0n, after: 5 },
  { name: "add", family: 0x1e, first: 5n, second: 0n, after: 6 },
  { name: "exchange", family: 0x41, first: 7n, second: 0n, after: 7 },
  { name: "compare-exchange", family: 0x48, first: 1n, second: 9n, after: 9 },
  { name: "failed compare-exchange", family: 0x48, first: 2n, second: 9n, after: 1 },
] as const
type Instruction = (typeof INSTRUCTIONS)[number]

interface Case {
  readonly instruction: Instruction
  readonly opcode: number
  readonly word: number
  readonly width: number
  /** Where the sibling stores, from the start of the mapping. */
  readonly beside: number
  readonly bytes: readonly number[]
}

/** Before and behind the word, and across both edges of its vector, unless the word itself is there. */
function storesBeside(word: number, width: number) {
  const one = [0xa1]
  const two = [0xb1, 0xb2]
  const places: [beside: number, bytes: readonly number[]][] = [
    [word - 1, one],
    [word + width, one],
    [PLACE - 1, two],
    [PLACE + VECTOR - 1, two],
  ]
  return places.filter(([at, bytes]) => at >= word + width || at + bytes.length <= word)
}

function* casesOf(bits: number, index: number): Generator<Case> {
  const width = bits / 8
  for (const word of [PLACE, PLACE + VECTOR / 2])
    for (const instruction of INSTRUCTIONS)
      for (const [beside, bytes] of storesBeside(word, width))
        yield { instruction, opcode: instruction.family + index, word, width, beside, bytes }
}

function scene() {
  const system = new System()
  const moments = new Moments()
  const a = system.program().thread({ change: moments.change })
  run(a.turns.start())
  const map = a.of.map("file", a)
  const sibling = a.of.sibling(system.other)
  run(sibling.turns.start())
  sibling.turns.leave()
  const file = system.file(map.part)

  /** All zeros but the word, and a walk that finds nothing to do. */
  function reset({ word }: Case): void {
    a.store(HERE + PLACE - VECTOR, ...new Uint8Array(STRETCH))
    a.of.data[HERE + word] = 1
    // With a sibling Brought stays one turn behind, so the note looks new for a while.
    for (let i = 0; i < 3; i++) a.call()
  }

  /** The three places that have to agree, as far as this instruction and this store reach. */
  function wrong({ instruction, word, beside, bytes }: Case, isPublished: boolean): string[] {
    const expected = new Uint8Array(STRETCH)
    const at = PLACE - VECTOR
    expected[word - at] = instruction.after
    expected.set(bytes, beside - at)
    const { data } = a.of
    const places: [name: string, all: Uint8Array][] = [["copy", data.subarray(HERE)]]
    if (isPublished) places.push(["twin", data.subarray(HERE + PAGE)], ["file", file])
    return places
      .filter(([, all]) => !Buffer.from(all.subarray(at, at + STRETCH)).equals(expected))
      .map(([name]) => name)
  }

  /** The sibling goes in at one moment and stores at a later one. How many moments there were, and what is lost. */
  function play(it: Case, enters: number, stores: number) {
    reset(it)
    const { turns } = sibling
    const entering = turns.enter()
    let isIn = false
    let hasStored = false
    let mustWait = false
    const enter = (): void => {
      isIn = entering.next().done === true
      mustWait = !isIn
    }
    const store = (): void => {
      sibling.store(HERE + it.beside, ...it.bytes)
      hasStored = true
    }
    moments.watch((at) => {
      if (at === enters) enter()
      if (at === stores && isIn) store()
    })
    const { instruction, opcode, word } = it
    const { first, second } = instruction
    const value = run(a.turns.atomic(opcode, HERE + word, first, second))
    moments.stop()
    const { at: count, looks } = moments
    if (!isIn) run(entering)
    if (!hasStored) store()
    const inCopy = wrong(it, false)
    sibling.call()
    const lost = inCopy.concat(wrong(it, true))
    turns.leave()
    return { count, looks, mustWait, value, lost }
  }
  return { play }
}

/** What went wrong, and how often the sibling could store at once or had to wait for the instruction. */
class Tally {
  readonly losses: string[] = []
  early = 0
  late = 0

  constructor(private readonly play: ReturnType<typeof scene>["play"]) {}

  /** The sibling goes in at each moment, and stores at each one from there on. */
  tryAll(it: Case): void {
    const { count, looks } = this.play(it, NEVER, NEVER)
    // The walk before the instruction had nothing to do, so the look is that of the instruction itself.
    expect(looks).toBe(1)
    for (let enters = 0; enters < count; enters++) {
      let stores = enters
      while (stores < count && this.canStore(it, enters, stores)) stores++
    }
  }

  /** False when the sibling had to wait. It stores after the instruction then, whatever moment was meant. */
  private canStore(it: Case, enters: number, stores: number): boolean {
    const { lost, mustWait, value } = this.play(it, enters, stores)
    const { name } = it.instruction
    if (value !== (name === "store" ? 0n : 1n)) this.losses.push(`${name}: answered ${value}`)
    if (lost.length > 0) {
      const places = `${name} at ${it.word - PLACE}, ${it.bytes.length} beside at ${it.beside - PLACE}`
      this.losses.push(`${places}, in at ${enters}, stores at ${stores}: ${lost.join(" ")}`)
    }
    if (mustWait) this.late++
    else this.early++
    return !mustWait
  }
}

for (const [index, bits] of [
  [0, 32],
  [1, 64],
  [2, 8],
  [3, 16],
] as const)
  inRust(`a waking sibling's store beside a word of ${bits} bits is never lost`, () => {
    const tally = new Tally(scene().play)
    for (const it of casesOf(bits, index)) tally.tryAll(it)
    const { early, late, losses } = tally
    // Both ways in happen: before the instruction makes its own news, and while that isn't seen yet.
    expect(early).toBeGreaterThan(0)
    expect(late).toBeGreaterThan(0)
    expect({ losses: losses.length, first: losses.slice(0, 5) }).toEqual({ losses: 0, first: [] })
  })
