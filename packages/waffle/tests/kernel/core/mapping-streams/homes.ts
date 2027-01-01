/** A program whose file is mapped. The bridge, the core and the part are the real ones. The test is the host that has the homes, so it
 * can say who uses a part, and do something wherever the call lets go of the lock. */
import { strict as assert } from "node:assert"
import type { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { WIDE } from "../../../../kernel/abi/module-shape.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import type { Offers } from "../../../../kernel/core/host-calls.ts"
import { Answer } from "../../../../kernel/core/shared-numbers.ts"
import { Busy, type MappingCalls, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { FileTransfer } from "../../../../kernel/shared-memory/transfer.ts"
import type { HeldPart } from "../../../../kernel/shared-memory/exchange/exchange.ts"
import type { RustCore } from "../../core.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { Head } from "../../../../kernel/tables/store.ts"
import type { File } from "../mapping-pages/file.ts"
import { BUFFER, Program } from "../program.ts"

/** What the bridge hears of `file_take` beside errnos. */
export const Take = { HELD: 0, IN_USE: -1 } as const
/** What `file_need` says when `mapping_resize` has to come first, and how the kernel says it. */
const [GAP, RESIZE] = [-1, -(2 ** 31) + 4]
/** The memory of the program, in pages of 64 KiB. */
const MEMORY = 10
/** What `mapping_part` leaves on the stage. */
const PART_BYTES = 88
/** The calls of the kernel whose order counts. Those with a path have vectors, which JavaScript cannot pass on. */
const WATCHED = [
  "read",
  "read_at",
  "write",
  "take_pages",
  "write_pages",
  "give_pages_back",
  "truncate",
  "allocate",
  "keep_starts",
  "let_go",
  "ask_disk",
  "rest",
  "mapping_resize",
] as const
type Mutable<T> = { -readonly [Key in keyof T]: T[Key] }
type Call = (...args: unknown[]) => number | bigint

/** The Worker of the program, and how it changes the parts. */
interface Side {
  readonly core: RustCore
  readonly caller: number
  readonly calls: MappingCalls
}

export class Homes {
  /** What the bridge has asked of the kernel and of this host, in that order. */
  readonly log: string[] = []
  /** What the kernel answered to the calls that were made with a part. */
  readonly answers: number[] = []
  readonly program: Program
  /** Runs where the call waits for a part. It goes on when this returns, or ends with an errno. */
  onWait: (part: number) => number | void = () => assert.fail("nobody lets go of the part")
  /** Runs when the bridge has a part, before the call is made again. */
  onTake: (part: number) => void = () => {}
  onFinish: () => void = () => {}
  /** Runs when the kernel has made one of the calls that are watched. */
  after: (name: string) => void = () => {}
  /** Says something else than the part does. */
  refuses: (part: number) => number = () => Take.HELD
  maySleep = true
  /** Another Worker has the lock meanwhile, see `lockHolder`. */
  otherHolder = 0
  private readonly transfer: FileTransfer
  private held = 0

  constructor(
    readonly h: Hand,
    private readonly side: Side,
    private readonly homeOf: (part: number) => HeldPart | undefined,
  ) {
    const core: Mutable<RustCore> = side.core
    const { kernel, waitsOf } = core
    this.transfer = new FileTransfer(core.stage)
    core.kernel = this.watched(kernel)
    core.waitsOf = (...args) => ({ ...waitsOf(...args), ...this.imports() })
    this.program = new Program(h, MEMORY)
    core.kernel = kernel
    core.waitsOf = waitsOf
  }

  private watched(kernel: Offers): Offers {
    const calls = WATCHED.map((name) => {
      const offered = WIDE + name in kernel ? WIDE + name : name
      const call = (kernel as unknown as Record<string, Call>)[offered]!
      assert.equal(typeof call, "function", name)
      const watched: Call = (...args) => {
        this.log.push(name)
        const answer = call(...args)
        this.after(name)
        return answer
      }
      return [offered, watched] as const
    })
    return { ...kernel, ...Object.fromEntries(calls) } as Offers
  }

  private imports() {
    const { h, log, side, transfer } = this
    const { calls, caller, core } = side
    const needs = new DataView(core.stage.buffer, core.stage.byteOffset - AREA.STAGE, AREA.BYTES)
    const own = (by: number, part?: number): void => {
      assert.equal(by, caller)
      if (part !== undefined) assert.ok(this.homeOf(part))
      assert.equal(h.world.lockHolder, this.otherHolder)
    }
    const imports = {
      may_sleep: () => Number(this.maySleep),
      file_need: (by: number) => {
        own(by)
        log.push("need")
        if (needs.getInt32(AREA.NEED_FIRST, true) === RESIZE) return GAP
        return transfer.needed(Answer.NEEDS)
      },
      file_take: (by: number, part: number) => {
        own(by, part)
        assert.equal(this.held, 0)
        const taken = this.take(part)
        log.push(taken === Take.HELD ? "take" : "in use")
        if (taken === Take.HELD) this.onTake(part)
        return taken
      },
      file_wait: (by: number, part: number) => {
        own(by, part)
        assert.equal(this.held, 0)
        assert.equal(this.loan, 0)
        log.push("wait")
        // Others use the same stage while this one waits.
        core.stage.fill(0xee)
        return this.onWait(part) ?? 0
      },
      file_finish: (by: number, part: number, answer: number, changes: number) => {
        own(by, part)
        assert.equal(this.held, part)
        log.push("finish")
        this.answers.push(answer)
        transfer.finish(answer, part, this.homeOf(part)!, changes === 1)
        assert.equal(calls.call("mapping_busy", caller, part, Busy.Release), Answer.DONE)
        this.held = 0
        this.onFinish()
      },
    }
    return imports as unknown as Record<keyof typeof imports, WebAssembly.ImportValue>
  }

  private take(part: number): number {
    const refused = this.refuses(part)
    if (refused !== Take.HELD) return refused
    const { calls, caller, core } = this.side
    const before = core.stage.slice(0, PART_BYTES)
    const state = calls.call("mapping_part", caller, part)
    core.stage.set(before)
    if (state !== PartState.Full) return Take.IN_USE
    if (calls.call("mapping_busy", caller, part, Busy.Take) !== Answer.DONE) return Take.IN_USE
    this.held = part
    return Take.HELD
  }

  /** The first page that this Worker has for a long write, or 0. */
  get loan(): number {
    return this.h.world.store[Head.HELD + this.side.core.worker]!
  }
  /** The calls since the last look. */
  told(): string {
    return this.log.splice(0).join(" ")
  }
  bytes(count: number): Uint8Array {
    return this.program.bytes.slice(BUFFER, BUFFER + count)
  }
  /** Nobody has the lock, a part or the pages of a write, and the thread keeps no file. */
  over(): void {
    const { kernel } = this.h.world
    for (const use of [P.Uses, P.UsesToo, P.Cuts])
      assert.equal(kernel.proc(this.h.task.slot, use), 0)
    assert.equal(this.held, 0)
    assert.equal(this.loan, 0)
    assert.equal(this.h.world.lockHolder, 0)
  }
}

/** The same with one part, which begins with the file or behind it. */
export class HomeOfFile extends Homes {
  constructor(readonly file: File) {
    super(file.h, file.program, (part) => (part === file.part ? heldPart(file) : undefined))
  }
  /** Another Worker uses the part, until the call has to wait for it. Answers how often it did. */
  inUse(meanwhile: () => void = () => {}): () => number {
    const { file } = this
    let waits = 0
    file.busy(Busy.Take, file.page)
    this.onWait = () => {
      assert.equal(++waits, 1)
      file.busy(Busy.Release, file.page)
      meanwhile()
    }
    return () => waits
  }
  override over(): void {
    super.over()
    this.file.free()
  }
}
export function heldPart({ buffer, brings }: File): HeldPart {
  return { buffer, brings: brings[0]!, raise: () => Atomics.add(brings, 0, 1n) + 1n }
}
