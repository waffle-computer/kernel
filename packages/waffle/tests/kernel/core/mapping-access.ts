/** File calls on the real Rust core, with a controlled part list between retries. */
import { FileTransfer } from "../../../kernel/shared-memory/transfer.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Access, Open, Whence } from "../../../kernel/abi/wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  Memfd,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../../kernel/tables/regions.ts"
import { answerOf, valueOf } from "../../../kernel/core/reply.ts"
import { Answer, NEEDS_MORE, OpenHow, Step } from "../../../kernel/core/shared-numbers.ts"
import { Errno, F, M, MEMORY_BASE, P } from "../../../kernel/tables/layout.ts"
import { ModeFlag, InodeField } from "../../../kernel/tables/store.ts"
import { setProcessWord } from "../processes.ts"
import { stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { TimedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, fileRow, runCases } from "./findings.ts"
import { pageBeside, pageProcess } from "./page-world.ts"
import { close, fillAt, open, resize } from "./programs.ts"
import { chooseCore } from "./version.ts"

const PartState = { Asked: 1, Ready: 2, Full: 3 } as const
const Need = {
  Mapping: -(2 ** 31) + 2,
  Transfer: -(2 ** 31) + 3,
  Resize: -(2 ** 31) + 4,
} as const
const Resize = { Begin: 1, Continue: 2, Ready: 3 } as const
const STATE_BYTES = 64
const WRITE_SEAL = 8
const PAGE = 4096
const PIECE = 16 * 1024
const PART = 4 * PIECE
const DATA = 3 * BigUint64Array.BYTES_PER_ELEMENT
const FIRST = MAX_MEMORY_OBJECTS - 1
const SECOND = MAX_MEMORY_OBJECTS
const row = (ref: number) => MEMORY_OBJECT_BASE + (ref - 1) * MemoryObject.WORDS

interface FileCalls {
  open_staged(caller: number, flags: number, how: number, mode: number, bytes: number): number
  close(caller: number, fd: number): number
  reap(caller: number): number
  memfd_create(caller: number, bytes: number, flags: number): number
  mapping_visit(caller: number, fd: number, offset: bigint, length: number, write: number): number
  read(caller: number, fd: number, bytes: number, step: number): bigint
  read_at(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  read_program(caller: number, handle: number, from: number, bytes: number): number
  write(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  take_pages(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  write_pages(caller: number, fd: number, from: number, bytes: number, step: number): bigint
  truncate(caller: number, fd: number, size: bigint, step: number): bigint
  mapping_resize(caller: number, fd: number, action: number): number
  mapping_publish(caller: number, part: number, brings: bigint, program: number): number
  seek(caller: number, fd: number, offset: bigint, whence: Whence): bigint
  add_seals(caller: number, fd: number, bits: number): number
  ask_disk(caller: number, asked: number): bigint
  ask_disk_alone(caller: number, asked: number): bigint
}

class File {
  readonly h = new Hand(false)
  readonly words = this.h.world.words
  readonly core: TimedCore
  readonly calls: FileCalls
  readonly caller: number
  readonly area: DataView
  readonly fd: number
  readonly file: number
  constructor(
    readonly f: Findings,
    size = PART,
  ) {
    const { core } = this.h.world.kernel
    if (!(core instanceof TimedCore)) throw new Error("missing Rust core")
    this.core = core
    this.calls = core.kernel as unknown as FileCalls
    this.area = new DataView(core.stage.buffer, core.stage.byteOffset - AREA.STAGE, AREA.BYTES)
    this.caller = core.caller(this.h.task.slot)
    this.fd = this.calls.memfd_create(this.caller, 0, Memfd.ALLOW_SEALING)
    if (this.fd < 0) throw new Error(`memfd failed with ${this.fd}`)
    this.file = row(1)
    f.equal("fresh file row", this.words[this.file + MemoryObject.Kind], MemoryObjectKind.File)
    f.equal("initial size", resize(this.h, this.fd, size), 0)
  }
  /** The fixture supplies only the other mapping owners' inputs. */
  attach(start = 0, ref = FIRST): void {
    const base = row(ref)
    this.words[base + MemoryPart.Kind] = MemoryObjectKind.Part
    this.words[base + MemoryPart.OfFile] = 1
    this.words[base + MemoryPart.From] = start / PIECE
    this.words[base + MemoryPart.Pieces] = PART / PIECE
    this.words[base + MemoryPart.State] = PartState.Full
    this.words[base + MemoryPart.Filled] = PART / PIECE
    const link = ref === FIRST ? this.file + MemoryObject.Parts : row(FIRST) + MemoryPart.NextOfFile
    this.words[link] = ref
  }
  hold(ref = FIRST): void {
    this.words[row(ref) + MemoryPart.Busy] = this.core.worker + 1
  }
  visit(
    offset: number,
    length: number,
    part: number,
    count: number,
    at: number,
    size: number,
  ): void {
    const result = this.calls.mapping_visit(this.caller, this.fd, BigInt(offset), length, 0)
    this.f.equal("visit source", result, part)
    const slots = new BigUint64Array(this.core.stage.buffer, this.core.stage.byteOffset, 3)
    this.f.equal("visit count, offset and EOF", slots.join(), [count, at, size].join())
  }
  read(from: number, bytes: number): bigint {
    return this.calls.read_at(this.caller, this.fd, from, bytes, Step.WHOLE)
  }
  write(from: number, bytes: number): bigint {
    return this.calls.write(this.caller, this.fd, from, bytes, Step.WHOLE)
  }
  cut(to: number): bigint {
    return this.calls.truncate(this.caller, this.fd, BigInt(to), Step.MORE)
  }
  /** All steps of a resize that a call has asked for. The part is held, and each clear goes to `finish`. */
  prepare(finish: (answer: number) => void): Uint8Array {
    this.f.equal("resize tag", this.area.getInt32(AREA.NEED_FIRST, true), Need.Resize)
    let state = new Uint8Array(0)
    let action: number = Resize.Begin
    for (;;) {
      this.core.stage.set(state)
      const answer = this.calls.mapping_resize(this.caller, this.fd, action)
      if (answer < 0) throw new Error(`mapping_resize: ${answer}`)
      state = this.core.stage.slice(0, STATE_BYTES)
      if (this.area.getInt32(AREA.NEED_FIRST, true) === Need.Transfer) finish(answer)
      if (answer === 0) return state
      action = Resize.Continue
    }
  }
  /** A write behind the end, whose gap is prepared. */
  writeBehind(from: number, bytes: Uint8Array, finish: (answer: number) => void): bigint {
    this.f.equal("the gap comes first", answerOf(this.write(from, bytes.length)), Answer.NEEDS)
    this.core.stage.set(this.prepare(finish))
    this.f.equal("ready", this.calls.mapping_resize(this.caller, this.fd, Resize.Ready), 0)
    this.core.stage.set(bytes)
    return this.write(from, bytes.length)
  }
  need(reply: bigint, ref = FIRST): void {
    this.f.equal("retry", answerOf(reply), Answer.NEEDS)
    this.f.equal("mapping need", this.area.getInt32(AREA.NEED_FIRST, true), Need.Mapping)
    this.f.equal("needed part", this.area.getUint32(AREA.NEED_COUNT, true), ref)
  }
  transfer(from: number, zero: number, bytes: number, ref = FIRST): void {
    this.f.equal("transfer tag", this.area.getInt32(AREA.NEED_FIRST, true), Need.Transfer)
    this.f.equal("held part", this.area.getUint32(AREA.NEED_COUNT, true), ref)
    const out = new Uint32Array(this.area.buffer, this.area.byteOffset + AREA.OUT, 4)
    this.f.equal("offset, zeros and bytes", out.subarray(1).join(), [from, zero, bytes].join())
  }
  finish(): void {
    this.words[this.file + MemoryObject.Parts] = 0
    this.words.fill(0, row(FIRST), row(SECOND) + MemoryPart.WORDS)
    this.f.equal("close file", close(this.h, this.fd), 0)
    this.f.isWhole(this.h)
  }
}

function moved(f: Findings, reply: bigint, count: number): void {
  f.equal("file result", answerOf(reply), Answer.DONE)
  f.equal("bytes or continuation", valueOf(reply), count)
}

const cases: Cases = {
  "only a matching retry transfers home bytes and publishes each touched piece"(f) {
    const a = new File(f, 17)
    a.attach()
    const transfer = new FileTransfer(a.core.stage)
    const buffer = new SharedArrayBuffer(PART + (PART / PIECE) * BigUint64Array.BYTES_PER_ELEMENT)
    const data = new Uint8Array(buffer, 0, PART).fill(37)
    const marks = new BigUint64Array(buffer, PART)
    const file = { buffer, brings: 0n, raise: () => ++file.brings }
    const retry = a.write(5, 4)
    f.equal("wait on this part", transfer.needed(answerOf(retry)), FIRST)
    transfer.finish(answerOf(retry), FIRST, file, true)
    f.equal("no early write", file.brings, 0n)
    a.hold()
    const cut = a.cut(9)
    moved(f, cut, 0)
    transfer.finish(answerOf(cut), FIRST, file, true)
    f.equal("only the truncated bytes changed", data.slice(8, 18).join(), "37,0,0,0,0,0,0,0,0,37")
    f.equal("only one dirty piece", marks.join(), "1,0,0,0")
    const written = a.writeBehind(PIECE - 1, Uint8Array.of(8, 7, 6, 5), (answer) =>
      transfer.finish(answer, FIRST, file, true),
    )
    moved(f, written, 4)
    f.equal("what lies before the bytes and under them is clear first", marks.join(), "2,2,0,0")
    transfer.finish(-Errno.BADF, FIRST, file, true)
    f.equal("an error never uses a stale transfer", file.brings, 2n)
    let mismatch = false
    try {
      transfer.finish(answerOf(written), SECOND, file, true)
    } catch (error) {
      mismatch = error instanceof Error && error.message.includes("held part")
    }
    f.isTrue("a different held part cannot receive this write", mismatch)
    f.equal("wrong part stays clean", file.brings, 2n)
    transfer.finish(answerOf(written), FIRST, file, true)
    f.equal("one stamp for both pieces", marks.join(), "3,3,0,0")
    f.isTrue(
      "the whole gap is clear",
      data.subarray(9, PIECE - 1).every((byte) => byte === 0),
    )
    f.equal(
      "the four bytes, and zeros up to the end of the page",
      data.slice(PIECE - 1, PIECE + 4).join(),
      "8,7,6,5,0",
    )
    f.equal("the next page stays", data[PIECE + PAGE], 37)
    a.core.stage.fill(99)
    const read = a.read(PIECE - 2, 8)
    moved(f, read, 5)
    transfer.finish(answerOf(read), FIRST, file, false)
    f.equal("short read through EOF", a.core.stage.subarray(0, 6).join(), "0,8,7,6,5,99")
    f.equal("read leaves the stamp", file.brings, 3n)
    a.finish()
  },
  "a second owner cannot borrow Busy and a retry may find a different part"(f) {
    const a = new File(f)
    a.attach()
    a.words[row(FIRST) + MemoryPart.Busy] = a.core.worker + 2
    a.visit(20, 8, FIRST, 0, 0, PART)
    a.need(a.read(20, 8))
    a.hold()
    a.attach(0, SECOND)
    a.words[a.file + MemoryObject.Parts] = SECOND
    a.visit(20, 8, SECOND, 0, 0, PART)
    a.need(a.read(20, 8), SECOND)
    a.words[row(FIRST) + MemoryPart.Busy] = 0
    a.hold(SECOND)
    moved(f, a.read(20, 8), 8)
    a.transfer(20, 0, 8, SECOND)
    a.finish()
  },
  "what a program stores counts as a change of its file, and only once for each look"(f) {
    const a = new File(f)
    a.attach()
    const { at, words } = a.h.world
    const brings = new BigInt64Array(words.buffer, (row(FIRST) + MemoryPart.Brings) * 4, 1)
    const inode = at.base + at.inode + a.words[a.file + MemoryObject.File]! * InodeField.WORDS
    const changed = (): string =>
      words.subarray(inode + InodeField.CTIME, inode + InodeField.CTIME + 2).join()
    const publish = (seen: bigint, program: number): number =>
      a.calls.mapping_publish(a.caller, FIRST, seen, program)
    const before = changed()
    f.equal("without the part", publish(0n, 1), -Errno.PERM)
    a.hold()
    f.equal("a file call", publish(0n, 0), 0)
    f.equal("which has changed the file before", [brings[0], changed()].join(" "), `1 ${before}`)
    f.equal("an old look", publish(0n, 1), -Errno.AGAIN)
    f.equal("a program", publish(1n, 1), 0)
    f.equal("brings", brings[0], 2n)
    f.equal("the file has changed", changed() === before, false)
    a.finish()
  },
  "a high offset cannot wrap to the first file page"(f) {
    const high = 2 ** 32
    const a = new File(f, high + 10)
    a.attach(high)
    a.hold()
    a.visit(high + 1, 12, FIRST, 9, 1, high + 10)
    a.visit(1, 12, 0, 12, 0, high + 10)
    moved(f, a.read(high + 2, PAGE), 8)
    a.transfer(2, 0, 8)
    a.finish()
  },
  "a positioned visit uses the page's held descriptor without a guest memory"(f) {
    const h = new Hand(false)
    const page = pageBeside(h.world)
    const slot = pageProcess(page)
    const { core } = page.kernel
    if (!(core instanceof TimedCore)) throw new Error("missing Rust page")
    const calls = core.kernel as unknown as FileCalls
    const caller = core.caller(slot)
    const fd = calls.memfd_create(caller, 0, Memfd.ALLOW_SEALING)
    f.isTrue("page file", fd >= 0)
    core.stage.set([23, 45, 67])
    moved(f, calls.write(caller, fd, 0, 3, Step.WHOLE), 3)
    f.equal("positioned page copy", calls.mapping_visit(caller, fd, 1n, 7, 0), 0)
    f.equal("ordinary prefix", core.stage.subarray(DATA, DATA + 2).join(), "45,67")
    f.equal("page close leaves a file to reap", calls.close(caller, fd), 1)
    f.equal("last release", calls.reap(caller), 0)
  },
  "an ordinary file marked during a wait cannot be emptied behind its home"(f) {
    const a = new File(f)
    const path = "/open/mapped"
    const fd = open(a.h, path, Open.CREAT)
    f.isTrue("create regular file", fd >= 0)
    f.equal("write before mapping", fillAt(a.h, fd, 0, 7), 0)
    const inode = fileRow(a.h, path)
    const { files } = a.h.world
    const mode = files.at.inode + inode * InodeField.WORDS + InodeField.MODE
    const old = files.w[mode]!
    const object = row(2)
    a.attach()
    a.words[a.file + MemoryObject.Parts] = 0
    a.words[object + MemoryObject.Kind] = MemoryObjectKind.File
    a.words[object + MemoryObject.File] = inode
    a.words[object + MemoryObject.Parts] = FIRST
    a.words[row(FIRST) + MemoryPart.OfFile] = 2
    files.w[mode] = old | ModeFlag.MEMORY_OBJECT
    const empty = () => {
      const name = new TextEncoder().encode(path)
      a.core.stage.set(name)
      return a.calls.open_staged(
        a.caller,
        Open.TRUNC,
        OpenHow.FOLLOW | Access.WRITE,
        0,
        name.length,
      )
    }
    f.equal("wait to empty", empty(), Answer.NEEDS)
    f.equal("still live", a.h.look(path).size, 7)
    a.hold()
    const opened = empty()
    f.isTrue("opened after Busy", opened >= 0)
    a.transfer(0, 7, 0)
    f.equal("size after truncate", a.h.look(path).size, 0)
    files.w[mode] = old
    a.words.fill(0, object, object + MemoryObject.WORDS)
    f.equal("close reopened file", close(a.h, opened), 0)
    f.equal("close original file", close(a.h, fd), 0)
    a.finish()
  },

  "positioned visits copy ordinary bytes and holes in the same lookup"(f) {
    const a = new File(f)
    const { calls, caller, fd, core } = a
    f.equal("write across boundary", fillAt(a.h, fd, PAGE - 2, 4), 0)
    f.equal("set position", calls.seek(caller, fd, 17n, Whence.SET), 17n)
    a.visit(PAGE - 2, 6, 0, 2, 0, PART)
    f.equal("first page", core.stage.subarray(DATA, DATA + 2).join(), "1,2")
    a.visit(PAGE, 6, 0, 6, 0, PART)
    f.equal("next page", core.stage.subarray(DATA, DATA + 6).join(), "3,4,0,0,0,0")
    a.visit(PAGE * 3, PAGE, 0, PAGE, 0, PART)
    f.isTrue(
      "hole",
      core.stage.subarray(DATA, DATA + PAGE).every((byte) => byte === 0),
    )
    a.visit(PART + 4, PAGE, 0, 0, 0, PART)
    a.visit(0, 0, 0, 0, 0, PART)
    f.equal("position unchanged", calls.seek(caller, fd, 0n, Whence.CUR), 17n)
    f.equal("negative offset", calls.mapping_visit(caller, fd, -1n, 1, 0), -Errno.INVAL)
    a.finish()
    f.equal("closed fd", calls.mapping_visit(caller, fd, 0n, 1, 0), -Errno.BADF)
  },
  "a visit rechecks its part and EOF after Busy and a resize"(f) {
    const a = new File(f, PART * 2)
    a.attach()
    a.attach(PART, SECOND)
    a.visit(PART - 1, PAGE, FIRST, 0, 0, PART * 2)
    a.hold()
    a.visit(PART - 1, PAGE, FIRST, 1, PART - 1, PART * 2)
    a.words[row(FIRST) + MemoryPart.Busy] = 0
    a.visit(PART, PAGE, SECOND, 0, 0, PART * 2)
    a.hold(SECOND)
    moved(f, a.cut(PART + 3), 0)
    a.transfer(3, PART - 3, 0, SECOND)
    a.visit(PART, PAGE, SECOND, 3, 0, PART + 3)
    a.visit(PART + 3, PAGE, 0, 0, 0, PART + 3)
    moved(f, a.cut(PART + 9), 1)
    a.prepare(() => a.transfer(3, 6, 0, SECOND))
    a.visit(PART + 4, PAGE, SECOND, 5, 4, PART + 9)
    a.finish()
  },
  "a Ready fill excludes the cache and neither kind of disk request can consume it"(f) {
    const a = new File(f)
    a.attach()
    a.hold()
    for (const state of [PartState.Asked, PartState.Ready]) {
      a.words[row(FIRST) + MemoryPart.State] = state
      a.visit(2, 16, FIRST, 0, 0, PART)
      a.need(a.read(2, 16))
      a.need(a.write(2, 16))
      a.need(a.cut(1))
      f.equal("disk", a.calls.ask_disk(a.caller, 0), BigInt(-Errno.INVAL))
      f.equal("disk alone", a.calls.ask_disk_alone(a.caller, 0), BigInt(-Errno.INVAL))
    }
    a.words[a.file + MemoryObject.Parts] = 0
    a.visit(2, 16, 0, 16, 0, PART)
    f.equal("no speculative page write", a.core.stage[DATA], 0)
    a.finish()
  },
  "read, pread and the executable handle share the same decision"(f) {
    const a = new File(f, PART * 2)
    const { calls, caller, fd } = a
    const handle = a.h.row(fd, F.Target)
    a.attach(PART)
    moved(f, a.read(PART - 2, 7), 2 | NEEDS_MORE)
    a.need(a.read(PART, 5))
    f.equal("exec retry", calls.read_program(caller, handle, PART, 5), Answer.NEEDS)
    f.equal("seek", calls.seek(caller, fd, BigInt(PART - 2), Whence.SET), BigInt(PART - 2))
    moved(f, calls.read(caller, fd, 7, Step.MORE), 2 | NEEDS_MORE)
    f.equal("whole position reserved", calls.seek(caller, fd, 0n, Whence.CUR), BigInt(PART + 5))
    a.hold()
    f.equal("exec prefix", calls.read_program(caller, handle, PART, 5), 5)
    a.transfer(0, 0, 5)
    moved(f, calls.read(caller, fd, 8, Step.WHOLE), 8)
    a.transfer(5, 0, 8)
    moved(f, a.read(PART * 2, 1), 0)
    f.isTrue("no stale transfer at EOF", a.area.getInt32(AREA.NEED_FIRST, true) !== Need.Transfer)
    a.finish()
  },
  "a write retries at live EOF and preserves the gap and caller bytes"(f) {
    const a = new File(f, 17)
    a.attach()
    a.need(a.write(5, 4))
    a.hold()
    moved(f, a.cut(9), 0)
    a.transfer(9, 8, 0)
    const written = a.writeBehind(PIECE - 1, Uint8Array.of(8, 7, 6, 5), () =>
      a.transfer(9, PIECE + PAGE - 9, 0),
    )
    moved(f, written, 4)
    a.transfer(PIECE - 1, 0, 4)
    f.equal("staged input", a.core.stage.subarray(0, 4).join(), "8,7,6,5")
    a.visit(PIECE, 8, FIRST, 3, PIECE, PIECE + 3)
    a.finish()
  },
  "a long write rechecks the destination after borrowing pages"(f) {
    const a = new File(f)
    const { calls, caller, fd, core } = a
    const bytes = AREA.STAGE_BYTES + 3
    const first = calls.take_pages(caller, fd, 3, bytes, Step.MORE)
    moved(f, first, bytes)
    const source = Uint8Array.from({ length: bytes }, (_, index) => index % 251)
    core.held.add(source)
    a.attach()
    const publish = () => calls.write_pages(caller, fd, 3, bytes, Step.MORE | Step.AGAIN)
    a.need(publish())
    a.hold()
    moved(f, publish(), AREA.STAGE_BYTES)
    a.transfer(3, 0, AREA.STAGE_BYTES)
    f.equal("loan prefix", core.stage.join(), source.subarray(0, AREA.STAGE_BYTES).join())
    a.finish()
  },
  "a descriptor and its seals are live on every retry"(f) {
    const a = new File(f)
    const { calls, caller, fd } = a
    a.attach()
    a.need(a.write(2, 1))
    f.equal("seal after discovery", calls.add_seals(caller, fd, WRITE_SEAL), 0)
    a.hold()
    f.equal("write sealed", answerOf(a.write(2, 1)), -Errno.PERM)
    f.equal("probe sealed", calls.mapping_visit(caller, fd, 2n, 1, 1), -Errno.PERM)
    const path = "/open/visit"
    const other = open(a.h, path, Open.CREAT)
    f.isTrue("create other", other >= 0)
    f.equal("close other", close(a.h, other), 0)
    const readOnly = open(a.h, path)
    f.equal("read only", calls.mapping_visit(caller, readOnly, 0n, 1, 1), -Errno.BADF)
    f.equal("close read only", close(a.h, readOnly), 0)
    a.finish()
  },
  "Torn blocks a live home despite Busy"(f) {
    const a = new File(f)
    const { kernel } = a.h.world
    const { slot } = a.h.task
    const before = kernel.proc(slot, P.Memory)
    setProcessWord(kernel, slot, P.Memory, 1)
    a.words[MEMORY_BASE + M.Torn] = 1
    a.attach()
    a.hold()
    f.equal("torn visit", a.calls.mapping_visit(a.caller, a.fd, 1n, 1, 0), -Errno.INTR)
    f.equal("torn write", answerOf(a.write(1, 1)), -Errno.INTR)
    a.words[MEMORY_BASE + M.Torn] = 0
    setProcessWord(kernel, slot, P.Memory, before)
    a.finish()
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
