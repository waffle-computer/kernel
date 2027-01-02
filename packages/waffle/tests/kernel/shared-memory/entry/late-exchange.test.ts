/** A thread that leaves while the exchange is still on its way. Its memory can belong to another program when that comes. */
import { afterAll, expect, test } from "bun:test"
import { EIO } from "../../../../core/control/errno.ts"
import { LEAVE } from "../../../../kernel/abi/trap.ts"
import { Signal } from "../../../../kernel/tables/layout.ts"
import { chooseForFile } from "../../scene.ts"
import { Rig } from "./fixture.ts"

await chooseForFile(afterAll)
/** What the next program has everywhere. In each word it leaves some bits free. */
const OTHERS = 0x11

/** Its first mapping is made, and nobody has the exchange yet. */
async function mapped(hasNotes: boolean) {
  const rig = await Rig.started({ isMapped: false, hasNotes })
  const { promise, resolve } = Promise.withResolvers<void>()
  rig.loading = promise
  rig.map()
  expect(rig.loads).toBe(0)
  return { rig, arrive: resolve }
}
/** The thread leaves as at the end of its program. Answers what has changed for the next one since then. */
async function leaves(rig: Rig) {
  await rig.thread!.before()
  rig.thread!.leave()
  const bytes = new Uint8Array(rig.memory.buffer).fill(OTHERS)
  const turn = rig.program.note_turn.value
  return () => ({
    bytes: bytes.findIndex((byte) => byte !== OTHERS),
    pages: rig.grown,
    hasTurn: rig.program.note_turn.value === turn,
  })
}
const UNCHANGED = { bytes: -1, pages: 0, hasTurn: true }

for (const hasNotes of [true, false]) {
  const which = hasNotes ? "a program with notes" : "a program without notes"

  test(`an exchange that comes after a thread has left in mmap changes nothing in the memory of ${which}`, async () => {
    const { rig, arrive } = await mapped(hasNotes)
    const steps = rig.place.entry!.working()
    const step = steps.next()
    if (step.done || !("settles" in step.value)) throw new Error("mmap waits for no exchange")
    const changed = await leaves(rig)
    arrive()
    await step.value.settles
    expect(rig.loads).toBe(1)
    expect(changed()).toEqual(UNCHANGED)
    // Whoever still waits for it hears that it won't come.
    expect(steps.next()).toEqual({ done: true, value: EIO })
  })

  test(`nor does one that a killed thread of ${which} has waited for with a buffer, and nobody asks for that buffer`, async () => {
    const { rig, arrive } = await mapped(hasNotes)
    rig.refusal = 0
    rig.hasBuffer = false
    rig.onSleep = () => rig.world.signals.kill(rig.task.pid, Signal.KILL)
    await expect(rig.call("sched_yield")).rejects.toBe(LEAVE)
    expect(rig.loads).toBe(1)
    rig.refusal = undefined
    const changed = await leaves(rig)
    arrive()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(changed()).toEqual(UNCHANGED)
    expect(rig.take()).not.toContain("request")
  })
}
