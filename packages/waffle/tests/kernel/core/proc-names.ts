/**
 * Where paths through `/proc` lead, in Rust and in TypeScript, on the same tables. The paths, the processes and who asks are
 * random. In a process: `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/proc-names.ts [SEEDS]`.
 */
import { FOLLOW, fiveCalls, type FiveCalls, P, STAT_BYTES } from "../core.ts"
import { AT_CWD, broken, clock, stopClock } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { Dice, NOBODY, Scene } from "./proc-scene.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"
import { chooseCore } from "./version.ts"

const SEEDS = Number(process.argv[2] ?? 60)
const PATHS = 200
const PATH_AT = 1024
const OUT_AT = 8192
const UNTOUCHED = 0xee
const OPEN_FILES = 6

const START = ["/proc", "/proc/self", "/proc/self/fd", "/proc/self/task", "/dev/fd", "/dev/stdin"]
const NAMES = [
  ["self", "cpuinfo", "loadavg", "meminfo", "stat", "uptime", "sys", "kernel", "osrelease"],
  ["pid_max", "cmdline", "comm", "cwd", "exe", "fd", "root", "statm", "status", "task"],
  [".", "..", "0", "1", "2", "3", "4", "5", "01", "1023", "1024", "2048", "524287", "999999999"],
  ["1000000000", "4294967297", "-1", "none", "statu", "statuss", "", "", "x".repeat(255)],
  ["x".repeat(256), "etc", "passwd", "home", "u", "file", "proc", "l1", "homel", "open"],
].flat()
/** What a process may run, or have open, or work in. */
const PROGRAMS = ["/bin/tool", "/l1", "/nowhere", "/loop1", "/homel/file", "/proc/self/exe", "/"]
const OPENED = ["/etc", "/open/a", "/homel", "/proc", "/proc/self", "/proc/uptime", "/dev/null"]
const PLACES = ["/", "/etc", "/homel/pub", "/proc/self", "/proc/self/fd", "/proc"]

/** Where Rust is right and TypeScript wasn't. */
const REPAIRED: Readonly<Record<string, (path: string) => boolean>> = {
  "a name behind a pipe": (path) => /\/fd\/\d+\/|\/std\w+\//.test(path),
}

const wrong: string[] = []
const seen = new Map<string, number>()
let repaired = 0

class Names extends Scene {
  private readonly typescript: FiveCalls
  constructor(dice: Dice) {
    super(dice)
    const { calls, seat, guest } = this.h.world
    this.typescript = fiveCalls(calls, seat, guest)
    for (const task of this.tasks) this.furnish(task)
  }
  /** Gives a process a program, a directory to work in and open files. */
  private furnish(task: Scene["tasks"][number]): void {
    const { dice, h } = this
    const { calls, kernel, seat } = h.world
    kernel.commands.runs(task.slot, dice.of(PROGRAMS), new Uint8Array(4))
    if (!this.lives(task)) return
    seat.proc = task
    calls.chdir(task, dice.of(PLACES))
    for (let count = dice.below(OPEN_FILES); count > 0; count--)
      if (dice.rarely(4)) calls.pipe(task, 0)
      else h.open(dice.of(OPENED), { write: dice.rarely(5) })
  }
  private lives({ slot, pid }: Scene["tasks"][number]): boolean {
    const { kernel, calls } = this.h.world
    return kernel.proc(slot, P.Pid) === pid && !calls.proc.isZombie(slot)
  }
  private path(): string {
    const { dice } = this
    const { kernel } = this.h.world
    const pids = this.rows().map((row) => kernel.proc(row, P.Pid))
    const start = (): string => {
      if (dice.rarely(2)) return dice.of(START)
      const pid = dice.rarely(9) ? NOBODY : dice.of(pids)
      return dice.rarely(3) ? `/proc/${dice.of(pids)}/task/${pid}` : `/proc/${pid}`
    }
    let path = start()
    for (let count = dice.below(5); count > 0; count--)
      path += `/${dice.rarely(6) ? dice.of(pids) : dice.of(NAMES)}`
    if (dice.rarely(8)) path += "/"
    return dice.rarely(12) ? path.slice(1) : path
  }
  private ask(calls: FiveCalls, path: string, flags: number): string {
    const { bytes } = this.h.world.guest
    bytes.fill(UNTOUCHED, OUT_AT, OUT_AT + STAT_BYTES)
    for (let i = 0; i < path.length; i++) bytes[PATH_AT + i] = path.charCodeAt(i)
    const errno = calls.stat(AT_CWD, flags, PATH_AT, path.length, OUT_AT, STAT_BYTES)
    return errno === 0 ? bytes.slice(OUT_AT, OUT_AT + STAT_BYTES).join() : `errno ${errno}`
  }
  play(): void {
    const { dice, h } = this
    const { core } = h.world.kernel
    const living = this.tasks.filter((task) => this.lives(task))
    for (let count = 0; count < PATHS; count++) {
      const task = dice.of(living)
      h.world.seat.proc = task
      const path = this.path()
      const flags = dice.rarely(3) ? 0 : FOLLOW
      const want = this.ask(this.typescript, path, flags)
      const tally = core instanceof CheckedCore ? core.tally.calls.path_filestat_ext! : undefined
      const missed = tally?.missed
      const got = this.ask(h.world.five, path, flags)
      const by = tally?.missed === missed ? "in Rust" : "in TypeScript"
      const kind = `${want.startsWith("errno") ? want : "found"} ${by}`
      seen.set(kind, (seen.get(kind) ?? 0) + 1)
      if (got === want) continue
      if (Object.values(REPAIRED).some((is) => is(path))) repaired++
      else wrong.push(`${path} (${flags}) for ${task.pid}: ${got} instead of ${want}`)
    }
    wrong.push(...broken(h.world))
  }
}

stopClock()
await chooseCore(process.env.LAB_CORE, coreFile)
await checkStores(process.env.LAB_CORE)
const begun = performance.now()
for (let seed = 1; seed <= SEEDS; seed++) {
  clock.now += seed
  const before = wrong.length
  new Names(new Dice(seed)).play()
  if (wrong.length > before) wrong.push(`(seed ${seed})`)
}
await saveReached()
const bad = wrong.concat(Array.from(strayStores))
const kinds = Array.from(seen, ([kind, count]) => `${kind}: ${count}`).join(", ")
const took = Math.round(performance.now() - begun)
console.log(
  bad.length === 0
    ? `ok: ${SEEDS * PATHS} paths, ${repaired} better than in TypeScript, ${took} ms. ${kinds}`
    : `WRONG\n${bad.slice(0, 40).join("\n")}\n${kinds}`,
)
process.exit(bad.length === 0 ? 0 : 1)
