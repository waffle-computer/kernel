/** The same long random run of calls through two versions. Results, what the program's memory holds and all tables must be equal after it. */
import { Open } from "../../abi/wire.ts"
import { ROOT_INO } from "../../files/src/store.ts"
import { P } from "../kernel/layout.ts"
import { FOLLOW, GONE, STAT_BYTES, type Version } from "./five.ts"
import { AT_CWD, broken, clock, differences, LONG, makeWorld, maskIn, newTask, tablesOf, USERS, type World } from "./world.ts"

const PATH_AT = 1024
const OUT_AT = 24_576
const GUEST_BYTES = 65536
/** Whole tables are compared this often. */
const COMPARE_EVERY = 64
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

/** One step: what it is, for a report, and how a world takes it. */
interface Step { readonly text: string; run(world: World): unknown }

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
function write(world: World, at: number, text: string): void {
  const { bytes } = world.guest
  for (let i = 0; i < text.length; i++) if (at + i < bytes.length) bytes[at + i] = text.charCodeAt(i)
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
    run(world) {
      write(world, at, path)
      return world.five.open(dir, follow, at, path.length, oflags, rights, fdflags, mode, out)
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
    run(world) {
      write(world, at, path)
      return world.five.stat(dir, follow, at, path.length, out, size)
    },
  }
}
function maskStep(dice: Dice): Step {
  const bits = (BigInt(dice.below(1 << 30)) << 32n) | BigInt(dice.below(1 << 30) * (1 + dice.below(4)))
  const set = dice.rarely(5) ? 0 : PATH_AT + dice.below(3) * 4
  const old = dice.rarely(3) ? 0 : dice.rarely(30) ? GUEST_BYTES - 4 : OUT_AT + dice.below(3) * 4
  const how = dice.rarely(20) ? dice.below(6) - 1 : dice.below(3) | (dice.rarely(4) ? 0x100 : 0)
  return {
    text: `mask(${how}, ${set && bits}, ${old})`,
    run(world) {
      if (set) world.guest.view.setBigUint64(set, bits, true)
      return maskIn(world, how, set, old)
    },
  }
}
const fdOf = (dice: Dice): number => (dice.rarely(30) ? dice.of([-1, 63, 64, 1000, -2147483648]) : dice.below(14))
function fdStep(dice: Dice): Step {
  const fd = fdOf(dice)
  if (dice.rarely(2)) return { text: `close(${fd})`, run: ({ five }) => five.close(fd) }
  const [target, flags] = [fdOf(dice), dice.below(4)]
  return { text: `dup(${fd}, ${target}, ${flags})`, run: ({ five }) => five.dup(fd, target, flags) }
}

/** Calls that only the general code has. They move the tables into other states, on both sides alike. */
function otherStep(dice: Dice): Step {
  const [path, to, dir, mode] = [pathOf(dice), pathOf(dice), dirOf(dice), dice.of(MODES)]
  const [signal, how, limit, fd, size] = [dice.of(SIGNALS), dice.below(3), dice.rarely(3) ? 0 : 4 + dice.below(24), fdOf(dice), dice.below(9000)]
  const user = dice.of(USERS)
  const make = (text: string, run: (world: World) => unknown): Step => ({ text, run })
  switch (dice.below(16)) {
    case 0: return make(`mkdir ${path}`, ({ calls, seat }) => calls.mkdir(seat.proc, dir, path, mode))
    case 1: case 2: return make(`unlink ${path}`, ({ calls, seat }) => calls.unlink(seat.proc, dir, path))
    case 3: return make(`rmdir ${path}`, ({ calls, seat }) => calls.rmdir(seat.proc, dir, path))
    case 4: return make(`rename ${path} ${to}`, ({ calls, seat }) => calls.rename(seat.proc, dir, path, AT_CWD, to))
    case 5: return make(`link ${path} ${to}`, ({ calls, seat }) => calls.link(seat.proc, dir, path, false, AT_CWD, to))
    case 6: return make(`symlink ${path} ${to}`, ({ calls, seat }) => (path === "" ? 0 : calls.symlink(seat.proc, path, AT_CWD, to)))
    case 7: return make(`chmod ${path} ${mode}`, ({ calls, seat }) => calls.chmod(seat.proc, dir, path, true, mode))
    case 8: return make(`chown ${path} ${user.uid}`, ({ files }) => (files.actFor(0, 0), files.chown(1, path, user.uid, user.gid)))
    case 9: return make(`chdir ${path}`, ({ calls, seat }) => calls.chdir(seat.proc, path))
    case 10: return make(`kill ${signal}`, ({ kernel, seat }) => kernel.kill(seat.proc.pid, signal))
    case 11: return make(`dispose ${signal} ${how}`, ({ kernel, seat }) => kernel.dispose(seat.proc.slot, signal, how, false))
    case 12: return make(`limit ${limit}`, ({ kernel, seat }) => kernel.setProc(seat.proc.slot, P.FileLimit, limit))
    case 13: return make(`write ${fd}`, ({ calls, seat }) => (calls.isPipe(seat.proc, fd) ? 0 : calls.write(seat.proc, fd, new Uint8Array(size).fill(size))))
        default: return make(`umask ${mode}`, ({ calls, seat }) => calls.umask(seat.proc, mode & 0o77))
  }
}
/** Without this, a run would soon only fail: the first `chmod` of `/` can shut everyone out. */
function healStep(dice: Dice): Step {
  const [dir, mode] = dice.of(DIRECTORIES)
  const [file, fileMode] = dice.of(FILES)
  return {
    text: `heal ${dir} ${file}`,
    run({ files }) {
      try {
        files.actFor(0, 0)
        files.chmod(ROOT_INO, "/", 0o755)
        files.makeDirs(dir)
        files.chmod(ROOT_INO, dir, mode)
        files.putNow(file, new Uint8Array(50), fileMode)
        return files.chmod(ROOT_INO, file, fileMode)
      } catch (error) {
        return String(error)
      }
    },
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

/** A process that a signal ended makes no more calls. Another one takes its place. */
function renewed(world: World, who: number): boolean {
  const task = world.tasks[who]!
  if (!world.calls.gone(task)) return false
  world.kernel.end(task.slot, 0)
  world.tasks[who] = newTask(world.calls, USERS[who]!)
  return true
}
function sameMemory(one: World, two: World): boolean {
  const [a, b] = [one, two].map(({ guest }) => new Int32Array(guest.memory.buffer)) as [Int32Array, Int32Array]
  return a.every((word, i) => word === b[i])
}

export interface RandomResult { readonly steps: number; readonly kinds: Readonly<Record<string, number>>; readonly bad: readonly string[] }
/** Stops at the first difference, and says which steps led there. */
export function randomRun(reference: Version, version: Version, seed: number, steps: number): RandomResult {
  const result = run(reference, version, seed, steps, COMPARE_EVERY, 0)
  if (result.bad.length === 0) return result
  // The same run again, with a look at the tables after each step, shows which one it was.
  const again = run(reference, version, seed, result.steps + 1, 1, result.steps - COMPARE_EVERY)
  return again.bad.length > 0 ? again : result
}
function run(reference: Version, version: Version, seed: number, steps: number, every: number, from: number): RandomResult {
  const dice = new Dice(seed)
  const durable = seed % 2 === 1
  const [one, two] = [makeWorld(reference, durable), makeWorld(version, durable)]
  const said: string[] = []
  /** How often each call ended how, so that a run which only ever fails would show. */
  const kinds: Record<string, number> = {}
  const stop = (step: number, why: readonly string[]): RandomResult => ({ steps: step, kinds, bad: [`seed ${seed}, step ${step}`].concat(said.slice(-6), why) })
  for (let i = 0; i < steps; i++) {
    clock.now += 1 + dice.below(5000)
    const who = dice.below(USERS.length)
    const step = stepOf(dice)
    const results = [one, two].map((world) => {
      const again = renewed(world, who)
      world.seat.proc = world.tasks[who]!
      return again ? 0 : step.run(world)
    })
    said.push(`${who}: ${step.text} = ${results.join(" and ")}`)
    const kind = `${/^\w+/.exec(step.text)![0]} ${results[0] === GONE ? "gone" : results[0]}`
    kinds[kind] = (kinds[kind] ?? 0) + 1
    if (results[0] !== results[1]) return stop(i, ["the results differ"])
    if (!sameMemory(one, two)) return stop(i, ["the program's memory differs"])
    if ((i % every !== 0 && i !== steps - 1) || i < from) continue
    const wrong = differences(tablesOf(one), tablesOf(two)).concat(broken(one), broken(two))
    if (wrong.length > 0) return stop(i, wrong)
  }
  return { steps, kinds, bad: [] }
}
