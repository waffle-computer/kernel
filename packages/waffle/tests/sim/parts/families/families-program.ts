import { Undertaker } from "../../../../kernel/page/burial.ts"
import { P } from "../../../kernel/core.ts"
import { Seen } from "../../lock/watch.ts"
import { useRust, useRustInPage } from "../../rust/core.ts"
import type { Context, Subject } from "../../threads.ts"
import { Called, CallWatch } from "../calls.ts"
import { nameOf } from "../names.ts"
import { AT, rowOf, TABLES_BYTES, tablesFor, tablesForPage } from "../tables.ts"
import { CHILD, type Family, INIT, MOST, N, pageOf, PARENT, Saw } from "./plan.ts"
import { Program } from "./programs.ts"
import { check } from "./rules.ts"
import { furnish } from "./scene.ts"

/** The Worker can finish before the access at which it would have died. */
const LONG_MS = 1000
async function page({
  beMainThread,
  memories,
  gone,
  isGone,
  note,
  wasm,
}: Context<Family>): Promise<void> {
  beMainThread()
  const proof = gone(CHILD)
  await Promise.race([proof, new Promise((resolve) => void setTimeout(resolve, LONG_MS))])
  if (!isGone(CHILD)) return
  const { kernel, files } = tablesForPage(memories[0]!)
  if (wasm) useRustInPage(kernel, wasm)
  await new Undertaker(kernel, files).find({ number: CHILD, gone: proof })
  note(N.BURIED)
}

class FamilyWatch extends CallWatch {
  override wakes(address: number, actors: readonly number[]): void {
    super.wakes(address, actors)
    for (const actor of actors) this.watching.note(Saw.WOKE, actor)
  }
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    const word = address - rowOf(0)
    if (word < 0 || word >= AT.processes * P.WORDS) return
    const field: P = word % P.WORDS
    const actor = Math.floor(word / P.WORDS) - 1
    if (field === P.Blocked) this.watching.note(Saw.MASK, actor, now)
    if (field === P.Stopped) this.watching.note(Saw.STOPPED, actor, now)
    if (field === P.State && actor === CHILD) this.watching.note(Saw.STATE, now)
  }
}

export const subject: Subject<Family> = {
  // A program keeps the numbers it got at fork, including after a row is free.
  sizes: [TABLES_BYTES, (CHILD + MOST + 1) * Int32Array.BYTES_PER_ELEMENT],
  setUp: ([memory, pids], plan, alone) => furnish(memory!, new Int32Array(pids!), plan, alone),
  act(context) {
    const { me, plan, memories, wasm } = context
    if (me === pageOf(plan)) return page(context)
    const tables = tablesFor(memories[0]!, me)
    if (wasm) useRust(tables.kernel, wasm)
    const program = new Program(context, tables)
    if (me === INIT) return program.first()
    return me === PARENT ? program.parent() : program.child()
  },
  watch: (watching) => new FamilyWatch(watching),
  check: (rules, { notes, plan, memories }, alone) =>
    check(rules, notes, plan, memories[0]!, new Int32Array(memories[1]!), alone !== undefined),
  nameOf: (memory, address) => (memory === 0 ? nameOf(address) : `pid of actor ${address}`),
  noteOf: (kind) => N[kind] ?? Saw[kind] ?? Called[kind] ?? Seen[kind]!,
}
