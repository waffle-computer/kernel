import { expect } from "bun:test"
import { Hand } from "../../../../../../lab/combined/core/cases.ts"
import { Busy, Pages } from "../../../../kernel/shared-memory/calls.ts"
import { type Change, Publication } from "../../../../kernel/shared-memory/publication.ts"
import { FileTransfer } from "../../../../kernel/shared-memory/transfer.ts"
import { type RustCore, WorkerKernel } from "../../core.ts"
import { END, Head, InodeField, ModeFlag } from "../../../../kernel/tables/store.ts"
import { CREATE } from "../disk-volume.ts"
import { fileRow } from "../findings.ts"
import { File, PATH } from "../mapping-pages/file.ts"
import { PAGE, partAt } from "../mapping-fixture.ts"
import { resize } from "../programs.ts"
import { MemoryPart } from "../../../../kernel/core/regions.ts"
import { nsAt } from "../../../../store/time.ts"

export const SET_USER = 0o4000
export const PROGRAM = 0o755
const { WORDS, MODE, CONTENTS, MTIME, CTIME, SEQ } = InodeField

interface Calls {
  mapping_publish(caller: number, part: number, brings: bigint, program: boolean): number
  mapping_finish(
    caller: number,
    map: number,
    previous: number,
    op: number,
    prot: number,
    commit: boolean,
  ): number
  read_at(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  read_program(caller: number, handle: number, from: number, bytes: number): number
  write(caller: number, fd: number, from: number, bytes: number, step: number): bigint
}
export type Host = File["program"]
export const callsOf = ({ core }: Host): Calls => core.kernel as unknown as Calls

/** A full part of one file, as the image had it, with room for a program's copy of it. */
export class Mapped extends File {
  readonly row: number
  private readonly store: Int32Array

  constructor(mode = PROGRAM, durable = false) {
    const h = new Hand(durable)
    const fd = h.open(PATH, CREATE)
    expect(resize(h, fd, PAGE)).toBe(0)
    h.chmod(PATH, mode)
    super(h, fd)
    this.run(Pages.Load)
    const { files } = h.world
    this.store = files.w
    this.row = files.at.inode + fileRow(h, PATH) * WORDS
    this.store[this.row + MODE]! |= ModeFlag.OF_IMAGE
    expect(h.wrong).toEqual([])
  }

  /** What everybody else can tell of the file, but for its bytes. */
  facts(row = this.row) {
    const { store } = this
    return {
      brings: Atomics.load(this.brings, 0),
      contents: nsAt(store, row + CONTENTS),
      modified: nsAt(store, row + MTIME),
      changed: nsAt(store, row + CTIME),
      isOfImage: (store[row + MODE]! & ModeFlag.OF_IMAGE) !== 0,
      mode: store[row + MODE]! & (SET_USER | PROGRAM),
      isDirty: store[row + InodeField.DIRTY] !== 0,
      firstDirty: store[Head.DIRTY_INODES],
      isOpen: (store[row + SEQ]! & 1) !== 0,
    }
  }
  /** A word of the part's row, among all words of the kernel. */
  wordOf(field: MemoryPart): number {
    return partAt(this.part) + field
  }
  /** The inode's first word, among all words of the kernel. */
  get inodeAt(): number {
    return this.h.world.at.base + this.row
  }
  /** What Busy says: 0, or one more than the Worker's number. */
  get holder(): number {
    return Atomics.load(this.h.world.words, this.wordOf(MemoryPart.Busy))
  }
  /** The disk Worker has saved every inode. */
  settle(): void {
    this.store[this.row + InodeField.DIRTY] = 0
    this.store[Head.DIRTY_INODES] = END
  }
  /** Its bytes are those of the image again. */
  asInstalled(brings: bigint): void {
    Atomics.store(this.brings, 0, brings)
    this.store[this.row + MODE]! |= ModeFlag.OF_IMAGE
  }

  publication(
    change: Change,
    by = this.program,
    core: ConstructorParameters<typeof Publication>[0] = by.core,
  ): Publication {
    const { brings } = this.snapshot()
    return new Publication(core, by.caller, this.part, this.buffer, brings, change)
  }
  /** `work` with Busy, as the host has it for one exchange or one file call. */
  hold<T>(
    change: Change,
    work: (held: Publication) => T,
    by = this.program,
    core?: ConstructorParameters<typeof Publication>[0],
  ): T {
    this.busy(Busy.Take, by)
    try {
      return work(this.publication(change, by, core))
    } finally {
      this.busy(Busy.Release, by)
    }
  }
  transfer(by = this.program): FileTransfer {
    return new FileTransfer(by.core.stage)
  }
}

/** Another Worker takes the kernel's lock, and gives it back when somebody waits for it. */
export function lockOf({ h }: File, core: RustCore) {
  const { mutex } = h.other.kernel
  let waits = 0
  const around = {
    awaitLock(): void {
      waits++
      mutex.drop()
      core.around.awaitLock()
    },
  }
  return {
    core: { kernel: core.kernel, whole: <T>(work: () => T): T => core.whole(work), around },
    waits: () => waits,
    take: () => expect(mutex.tryTake()).toBe(true),
    free: () => mutex.drop(),
  }
}

export function onPage({ page }: File): Host {
  const { around } = page.core
  if (!(around instanceof WorkerKernel)) throw new Error("the page has no kernel")
  around.mutex.mayPark = false
  return page
}

/** The same core, which tells for each raise whether it changes the inode too. */
export function counted(core: RustCore) {
  const program: boolean[] = []
  const calls = core.kernel as unknown as Calls
  const mapping_publish: Calls["mapping_publish"] = (caller, part, brings, touches) => {
    program.push(touches)
    return calls.mapping_publish(caller, part, brings, touches)
  }
  const kernel = { ...core.kernel, mapping_publish }
  const { around } = core
  return { program, core: { kernel, whole: <T>(work: () => T): T => core.whole(work), around } }
}
