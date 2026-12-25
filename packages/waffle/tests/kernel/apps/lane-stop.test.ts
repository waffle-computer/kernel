/** How a stop holds a program behind a lane. Others see nothing of it but its calls, so the test plays the program. */
import { afterEach, expect, test } from "bun:test"
import { Signal } from "../../../kernel/abi/wire.ts"
import { Reply } from "../../../kernel/lane/layout.ts"
import {
  comes,
  GROUP,
  openPrograms,
  type Program,
  type Programs,
  REST_MS,
  SIGNAL,
} from "./lane-programs.ts"

const HANG_MS = 30_000
/** So often the Worker looks for the next call that it takes no turn while the test stops a program, which is some milliseconds. */
const LONG_LOOK = 3_000_000
/** After a call the Worker takes a turn when the last one was some milliseconds ago. So it takes none after the last of these. */
const IN_A_ROW = 3
const ROUNDS = 10
/** An answer takes some microseconds. */
const HELD_MS = 5

let lanes: Programs | undefined
afterEach(() => lanes?.close())
async function begin(
  spins?: number,
): Promise<{ program: Program; send: (signal: number) => void }> {
  lanes = await openPrograms(spins)
  const { kernel } = lanes
  const program = await lanes.begin(0)
  expect(await program.call(SIGNAL, 0, 0)).toBe(Reply.Done)
  return { program, send: (signal) => void kernel.kill(program.pid, signal) }
}

function callsAtOnce(program: Program): void {
  for (let i = 0; i < IN_A_ROW; i++) {
    program.ask(SIGNAL, 0, 0)
    expect(program.replyAtOnce()).toBe(Reply.Done)
  }
}

test(
  "a stop holds a program at its next call, however soon that comes",
  async () => {
    const { program, send } = await begin(LONG_LOOK)
    const whileStopped: (Reply | undefined)[] = []
    for (let i = 0; i < ROUNDS; i++) {
      callsAtOnce(program)
      send(Signal.STOP)
      program.ask(GROUP, 0)
      whileStopped.push(await program.reply(HELD_MS))
      send(Signal.CONT)
      expect(await program.reply()).toBe(Reply.Done)
    }
    expect(whileStopped.filter((reply) => reply !== undefined)).toEqual([])
  },
  HANG_MS,
)
const LAST_CALL = {
  "has just made a call": { spins: LONG_LOOK, restMs: 0 },
  "has made no call for a while": { spins: undefined, restMs: REST_MS },
}
for (const [what, { spins, restMs }] of Object.entries(LAST_CALL))
  test(
    `a stopped program that ${what} and computes is asked for one, which holds it`,
    async () => {
      const { program, send } = await begin(spins)
      callsAtOnce(program)
      if (restMs > 0) await Bun.sleep(restMs)
      expect(program.isWanted).toBe(false)
      send(Signal.STOP)
      expect(await comes(() => program.isWanted)).toBe(true)
      program.ask(SIGNAL, 0, 0)
      expect(await program.reply(REST_MS)).toBeUndefined()
      send(Signal.CONT)
      expect(await program.reply()).toBe(Reply.Done)
      expect(program.isWanted).toBe(false)
    },
    HANG_MS,
  )
