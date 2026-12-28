import type { Size } from "../../../own/terminals.ts"
import type { TerminalCheckpoint, TerminalFrame, TerminalPosition } from "../../../types/tabs.ts"
import { capture } from "./capture.ts"
import { type FromLeader, type Granted, LeaderSays, type Want } from "./messages.ts"
import type { Shared, Watcher } from "./shared.ts"

type Restart = { isCut: true } | { isCut: false; state: Uint8Array; format: string }

/** One terminal in one other tab. */
export class Copy implements Watcher {
  /** The tab has all output before this byte, and waits for more. */
  private wanted: Want | undefined
  private cancel: (() => void) | undefined
  private confirmed = false

  constructor(
    readonly number: number,
    readonly shared: Shared,
    readonly isWritable: boolean,
    private readonly say: (message: FromLeader) => void,
    private readonly drop: (copy: Copy) => void,
  ) {
    shared.watch(this)
  }
  get granted(): Granted {
    const { number, isWritable, shared } = this
    return { copy: number, id: shared.id, title: shared.title, isWritable }
  }

  want(message: Want): void {
    // A view whose deadline elapsed replaces the pending request with one without a format.
    this.wanted = message
    this.cancel?.()
    this.cancel = undefined
    this.more()
  }
  more(): void {
    if (!this.wanted || this.cancel) return
    const { at, generation, format } = this.wanted
    const { positions, kept, checkpoint, isOver } = this.shared
    const grid = positions.at(at, generation)
    if (grid) {
      if (isOver || at !== kept.end || generation !== positions.latest.generation) this.send(grid)
      return
    }
    if (format === undefined || format !== checkpoint?.format) return this.restart()
    this.say({ kind: LeaderSays.Capturing, copy: this.number, request: this.wanted.request })
    this.cancel = capture(this.shared, checkpoint, (value) => {
      this.cancel = undefined
      this.restart(value)
    })
  }
  private restart(value?: TerminalCheckpoint): void {
    const { positions } = this.shared
    const grid = value && positions.at(value.at, value.generation)
    if (value && grid && grid.cols === value.cols && grid.rows === value.rows)
      return this.send(grid, { isCut: false, state: value.state, format: this.wanted!.format! })
    this.send(positions.start(), { isCut: true })
  }
  /** Capture and suffix cross the channel together. Every size applies before the bytes at its position. */
  private send(start: TerminalPosition, restart?: Restart): void {
    const { positions, kept, isOver } = this.shared
    const grids = positions.after(start.generation)
    // Ordinary reads skip the previous grid when the very next event is a resize or EOF.
    if (restart || start.at < (grids[0]?.at ?? kept.end)) grids.unshift(start)
    const frames = grids.map((grid, index): TerminalFrame => {
      const next = grids[index + 1]
      const bytes = kept.since(grid.at, next?.at)
      const isCurrent = next === undefined
      if (index === 0 && restart) return { ...grid, bytes, isCurrent, ...restart }
      return { ...grid, bytes, isCurrent, isCut: false }
    })
    const { request } = this.wanted!
    this.wanted = undefined
    this.say({ kind: LeaderSays.Frames, copy: this.number, request, frames, final: isOver })
  }
  typed(count: number): void {
    this.say({ kind: LeaderSays.Typed, copy: this.number, count })
  }
  over(): void {
    if (this.wanted) return this.more()
    this.say({ kind: LeaderSays.Drain, copy: this.number })
  }
  type(bytes: Uint8Array): void {
    if (this.isWritable && !this.shared.isOver) this.shared.type(this, bytes)
  }
  resize(size: Size): void {
    if (!this.shared.isOver) this.shared.resize(this, size)
  }
  /** The view sends Leave only after enqueuing the confirmed frames, or if it closes. */
  confirm(): void {
    if (!this.shared.isOver || this.confirmed) return
    this.confirmed = true
    this.say({ kind: LeaderSays.Finished, copy: this.number })
  }
  expire(): void {
    if (!this.confirmed) this.say({ kind: LeaderSays.Expired, copy: this.number })
    this.drop(this)
  }
  leave(): void {
    // Aborting a provider can synchronously revoke this view during a timeout request.
    this.wanted = undefined
    this.cancel?.()
    this.shared.leave(this)
  }
}
