/** A program behind a lane whose Worker the test plays: this thread makes its calls, and the real kernel answers them. */
import { expect } from "bun:test"
import { NO_STRINGS } from "../../../kernel/abi/exec-request.ts"
import { LEAVE } from "../../../kernel/abi/trap.ts"
import { wantedBy } from "../../../kernel/abi/wanted.ts"
import { Guest } from "../../../kernel/abi/wire.ts"
import { Caller } from "../../../kernel/lane/caller.ts"
import type { ToWaiting } from "../../../kernel/lane/lane-host.ts"
import { ALWAYS } from "../../../kernel/lane/shapes.ts"
import { exited } from "../../../kernel/tables/layout.ts"
import { auditKernel } from "../audit/kernel.ts"
import { type Lanes, openLanes } from "./lane-page.ts"

export const HANG_MS = 20_000
const LANE = "/usr/bin/lane"
/** How the program ends when nothing has ended it before. */
const SEVEN = 7

let lanes: Lanes | undefined
/** For after each test, because one that hangs never comes to its own end. */
export const closeLanes = (): void => lanes?.close()

export interface Played {
  /** It has one page of memory. */
  readonly guest: Guest
  readonly window: Uint8Array
  readonly call: (module: string, name: string, ...args: number[]) => number
}
function playedBy(caller: Caller, guest: Guest, module: WebAssembly.Module): Played {
  guest.bind(new WebAssembly.Memory({ initial: 1 }))
  const imports = caller.imports(wantedBy(module).concat(ALWAYS), NO_STRINGS, NO_STRINGS)
  const call: Played["call"] = (from, name, ...args) =>
    (imports[from]![name] as unknown as (...args: number[]) => number)(...args)
  return { guest, window: caller.window, call }
}
/** A page starts `program` behind a lane. It leads a session, and ends with `status`. */
export async function played(
  program: Uint8Array,
  run: (played: Played) => void,
  status = exited(SEVEN),
): Promise<void> {
  let wrong: unknown
  lanes = await openLanes({ lane: program }, ["lane"], {
    wanted: (_, _number, { lane, port }) => {
      port.onmessage = ({ data }: MessageEvent<ToWaiting>) => {
        if ("ahead" in data) return
        const guest = new Guest()
        const caller = new Caller(lane, guest)
        try {
          const own = playedBy(caller, guest, data.module)
          caller.begins()
          run(own)
          caller.end(0, SEVEN)
        } catch (error) {
          if (error === LEAVE) return
          wrong = error
          leave(caller)
        }
      }
    },
  })
  const pid = lanes.start(LANE)
  const ended = await lanes.ended()
  if (wrong) throw wrong
  expect(ended).toEqual([pid, status])
  expect(auditKernel(lanes.kernel)).toEqual([])
}
/** It has found something wrong, and its command still has to end. */
function leave(caller: Caller): void {
  try {
    caller.end(0, 0)
  } catch (error) {
    if (error !== LEAVE) throw error
  }
}
