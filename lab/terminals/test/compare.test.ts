/** Random keys, reads, writes and settings on main's class and on the shared one. Both must answer the same. */
import { expect, test } from "bun:test"
import { TtyDiscipline } from "../../../packages/waffle/proc/tty/discipline.js"
import { TermiosCC, TermiosIFlag, TermiosLFlag, TermiosOFlag } from "../../../packages/waffle/proc/tty/table.js"
import { SharedDiscipline } from "./like-main.ts"

const RUNS = Number(process.env.RUNS ?? 400)
const STEPS = 250
const SEED = Number(process.env.SEED ?? 1)

function random(seed: number): (below: number) => number {
  let state = seed >>> 0 || 1
  return (below) => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state % below
  }
}
const KEYS = [3, 4, 4, 8, 9, 10, 10, 13, 13, 17, 18, 19, 21, 22, 23, 26, 28, 32, 32, 127, 127, 127, 0, 27, 97, 98, 95, 48, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xd7, 0xff]
type Both = readonly [TtyDiscipline, SharedDiscipline]
const flagsOf = (all: Record<string, number>): number[] => Object.values(all)
const GROUPS = [["iflag", flagsOf(TermiosIFlag)], ["oflag", flagsOf(TermiosOFlag)], ["lflag", flagsOf(TermiosLFlag)]] as const
const VALUES = [0, 1, 3, 8, 10, 13, 0x15, 0x17, 97, 127]

/** One step on both. Answers what it was, for the message of a failure. */
function step(both: Both, next: (below: number) => number): string {
  const same = <T>(name: string, run: (d: TtyDiscipline) => T): string => {
    const [a, b] = [run(both[0]), run(both[1] as unknown as TtyDiscipline)]
    if (!Bun.deepEquals(a, b)) throw new Error(`${name}\nmain:   ${show(a)}\nshared: ${show(b)}`)
    return name
  }
  const kind = next(100)
  if (kind < 45) {
    const keys = Uint8Array.from({ length: 1 + next(next(8) === 0 ? 300 : 6) }, () => (next(3) ? KEYS[next(KEYS.length)]! : 32 + next(95)))
    return same(`type ${keys}`, (d) => d.writeMaster(keys))
  }
  if (kind < 60) {
    const max = next(4) ? 1 + next(200) : next(4)
    const [expired, nonblocking] = [next(6) === 0, next(4) === 0]
    return same(`read ${max} ${expired} ${nonblocking}`, (d) => d.readSlave(max, expired, nonblocking))
  }
  if (kind < 75) {
    const max = 1 + next(400)
    return same(`look ${max}`, (d) => d.readMaster(max))
  }
  if (kind < 86) {
    const bytes = Uint8Array.from({ length: next(next(10) === 0 ? 40000 : 40) }, () => (next(4) ? 32 + next(95) : next(256)))
    return same(`print ${bytes.length}`, (d) => d.writeSlave(bytes))
  }
  if (kind < 89) return same("flush", ((what) => (d: TtyDiscipline) => d.flush(what))(next(3)))
  const [name, flags] = GROUPS[next(3)]!
  const flag = flags[next(flags.length)]!
  // What was not read yet is one line when line mode comes back. Main gives the old lines instead, unlike Linux, so nothing may be left here.
  if (flag === TermiosLFlag.ICANON && name === "lflag" && !both[0].isCanonical) both.forEach((d) => (d as TtyDiscipline).flush(0))
  const [key, value] = next(3) ? [-1, 0] : [next(17), VALUES[next(VALUES.length)]!]
  return same(`set ${name} ${flag.toString(8)} key ${key}=${value}`, (d) => {
    const settings = d.getTermios()
    if (key >= 0) settings.cc[key] = value
    else settings[name] ^= flag
    return d.setTermiosNow(settings)
  })
}
const show = (value: unknown): string => JSON.stringify(value, (_, each) => (each instanceof Uint8Array ? Buffer.from(each).toString("latin1") : each))

function state(d: TtyDiscipline): unknown {
  return [d.slaveReadiness(), d.masterReadiness(), d.masterIngress.size, d.pendingOutputBytes, d.fionreadBytes, d.slaveWriteRoom]
}

/** The answers are those of Linux 7.2 for the same keys. */
test("what was not read yet is one line when line mode comes back", () => {
  const typed = (keys: string, isLineMode: boolean, ...after: readonly boolean[]): string => {
    const d = new SharedDiscipline() as unknown as TtyDiscipline
    const turn = (isOn: boolean): void => {
      const settings = d.getTermios()
      settings.lflag = isOn ? settings.lflag | TermiosLFlag.ICANON : settings.lflag & ~TermiosLFlag.ICANON
      d.setTermiosNow(settings)
    }
    turn(isLineMode)
    d.writeMaster(new TextEncoder().encode(keys))
    after.forEach(turn)
    const got = d.readSlave(58)
    return got.kind === "data" ? new TextDecoder().decode(got.bytes) : got.kind
  }
  expect(typed("A\nBC\nD", true, false, true)).toBe("A\nBC\nD")
  expect(typed("E\nFG\nH", false, true)).toBe("E\nFG\nH")
})

test("the shared rules answer like main's", () => {
  for (let run = 0; run < RUNS; run++) {
    const next = random(SEED * 7919 + run)
    const both: Both = [new TtyDiscipline(), new SharedDiscipline()]
    const done: string[] = []
    try {
      for (let i = 0; i < STEPS; i++) {
        done.push(step(both, next))
        const [a, b] = [state(both[0]), state(both[1] as unknown as TtyDiscipline)]
        if (!Bun.deepEquals(a, b)) throw new Error(`state\nmain:   ${show(a)}\nshared: ${show(b)}`)
      }
    } catch (error) {
      throw new Error(`seed ${SEED} run ${run} after ${done.length} steps\n${done.slice(-12).join("\n")}\n${String(error)}`)
    }
  }
  expect([TermiosCC.VMIN, RUNS > 0]).toEqual([6, true])
})
