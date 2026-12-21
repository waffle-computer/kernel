import { ProcessErrno, ProcessError } from "../../core/control/errors.ts"
import { PipeDirection } from "../../core/slot-kind.js"
import { ProgramBufferKind, type SharedControlAllocator } from "../../memory/control.js"
import {
  Int32ArrayConstructor,
  arrayAppend,
  atomicsLoad,
  atomicsStore,
  atomicsWait,
  cryptoRandomUUID,
  isInstance,
} from "../intrinsics.ts"
import { ENDPOINT_CELL_BYTES, allocatePipeBuffer } from "./control.js"
import type { PipePublicationRegistry } from "./registry.js"
import {
  FIRST_USE,
  reclaimPipeBuffer,
  trackPipeBuffer,
  wantPipeBuffer,
  type PipeBufferSource,
  type PipeCells,
  type PipeEndCells,
  type PipeParts,
} from "./reuse.js"
import { newPipeBuffer, resetPipeBuffer, type PipeLimits } from "./ring.js"
import { SharedPipe } from "./shared-pipe.js"

/** Longest wait, in milliseconds, for the page to return a closed pipe's buffer. */
const RETURN_WAIT = 5_000
/** Buffers a program with no memory budget asks back: there a closed pipe can also be collected. */
export const UNBUDGETED_PIPE_BUFFERS = 16

const clock = performance.now.bind(performance)

export interface OwnPipeBuffersOptions {
  readonly allocateShared?: SharedControlAllocator | undefined
  /** The command root's registry. The page notifies its wake word with a return. */
  readonly registry: PipePublicationRegistry
  /** The most buffers to ask back. */
  readonly limit: number
  readonly checkActive?: (() => void) | undefined
  /** Longest wait for a return, in milliseconds. */
  readonly returnWait?: number | undefined
}

/** A buffer with its cells, stable physical allocation id, and the last pipe this Worker made of them. */
interface OwnBuffer {
  readonly allocationId: string
  readonly buffer: SharedArrayBuffer
  readonly cells: PipeCells
  readonly limits: PipeLimits
  use: number
  /** No ring incarnation is left for another pipe. */
  spent: boolean
}

interface SpareCells {
  readonly allocationId: string
  readonly cells: PipeCells
}

/**
 * The pipe buffers one Worker made and wants back. A budget charges each for as long as the program
 * runs, so `pipe()` first takes one whose last pipe has ended. The list never leaves its Worker: a
 * thread, a forked child and an exec successor each start their own.
 */
export class OwnPipeBuffers implements PipeBufferSource {
  private readonly own: OwnBuffer[] = []
  /** Cells of a pipe whose buffer the quota refused, for the next pipe. */
  private spareCells: SpareCells | undefined

  constructor(private readonly options: OwnPipeBuffersOptions) {}

  acquire(limits: PipeLimits): PipeParts {
    return this.take(limits) ?? this.make(limits)
  }

  private make(limits: PipeLimits): PipeParts {
    try {
      return this.allocate(limits)
    } catch (error) {
      if (!isInstance(error, ProcessError) || error.errno !== ProcessErrno.NOMEM) throw error
      const returned = this.awaitReturn(limits)
      if (!returned) throw error
      return returned
    }
  }

  private allocate(limits: PipeLimits): PipeParts {
    const allocate: SharedControlAllocator =
      this.options.allocateShared ?? ((length) => allocatePipeBuffer(length))
    if (this.own.length >= this.options.limit) {
      const allocationId = cryptoRandomUUID()
      const cells: PipeCells = {
        read: newCells(allocate, allocationId, PipeDirection.READ),
        write: newCells(allocate, allocationId, PipeDirection.WRITE),
      }
      const buffer = newPipeBuffer(limits, allocate, {
        kind: ProgramBufferKind.PIPE_RING,
        allocationId,
      })
      return { buffer, use: FIRST_USE, cells, allocationId }
    }
    const spare = (this.spareCells ??= allocateSpareCells(allocate))
    const buffer = newPipeBuffer(limits, allocate, {
      kind: ProgramBufferKind.PIPE_RING,
      allocationId: spare.allocationId,
    })
    this.spareCells = undefined
    trackPipeBuffer(buffer)
    arrayAppend(this.own, {
      allocationId: spare.allocationId,
      buffer,
      cells: spare.cells,
      limits,
      use: FIRST_USE,
      spent: false,
    })
    return { buffer, use: FIRST_USE, cells: spare.cells, allocationId: spare.allocationId }
  }

  /** The parts of a returned pipe with these limits, blank again. */
  private take(limits: PipeLimits): PipeParts | undefined {
    for (let index = 0; index < this.own.length; index++) {
      const own = this.own[index]!
      if (own.spent || !sameLimits(own.limits, limits)) continue
      const use = reclaimPipeBuffer(own.buffer)
      if (use === undefined) continue
      own.use = use
      own.spent = !resetPipeBuffer(own.buffer, limits)
      if (own.spent) continue
      clearFlags(own.cells.read)
      clearFlags(own.cells.write)
      return { buffer: own.buffer, use, cells: own.cells, allocationId: own.allocationId }
    }
    return undefined
  }

  /**
   * The quota refused a new buffer. Wait while a pipe of this Worker has ended and the page has not
   * returned it yet. The page marks it in a task of its own, so a program that opens and closes
   * pipes faster than the page runs gets here. A pipe the page holds is not waited for: a child that
   * lives on may have it. `checkActive` ends the wait of a killed program.
   */
  private awaitReturn(limits: PipeLimits): PipeParts | undefined {
    const wake = this.options.registry.wake
    const deadline = clock() + (this.options.returnWait ?? RETURN_WAIT)
    for (;;) {
      const observed = atomicsLoad(wake, 0)
      this.options.checkActive?.()
      const ended = this.wantEnded(limits)
      const returned = this.take(limits)
      if (returned) return returned
      const remaining = deadline - clock()
      if (!ended || remaining <= 0) return undefined
      atomicsWait(wake, 0, observed, remaining)
    }
  }

  /** Ask for a wake with each return still due. False when none is. */
  private wantEnded(limits: PipeLimits): boolean {
    let ended = false
    for (let index = 0; index < this.own.length; index++) {
      const own = this.own[index]!
      if (own.spent || !sameLimits(own.limits, limits) || !this.ended(own)) continue
      if (wantPipeBuffer(own.buffer)) ended = true
    }
    return ended
  }

  private ended({ buffer, limits, use }: OwnBuffer): boolean {
    const registry = this.options.registry
    return new SharedPipe({
      id: "",
      buffer,
      use,
      capacity: limits.capacity,
      maxWriters: limits.maxWriters,
      maxReaders: limits.maxReaders,
      wake: registry.wake,
      registry: registry.handle(),
    }).closed
  }
}

/** No `O_NONBLOCK`, `O_APPEND` or any other status flag. */
const NO_STATUS_FLAGS = 0

function allocateSpareCells(allocate: SharedControlAllocator): SpareCells {
  const allocationId = cryptoRandomUUID()
  return {
    allocationId,
    cells: {
      read: newCells(allocate, allocationId, PipeDirection.READ),
      write: newCells(allocate, allocationId, PipeDirection.WRITE),
    },
  }
}

function newCells(
  allocate: SharedControlAllocator,
  allocationId: string,
  direction: PipeDirection,
): PipeEndCells {
  const lifetimeKind =
    direction === PipeDirection.READ
      ? ProgramBufferKind.PIPE_READ_LIFETIME
      : ProgramBufferKind.PIPE_WRITE_LIFETIME
  const flagsKind =
    direction === PipeDirection.READ
      ? ProgramBufferKind.PIPE_READ_FLAGS
      : ProgramBufferKind.PIPE_WRITE_FLAGS
  return {
    lifetime: allocate(ENDPOINT_CELL_BYTES, { kind: lifetimeKind, allocationId }),
    fdflags: allocate(ENDPOINT_CELL_BYTES, { kind: flagsKind, allocationId }),
  }
}

/** The end that takes the cells writes their lifetime word. */
function clearFlags({ fdflags }: PipeEndCells): void {
  atomicsStore(new Int32ArrayConstructor(fdflags), 0, NO_STATUS_FLAGS)
}

function sameLimits(left: PipeLimits, right: PipeLimits): boolean {
  return (
    left.capacity === right.capacity &&
    left.maxWriters === right.maxWriters &&
    left.maxReaders === right.maxReaders
  )
}
