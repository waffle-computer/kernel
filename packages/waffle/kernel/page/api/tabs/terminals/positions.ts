import type { Size } from "../../../own/terminals.ts"
import type { SharedTerminalLocal, TerminalPosition } from "../../../types/tabs.ts"
import { sizeOf } from "../../terminals/size.ts"
import type { KeptOutput } from "./kept-output.ts"

/** A window may change size indefinitely without the terminal printing another byte. */
const MAX_CHANGES = 4096

export class Positions {
  onSize: SharedTerminalLocal["onSize"]
  private readonly grids: TerminalPosition[] = [{ ...sizeOf(), at: 0, generation: 0 }]
  constructor(private readonly kept: KeptOutput) {}

  release(): void {
    this.grids.length = 0
    this.onSize = undefined
  }

  get latest(): TerminalPosition {
    return this.grids.at(-1)!
  }

  resize({ cols, rows }: Size): TerminalPosition {
    const { kept, grids } = this
    const position = { at: kept.end, cols, rows, generation: this.latest.generation + 1 }
    grids.push(position)
    // Prune here so solo output still only writes the byte ring.
    let drop = 0
    while (grids[drop + 1] && grids[drop + 1]!.at < kept.first) drop++
    if (grids.length - drop > MAX_CHANGES) {
      drop = Math.floor(grids.length / 2)
      kept.first = Math.max(kept.first, grids[drop]!.at)
    }
    if (drop) grids.splice(0, drop)
    return position
  }

  /** A cut uses the last grid in force at that byte. */
  start(): TerminalPosition {
    const at = this.kept.start()
    const grid = this.grids.findLast((one) => one.at <= at)!
    return { ...grid, at }
  }

  /** The byte must belong to the interval between this generation and the next. */
  at(at: number, generation: number): TerminalPosition | undefined {
    if (!Number.isSafeInteger(at) || !this.kept.has(at) || at > this.kept.end) return
    if (!Number.isSafeInteger(generation)) return
    const index = generation - this.grids[0]!.generation
    const grid = this.grids[index]
    const next = this.grids[index + 1]
    if (!grid || grid.at > at || (next && next.at < at)) return
    return { ...grid, at }
  }

  after(generation: number): TerminalPosition[] {
    return this.grids.slice(generation - this.grids[0]!.generation + 1)
  }
}
