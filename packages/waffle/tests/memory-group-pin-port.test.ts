import { expect, test } from "bun:test"
import { GroupOp, PAGE_BYTES } from "../group/protocol.js"
import { MemoryGroups } from "../group/state.js"

test("handover commits before its reply, so creator stop in that window leaves a group pin", async () => {
  let observe = (_op: number): void => {}
  const groups = new MemoryGroups(undefined, undefined, undefined, {
    dispatched: (op) => observe(op),
  })
  const a = groups.admit(1, "d", "new")
  const b = groups.admit(2, "d", a.group)
  b.launch().request.port.close()
  const owner = groups.owner(a.group)!
  let committedBeforeReply = false
  const launched = a.launch()
  // This raw-port model has no running Worker. It can release the creator synchronously
  // at the commit boundary without claiming that a live guest physically stopped.
  const [, handle, addr] = owner.request(a, GroupOp.CREATE, PAGE_BYTES, PAGE_BYTES)
  const [, pin] = owner.request(a, GroupOp.PIN, handle!)
  new DataView(a.group.buffer()).setUint32(addr!, pin!, true)
  expect(owner.request(a, GroupOp.DETACH, handle!)).toEqual([0])
  observe = (op) => {
    if (op !== GroupOp.ROUTE_GROUP) return
    // answer() has not published this request's reply yet.
    expect(Atomics.load(new Int32Array(launched.request.reply), 0)).toBe(0)
    expect(owner.snapshot()).toMatchObject({ regions: 1, holds: 0, pins: 1 })
    a.stopped()
    committedBeforeReply = true
  }
  try {
    launched.request.port.postMessage({ seq: 1, op: GroupOp.ROUTE_GROUP, args: [pin!, 0, 0, 0] })
    // Wait for the owner commit, not an acknowledgment-dependent guest action.
    for (let attempt = 0; !committedBeforeReply && attempt < 100; attempt++) await Bun.sleep(5)
    expect(committedBeforeReply).toBe(true)
    const [, attached] = owner.request(b, GroupOp.ATTACH, handle!)
    expect(attached).toBe(addr)
    const id = new DataView(b.group.buffer()).getUint32(addr!, true)
    expect(owner.request(b, GroupOp.UNPIN, id)).toEqual([0])
    expect(owner.request(b, GroupOp.DETACH, handle!)).toEqual([0])
    expect(owner.snapshot()).toMatchObject({ regions: 0, pins: 0, holds: 0 })
  } finally {
    observe = () => {}
    launched.request.port.close()
    a.stopped()
    b.stopped()
  }
})

test("a retained or replaced incarnation's captured port cannot mutate its surviving group", async () => {
  const groups = new MemoryGroups()
  const a = groups.admit(1, "d", "new")
  const b = groups.admit(2, "d", a.group)
  b.launch().request.port.close()
  const launched = a.launch()
  const reply = new Int32Array(launched.request.reply)
  const owner = groups.owner(a.group)!
  const [, handle] = owner.request(a, GroupOp.CREATE, 32, 16)
  const [, staged] = owner.request(a, GroupOp.PIN, handle!)
  const [, pin] = owner.request(a, GroupOp.PIN, handle!)
  expect(owner.request(a, GroupOp.ROUTE_GROUP, pin!)).toEqual([0])
  try {
    a.failed()
    const before = owner.snapshot()
    launched.request.port.postMessage({
      seq: 50,
      op: GroupOp.ROUTE_GROUP,
      args: [staged, 0, 0, 0],
    })
    launched.request.port.postMessage({ seq: 51, op: GroupOp.UNPIN, args: [pin, 0, 0, 0] })
    await Bun.sleep(20)
    expect(Atomics.load(reply, 0)).toBe(0)
    expect(owner.snapshot()).toEqual(before)
    a.stopped()
    const replacement = groups.admit(1, "d", b.group)
    replacement.launch().request.port.close()
    try {
      expect(replacement.index).toBe(a.index)
      const replaced = owner.snapshot()
      launched.request.port.postMessage({ seq: 52, op: GroupOp.UNPIN, args: [pin, 0, 0, 0] })
      await Bun.sleep(20)
      expect(Atomics.load(reply, 0)).toBe(0)
      expect(owner.snapshot()).toEqual(replaced)
      expect(owner.request(replacement, GroupOp.UNPIN, pin!)).toEqual([0])
    } finally {
      replacement.stopped()
    }
  } finally {
    launched.request.port.close()
    a.stopped()
    b.stopped()
  }
})
