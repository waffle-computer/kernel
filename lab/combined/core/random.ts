/** A long random run of calls, through the kernel and the model. Results, the program's memory and what the tables say must be the same. */
import { setProcessWord } from "../../../packages/waffle/tests/kernel/processes.ts"
import { GONE } from "../../../packages/waffle/kernel/core-ts/abi/calls.ts"
import { EFAULT, EINVAL, Open } from "../../../packages/waffle/kernel/core-ts/abi/wire.ts"
import { FileType } from "../../../packages/waffle/kernel/core-ts/files/src/store.ts"
import { Device, FileSystem } from "../../../packages/waffle/kernel/core-ts/combined/devices.ts"
import { P } from "../../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
import { Match } from "./compare.ts"
import { FOLLOW, MASK_BYTES, STAT_BYTES, StatHas } from "../../../packages/waffle/kernel/core-ts/combined/core/five.ts"
import { Model, type Node, type Process } from "./model.ts"
import { Making, type Order } from "../../../packages/waffle/kernel/core/making.ts"
import { answering, AT_CWD, broken, clock, FURNITURE, LONG, LONGER, makeWorld, maskIn, newTask, USERS, type World } from "./world.ts"

const PATH_AT = 1024
const OUT_AT = 24_576
const GUEST_BYTES = 65536
/** Whole tables are compared this often. */
const COMPARE_EVERY = 64
/** Room for all that a run makes, because the model never runs out of it. */
const CACHE_PAGES = 8192
const NAMES = [
  "a", "b", "d", "e", "new", "made", "deep", "er", "pub", "file", "ro", "group", "slash", "self", ".", "..", "x", LONG, "y".repeat(255), "z".repeat(256),
] as const
const STARTS = [
  "/etc/passwd", "/etc/shadow", "/home/u/file", "/home/u/ro", "/home/u/group", "/home/v/secret", "/home/u/pub/deep/er", "/open/a", "/search/known", "/list/seen",
  "/l1", "/l2", "/loop1", "/homel/file", "/homel/pub/../ro", "/up/secret", "/nowhere", "/open/new", "/open/slash", "/open/self", "/chain3", "/chain44", "/dev/null", "/dev/tty", "/bin/tool",
  "/", "", "//etc///passwd", "/etc/passwd/", "/etc/passwd/x", "/etc/", "/open/", "..", "../etc/./passwd", ".", "/..", "/open/d/", "/not/there",
] as const
const DIRECTORIES = [["/open", 0o777], ["/home/u", 0o750], ["/home/u/pub/deep/er", 0o755], ["/open/d", 0o777], ["/etc", 0o755], ["/home/v", 0o700], ["/home", 0o755]] as const
const FILES = [["/etc/passwd", 0o644], ["/open/a", 0o666], ["/open/b", 0o666], ["/home/u/file", 0o644], ["/home/v/secret", 0o644], ["/home/u/ro", 0o444]] as const
const RIGHTS = [0x2, 0x40, 0x42, 0] as const
const FD_FLAGS = [0, 0, 0, 1, 4] as const
const MODES = [0o666, 0o777, 0o700, 0o755, 0o711, 0o444, 0o600, 0, 0o644, 0o022] as const
const SIGNALS = [1, 2, 10, 15, 17, 28] as const

class Dice {
  constructor(private state: number) {}
  below(n: number): number {
    this.state = (Math.imul(this.state, 0x6c078965) + 0x3039) | 0
    const mixed = Math.imul(this.state ^ (this.state >>> 16), 0x45d9f3b)
    return ((mixed ^ (mixed >>> 15)) >>> 0) % n
  }
  of<T>(list: readonly T[]): T {
    return list[this.below(list.length)]!
  }
  /** True once in `n` times. */
  rarely(n: number): boolean {
    return this.below(n) === 0
  }
}

/** The model and what goes with it: the process that calls, the same program's memory, and which file has which number. */
interface Wanted { readonly model: Model; readonly match: Match; readonly memory: DataView; process: Process }
/** One step: what it is, for a report, what the kernel makes of it, and what it should. */
interface Step {
  readonly text: string
  /** What the program writes into its memory before it calls. */
  readonly put?: (memory: DataView) => void
  run(world: World): unknown
  /** A list has made something, see `Match.takeTimes`. */
  readonly isMade?: boolean
  /** After `run`. `said` is the memory of the program that called the kernel. */
  want(wanted: Wanted, said: DataView): unknown
}

function pathOf(dice: Dice): string {
  if (dice.rarely(3)) return dice.of(STARTS)
  const parts = Array.from({ length: 1 + dice.below(3) }, () => dice.of(NAMES))
  const start = dice.of(["", "", "/open/", "/open/d/", "/home/u/", "/homel/", "/"])
  return `${start}${parts.join(dice.rarely(8) ? "//" : "/")}${dice.rarely(12) ? "/" : ""}`
}
function dirOf(dice: Dice): number {
  return dice.rarely(4) ? dice.below(12) - 1 : AT_CWD
}
/** Addresses that are not a multiple of four, and now and then the last bytes of memory or beyond. */
function placeFor(dice: Dice, base: number, length: number): number {
  if (dice.rarely(40)) return GUEST_BYTES - length + dice.below(3) - 1
  return base + dice.below(8)
}
const isOutside = (at: number, length: number): boolean => at + length > GUEST_BYTES
function write(memory: DataView, at: number, text: string): void {
  for (let i = 0; i < text.length; i++) if (at + i < GUEST_BYTES) memory.setUint8(at + i, text.charCodeAt(i))
}

function openStep(dice: Dice): Step {
  const path = pathOf(dice)
  const at = placeFor(dice, PATH_AT, path.length)
  const out = dice.rarely(60) ? GUEST_BYTES - 3 : OUT_AT
  let oflags = 0
  for (const [flag, odds] of [[Open.CREAT, 3], [Open.EXCL, 6], [Open.TRUNC, 6], [Open.DIRECTORY, 7], [Open.CLOEXEC, 2], [Open.PATH, 9], [Open.WRITE_INTENT, 9]] as const) if (dice.rarely(odds)) oflags |= flag
  const [dir, follow, rights, fdflags, mode] = [dirOf(dice), dice.rarely(4) ? 0 : FOLLOW, dice.of(RIGHTS), dice.of(FD_FLAGS), dice.of(MODES)] as const
  return {
    text: `open(${dir}, ${follow}, ${JSON.stringify(path)}, oflags ${oflags}, rights ${rights}, ${fdflags}, 0${mode.toString(8)})`,
    put: (memory) => write(memory, at, path),
    run: ({ five }) => five.open(dir, follow, at, path.length, oflags, rights, fdflags, mode, out),
    want({ model, process, memory }) {
      if (isOutside(out, Int32Array.BYTES_PER_ELEMENT)) return EFAULT
      // Linux looks at the flags before it looks for the path.
      if (model.refusesFlags(oflags)) return EINVAL
      if (isOutside(at, path.length)) return EFAULT
      const fd = model.open(process, dir, path, follow, oflags, rights, fdflags, mode)
      if (fd < 0) return -fd
      memory.setInt32(out, fd, true)
      return 0
    },
  }
}
function statStep(dice: Dice): Step {
  const path = pathOf(dice)
  const at = placeFor(dice, PATH_AT, path.length)
  const out = placeFor(dice, OUT_AT, STAT_BYTES)
  const [dir, follow, size] = [dirOf(dice), dice.rarely(3) ? 0 : FOLLOW, dice.rarely(100) ? 64 : STAT_BYTES]
  return {
    text: `stat(${dir}, ${follow}, ${JSON.stringify(path)}) at ${at} to ${out}`,
    put: (memory) => write(memory, at, path),
    run: ({ five }) => five.stat(dir, follow, at, path.length, out, size),
    want({ model, process, memory, match }, said) {
      if (size !== STAT_BYTES) return EINVAL
      if (isOutside(at, path.length) || isOutside(out, STAT_BYTES)) return EFAULT
      const node = model.stat(process, dir, path, follow, size)
      if (typeof node === "number") return -node
      const time = (at: number, wanted: bigint): bigint => match.timeOf(wanted, said.getBigInt64(out + at, true))
      const times = { atime: time(40, node.atime), mtime: time(48, node.mtime), ctime: time(56, node.ctime) }
      const place = placeOf(node, match, [said.getUint32(out, true), said.getUint32(out + 8, true)])
      record(memory, out, { ...node, ...times }, place, blocksOf(node, model.isRepaired))
      return 0
    },
  }
}
/** Blocks of 512 bytes in a page of 4 KiB. A hole has none, but the calls in TypeScript go by the length. */
const PAGE_BLOCKS = 8
const blocksOf = (node: Node, isRepaired: boolean): number => (isRepaired ? node.pages.size : Math.ceil(node.size / 4096)) * PAGE_BLOCKS
/** What a program sees as the device of a file: the volume that it is on. The first one is on disk, if there is a disk. */
const FIRST_VOLUME = FileSystem.FILES
/**
 * The file system and the number of a file. Only Rust says for the name of a terminal what it says for one that is open by that name, and
 * those have numbers of their own. `tests/kernel/core/terminal-names.ts` has the cases for it.
 */
function placeOf(node: Node, match: Match, said: readonly [volume: number, ino: number]): readonly [volume: number, ino: number] {
  const isTerminal = node.type === FileType.CHAR && node.rdev === Device.TTY
  if (isTerminal && said[0] === FileSystem.TERMINALS) return said
  return [FIRST_VOLUME, match.numberOf(node, said[1])]
}
/** The record that `stat` leaves, field by field as the C library declares it. */
function record(memory: DataView, out: number, node: Node, [volume, ino]: readonly [volume: number, ino: number], blocks: number): void {
  const long = (at: number, value: number | bigint): void => memory.setBigUint64(out + at, BigInt(value), true)
  const word = (at: number, value: number): void => memory.setUint32(out + at, value, true)
  const rdev = node.type === FileType.CHAR ? node.rdev : 0
  for (const [at, value] of [[0, volume], [8, ino], [16, node.type], [24, node.nlink], [32, node.size], [80, blocks]] as const) long(at, value)
  for (const [at, value] of [[40, node.atime], [48, node.mtime], [56, node.ctime]] as const) long(at, value)
  for (const [at, value] of [[64, StatHas.MODE | StatHas.OWNER | StatHas.BLOCKS | (rdev === 0 ? 0 : StatHas.RDEV)], [68, node.mode], [72, node.uid], [76, node.gid], [88, rdev], [92, 0]] as const) word(at, value)
}
function maskStep(dice: Dice): Step {
  const bits = (BigInt(dice.below(1 << 30)) << 32n) | BigInt(dice.below(1 << 30) * (1 + dice.below(4)))
  const set = dice.rarely(5) ? 0 : PATH_AT + dice.below(3) * 4
  const old = dice.rarely(3) ? 0 : dice.rarely(30) ? GUEST_BYTES - 4 : OUT_AT + dice.below(3) * 4
  const how = dice.rarely(20) ? dice.below(6) - 1 : dice.below(3) | (dice.rarely(4) ? 0x100 : 0)
  return {
    text: `mask(${how}, ${set && bits}, ${old})`,
    put: (memory) => (set ? memory.setBigUint64(set, bits, true) : undefined),
    run: (world) => maskIn(world, how, set, old),
    want({ model, process, memory }) {
      if (isOutside(old, MASK_BYTES)) return -EFAULT
      const before = model.maskOf(process)
      const result = model.mask(process, how, set ? bits : undefined)
      if (result !== -EINVAL && old !== 0) memory.setBigUint64(old, before, true)
      return result
    },
  }
}
const fdOf = (dice: Dice): number => (dice.rarely(30) ? dice.of([-1, 63, 64, 1000, -2147483648]) : dice.below(14))
function fdStep(dice: Dice): Step {
  const fd = fdOf(dice)
  if (dice.rarely(2)) return { text: `close(${fd})`, run: ({ five }) => five.close(fd), want: ({ model, process }) => model.close(process, fd) }
  const [target, flags] = [fdOf(dice), dice.below(4)]
  return { text: `dup(${fd}, ${target}, ${flags})`, run: ({ five }) => five.dup(fd, target, flags), want: ({ model, process }) => model.dup(process, fd, target, flags) }
}

/** The other calls. They bring the tables into other states. */
function otherStep(dice: Dice): Step {
  const [path, to, dir, mode] = [pathOf(dice), pathOf(dice), dirOf(dice), dice.of(MODES)]
  const [signal, how, limit, fd, size] = [dice.of(SIGNALS), dice.below(3), dice.rarely(3) ? 0 : 4 + dice.below(24), fdOf(dice), dice.below(9000)]
  const user = dice.of(USERS)
  const make = (text: string, run: (world: World) => unknown, want: (wanted: Wanted) => unknown): Step => ({ text, run, want })
  switch (dice.below(16)) {
    case 0: return make(`mkdir ${path}`, ({ by, seat }) => by.mkdir(seat.proc, dir, path, mode), ({ model, process }) => model.mkdir(process, dir, path, mode))
    case 1: case 2: return make(`unlink ${path}`, ({ by, seat }) => by.unlink(seat.proc, dir, path), ({ model, process }) => model.remove(process, dir, path, false))
    case 3: return make(`rmdir ${path}`, ({ by, seat }) => by.rmdir(seat.proc, dir, path), ({ model, process }) => model.remove(process, dir, path, true))
    case 4: return make(`rename ${path} ${to}`, ({ by, seat }) => by.rename(seat.proc, dir, path, AT_CWD, to), ({ model, process }) => model.rename(process, dir, path, to))
    case 5: return make(`link ${path} ${to}`, ({ by, seat }) => by.link(seat.proc, dir, path, false, AT_CWD, to), ({ model, process }) => model.link(process, dir, path, to))
    case 6: return make(`symlink ${path} ${to}`, ({ by, seat }) => (path === "" ? 0 : by.symlink(seat.proc, path, AT_CWD, to)), ({ model, process }) => (path === "" ? 0 : model.symlinkAt(process, path, to)))
    case 7: return make(`chmod ${path} ${mode}`, ({ by, seat }) => by.chmod(seat.proc, dir, path, mode), ({ model, process }) => model.chmodAt(process, dir, path, mode))
    case 8: return make(`chown ${path} ${user.uid}`, (world) => world.tryMaking({ kind: Making.ATTRIBUTES, path, owner: user }), ({ model }) => model.make({ kind: Making.ATTRIBUTES, path, owner: user }))
    case 9: return make(`chdir ${path}`, ({ by, seat }) => by.chdir(seat.proc, path), ({ model, process }) => model.chdir(process, path))
    case 10: return make(`kill ${signal}`, ({ kernel, seat }) => kernel.kill(seat.proc.pid, signal), ({ model, process }) => model.raise(process, signal))
    case 11: return make(`dispose ${signal} ${how}`, ({ kernel, seat }) => kernel.dispose(seat.proc.slot, signal, how, false), ({ model, process }) => model.dispose(process, signal, how))
    case 12: return make(`limit ${limit}`, ({ kernel, seat }) => void setProcessWord(kernel, seat.proc.slot, P.FileLimit, limit), ({ process }) => void (process.limit = limit))
    case 13: return make(`write ${fd}`, ({ by, seat }) => by.write(seat.proc, fd, new Uint8Array(size).fill(size)), ({ model, process }) => model.write(process, fd, size))
    default: return make(`umask ${mode}`, ({ by, seat }) => by.umask(seat.proc, mode & 0o77), ({ model, process }) => model.umask(process, mode & 0o77))
  }
}
/** Without this, a run would soon only fail: the first `chmod` of `/` can shut everyone out. */
function healStep(dice: Dice): Step {
  const [dir, mode] = dice.of(DIRECTORIES)
  const [file, fileMode] = dice.of(FILES)
  const orders: readonly Order[] = [
    { kind: Making.ATTRIBUTES, path: "/", mode: 0o755 },
    { kind: Making.DIRECTORY, path: dir, mode },
    { kind: Making.DIRECTORY, path: file.slice(0, file.lastIndexOf("/")) },
    { kind: Making.TEXT, path: file, bytes: new Uint8Array(50), mode: fileMode, replaces: true },
    { kind: Making.ATTRIBUTES, path: file, mode: fileMode },
  ]
  return {
    text: `heal ${dir} ${file}`,
    isMade: true,
    run: (world) => orders.map((order) => world.tryMaking(order)).join(),
    want: ({ model }) => orders.map((order) => model.make(order)).join(),
  }
}
function stepOf(dice: Dice): Step {
  if (dice.rarely(12)) return healStep(dice)
  const kind = dice.below(16)
  if (kind < 4) return openStep(dice)
  if (kind < 8) return statStep(dice)
  if (kind < 12) return fdStep(dice)
  if (kind < 13) return maskStep(dice)
  return otherStep(dice)
}

function sameMemory(one: DataView, two: DataView): boolean {
  const [a, b] = [one, two].map(({ buffer }) => new Int32Array(buffer)) as [Int32Array, Int32Array]
  return a.every((word, i) => word === b[i])
}

export interface RandomResult { readonly steps: number; readonly kinds: Readonly<Record<string, number>>; readonly bad: readonly string[] }
/** Stops at the first difference, and says which steps led there. */
export function randomRun(seed: number, steps: number): RandomResult {
  const result = run(seed, steps, COMPARE_EVERY, 0)
  if (result.bad.length === 0) return result
  // The same run again, with a look at the tables after each step, shows which one it was.
  const again = run(seed, result.steps + 1, 1, result.steps - COMPARE_EVERY)
  return again.bad.length > 0 ? again : result
}
function run(seed: number, steps: number, every: number, from: number): RandomResult {
  const dice = new Dice(seed)
  const world = makeWorld(seed % 2 === 1, CACHE_PAGES)
  const { guest, tasks } = world
  const model = new Model(() => clock.now, answering.isRepaired)
  for (const order of FURNITURE.concat({ kind: Making.TEXT, ...LONGER })) if (model.make(order) !== 0) throw new Error(`the model makes no ${order.path}`)
  const processes = USERS.map((user) => model.newProcess(user))
  const wanted: Wanted = { model, match: new Match(model), memory: new DataView(new ArrayBuffer(GUEST_BYTES)), process: processes[0]! }
  wanted.match.takeTimes(world, clock.now)
  const said: string[] = []
  /** How often each call ended how, so that a run which only ever fails would show. */
  const kinds: Record<string, number> = {}
  const stop = (step: number, why: readonly string[]): RandomResult => ({ steps: step, kinds, bad: [`seed ${seed}, step ${step}`].concat(said.slice(-6), why) })
  for (let i = 0; i < steps; i++) {
    clock.now += 1 + dice.below(5000)
    const who = dice.below(USERS.length)
    const step = stepOf(dice)
    const task = tasks[who]!
    // A process that a signal ended makes no more calls. Another one takes its place.
    if (world.calls.gone(task)) {
      world.kernel.end(task.slot, 0)
      tasks[who] = newTask(world, USERS[who]!)
      processes[who] = model.newProcess(USERS[who]!)
    }
    world.seat.proc = tasks[who]!
    wanted.process = processes[who]!
    for (const memory of [guest.view, wanted.memory]) step.put?.(memory)
    const result = step.run(world)
    const want = step.want(wanted, guest.view)
    said.push(`${who}: ${step.text} = ${String(result)}, wanted ${String(want)}`)
    const kind = `${/^\w+/.exec(step.text)![0]} ${result === GONE ? "gone" : String(result)}`
    kinds[kind] = (kinds[kind] ?? 0) + 1
    if (step.isMade) wanted.match.takeTimes(world, clock.now)
    if (result !== want) return stop(i, ["the results differ"])
    if (!sameMemory(guest.view, wanted.memory)) return stop(i, ["the program's memory differs"])
    if ((i % every !== 0 && i !== steps - 1) || i < from) continue
    const wrong = broken(world).concat(wanted.match.differences(world, processes, tasks.map(({ slot }) => slot)))
    if (wrong.length > 0) return stop(i, wrong)
  }
  return { steps, kinds, bad: [] }
}
