/** Stops of `mapping_buffer`. */
import { strict as assert } from "node:assert"
import { MemoryObject, MemoryObjectKind, MemoryPart } from "../../../../kernel/tables/regions.ts"
import { BufferAction, PartState } from "../../../../kernel/shared-memory/calls.ts"
import { P } from "../../../../kernel/tables/layout.ts"
import { OTHER, WORKER } from "../../world.ts"
import { Between, type Check, eitherWay } from "./harness.ts"
import { ALREADY, Mapped } from "./scene.ts"

const knows = (m: Mapped, owner: number): boolean => (m.of(MemoryPart.Known) & (1 << owner)) !== 0
const wakes = (m: Mapped): readonly number[] =>
  m.everybody.map((slot) => m.h.world.kernel.proc(slot, P.Wake))

export const buffers: Readonly<Record<string, Check>> = {
  // A second try alone would say that the buffer was sent, and nobody has. So the page takes the mark back first.
  "note who gets the buffer": {
    prepare: (h) => new Mapped(h).full(),
    byPage: true,
    between: Between.NOTHING,
    call: (m, by) => {
      assert.equal(m.buffer(BufferAction.Share, OTHER, by), 1)
      assert.ok(knows(m, OTHER))
    },
    again: (m, by) => {
      assert.equal(m.buffer(BufferAction.Drop, OTHER, by), 0)
      assert.equal(m.buffer(BufferAction.Share, OTHER, by), 1)
      assert.ok(knows(m, OTHER) && knows(m, WORKER))
    },
  },
  "say that there is a buffer": {
    prepare: (h) => new Mapped(h).asked(),
    byPage: true,
    between: Between.NOTHING,
    call: (m, by) => assert.equal(m.buffer(BufferAction.Ready, 0, by), 0),
    again: (m, by) => {
      eitherWay(m.buffer(BufferAction.Ready, 0, by), ALREADY.GONE)
      assert.equal(m.of(MemoryPart.State), PartState.Ready)
    },
  },
  // The part says so to whoever looks. Only then the page wakes everybody, and that may be left out.
  "say that there is no buffer": {
    prepare: (h) => new Mapped(h).asked(false),
    byPage: true,
    between: Between.STEPS,
    states: (m) => [
      {
        name: "with the part refused",
        words: [
          [m.wordOfFile(MemoryObject.Parts), 0],
          [m.wordOf(MemoryPart.State), PartState.Refused],
        ],
        wakes: m.everybody,
      },
    ],
    call: (m, by) => {
      const before = wakes(m)
      assert.equal(m.buffer(BufferAction.Refuse, 0, by), 0)
      const isTold = wakes(m).every((wake, slot) => wake !== before[slot])
      assert.ok(isTold, "somebody was not woken")
    },
    again: (m, by) => {
      eitherWay(m.buffer(BufferAction.Refuse, 0, by), ALREADY.GONE)
      assert.equal(m.of(MemoryPart.State), PartState.Refused)
    },
  },
  "take a mark back after a failed send": {
    prepare: (h) => {
      const m = new Mapped(h).full()
      m.file.share(OTHER)
      return m
    },
    byPage: true,
    between: Between.NOTHING,
    call: (m, by) => assert.equal(m.buffer(BufferAction.Drop, OTHER, by), 0),
    again: (m, by) => {
      assert.equal(m.buffer(BufferAction.Drop, OTHER, by), 0)
      assert.ok(!knows(m, OTHER) && knows(m, WORKER))
    },
  },
  "forget the buffer of a part that leaves": {
    prepare: (h) => new Mapped(h).leaving(),
    between: Between.NOTHING,
    call: (m, by) => assert.equal(m.buffer(BufferAction.Drop, WORKER, by), 0),
    again: (m, by) => {
      assert.equal(m.buffer(BufferAction.Drop, WORKER, by), 0)
      assert.ok(!knows(m, WORKER))
    },
  },
  "free the row of a part": {
    prepare: (h) => {
      const m = new Mapped(h).leaving()
      assert.equal(m.buffer(BufferAction.Drop, WORKER), 0)
      return m
    },
    byPage: true,
    between: Between.NOTHING,
    call: (m, by) => assert.equal(m.buffer(BufferAction.Free, 0, by), 0),
    again: (m, by) => {
      eitherWay(m.buffer(BufferAction.Free, 0, by), ALREADY.GONE)
      assert.equal(m.of(MemoryPart.Kind), MemoryObjectKind.Free)
    },
  },
}
