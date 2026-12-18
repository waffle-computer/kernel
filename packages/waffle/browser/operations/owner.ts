import {
  elapsedFrom,
  Field,
  MAX_VALUE,
  OPERATION_BYTES,
  OPERATION_SLOTS,
  OperationCells,
  operationClock,
  Result,
} from "./cells.js"
import type { GuestOperationBinding, OperationBinding } from "./protocol.js"
import type {
  OperationDiagnostics,
  OperationImage,
  OperationResult,
  OperationSummary,
} from "./types.js"

type Image = Pick<OperationImage, "pid" | "generation" | "tid" | "captureId">
interface Capture {
  readonly image: Image
  readonly binding: OperationBinding
  readonly cells: OperationCells
  readonly origin: number
  pipeReadWait?: OperationSummary
}

function result(code: number): OperationResult | undefined {
  switch (code) {
    case Result.completed:
      return { phase: "completed" }
    case Result.signalPending:
      return { phase: "cancelled", reason: "signal-pending" }
    case Result.processStop:
      return { phase: "cancelled", reason: "process-stop" }
    case Result.pollError:
      return { phase: "failed", reason: "poll-error" }
  }
}

function readSummary(capture: Capture, now: number): OperationSummary | undefined {
  const { cells, origin } = capture
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = cells.read(Field.sequence)
    if (first === undefined || first % 2 !== 0) continue
    const active = cells.read(Field.active)
    const started = cells.read(Field.started)
    const code = cells.read(Field.result)
    const duration = cells.read(Field.duration)
    const completed = cells.read(Field.completed)
    const cancelled = cells.read(Field.cancelled)
    const failed = cells.read(Field.failed)
    if (cells.read(Field.sequence) !== first) continue
    if (
      active === undefined ||
      started === undefined ||
      code === undefined ||
      duration === undefined ||
      completed === undefined ||
      cancelled === undefined ||
      failed === undefined
    )
      continue
    const latest = result(code)
    return {
      ...(active
        ? {
            active: {
              phase: "waiting",
              elapsedMs: started === MAX_VALUE ? null : elapsedFrom(origin + started, now),
            },
          }
        : {}),
      ...(latest ? { latest: { ...latest, elapsedMs: duration } } : {}),
      completed,
      cancelled,
      failed,
    }
  }
}

function retire(summary: OperationSummary | undefined): OperationSummary | undefined {
  if (!summary?.active) return summary
  const { active, ...confirmed } = summary
  return {
    ...confirmed,
    retirement: { phase: "retired-unconfirmed", elapsedMs: active.elapsedMs },
  }
}

function copy(summary: OperationSummary | undefined): OperationSummary | undefined {
  if (!summary) return
  return {
    completed: summary.completed,
    cancelled: summary.cancelled,
    failed: summary.failed,
    ...(summary.active ? { active: { ...summary.active } } : {}),
    ...(summary.latest ? { latest: { ...summary.latest } } : {}),
    ...(summary.retirement ? { retirement: { ...summary.retirement } } : {}),
  }
}

/**
 * Where an owner's counters start. A new owner starts both at zero; a start value is an integer
 * from 0 to `MAX_VALUE`.
 */
export interface OperationOwnerStart {
  /** The capture tag the latest enrollment took; the next enrollment takes the one after it. */
  readonly captureId?: number
  /** Images already refused because the page could not charge another table buffer. */
  readonly skippedImages?: number
}

function counterStart(name: keyof OperationOwnerStart, value: number | undefined): number {
  if (value === undefined) return 0
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_VALUE)
    throw new RangeError(`Operation ${name} must start at an integer from 0 to ${MAX_VALUE}`)
  return value
}

/**
 * Records one row per eligible image. The table grows by one fixed `OPERATION_BYTES` buffer of
 * `OPERATION_SLOTS` rows whenever every row is owned, so no number of live images fills it; an
 * image is refused only when the page cannot charge another buffer. Departed rows keep the last
 * `OPERATION_SLOTS` images.
 */
export class OperationOwner {
  private readonly buffers: SharedArrayBuffer[] = []
  private unavailable = false
  private readonly slots: (Capture | undefined)[] = []
  private readonly history: OperationImage[] = []
  private nextHistory = 0
  private captureId: number
  private skippedImages: number
  constructor(
    private readonly allocate: (length: number) => SharedArrayBuffer,
    private readonly owned: (image: Image) => boolean,
    start: OperationOwnerStart = {},
  ) {
    this.captureId = counterStart("captureId", start.captureId)
    this.skippedImages = counterStart("skippedImages", start.skippedImages)
  }

  enroll(pid: number, generation: number, tid: number): GuestOperationBinding | undefined {
    if (this.unavailable || this.captureId === MAX_VALUE) return
    if (!this.buffers.length && !this.grow()) {
      this.unavailable = true
      return
    }
    this.reconcile()
    const slot = this.freeSlot()
    if (slot < 0) {
      this.skippedImages = Math.min(MAX_VALUE, this.skippedImages + 1)
      return
    }
    const captureId = ++this.captureId
    const origin = operationClock()
    const binding = { ...this.rowOf(slot), captureId, origin }
    const cells = new OperationCells(binding)
    cells.assign()
    this.slots[slot] = { image: { pid, generation, tid, captureId }, binding, cells, origin }
    return binding
  }

  snapshot(): OperationDiagnostics {
    if (this.unavailable) return { status: "unavailable" }
    if (!this.buffers.length) return { status: "empty" }
    const owned = this.reconcile()
    const history = this.history
      .slice(this.nextHistory)
      .concat(this.history.slice(0, this.nextHistory))
    const departed = history.map(({ pipeReadWait, ...image }) => ({
      ...image,
      pipeReadWait: copy(pipeReadWait),
    }))
    return { status: "recording", owned, departed, skippedImages: this.skippedImages }
  }

  /** A free table slot, growing the table when every row is owned; -1 when it cannot grow. */
  private freeSlot(): number {
    const free = this.slots.indexOf(undefined)
    if (free >= 0) return free
    const first = this.slots.length
    return this.grow() ? first : -1
  }

  /** Charge one more table buffer; false when the page refuses it. */
  private grow(): boolean {
    let buffer: SharedArrayBuffer
    try {
      buffer = this.allocate(OPERATION_BYTES)
    } catch {
      return false
    }
    this.buffers.push(buffer)
    for (let row = 0; row < OPERATION_SLOTS; row++) this.slots.push(undefined)
    return true
  }

  /** The buffer and in-buffer row a table slot names. */
  private rowOf(slot: number): Pick<OperationBinding, "buffer" | "slot"> {
    return {
      buffer: this.buffers[Math.trunc(slot / OPERATION_SLOTS)]!,
      slot: slot % OPERATION_SLOTS,
    }
  }

  private reconcile(): OperationImage[] {
    const now = operationClock()
    const rows: OperationImage[] = []
    for (let slot = 0; slot < this.slots.length; slot++) {
      const capture = this.slots[slot]
      if (!capture) continue
      const pipeReadWait = readSummary(capture, now)
      if (pipeReadWait) capture.pipeReadWait = pipeReadWait
      if (!this.owned(capture.image)) {
        this.archive(slot, capture)
        continue
      }
      rows.push({ ...capture.image, pipeReadWait: copy(pipeReadWait) })
    }
    return rows
  }

  private archive(slot: number, capture: Capture): void {
    new OperationCells({ ...capture.binding, captureId: 0 }).assign()
    this.slots[slot] = undefined
    this.history[this.nextHistory] = {
      ...capture.image,
      pipeReadWait: retire(capture.pipeReadWait),
    }
    this.nextHistory = (this.nextHistory + 1) % OPERATION_SLOTS
  }
}
