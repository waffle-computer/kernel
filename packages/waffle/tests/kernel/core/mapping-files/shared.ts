/** A mapped file whose test is the delivery service and the other Workers. The core, its admission and its file calls are real. */
import { strict as assert } from "node:assert"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { EIO } from "../../../../core/control/errno.ts"
import { BLOCK } from "../../../../kernel/abi/calls.ts"
import { AREA } from "../../../../kernel/core/area.ts"
import { answerOf, valueOf } from "../../../../kernel/core/reply.ts"
import { Step } from "../../../../kernel/core/shared-numbers.ts"
import { Unfinished } from "../../../../kernel/worker/task/unfinished.ts"
import { Busy, Pages } from "../../../../kernel/shared-memory/calls.ts"
import type { LocalBuffers, Publish } from "../../../../kernel/shared-memory/files/contract.ts"
import { FileImports } from "../../../../kernel/shared-memory/files/imports.ts"
import type { FileParts } from "../../../../kernel/shared-memory/files/parts.ts"
import { workerFiles } from "../../../../kernel/shared-memory/files/worker.ts"
import type { RustCore } from "../../core.ts"
import { CREATE, Volume } from "../disk-volume.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { fillText, resize, writeAt } from "../programs.ts"

export const PAGE = 4096
/** The mapped part, and an ordinary rest of the same file behind it. */
export const PART = 65536
export const SIZE = PART + 3 * PAGE
export const HOME = 0x5a
export const REST = "behind the part"
/** A file of the image whose contents are not in the store. */
export const LATER = "/bin/tool"

export interface FileCalls {
  read_at(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  write(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  mapping_visit(caller: number, fd: number, offset: bigint, length: number, write: boolean): number
  truncate(caller: number, fd: number, size: bigint, step: number): bigint
}

/** Contents that differ from those of the file, so that every byte tells where it is from. */
export function longFile(h = new Hand(false)): { h: Hand; fd: number } {
  const fd = h.open(PATH, { ...CREATE, mode: 0o755 })
  assert.equal(resize(h, fd, SIZE), 0)
  assert.equal(writeAt(h, fd, PART, fillText(h, REST)), 0)
  return { h, fd }
}
/** One page long. The program has stored in all of its part, also behind the end of the file. */
export function short(): File {
  const h = new Hand(false)
  const fd = h.open(PATH, CREATE)
  assert.equal(resize(h, fd, PAGE), 0)
  const file = new File(h, fd)
  file.run(Pages.Load)
  file.home.fill(HOME)
  return file
}
/** Mapped in two parts, the second one `from` there on. The program has stored in all of both. */
export function inTwoParts(
  size = 2 * PART,
  from = PART,
  h = new Hand(false),
): { file: File; second: File } {
  const fd = h.open(PATH, CREATE)
  assert.equal(resize(h, fd, size), 0)
  const file = new File(h, fd)
  const second = new File(h, fd, PART, from, 3 * PART)
  for (const one of [file, second]) {
    one.run(Pages.Load)
    one.home.fill(HOME)
  }
  return { file, second }
}
export function evict({ core, at }: Volume): void {
  for (let i = 0; i < 3; i++) core.letPagesGo(0, at.pages, at.pages)
}
/** Mapped as a whole, with every other page on the disk and holes between them. */
export function coldPages(bytes: number): { file: File; volume: Volume } {
  const volume = new Volume()
  const { h } = volume
  const fd = h.open(PATH, CREATE)
  assert.equal(resize(h, fd, bytes), 0)
  for (let at = 0; at < bytes; at += 2 * PAGE)
    assert.equal(writeAt(h, fd, at, fillText(h, "cold")), 0)
  assert.equal(volume.disk.commit(), 0)
  evict(volume)
  return { file: new File(h, fd, bytes), volume }
}
/** The same as `longFile` in a volume, with no page of it in memory. */
export function coldFile(): { file: File; volume: Volume } {
  const volume = new Volume()
  const { h, fd } = longFile(volume.h)
  assert.equal(writeAt(h, fd, 5 * PAGE, fillText(h, "cold")), 0)
  assert.equal(volume.disk.commit(), 0)
  evict(volume)
  return { file: new File(h, fd), volume }
}

export class Shared {
  /** Whether this Worker has the buffer. */
  isHere = true
  arrival = Promise.withResolvers<number>()
  readonly requests: number[] = []
  raised = 0
  /** Runs directly before a call or a wait looks for the buffer. */
  beforeGet: () => void = () => {}
  readonly buffers: LocalBuffers = {
    get: (part) => {
      this.beforeGet()
      return this.isHere ? this.fileOf(part)?.buffer : undefined
    },
    request: (part) => {
      this.requests.push(part)
      return this.arrival.promise
    },
  }
  /** What it throws comes out of the raise. */
  beforeRaise: () => void = () => {}
  /** Other parts of the same file. */
  readonly others: File[] = []
  private fileOf(part: number): File | undefined {
    return [this.file].concat(this.others).find((file) => file.part === part)
  }
  readonly publish: Publish = (_caller, part, buffer, brings) => {
    const file = this.fileOf(part)
    assert.ok(file)
    assert.equal(brings, Atomics.load(file.brings, 0))
    return {
      buffer,
      brings,
      raise: () => {
        this.beforeRaise()
        this.raised++
        return Atomics.add(file.brings, 0, 1n) + 1n
      },
    }
  }

  constructor(readonly file = Shared.full()) {}
  static full(world = new Hand(false)): File {
    const { h, fd } = longFile(world)
    const file = new File(h, fd)
    file.run(Pages.Load)
    file.home.fill(HOME)
    return file
  }
}

/** Whenever `isRefused` says so, nobody who makes calls with this core gets the second part. */
export function refuse(
  { core, parts }: { readonly core: RustCore; readonly parts: FileParts },
  second: File,
  isRefused: () => boolean,
): void {
  type Calls = Record<string, (...words: number[]) => number>
  const { kernel } = core
  const { mapping_busy } = kernel as unknown as Calls
  const refuses = (caller: number, part: number, action: number): number =>
    part === second.part && action === Busy.Take && isRefused()
      ? -EIO
      : mapping_busy!(caller, part, action)
  Object.assign(core, { kernel: { ...kernel, mapping_busy: refuses } })
  parts.calls.call = ((name: string, ...words: number[]) =>
    core.whole(() => (core.kernel as unknown as Calls)[name]!(...words))) as typeof parts.calls.call
}

/** Another file, which takes the pages that nobody has. */
export class Crowd {
  private readonly fd: number
  private bytes = 0
  constructor(private readonly h: Hand) {
    this.fd = h.open("/open/crowd", CREATE)
    assert.ok(this.fd > 0)
  }
  fill(): void {
    while (writeAt(this.h, this.fd, this.bytes, fillText(this.h, "crowd")) === 0) this.bytes += PAGE
    assert.ok(this.bytes > 0)
  }
}

/** The Worker of the program that has mapped the file. */
export class Program extends Shared {
  readonly core = this.file.program.core
  readonly caller = this.file.program.caller
  readonly parts = workerFiles(this.core, this.publish, this.buffers)
  readonly imports = new FileImports(this.parts)
  readonly calls = this.core.kernel as unknown as FileCalls
  readonly area = new DataView(
    this.core.stage.buffer,
    this.core.stage.byteOffset - AREA.STAGE,
    AREA.BYTES,
  )

  get by(): Unfinished {
    return new Unfinished(this.file.h.task.slot)
  }
  readAt(from: number, bytes: number, by = this.by): number {
    const { caller, file } = this
    const attempt = (): number => {
      const reply = this.calls.read_at(caller, file.fd, from, bytes, Step.WHOLE)
      this.moved = valueOf(reply)
      return answerOf(reply)
    }
    return this.parts.through(by, attempt, false)
  }
  writeAt(from: number, bytes: Uint8Array, by = this.by): number {
    const { caller, file } = this
    const attempt = (): number => {
      this.core.stage.set(bytes)
      const reply = this.calls.write(caller, file.fd, from, bytes.length, Step.WHOLE)
      this.moved = valueOf(reply)
      return answerOf(reply)
    }
    return this.parts.through(by, attempt, true)
  }
  /** The other half of the last answer. */
  moved = 0
  bytes(count: number): number[] {
    return Array.from(this.core.stage.subarray(0, count))
  }
  /** Waits as a thread does: it looks again only after its wake word has moved. */
  async until(look: () => number): Promise<number> {
    const { slot } = this.file.h.task
    for (let i = 0; i < 500; i++) {
      const answer = look()
      if (answer !== BLOCK) return answer
      const seen = this.core.around.parkedAt
      for (let j = 0; j < 500 && this.core.wakeWord(slot) === seen; j++) await tick()
      assert.notEqual(this.core.wakeWord(slot), seen, "nobody wakes it")
    }
    return assert.fail("it never ends")
  }
}
export const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1))
