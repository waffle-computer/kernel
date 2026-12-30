/** The cases of `repaired.ts` for small calls that ask about the system, a file or the alarm. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open, WaitId, WaitOption } from "../../../kernel/abi/wire.ts"
import { Ioctl, PtyFlag } from "../../../kernel/tables/termios.ts"
import { CWD, OWNER } from "../compare/case.ts"
import { Program } from "../compare/program.ts"
import { clock, USERS } from "../world.ts"
import { Errno, P, W, WORKER_BASE } from "../../../kernel/tables/layout.ts"
import type { Cases } from "./findings.ts"
import { childOf, secondThread } from "./relatives.ts"
import { still } from "./still-clock.ts"
import { setProcessWord, endProcess } from "../processes.ts"

const NO_ADVICE = 6
const A_MINUTE_MS = 60_000
/** The Worker whose programs have run. */
const BUSY = 1
/** `struct sysinfo`, whose words these are. */
const INFO_BYTES = 64
const [UP_TIME, LOAD, ALL_MEMORY, FREE_MEMORY] = [0, 1, 4, 5] as const
/** Linux has so many bits of a load behind the point. */
const ONE = 2 ** 16
/** The clock of `setitimer` that `alarm` has too. */
const REAL = 0
const TIMER_BYTES = 32
/** An hour in the units of 0.01 ms in which the kernel counts. A word of 32 bits has room for 12 of them. */
const HOUR = 360_000_000
const NS_PER_UNIT = 10_000n
/** Longer than the test takes. */
const LONG = 1000n
const NO_TIME = [0n, 0n] as const
const setting = (left: readonly bigint[], every: readonly bigint[] = NO_TIME): Uint8Array =>
  new Uint8Array(BigInt64Array.from(every.concat(left)).buffer)

export const smallCases: Cases = {
  "`readlink` without any room is a mistake, and nobody looks for the link"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const reads = (path: string, room: number): unknown =>
      program.call("path_readlink", CWD, path, room)
    f.equal("room for its start", reads("/l1", 1), 0)
    f.equal("room for more than it says", reads("/l1", 100), 0)
    for (const path of ["/l1", "/open/a", "/open/none"])
      f.equal(`no room for ${path}`, reads(path, 0), Errno.INVAL)
    f.isWhole(h)
  },
  "only a master has another side, and a terminal that is none says so"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const [master, other, file] = [0, 1, 2]
    const opens = (fd: number): readonly unknown[] => [
      program.call("tty_open_peer", fd, PtyFlag.NOCTTY),
      program.call("tty_ioctl", fd, Ioctl.TIOCGPTPEER, PtyFlag.NOCTTY),
    ]
    const says = (what: string, fd: number, errno: number): void =>
      f.equal(what, String(opens(fd)), `${-errno},${-errno}`)
    f.equal("a terminal", program.call("tty_openpt", 0), 0)
    const unlocked = new Uint8Array(Int32Array.BYTES_PER_ELEMENT)
    f.equal("unlock", program.call("tty_ioctl", master, Ioctl.TIOCSPTLCK, unlocked), 0)
    f.equal("its other side", program.call("tty_open_peer", master, PtyFlag.NOCTTY), 0)
    h.open("/open/a")
    says("the other side", other, Errno.IO)
    says("a file", file, Errno.NOTTY)
    says("what is not open", file + 1, Errno.BADF)
    f.equal("close the master", program.call("fd_close", master), 0)
    says("the other side without its master", other, Errno.IO)
    f.isWhole(h)
  },
  "`sysinfo` tells how busy the system is, and that memory is free"(f) {
    const { now } = still
    still.now = () => clock.now
    const h = new Hand(false)
    const { world } = h
    const program = new Program(world, false)
    f.equal("the first look", program.call("sysinfo", INFO_BYTES), 0)
    const up = program.word(UP_TIME)
    // One program runs all the time.
    world.words[WORKER_BASE + BUSY * W.WORDS + W.Ran]! += A_MINUTE_MS
    clock.now += A_MINUTE_MS
    f.equal("the next one", program.call("sysinfo", INFO_BYTES), 0)
    f.equal("how long it runs", program.word(UP_TIME) - up, A_MINUTE_MS / 1000)
    const loads = [1, 5, 15].map((minutes) => 1 - Math.exp(-1 / minutes))
    loads.forEach((wanted, index) => {
      const load = program.word(LOAD + index) / ONE
      f.isTrue(`a load of ${load} instead of about ${wanted}`, Math.abs(load - wanted) <= 0.02)
    })
    f.equal("free memory", program.word(FREE_MEMORY), program.word(ALL_MEMORY))
    still.now = now
    f.isWhole(h)
  },
  "`posix_fadvise` knows a pipe, a length below 0, and a descriptor that is only a name"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const advise = (fd: number, length: number, advice = 0): unknown =>
      program.call("fd_advise", fd, 0, length, advice)
    program.call("pipe2", undefined, 0)
    for (const fd of [0, 1]) f.equal(`end ${fd} of a pipe`, advise(fd, 1, NO_ADVICE), Errno.SPIPE)
    const file = h.open("/open/a")
    f.equal("a length below 0", advise(file, -1), Errno.INVAL)
    f.equal("a file", advise(file, 0), 0)
    const name = h.open("/open/a", { flags: Open.PATH })
    f.equal("only a name", advise(name, 0), Errno.BADF)
    f.isWhole(h)
  },
  "`setitimer` takes no whole second as microseconds"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const set = (left: readonly bigint[], every?: readonly bigint[]): unknown =>
      program.call("itimer_set", REAL, setting(left, every))
    f.equal("set it", set([LONG, 999_999n]), 0)
    for (const rest of [1_000_000n, -1n]) {
      f.equal(`${rest} microseconds until it rings`, set([1n, rest]), -Errno.INVAL)
      f.equal(`${rest} microseconds between`, set([1n, 0n], [1n, rest]), -Errno.INVAL)
    }
    f.isWhole(h)
  },
  "`setitimer` preserves a single microsecond and saturates at the Linux time limit"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const maxSeconds = 2n ** 63n - 1n
    const next = setting([maxSeconds, 0n], [1n, 1n])
    f.equal("arm it", program.call("itimer_set", REAL, next), 0)
    f.equal("read it", program.call("itimer_get", REAL), 0)
    const view = new DataView(program.memory.buffer)
    const part = (index: number): bigint =>
      view.getBigInt64(program.out + index * BigInt64Array.BYTES_PER_ELEMENT, true)
    f.equal("interval seconds", part(0), 1n)
    f.equal("interval microseconds", part(1), 1n)
    const limit = maxSeconds / 1000n
    const remaining = part(2) * 1_000_000n + part(3)
    f.isTrue("the remaining time fits", remaining > 0n && remaining <= limit)
    f.isTrue("microseconds are normalized", part(3) >= 0n && part(3) < 1_000_000n)
    // In milliseconds this interval converts back to just under 1,024,003 microseconds.
    const rounded = setting([LONG, 0n], [1n, 24_003n])
    f.equal("set the fractional interval", program.call("itimer_set", REAL, rounded), 0)
    const longest = setting([LONG, 0n], [maxSeconds, 0n])
    f.equal("set the longest interval", program.call("itimer_set", REAL, longest), 0)
    f.equal("previous interval seconds", part(0), 1n)
    f.equal("previous interval microseconds", part(1), 24_003n)
    f.equal("read the old interval", program.call("itimer_set", REAL, null), 0)
    f.equal("longest interval", part(0) * 1_000_000n + part(1), limit)
    f.isWhole(h)
  },
  "`setitimer` without a new time stops the alarm"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    f.equal("set it", program.call("itimer_set", REAL, setting([LONG, 0n])), 0)
    // What the program has at address 0 is no time that it asks for.
    program.bytes.set(setting([LONG, 0n]), 0)
    f.equal("set it to nothing", program.call("itimer_set", REAL, null), 0)
    f.equal("ask", program.call("itimer_get", REAL), 0)
    const left = program.bytes.slice(program.out, program.out + TIMER_BYTES)
    f.isTrue(
      "it is still set",
      left.every((byte) => byte === 0),
    )
    f.isWhole(h)
  },
  "waitid refuses an unknown option before looking for children"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const options = WaitOption.EXITED | WaitOption.NOHANG | 0x40
    f.equal("no children", program.call("waitid", WaitId.ALL, 0, options), -Errno.INVAL)
    const child = childOf(h, h.task)
    h.world.processes.end(child.slot, 0)
    f.equal("ready child", program.call("waitid", WaitId.ALL, 0, options), -Errno.INVAL)
    f.equal("still ready", program.call("waitid", WaitId.ALL, 0, WaitOption.EXITED), 0)
    f.equal("child", program.word(), child.pid)
    f.isWhole(h)
  },
  "waitid reports the child's real uid when peeking and collecting"(f) {
    const h = new Hand(false)
    const program = new Program(h.world, false)
    const child = childOf(h, h.task)
    const uid = USERS[OWNER]!.uid
    setProcessWord(h.world.kernel, child.slot, P.Uid, uid)
    const check = (options: number, expected: number): void => {
      f.equal("wait", program.call("waitid", WaitId.PID, child.pid, options), 0)
      f.equal("si_uid at byte 12", program.word(3), expected)
    }
    check(WaitOption.EXITED | WaitOption.NOHANG, 0)
    h.world.processes.end(child.slot, 0)
    check(WaitOption.EXITED | WaitOption.NOWAIT, uid)
    check(WaitOption.EXITED | WaitOption.WUSAGE, uid)
    f.isWhole(h)
  },
  "`children_cpu_time` tells the time of all children that somebody has waited for"(f) {
    const h = new Hand(false)
    const { kernel } = h.world
    const program = new Program(h.world, false)
    const says = (what: string, units: number): void => {
      f.equal(what, program.call("children_cpu_time"), 0)
      const told = new DataView(program.memory.buffer).getBigUint64(program.out, true)
      f.equal(`${what}, the time`, told, BigInt(units) * NS_PER_UNIT)
    }
    const waits = (pid: number, options: number): void =>
      f.equal("wait", program.call("waitid", WaitId.PID, pid, options), 0)
    says("without children", 0)
    const parent = h.task
    const child = childOf(h, parent)
    const below = childOf(h, child)
    kernel.ran(below.slot, 50 * HOUR + 1)
    endProcess(kernel, below.slot, 0)
    program.as(child)
    waits(below.pid, WaitOption.EXITED)
    says("a child that has one of its own", 50 * HOUR + 1)
    program.as(parent)
    kernel.ran(child.slot, 20 * HOUR + 2)
    says("while it runs", 0)
    endProcess(kernel, child.slot, 0)
    waits(child.pid, WaitOption.EXITED | WaitOption.NOWAIT)
    says("while it only has ended", 0)
    waits(child.pid, WaitOption.EXITED)
    says("after the wait", 70 * HOUR + 3)
    program.as(childOf(h, parent))
    says("in a child of `fork`", 0)
    program.as(secondThread(h, parent))
    says("in another thread", 70 * HOUR + 3)
    program.as(parent)
    f.equal("a wrong address", program.call("children_cpu_time", { at: -4 }), Errno.FAULT)
    f.isWhole(h)
  },
}
