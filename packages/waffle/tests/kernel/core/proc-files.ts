/**
 * Check whole and partial reads of `/proc` and writes to `comm` against the process tables. The processes, threads and
 * their numbers are random. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-files.ts [SEEDS]`.
 */
import { realNow, still } from "./still-clock.ts"
import { positiveCount } from "./counts.ts"
import { ENTRIES, Entry, C, NAME_BYTES } from "../../../kernel/tables/commands.ts"
import { machineAnswer, processText } from "./proc-answers.ts"
import {
  COMMAND_BASE,
  COMMAND_WORDS,
  Errno,
  F,
  G,
  NONE,
  P,
  PROC_BASE,
  WORD_BYTES,
} from "../../../kernel/tables/layout.ts"
import { beganIn } from "../../../kernel/tables/memory.ts"
import { COMPUTED } from "../../../kernel/tables/store.ts"
import { HandleField as H } from "../core.ts"
import { copyOf, differences, tablesOf } from "../compared-tables.ts"
import { clock, stopClock } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { Dice } from "./dice.ts"
import { asText, MOST_BYTES, NOBODY, Scene } from "./proc-scene.ts"
import { BUFFER, Program } from "./program.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"
import { auditKernel } from "../audit/kernel.ts"

const SEEDS = positiveCount(process.argv[2] ?? 60, "seed count")
const NAME_ROOM = NAME_BYTES + 1
const UNTOUCHED = 0xee
const CHANGING = 1
const CPU_MASK = 0x3fff_ffff
const NO_LOAD_HISTORY = -1
/** Those that say something. */
const OF_MACHINE = [
  Entry.CPUINFO,
  Entry.LOADAVG,
  Entry.MEMINFO,
  Entry.MACHINE_STAT,
  Entry.UPTIME,
  Entry.OSRELEASE,
  Entry.PID_MAX,
] as const
const OF_PROCESS: readonly Entry[] = [
  Entry.CMDLINE,
  Entry.COMM,
  Entry.STAT,
  Entry.STATM,
  Entry.STATUS,
]
const OF_THREAD = [Entry.TASK_COMM, Entry.TASK_STAT, Entry.TASK_STATUS] as const

const ALL_ENTRIES = OF_PROCESS.concat(OF_THREAD)

const wrong: string[] = []
let [reads, pieces, writes] = [0, 0, 0]

/** Name bytes and a terminating zero. Finish the sequence even if a previous change was interrupted. */
function setName(words: Int32Array, row: number, bytes: Uint8Array): void {
  const at = COMMAND_BASE + row * COMMAND_WORDS
  const offset = words.byteOffset + (at + C.Name) * WORD_BYTES
  const name = new Uint8Array(words.buffer, offset, NAME_ROOM)
  name.fill(0)
  name.set(bytes.subarray(0, NAME_BYTES))
  words[at + C.Seq] = (words[at + C.Seq]! | CHANGING) + 1
}

class Files extends Scene {
  readonly program: Program
  private fd = NONE
  private readonly boot = clock.now
  constructor(dice: Dice) {
    super(dice)
    const { h } = this
    this.program = new Program(h)
    // No load history before the first observation. proc-linux.ts exercises later samples.
    h.world.words[G.LoadAt] = NO_LOAD_HISTORY
  }
  private get handleAt(): number {
    const { at } = this.h.world
    return at.base + at.handle + this.h.row(this.fd, F.Target) * H.WORDS
  }
  private equal(what: string, got: unknown, want: unknown): void {
    if (got !== want)
      wrong.push(`${what}: ${JSON.stringify(got)} instead of ${JSON.stringify(want)}`)
  }
  /** Puts the open file somewhere else, where nobody has read it yet. */
  private goTo(node: number, position: number): void {
    const { words } = this.h.world
    // Close also drops a saved snapshot when the preceding read stopped in the middle.
    if (this.fd !== NONE) this.equal("close between reads", this.program.close(this.fd), 0)
    this.fd = this.h.open("/proc/self/comm", { write: true })
    if (this.fd < 0) throw new Error(`open comm: ${this.fd}`)
    words[this.handleAt + H.INODE] = node
    new Float64Array(words.buffer, words.byteOffset)[(this.handleAt + H.POSITION) >> 1] = position
  }
  private get position(): number {
    const { words } = this.h.world
    return new Float64Array(words.buffer, words.byteOffset)[(this.handleAt + H.POSITION) >> 1]!
  }
  private get missed(): number {
    const { core } = this.h.world.kernel
    return core instanceof CheckedCore
      ? core.tally.calls.fd_read!.missed + core.tally.calls.fd_write!.missed
      : 0
  }
  private rowOf(pid: number): number {
    return this.rows().find((row) => this.h.world.kernel.proc(row, P.Pid) === pid) ?? NONE
  }
  /** One program read supplies the slice reference. Check its entire result independently. */
  private whole(pid: number, entry: Entry): Uint8Array | number {
    const { program, h } = this
    const { kernel } = h.world
    const what = `${Entry[entry]} of ${pid}, whole`
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    const row = this.rowOf(pid)
    const up = Math.max(0, still.now() - beganIn(kernel.memory)[0]!)
    const machine = pid === 0 ? machineAnswer(kernel, this.rows(), entry, up, this.boot) : undefined
    const idle = machine?.idle ?? kernel.words[G.Idle]!
    const expected = row === NONE ? machine?.text : processText(kernel, this.rows(), row, entry)
    const { missed } = this
    program.fill(UNTOUCHED, MOST_BYTES)
    program.list([BUFFER, MOST_BYTES])
    const errno = program.read(this.fd)
    this.equal(`${what}: calls that went on`, this.missed - missed, 0)
    this.equal(`${what}: idle time`, kernel.words[G.Idle], idle)
    this.equal(`${what}: errno`, errno, expected === undefined ? Errno.SRCH : 0)
    if (expected === undefined) return -Errno.SRCH
    this.equal(`${what}: count`, program.moved, expected.length)
    this.equal(`${what}: position`, this.position, expected.length)
    const bytes = program.bytes.slice(BUFFER, BUFFER + (program.moved ?? 0))
    this.equal(what, asText(bytes), expected)
    return bytes
  }
  read(pid: number, entry: number, position: number, bytes: number): void {
    const { program, h } = this
    const { words } = h.world
    const what = `${Entry[entry]} of ${pid}, ${bytes} bytes from ${position}`
    const node = COMPUTED + pid * ENTRIES + entry
    const idle = words[G.Idle]!
    const whole = this.whole(pid, entry)
    const count =
      typeof whole === "number" ? whole : whole.subarray(position).subarray(0, bytes).length
    const into = typeof whole === "number" ? new Uint8Array(0) : whole.subarray(position)
    const [wantedPosition, wantedIdle] = [position + Math.max(0, count), words[G.Idle]!]

    words[G.Idle] = idle
    this.goTo(node, position)
    const { missed } = this
    program.fill(UNTOUCHED, bytes)
    program.list([BUFFER, bytes])
    const errno = program.read(this.fd)
    this.equal(`${what}: calls that went on`, this.missed - missed, 0)
    this.equal(`${what}: errno`, errno, count < 0 ? -count : 0)
    if (count >= 0) this.equal(`${what}: count`, program.moved, count)
    const got = program.bytes.slice(BUFFER, BUFFER + Math.max(0, count))
    this.equal(what, asText(got), asText(into.subarray(0, Math.max(0, count))))
    this.equal(`${what}: position`, this.position, wantedPosition)
    this.equal(`${what}: idle time`, words[G.Idle], wantedIdle)
    reads++
  }
  /** The numbers that a file tells of change between two pieces, and the text goes on as it began. */
  readInPieces(pid: number, entry: number): void {
    const { program, h, dice } = this
    const { words } = h.world
    const what = `${Entry[entry]} of ${pid} in pieces`
    const said = this.whole(pid, entry)
    const [size, whole] = typeof said === "number" ? [said, ""] : [said.length, asText(said)]
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    const { missed } = this
    const blocks = words[G.Blocks]!
    program.fill(UNTOUCHED, MOST_BYTES)
    let text = ""
    // Once more at its end, where there is nothing even if there is more to say by now.
    for (let count = -1; count !== 0; text += asText(program.bytes.slice(BUFFER, BUFFER + count))) {
      program.list([BUFFER, dice.rarely(3) ? 1 + dice.below(8) : 1 + dice.below(400)])
      const errno = program.read(this.fd)
      this.equal(`${what}: errno`, errno, size < 0 ? -size : 0)
      count = errno === 0 ? (program.moved ?? 0) : 0
      words[G.Idle] = words[G.Idle]! + 5000
      for (const row of this.rows()) {
        const cpu = PROC_BASE + row * P.WORDS + P.Cpu
        words[cpu] = (words[cpu]! + 100_000) & CPU_MASK
        setName(words, row, dice.bytes(20))
      }
    }
    this.equal(what, text, whole)
    this.equal(`${what}: calls that went on`, this.missed - missed, 0)
    this.equal(`${what}: blocks in the end`, words[G.Blocks], blocks)
    pieces++
  }
  /** Closed in the middle, a file leaves nothing behind. */
  closeInTheMiddle(): void {
    const { program, h } = this
    const { kernel, words } = h.world
    const blocks = words[G.Blocks]!
    const fd = h.open("/proc/self/stat", {})
    program.list([BUFFER, 10])
    this.equal("the first piece", program.read(fd), 0)
    this.equal("blocks for the rest", words[G.Blocks], blocks + 1)
    this.equal("what the kernel finds wrong", auditKernel(kernel).join(), "")
    this.equal("close", program.close(fd), 0)
    this.equal("blocks after close", words[G.Blocks], blocks)
  }
  /** The name of a process or a thread, with these bytes. */
  write(pid: number, entry: number, bytes: Uint8Array): void {
    const { program, h } = this
    const { kernel } = h.world
    const what = `${JSON.stringify(asText(bytes))} as the name of ${pid}`
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    const live = tablesOf(h.world)
    const done = copyOf(live)
    const row = this.rowOf(pid)
    let count = -Errno.SRCH
    if (row !== NONE) count = -Errno.INVAL
    if (row !== NONE && kernel.proc(row, P.Home) === h.task.slot) {
      const end = bytes.indexOf(0)
      setName(done.kernel, row, end < 0 ? bytes : bytes.subarray(0, end))
      count = bytes.length
    }
    const { missed } = this
    program.bytes.set(bytes, BUFFER)
    program.list([BUFFER, bytes.length])
    const errno = program.write(this.fd)
    this.equal(`${what}: calls that went on`, this.missed - missed, 0)
    this.equal(`${what}: errno`, errno, count < 0 ? -count : 0)
    if (count >= 0) this.equal(`${what}: count`, program.moved, count)
    for (const text of differences(live, done)) wrong.push(`${what}: ${text}`)
    writes++
  }
  play(): void {
    const { dice } = this
    const { kernel } = this.h.world
    const pids = this.rows().map((row) => kernel.proc(row, P.Pid))
    // Use the task entries for threads other than the leader.
    const others = new Set(
      this.rows()
        .filter((row) => kernel.proc(row, P.Home) !== row)
        .map((row) => kernel.proc(row, P.Pid)),
    )
    const some = (): [number, number] => [
      dice.rarely(2) ? 0 : dice.number() % 700,
      dice.rarely(2) ? MOST_BYTES : 1 + dice.below(200),
    ]
    for (const entry of OF_MACHINE) this.read(0, entry, ...some())
    for (const pid of pids.concat(NOBODY))
      for (const entry of others.has(pid) ? OF_THREAD : ALL_ENTRIES)
        this.read(pid, entry, ...some())
    this.closeInTheMiddle()
    // Those that ended have fewer files.
    const { pid: own } = this.h.task
    for (const entry of OF_MACHINE) this.readInPieces(0, entry)
    for (const entry of ALL_ENTRIES) this.readInPieces(own, entry)
    for (const pid of pids.concat(own, own, NOBODY))
      this.write(
        pid,
        others.has(pid) ? Entry.TASK_COMM : dice.of([Entry.COMM, Entry.TASK_COMM]),
        dice.bytes(NAME_ROOM + 4),
      )
  }
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = realNow()
for (let seed = 1; seed <= SEEDS; seed++) {
  const dice = new Dice(seed)
  const up = dice.rarely(10) ? -5 : dice.number() + dice.below(1000) / 7
  const before = wrong.length
  // The two clocks needn't agree, and somebody may set the one on the wall at any time.
  clock.ahead = dice.number() - dice.number()
  const began = clock.now + clock.ahead
  still.now = () => began + up
  const files = new Files(dice)
  clock.now += dice.number() - dice.number()
  files.play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
await saveReached()
const bad = wrong.concat(Array.from(strayStores))
const took = Math.round(realNow() - begun)
console.log(
  bad.length === 0
    ? `ok: ${reads} reads, ${pieces} in pieces, and ${writes} names, ${took} ms`
    : `WRONG\n${bad.slice(0, 40).join("\n")}`,
)
process.exit(bad.length === 0 ? 0 : 1)
