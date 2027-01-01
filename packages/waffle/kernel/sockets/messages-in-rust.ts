/** Bytes and open files over the page's Unix sockets, with the kernel's own steps. See `messages.ts`. */
import { BLOCK } from "../abi/calls.ts"
import { FILES_PER_MESSAGE, Message as Flag } from "../abi/socket-wire.ts"
import { AREA } from "../core/area.ts"
import type { RustCore } from "../core/core.ts"
import type { PageCalls, PageCore } from "../core/page.ts"
import { answerOf, valueOf } from "../core/reply.ts"
import { Answer, END_MESSAGE, NEEDS_MORE, Step } from "../core/shared-numbers.ts"
import { Errno } from "../tables/layout.ts"
import { unlessTaken } from "../tables/lock.ts"
import type { Message, PageMessages } from "./messages.ts"

const WORD_BYTES = Int32Array.BYTES_PER_ELEMENT
/** What one step moves. */
const BYTES_AT_ONCE = AREA.STAGE_BYTES
/** What one call brings: all that a connection holds. */
const MOST_BYTES = 65_536
/** No address: a connection knows where its bytes go. */
const NOWHERE = 0
/** Each step takes its bytes away. Only a call that leaves them there says how far it has looked. */
const NOTHING_SKIPPED = 0

interface MessageCalls extends PageCalls {
  readonly runtime_net: PageCalls["runtime_net"] & {
    sendmsg(
      fd: number,
      from: number,
      bytes: number,
      flags: number,
      address: number,
      addressBytes: number,
      files: number,
      fileCount: number,
      out: number,
    ): number
  }
}
/** What the module offers for a read that hears of files. `peek` takes the bytes away unless `how` has `PEEK`. */
interface Receives {
  peek(caller: number, fd: number, bytes: number, how: number, from: number): bigint
  received_files(caller: number): number
}
const receivesOf = (rust: RustCore): Receives => rust.kernel as unknown as Receives

type Made = Pick<
  PageCore,
  "make" | "needed" | "sure" | "bytes" | "view" | "answer" | "path" | "data"
>
/** One call of `receive`, and what has come so far. */
interface Receipt {
  readonly fd: number
  readonly most: number
  readonly room: number
  done: number
  files: readonly number[]
  isTruncated: boolean
  /** A message with files has come, and nothing comes behind that. */
  hasFiles: boolean
}

export class MessagesInRust implements PageMessages {
  /** Where the bytes of a call come together. */
  private gathered: Uint8Array<ArrayBuffer> | undefined

  constructor(
    private readonly core: Made,
    /** The process that has the descriptors: those of the sockets, and those of the files. */
    private readonly slot: number,
  ) {}

  send(fd: number, from: Uint8Array, files: readonly number[]): number {
    // The kernel would take no bytes for a success, and the files would not go.
    if (from.length === 0 || files.length > FILES_PER_MESSAGE) return -Errno.INVAL
    const { answer, bytes, data, path, view } = this.core
    const count = Math.min(from.length, BYTES_AT_ONCE)
    const errno = this.make(({ runtime_net }) => {
      bytes.set(from.subarray(0, count), data)
      files.forEach((file, at) => view.setInt32(path + at * WORD_BYTES, file, true))
      return runtime_net.sendmsg(
        fd,
        data,
        count,
        Flag.NOSIGNAL,
        NOWHERE,
        0,
        path,
        files.length,
        answer,
      )
    })
    return errno === 0 ? view.getInt32(answer, true) : errno
  }
  private make(call: (calls: MessageCalls) => number): number {
    const { core, slot } = this
    const errno = core.make(slot, (calls) => call(calls as MessageCalls))
    if (errno === undefined) return core.sure(errno)
    return errno === 0 || errno === BLOCK ? errno : -errno
  }

  receive(fd: number, most: number, room: number): Message | number {
    if (most < 1) return -Errno.INVAL
    const rust = this.core.needed
    // Before the first step: once files are open, nothing may fail that would leave them so.
    const into = (this.gathered ??= new Uint8Array(MOST_BYTES))
    const receipt: Receipt = {
      fd,
      most: Math.min(most, MOST_BYTES),
      room: Math.max(0, Math.min(room, FILES_PER_MESSAGE)),
      done: 0,
      files: [],
      isTruncated: false,
      hasFiles: false,
    }
    let came = this.step(rust, receipt, into)
    if (came < 0) return came
    // What has come counts, whatever the next step says, also when somebody else has the lock by then.
    unlessTaken(() => {
      while (goesOn(came, receipt)) came = this.step(rust, receipt, into)
    })
    // One of those that found no room may have been the last use of a file without a name.
    if (receipt.hasFiles) rust.reap()
    const { done, files, isTruncated } = receipt
    return { bytes: this.taken(into, done), files, isTruncated }
  }
  /** What one step brings goes into the receipt. The answer is that of the kernel, or a negative errno. */
  private step(rust: RustCore, receipt: Receipt, into: Uint8Array): number {
    const { fd, most, room, done } = receipt
    const calls = receivesOf(rust)
    const caller = rust.caller(this.slot)
    // Behind the first step the kernel keeps an error for the next call, and answers that nothing came.
    const later = done > 0 ? Step.LATER : 0
    const how = Step.LATE | Step.CLOEXEC | Step.REPORT_FILES | later | (room << Step.FILES_SHIFT)
    return rust.whole(() => {
      // It hears how much the call still wants, so that it doesn't cut a message that has room there.
      let reply = calls.peek(caller, fd, most - done, how, NOTHING_SKIPPED)
      while (answerOf(reply) === Answer.BUSY) {
        rust.around.awaitLock()
        reply = calls.peek(caller, fd, most - done, how, NOTHING_SKIPPED)
      }
      const answer = answerOf(reply)
      if (answer !== Answer.DONE)
        return this.core.sure(answer === Answer.NOT_HERE ? undefined : answer)
      const came = valueOf(reply)
      const count = countOf(came)
      into.set(rust.stage.subarray(0, count), done)
      // The files are open already, and the next call of the kernel would write over their numbers. So nothing else may come before this.
      if ((came & END_MESSAGE) !== 0) takeFiles(rust.stage, calls.received_files(caller), receipt)
      receipt.done += count
      return came
    })
  }
  /** A copy of its own for whoever gets the message. */
  private taken(from: Uint8Array<ArrayBuffer>, count: number): Uint8Array<ArrayBuffer> {
    try {
      return from.slice(0, count)
    } catch {
      // There is no memory for one. The files are open by now, so the bytes go as they are, and the next call makes another place.
      this.gathered = undefined
      return from.subarray(0, count)
    }
  }
}

const countOf = (came: number): number => came & ~(END_MESSAGE | NEEDS_MORE)
/** Files end a call, as on Linux. Before a message that would not fit behind other bytes, a step ends early and asks for one more. */
function goesOn(came: number, { done, most, hasFiles }: Receipt): boolean {
  if (came <= 0 || done >= most || hasFiles) return false
  return (came & NEEDS_MORE) !== 0 || countOf(came) === BYTES_AT_ONCE
}
/** Copies the numbers of the files, which the kernel has put onto the stage. */
function takeFiles(stage: Uint8Array, told: number, receipt: Receipt): void {
  const numbers = new DataView(stage.buffer, stage.byteOffset)
  receipt.files = Array.from({ length: told >>> Step.FILES_SHIFT }, (_, at) =>
    numbers.getInt32(at * WORD_BYTES, true),
  )
  receipt.isTruncated = (told & Flag.CTRUNC) !== 0
  receipt.hasFiles = true
}
