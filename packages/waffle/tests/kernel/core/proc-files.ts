/**
 * What the files of `/proc` say, in Rust and in TypeScript, from the same tables at the same moment. The processes, threads and
 * their numbers are random. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-files.ts [SEEDS]`.
 */
import { ENTRIES, Entry, Proc } from "../../../kernel/core-ts/late/proc.ts"
import { COMPUTED } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { F, FILE_BASE, G, HandleField as H, P } from "../core.ts"
import { clock, copyOf, differences, restore, stopClock, tablesOf } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { asText, Dice, MOST_BYTES, NOBODY, Scene } from "./proc-scene.ts"
import { BUFFER, Program } from "./program.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

const SEEDS = Number(process.argv[2] ?? 60)
const NAME_ROOM = 16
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
const OF_PROCESS = [Entry.CMDLINE, Entry.COMM, Entry.STAT, Entry.STATM, Entry.STATUS] as const
const OF_THREAD = [Entry.TASK_COMM, Entry.TASK_STAT, Entry.TASK_STATUS] as const

const wrong: string[] = []
let [reads, pieces, writes] = [0, 0, 0]

class Files extends Scene {
  readonly program: Program
  private readonly fd: number
  private readonly handle: number
  constructor(dice: Dice) {
    super(dice)
    const { h } = this
    this.program = new Program(h)
    this.fd = h.open("/proc/self/comm", { write: true })
    this.handle = h.row(this.fd, F.Target)
  }
  private get handleAt(): number {
    const { at } = this.h.world
    return at.base + at.handle + this.handle * H.WORDS
  }
  private equal(what: string, got: unknown, want: unknown): void {
    if (got !== want)
      wrong.push(`${what}: ${JSON.stringify(got)} instead of ${JSON.stringify(want)}`)
  }
  /** Puts the open file somewhere else, where nobody has read it yet. */
  private goTo(node: number, position: number): void {
    const { kernel, words } = this.h.world
    const aux = FILE_BASE + kernel.file(this.h.task.slot, this.fd) * F.WORDS + F.Aux
    kernel.update(() => {
      if (words[aux]! > 0) kernel.free(words[aux]! - 1, 1)
      words[aux] = 0
    })
    words[this.handleAt + H.DIR_AT] = 0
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
  read(pid: number, entry: number, position: number, bytes: number): void {
    const { program, h } = this
    const { kernel, files, words } = h.world
    const what = `${Entry[entry]} of ${pid}, ${bytes} bytes from ${position}`
    const node = COMPUTED + pid * ENTRIES + entry
    const idle = words[G.Idle]!
    this.goTo(node, position)
    h.world.calls.actFor(h.task.slot)
    const into = new Uint8Array(bytes)
    const count = new Proc(kernel, files).read(this.handle, into)
    const [wantedPosition, wantedIdle] = [this.position, words[G.Idle]!]

    words[G.Idle] = idle
    this.goTo(node, position)
    const { missed } = this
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
    const { kernel, files, words } = h.world
    const what = `${Entry[entry]} of ${pid} in pieces`
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    h.world.calls.actFor(h.task.slot)
    const into = new Uint8Array(MOST_BYTES)
    const size = new Proc(kernel, files).read(this.handle, into)
    const whole = asText(into.subarray(0, Math.max(size, 0)))
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    const { missed } = this
    const blocks = words[G.Blocks]!
    let text = ""
    // Once more at its end, where there is nothing even if there is more to say by now.
    for (let count = -1; count !== 0; text += asText(program.bytes.slice(BUFFER, BUFFER + count))) {
      program.list([BUFFER, dice.rarely(3) ? 1 + dice.below(8) : 1 + dice.below(400)])
      const errno = program.read(this.fd)
      this.equal(`${what}: errno`, errno, size < 0 ? -size : 0)
      count = errno === 0 ? program.moved : 0
      words[G.Idle] = words[G.Idle]! + 5000
      for (const row of this.rows()) {
        kernel.setProc(row, P.Cpu, (kernel.proc(row, P.Cpu) + 100_000) & 0x3fff_ffff)
        kernel.commands.rename(row, asText(dice.bytes(20)))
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
    this.equal("what the kernel finds wrong", kernel.audit().join(), "")
    this.equal("close", program.close(fd), 0)
    this.equal("blocks after close", words[G.Blocks], blocks)
  }
  /** The name of a process, with these bytes. */
  write(pid: number, entry: number, bytes: Uint8Array): void {
    const { program, h } = this
    const { kernel, files } = h.world
    const what = `${JSON.stringify(asText(bytes))} as the name of ${pid}`
    this.goTo(COMPUTED + pid * ENTRIES + entry, 0)
    const live = tablesOf(h.world)
    const before = copyOf(live)
    const count = new Proc(kernel, files).write(h.task.slot, this.handle, bytes)
    const done = copyOf(live)
    restore(live, before)
    const { missed } = this
    program.bytes.set(bytes, BUFFER)
    program.list([BUFFER, bytes.length])
    const errno = program.write(this.fd)
    // Rust doesn't take a write of nothing.
    this.equal(`${what}: calls that went on`, this.missed - missed, bytes.length === 0 ? 1 : 0)
    this.equal(`${what}: errno`, errno, count < 0 ? -count : 0)
    if (count >= 0) this.equal(`${what}: count`, program.moved, count)
    for (const text of differences(live, done)) wrong.push(`${what}: ${text}`)
    writes++
  }
  play(): void {
    const { dice } = this
    const { kernel } = this.h.world
    const pids = this.rows().map((row) => kernel.proc(row, P.Pid))
    const some = (): [number, number] => [
      dice.rarely(2) ? 0 : dice.number() % 700,
      dice.rarely(2) ? MOST_BYTES : 1 + dice.below(200),
    ]
    for (const entry of OF_MACHINE) this.read(0, entry, ...some())
    for (const pid of pids.concat(NOBODY))
      for (const entry of [...OF_PROCESS, ...OF_THREAD]) this.read(pid, entry, ...some())
    this.closeInTheMiddle()
    // Those that ended have fewer files.
    const { pid: own } = this.h.task
    for (const entry of OF_MACHINE) this.readInPieces(0, entry)
    for (const entry of [...OF_PROCESS, ...OF_THREAD]) this.readInPieces(own, entry)
    for (const pid of [...pids, this.h.task.pid, this.h.task.pid, NOBODY])
      this.write(pid, dice.of([Entry.COMM, Entry.TASK_COMM]), dice.bytes(NAME_ROOM + 4))
  }
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = performance.now()
const realNow = performance.now.bind(performance)
for (let seed = 1; seed <= SEEDS; seed++) {
  const dice = new Dice(seed)
  const up = dice.rarely(10) ? -5 : dice.number() + dice.below(1000) / 7
  performance.now = () => clock.now + up - performance.timeOrigin
  const before = wrong.length
  new Files(dice).play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
performance.now = realNow
await saveReached()
const bad = wrong.concat(Array.from(strayStores))
const took = Math.round(performance.now() - begun)
console.log(
  bad.length === 0
    ? `ok: ${reads} reads, ${pieces} in pieces, and ${writes} names, ${took} ms`
    : `WRONG\n${bad.slice(0, 40).join("\n")}`,
)
process.exit(bad.length === 0 ? 0 : 1)
