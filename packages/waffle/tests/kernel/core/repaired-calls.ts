/** The cases of `repaired.ts` for small calls that ask about the system, a file or the alarm. */
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { Open } from "../../../kernel/abi/wire.ts"
import { Program } from "../compare/program.ts"
import { clock } from "../world.ts"
import { Errno, W, WORKER_BASE } from "../core.ts"
import type { Cases } from "./findings.ts"
import { still } from "./still-clock.ts"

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
/** Longer than the test takes. */
const LONG = 1000n
const NO_TIME = [0n, 0n] as const
const setting = (left: readonly bigint[], every: readonly bigint[] = NO_TIME): Uint8Array =>
  new Uint8Array(BigInt64Array.from(every.concat(left)).buffer)

export const smallCases: Cases = {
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
}
