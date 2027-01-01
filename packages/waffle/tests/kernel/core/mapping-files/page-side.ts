import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { Access, Open, Whence } from "../../../../kernel/abi/wire.ts"
import type { PageCore } from "../../../../kernel/core/page.ts"
import { Unfinished } from "../../../../kernel/worker/task/unfinished.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { serveFiles } from "../../../../kernel/shared-memory/files/page.ts"
import { FileVisits } from "../../../../kernel/shared-memory/files/visit.ts"
import type { Volume } from "../disk-volume.ts"
import { PATH } from "../mapping-pages/file.ts"
import { inOne } from "../replies.ts"
import { coreOf, pageBeside, pageProcess } from "../page-world.ts"
import { Shared, tick } from "./shared.ts"

/** For a visit that nobody stops. */
export const never = new AbortController().signal

/** The page with a process and a descriptor of its own. A turn makes its step again as `PageTurns` does. */
export class PageSide extends Shared {
  readonly page: PageCore
  readonly slot: number
  readonly fd: number
  readonly visits: FileVisits
  turns = 0
  /** Runs before each step of a turn is made again. */
  between: () => void = () => {}

  constructor(file = Shared.full(), access: Access = Access.READ | Access.WRITE) {
    super(file)
    const world = pageBeside(file.h.world)
    this.page = coreOf(world)
    serveFiles(this.page, this.buffers, () => this.publish)
    this.slot = pageProcess(world)
    this.fd = this.opened(PATH, access)
    this.visits = new FileVisits(this.page, (step) => this.turn(step))
  }
  opened(path: string, access: Access, fdFlags = 0): number {
    const how = { flags: Open.CREAT, access, follow: true, fdFlags, mode: 0o600 }
    const fd = this.page.needed.open(this.slot, path, how, new Unfinished(this.slot))
    if (fd === undefined || fd < 0) throw new Error(`${path}: ${fd}`)
    return fd
  }
  private row: Promise<unknown> = Promise.resolve()
  turn(step: () => number): Promise<number> {
    const mine = this.row.then(() => this.steps(step))
    this.row = mine.catch(() => {})
    return mine
  }
  private async steps(step: () => number): Promise<number> {
    this.turns++
    try {
      for (let i = 0; i < 1000; i++) {
        const answer = step()
        if (answer !== BLOCK) return answer
        await tick()
        this.between()
      }
      throw new Error("the turn never ends")
    } finally {
      this.page.over()
    }
  }
  get position(): number {
    const { needed } = this.page
    const seek = inOne(needed).seek as (...given: (number | bigint)[]) => bigint
    return Number(seek(needed.caller(this.slot), this.fd, 0n, Whence.CUR))
  }
  async visit(offset: number, length: number, signal = never) {
    const shown: number[][] = []
    const size = await this.visits.visit(this, offset, length, signal, (bytes) => {
      if (this.isMapped(bytes)) this.file.busy(Busy.Check, this.file.page)
      shown.push(Array.from(bytes))
    })
    return { size, shown }
  }
  isMapped(bytes: Uint8Array): boolean {
    return bytes.buffer === this.file.buffer
  }
  serveDisk(volume: Volume): void {
    this.between = () => volume.disk.serveLoads()
  }
}
