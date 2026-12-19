import { afterEach, expect, test } from "bun:test"
import { ViewRegistry } from "../vfs/ownership/view-registry.js"
import { leaderTerminal, only, registryView, type Cleanup } from "./fixtures/mirror-views.js"
import { until } from "./fixtures/presence-pages.js"

const cleanup: Cleanup = []
const enc = new TextEncoder()

afterEach(async () => {
  for (const step of cleanup.splice(0).toReversed()) await step()
})

async function mirrored() {
  const { shared, terminal } = leaderTerminal(cleanup)
  const registry = new ViewRegistry()
  const grants = () => ({ terminals: [{ terminal: shared, writable: true }] })
  async function join(id: string) {
    const { client, view, traffic } = registryView(cleanup, registry, grants, id)
    await client.init
    return { remote: only(view), view, traffic }
  }
  const first = await join("first")
  return { ...first, shared, terminal, registry, join, grants }
}

test("only accepted typing takes size control, including after a partial local reply", async () => {
  const { shared, terminal, remote, traffic } = await mirrored()
  const { local } = shared
  local.resize(100, 36)
  terminal.open(0)
  remote.resize(78, 25)
  remote.write(enc.encode("a"))
  await until(() => terminal.waitingWriters === 1, "the follower waits for room")
  expect(terminal.resizes).toEqual([[100, 36]])
  terminal.open(1)
  await until(() => traffic.acknowledgements.length === 1, "the follower types")
  expect(terminal.resizes.at(-1)).toEqual([78, 25])
  expect(local.write(enc.encode("b"))).toBe(0)
  expect(terminal.resizes.at(-1)).toEqual([78, 25])
  const report = enc.encode("\x1b[3;7R")
  expect(local.reply(report)).toBe(0)
  const room = local.writable()
  terminal.open(2)
  await room
  expect(local.reply(report)).toBe(2)
  expect(local.reply(report.subarray(2))).toBe(0)
  terminal.open()
  expect(local.reply(report.subarray(2))).toBe(report.length - 2)
  expect(local.reply(enc.encode("\x1b[I"))).toBe(3)
  local.resize(101, 37)
  expect(terminal.resizes).toEqual([
    [100, 36],
    [78, 25],
  ])
  expect(local.write(enc.encode("b"))).toBe(1)
  expect(terminal.resizes.at(-1)).toEqual([101, 37])
  expect(terminal.typed).toBe("a\x1b[3;7R\x1b[Ib")
})

test("a downgrade drops the blocked suffix and later chunks before a same-id regrant", async () => {
  const { shared, terminal, registry, remote, view, traffic, grants } = await mirrored()
  terminal.open(1)
  remote.write(enc.encode("AB"))
  remote.write(enc.encode("CD"))
  await until(() => traffic.inputs === 2 && terminal.waitingWriters === 1, "both chunks arrive")
  expect(terminal.typed).toBe("A")
  registry.update(() => ({ terminals: [{ terminal: shared, writable: false }] }))
  await until(() => view.terminals[0]?.readOnly === true, "the grant becomes read-only")
  registry.update(grants)
  await until(() => view.terminals[0]?.readOnly === false, "the grant becomes writable again")
  only(view).write(enc.encode("E"))
  terminal.open()
  await until(() => terminal.typed.endsWith("E"), "the new grant types")
  expect(terminal.typed).toBe("AE")
  expect(traffic.acknowledgements).toEqual([1])
})

test("detaching during the second wait lets another writer continue", async () => {
  const { terminal, remote, traffic, join } = await mirrored()
  const next = await join("next")
  terminal.open(1)
  remote.write(enc.encode("ABC"))
  await until(() => terminal.waitingWriters === 1, "the first write blocks")
  terminal.open(1)
  await until(() => terminal.waitingWriters === 1, "the tail blocks again")
  next.remote.write(enc.encode("D"))
  await until(() => next.traffic.inputs === 1, "the other writer queues")
  remote.close()
  await until(() => traffic.detached, "the first mirror detaches")
  terminal.open()
  await until(() => terminal.typed.endsWith("D"), "the other writer continues")
  expect(terminal.typed).toBe("ABD")
  expect(traffic.acknowledgements).toEqual([])
})

test("replacing the same viewer while blocked leaves only one PTY waiter", async () => {
  const { terminal, remote, join } = await mirrored()
  terminal.open(0)
  remote.write(enc.encode("old"))
  await until(() => terminal.waitingWriters === 1, "the first writer blocks")
  for (let index = 0; index < 8; index++) {
    const next = await join("first")
    next.remote.write(enc.encode(String(index)))
    await until(() => next.traffic.inputs === 1, "the replacement types")
    expect(terminal.waitingWriters).toBe(1)
  }
  terminal.open()
  await until(() => terminal.typed.endsWith("7"), "the last writer continues")
  expect(terminal.typed).toBe("7")
})
