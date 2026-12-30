/**
 * Messages with files that lie across the end of a stage. One that fits onto a stage comes whole, and a longer one ends with it. All
 * calls of programs go through the bridge, because only that makes more than one step.
 */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Message } from "../../../kernel/abi/socket-wire.ts"
import { AREA } from "../../../kernel/core/area.ts"
import { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { F } from "../../../kernel/tables/layout.ts"
import { Domain, SocketType } from "../../../kernel/tables/sockets.ts"
import { BUFFER as WINDOW, Lanes, NET, OUT as LANE_OUT } from "./behind-lanes.ts"
import { coreNamed } from "./builds.ts"
import { Channel } from "./file-channel.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, onWaits, runCases } from "./findings.ts"
import { isSame, LOCAL, Meeting, SERVICE } from "./page-sockets.ts"
import { BUFFER } from "./program.ts"
import { childOf } from "./relatives.ts"
import { FLAGS, RESULT, unix } from "./socket-steps.ts"
import { stream } from "./two-ends.ts"
import { chooseCore } from "./version.ts"

const STEP = AREA.STAGE_BYTES
/** The stage ends 192 bytes into the message with the file. */
const [BEFORE, WITH_FILE, AFTER] = [8000, 1000, 50]
const WHOLE = BEFORE + WITH_FILE
const MUCH = 2 * STEP
/** Longer than the stage, and one behind it. */
const [LONG, NEXT] = [12 * 1024, 100]
const WAYS = [0, Message.WAITALL] as const
/** For a program behind a lane: the numbers of files, and what the call says about them. */
const [LANE_FILES, LANE_FLAGS, LANE_COUNT] = [2048, 3072, 3076]
const WORD = Uint32Array.BYTES_PER_ELEMENT

/** Both ends of a connection, and which bytes of the stream have gone and come. */
class Stream {
  readonly h = new Hand(false)
  readonly c: Channel
  readonly to: number
  readonly from: number
  readonly file: number
  sent = 0
  came = 0
  /** How many processes have the file open, and how many messages have it. */
  holders = 1
  queued = 0
  constructor(readonly f: Findings) {
    this.c = new Channel(f, this.h)
    ;[this.to, this.from] = this.c.pair()
    this.file = this.h.open("/open/a")
  }
  sends(bytes: number, files: readonly number[] = [], by = this.c): void {
    by.program.bytes.set(stream(this.sent, bytes), BUFFER)
    this.f.equal("send", by.sendFiles(this.to, files, bytes), 0)
    this.f.equal("sent", by.told, bytes)
    this.sent += bytes
    this.queued += files.length
  }
  /** A message with a file that the end of the stage cuts, and bytes on both sides of it. */
  sendsAcross(): void {
    this.sends(BEFORE)
    this.sends(WITH_FILE, [this.file])
    this.sends(AFTER)
  }
  /** `bytes` and `files` is what has to come when it asks for `most`. */
  receives(what: string, most: number, bytes: number, files: number, flags = 0): void {
    const { c, f } = this
    const got = c.take(this.from, 1, most, flags)
    f.equal(`${what}: bytes`, c.told, bytes)
    f.equal(`${what}: files`, got.length, files)
    f.equal(`${what}: flags`, c.program.view.getUint32(FLAGS, true), 0)
    this.are(what, c.told)
    if ((flags & Message.PEEK) === 0) {
      this.came += c.told
      this.queued -= files
    }
    f.equal(
      `${what}: references`,
      this.h.row(this.file, F.Refs),
      this.holders + files + this.queued,
    )
    for (const fd of got) c.close(fd)
  }
  are(what: string, bytes: number): void {
    const got = this.c.program.bytes.slice(BUFFER, BUFFER + bytes)
    this.f.isTrue(`${what}: other bytes`, isSame(got, stream(this.came, bytes)))
  }
  isEmpty(): void {
    this.f.equal("all has come", this.came, this.sent)
    this.f.equal("just the original", this.h.row(this.file, F.Refs), 1)
    this.c.checkCounts(0, 0)
  }
}

const cases: Cases = {
  "a message that the stage would cut comes whole with its file"(f) {
    for (const flags of WAYS) {
      // To the end of the message, behind it, and only into it.
      for (const [most, bytes] of [
        [WHOLE, WHOLE],
        [MUCH, WHOLE],
        [WHOLE - 500, WHOLE - 500],
      ] as const) {
        const s = new Stream(f)
        s.sendsAcross()
        const what = `${most} with ${flags}`
        s.receives(what, most, bytes, 1, flags)
        const left = s.sent - s.came
        s.receives(`${what}, the rest`, left, left, 0, flags)
        s.isEmpty()
      }
    }
  },
  "a look at such a message shows all of it and takes nothing"(f) {
    const s = new Stream(f)
    s.sendsAcross()
    for (const what of ["first look", "second look"]) s.receives(what, MUCH, WHOLE, 1, Message.PEEK)
    s.c.checkCounts(1, 0)
    s.receives("afterwards", MUCH, WHOLE, 1)
    s.receives("the rest", MUCH, AFTER, 0)
    s.isEmpty()
  },
  "a program that takes no files gets the same bytes, and the file is closed"(f) {
    const reads = {
      read({ c, from }: Stream): number | undefined {
        c.program.list([BUFFER, MUCH])
        const errno = c.program.read(from)
        return errno === 0 ? c.program.moved : undefined
      },
      recv: ({ c, from }: Stream) =>
        c.net("recv", from, BUFFER, MUCH, 0, RESULT) === 0 ? c.told : undefined,
      "recv of all": ({ c, from }: Stream) =>
        c.net("recv", from, BUFFER, MUCH, Message.WAITALL, RESULT) === 0 ? c.told : undefined,
    }
    for (const [what, read] of Object.entries(reads)) {
      const s = new Stream(f)
      s.sendsAcross()
      const came = read(s)
      f.equal(what, came, WHOLE)
      s.are(what, came ?? 0)
      s.came += came ?? 0
      s.queued = 0
      f.equal(`${what}: closed`, s.h.row(s.file, F.Refs), 1)
      s.receives(`${what}, the rest`, AFTER, AFTER, 0)
      s.isEmpty()
    }
  },
  "the page's read, which hears of no files, ends in front of such a message"(f) {
    const meeting = new Meeting(f)
    const { h, core, page, slot } = meeting
    const c = new Channel(f, h)
    const service = meeting.open(LOCAL, true)
    const files = new PageFilesInRust(core)
    const bound = files.bindSocket({ slot, fd: service }, h.world.rowOf("/open"), SERVICE)
    f.equal("bind", bound.answer, 0)
    f.equal("listen", page.listen(service, 1), 0)
    const client = c.socket(Domain.UNIX)
    f.equal("connect", c.connect(client, unix("/open/service")), 0)
    const fd = page.accept(service)
    f.isTrue("no connection", fd >= 0)
    const file = h.open("/open/a")
    let sent = 0
    for (const [bytes, ...own] of [[BEFORE], [WITH_FILE, file], [AFTER]] as const) {
      c.program.bytes.set(stream(sent, bytes), BUFFER)
      f.equal("send", c.sendFiles(client, own, bytes), 0)
      sent += bytes
    }
    let came = 0
    for (const [bytes, refs] of [
      [BEFORE, 2],
      [WITH_FILE, 1],
      [AFTER, 1],
    ] as const) {
      const got = page.read(fd, MUCH)
      f.isTrue(`the ${bytes} bytes`, isSame(got, stream(came, bytes)))
      f.equal(`references after ${bytes}`, h.row(file, F.Refs), refs)
      came += bytes
    }
    c.checkCounts(0, 0)
  },
  "a message longer than the stage ends with it, and what is left has no file"(f) {
    for (const flags of WAYS) {
      const s = new Stream(f)
      s.sends(LONG, [s.file])
      s.sends(NEXT, [s.file])
      s.receives(`first, with ${flags}`, LONG, STEP, 1, flags)
      s.receives(`the rest, with ${flags}`, LONG - STEP, LONG - STEP, 0, flags)
      s.c.checkCounts(1, 0)
      s.receives(`the second message, with ${flags}`, LONG, NEXT, 1, flags)
      s.isEmpty()
      // Whoever asks for more than the rest gets the second message with it, and only then its file.
      s.sends(LONG, [s.file])
      s.sends(NEXT, [s.file])
      s.receives(`again, with ${flags}`, LONG, STEP, 1, flags)
      s.receives(`both, with ${flags}`, LONG, LONG - STEP + NEXT, 1, flags)
      s.isEmpty()
    }
  },
  "a long message behind other bytes still brings as much as the stage holds"(f) {
    for (const flags of WAYS) {
      const s = new Stream(f)
      s.sends(BEFORE)
      s.sends(LONG, [s.file])
      s.receives(`first, with ${flags}`, 3 * STEP, BEFORE + STEP, 1, flags)
      s.receives(`the rest, with ${flags}`, LONG - STEP, LONG - STEP, 0, flags)
      s.isEmpty()
    }
  },
  "one that wants all of many messages without files gets all"(f) {
    const s = new Stream(f)
    const [each, count] = [5000, 5]
    for (let i = 0; i < count; i++) s.sends(each)
    s.receives("what is there", each * count, each * count, 0, Message.WAITALL)
    const other = new Channel(f, s.h, childOf(s.h, s.h.task))
    s.holders++
    s.sends(each)
    const waits = onWaits(
      s.c.program,
      () => s.sends(STEP + 1, [], other),
      () => s.sends(each, [], other),
    )
    const all = 2 * each + STEP + 1
    s.receives("what comes later", all, all, 0, Message.WAITALL)
    f.equal("waits", waits(), 2)
    f.equal("all has come", s.came, s.sent)
  },
  async "behind a lane it is the same"(f) {
    for (const flags of [...WAYS, Message.PEEK]) {
      const lanes = new Lanes()
      const lane = lanes.program()
      f.equal(
        "socketpair",
        lane.now(NET, "socketpair", Domain.UNIX, SocketType.STREAM, 0, LANE_OUT),
        0,
      )
      const [to, from] = [lane.out, lane.view.getUint32(LANE_OUT + WORD, true)]
      const file = lanes.h.open("/open/a")
      let sent = 0
      const send = async (bytes: number, files: readonly number[]): Promise<void> => {
        lane.bytes.set(stream(sent, bytes), WINDOW)
        for (const [i, fd] of files.entries()) lane.view.setUint32(LANE_FILES + i * WORD, fd, true)
        const list = [LANE_FILES, files.length, LANE_OUT] as const
        const answer = lane.call(NET, "sendmsg", to, WINDOW, bytes, 0, 0, 0, ...list)
        f.equal("send", await lanes.through(answer), 0)
        f.equal("sent", lane.out, bytes)
        sent += bytes
      }
      const receive = async (
        what: string,
        most: number,
        bytes: number,
        files: number,
        how: number,
      ) => {
        lane.bytes.fill(0, WINDOW, WINDOW + most)
        const list = [LANE_FILES, 1, LANE_OUT, LANE_FLAGS, LANE_COUNT] as const
        const answer = lane.call(NET, "recvmsg", from, WINDOW, most, how, 0, 0, ...list)
        f.equal(what, await lanes.through(answer), 0)
        f.equal(`${what}: bytes`, lane.out, bytes)
        f.equal(`${what}: files`, lane.view.getUint32(LANE_COUNT, true), files)
        return lane.bytes.slice(WINDOW, WINDOW + lane.out)
      }
      await send(BEFORE, [])
      await send(WITH_FILE, [file])
      const got = await receive(`with ${flags}`, MUCH, WHOLE, 1, flags)
      f.isTrue(`with ${flags}: other bytes`, isSame(got, stream(0, WHOLE)))
      if (flags === Message.PEEK) await receive("afterwards", MUCH, WHOLE, 1, 0)
      const [each, count] = [5000, 5]
      for (let i = 0; i < count; i++) await send(each, [])
      await receive("all without files", each * count, each * count, 0, Message.WAITALL)
      f.equal("calls outside Rust", lanes.missed.join(), "")
      f.isWhole(lanes.h)
    }
  },
}

await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
