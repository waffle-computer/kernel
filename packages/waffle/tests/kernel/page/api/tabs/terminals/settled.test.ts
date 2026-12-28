import { afterEach, expect, test } from "bun:test"
import {
  shareTerminal,
  sharedBehind,
} from "../../../../../../kernel/page/api/tabs/terminals/shared.ts"
import {
  LeaderSays,
  ViewerSays,
} from "../../../../../../kernel/page/api/tabs/terminals/messages.ts"
import { Errno } from "../../../../../../vfs/errno.ts"
import { PlayedSite, until } from "../played-site.ts"
import { bytesOf, follower, grant, has, only, PlayedTerminal } from "./played-terminal.ts"

class Clock {
  readonly delays: number[] = []
  expire: (() => void) | undefined
  readonly schedule = (expire: () => void, ms: number) => {
    this.delays.push(ms)
    this.expire = expire
    return () => {
      this.expire = undefined
    }
  }
}

let site: PlayedSite
afterEach(async () => site.end())

function start() {
  site = new PlayedSite()
  const clock = new Clock()
  const terminal = new PlayedTerminal()
  const shared = shareTerminal(terminal, {}, { schedule: clock.schedule })
  let done = false
  void shared.settled.then(() => {
    done = true
  })
  const settled = () => done
  return { clock, terminal, shared, settled }
}

async function line() {
  const setup = start()
  const { shared, terminal } = setup
  const a = site.open("a")
  await a.leads()
  grant(a, true, shared)
  const b = await follower(site, "b", a)
  await has(b, 1)
  terminal.print("last")
  const local = shared.local.output.getReader()
  await local.read()
  expect(setup.clock.delays).toEqual([])
  return { ...setup, a, b }
}

test("without views the share settles at EOF and schedules nothing", async () => {
  const { clock, terminal, shared, settled } = start()
  terminal.close()
  expect((await shared.local.output.getReader().read()).done).toBe(true)
  expect(settled()).toBe(true)
  expect(clock.delays).toEqual([])
})

test("one slow view keeps the last answer until both views take it", async () => {
  const { a, b, clock, shared, settled } = await line()
  const c = await follower(site, "c", a)
  await has(c, 1)
  const quick = only(b).output.getReader()
  const slow = only(c).output.getReader()
  site.channels.hold(c)
  shared.local.close()
  await has(b, 0)
  expect(clock.delays).toEqual([10000])
  expect(settled()).toBe(false)
  grant(a, true, shared)
  site.channels.release(c)
  await shared.settled
  grant(a, true)
  for (const reader of [quick, slow]) {
    expect((await reader.read()).value?.bytes).toEqual(bytesOf("last"))
    expect((await reader.read()).done).toBe(true)
  }
  expect(clock.expire).toBeUndefined()
  expect(sharedBehind(shared)!.kept.first).toBe(sharedBehind(shared)!.kept.end)
})

test.each(["close", "revoke", "gone", "dispose"] as const)(
  "a pending drain settles when its view ends by %s",
  async (action) => {
    const { a, b, shared, clock } = await line()
    site.channels.hold(b)
    shared.local.close()
    if (action === "close") only(b).close()
    if (action === "revoke") grant(a, false)
    if (action === "gone") b.close()
    if (action === "dispose") await a.presence.leave()
    await shared.settled
    expect(clock.expire).toBeUndefined()
    site.channels.release(b)
  },
)

test("a silent view without a final answer loses its grant at the deadline", async () => {
  const { a, b, shared, clock, settled } = await line()
  const remote = only(b)
  site.channels.hold(b)
  shared.local.close()
  const reader = remote.output.getReader()
  expect(clock.delays).toEqual([10000])
  clock.expire!()
  await until(settled, "the silent view no longer holds the share")
  expect(clock.expire).toBeUndefined()
  site.channels.release(b)
  await has(b, 0)
  await expect(reader.read()).rejects.toMatchObject({ errno: Errno.EACCES })
  await expect(remote.writable()).rejects.toMatchObject({ errno: Errno.EPIPE })
  const next = shareTerminal(new PlayedTerminal())
  grant(a, true, shared, next)
  await has(b, 1)
  expect(only(b).id).toBe(next.id)
  next.local.close()
  await next.settled
})

test("a disconnected hidden view misses EOF even when the grant stays", async () => {
  const { b, shared } = await line()
  const reader = only(b).output.getReader()
  b.hide()
  shared.local.close()
  await shared.settled
  b.show()
  await has(b, 0)
  await expect(reader.read()).rejects.toMatchObject({ errno: Errno.EACCES })
})

/** Let the view request a final answer but hold it in the channel. */
async function heldAnswer() {
  const bench = await line()
  const { a, b, shared } = bench
  const remote = only(b)
  const reader = remote.output.getReader()
  const posted = (kind: string) =>
    site.channels.traffic.some(({ message }) => (message as { kind: string }).kind === kind)
  site.channels.hold(a)
  shared.local.close()
  await until(() => posted(ViewerSays.Want), "the view asks for final output")
  site.channels.hold(b)
  site.channels.release(a)
  await until(() => posted(LeaderSays.Frames), "the leader sends the final answer")
  return { ...bench, remote, reader }
}

test("the share waits for delivery of the final answer", async () => {
  const { b, shared, reader, settled } = await heldAnswer()
  const read = reader.read()
  expect(settled()).toBe(false)
  site.channels.release(b)
  await shared.settled
  expect(b.heard).toContain(LeaderSays.Frames)
  expect((await read).value?.bytes).toEqual(bytesOf("last"))
  expect((await reader.read()).done).toBe(true)
})

test.each(["close", "leave", "hide"] as const)(
  "unread output survives %s immediately after settlement",
  async (action) => {
    const { a, b, shared, remote, reader } = await heldAnswer()
    site.channels.release(b)
    await shared.settled
    if (action === "close") remote.close()
    if (action === "leave") await a.presence.leave()
    if (action === "hide") {
      b.hide()
      b.show()
    }
    expect((await reader.read()).value?.bytes).toEqual(bytesOf("last"))
    expect((await reader.read()).done).toBe(true)
  },
)

test.each(["expiry", "withdrawal"] as const)(
  "a final answer already in flight survives %s",
  async (action) => {
    const { a, b, shared, reader, clock } = await heldAnswer()
    if (action === "expiry") clock.expire!()
    else grant(a, false)
    await shared.settled
    site.channels.release(b)
    await has(b, 0)
    expect((await reader.read()).value?.bytes).toEqual(bytesOf("last"))
    expect((await reader.read()).done).toBe(true)
    await until(() => a.heard.includes(ViewerSays.Leave), "late Leave")
  },
)
