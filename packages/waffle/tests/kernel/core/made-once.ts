/**
 * A call of the kernel is made once, also when the engine throws away the compiled code that has made it before the call is over.
 * Firefox 162 goes on before the call then, when that answers a 64-bit number, and makes it again. So a `write` put its bytes into a
 * pipe twice, and those that a `read` had brought were lost. See `forJavaScript` in `../../../scripts/kernel-module.ts`.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import type { PartResult } from "../../../../../lab/combined/core/parts.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { PipesInRust } from "../../../kernel/core/pipes-in-rust.ts"
import { PIPE_BUF } from "../../../kernel/tables/layout.ts"
import { coreOf } from "./page-world.ts"

/** So many turns until the engine has compiled all that they run, with a pause now and then in which it can begin to use that. */
const TURNS = 30_000
const AT_ONCE = 1000
/** As much as one step moves. */
const MOST = 8192
const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve))

/** Numbered words through a pipe. One that is missing or comes twice is not the next one. */
class Words {
  readonly wrong: string[] = []
  private onWake: (() => void) | undefined
  private readonly pipes: PipesInRust
  private readonly from: number
  private readonly to: number
  private readonly piece = new Uint32Array(PIPE_BUF / Uint32Array.BYTES_PER_ELEMENT)
  private sent = 0
  private came = 0
  constructor() {
    const { world, task } = new Hand(false)
    // The Worker where a process lives hears of its wakes by a call in the middle of the kernel's. The page sleeps on a word instead.
    world.kernel.onWake = () => this.onWake?.()
    this.pipes = new PipesInRust(coreOf(world), task.slot)
    ;[this.from, this.to] = world.processes.pipe(task.slot)
  }
  /** Makes this turn, and `act` in the middle of the call that wakes somebody. False when none has. */
  during(turn: () => void, act: () => void): boolean {
    let isWoken = false
    this.onWake = () => {
      isWoken = true
      act()
    }
    turn()
    this.onWake = undefined
    return isWoken
  }
  /** False when there is no room, and the next read wakes the writer. */
  private write(): boolean {
    const { piece, sent } = this
    for (let i = 0; i < piece.length; i++) piece[i] = sent + i
    const count = this.pipes.write(this.to, new Uint8Array(piece.buffer))
    if (count === BLOCK) return false
    if (count !== PIPE_BUF) throw new Error(`a write answers ${count}`)
    this.sent += piece.length
    return true
  }
  /** False when there is nothing, and the next write wakes the reader. */
  private read(): boolean {
    const bytes = this.pipes.read(this.from, MOST)
    if (bytes === BLOCK) return false
    if (!(bytes instanceof Uint8Array)) throw new Error(`a read answers ${bytes}`)
    for (const word of new Uint32Array(bytes.buffer)) {
      if (word !== this.came) this.wrong.push(`word ${word} comes in place of ${this.came}`)
      this.came = word + 1
    }
    return true
  }
  /** A reader waits, and the write wakes it. */
  readonly wakesReader = (): void => {
    while (this.read()) {}
    this.write()
  }
  /** A writer waits, and the read wakes it. */
  readonly wakesWriter = (): void => {
    while (this.write()) {}
    this.read()
  }
}

/** Compiled code that copies bytes counts on these two to stay what they are. */
const typed = Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array
const { set, slice } = typed
const changeSet = (): void => {
  typed.set = function (...given) {
    set.apply(this, given)
  }
}
const changeSlice = (): void => {
  typed.slice = function (...given) {
    return slice.apply(this, given) as Uint8Array<ArrayBuffer>
  }
}

export async function madeOnce(): Promise<PartResult> {
  const words = new Words()
  const bad: string[] = []
  const tryOne = async (what: string, turn: () => void, change: () => void): Promise<void> => {
    for (let i = 0; i < TURNS; i++) {
      turn()
      if (i % AT_ONCE === 0) await pause()
    }
    if (!words.during(turn, change)) bad.push(`${what}: nobody was woken`)
    turn()
    bad.push(...words.wrong.splice(0).map((wrong) => `${what}: ${wrong}`))
  }
  try {
    await tryOne("a write", words.wakesReader, changeSet)
    await tryOne("a read", words.wakesWriter, changeSlice)
  } finally {
    Object.assign(typed, { set, slice })
  }
  return { text: "a write and a read whose caller was thrown away meanwhile", bad }
}
