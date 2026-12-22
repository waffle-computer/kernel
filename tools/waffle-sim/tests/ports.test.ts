import { expect, test } from "bun:test"
import type { Actor } from "../actor.ts"
import { SeededDecisions } from "../decisions.ts"
import type { SimMessagePort } from "../ports.ts"
import { Verdict } from "../trace.ts"
import type { World } from "../world.ts"
import { simulate, testProgram } from "./simulate.ts"
import type * as portsProgram from "./programs/ports.ts"

type PortsProgram = typeof portsProgram
const program = await testProgram<PortsProgram>("ports")
const DELAYS = [0, 30, 400]

/** Two actors joined by a channel, with the second one listening. */
async function connect(world: World) {
  const sender = world.spawn("sender", program)
  const receiver = world.spawn("receiver", program)
  const [near, far] = world.channels.connect(sender, receiver)
  await world.call(receiver, "listen", (exports) => exports.listen(asPort(far)))
  return { sender, receiver, port: asPort(near) }
}

/** Programs hold simulated ports under the browser's type. */
function asPort(port: SimMessagePort): MessagePort {
  return port as unknown as MessagePort
}

function settle(world: World, actor: Actor<PortsProgram>): Promise<readonly unknown[]> {
  return new Promise((resolve) => {
    world.schedule("settle", 10_000, () => resolve(actor.program.messages()))
  })
}

test("a port delivers in order whatever the delays", async () => {
  for (const seed of [1n, 2n, 3n]) {
    let messages: readonly unknown[] = []
    const { verdict } = await simulate(
      async (world) => {
        const { sender, receiver, port } = await connect(world)
        await world.call(sender, "post", (exports) => exports.postNumbers(port, 20))
        messages = await settle(world, receiver)
      },
      { seed, delays: DELAYS },
    )
    expect(verdict).toBe(Verdict.PASSED)
    expect(messages).toEqual(Array.from({ length: 20 }, (_, index) => index))
  }
})

test("two ports move in one message, and each keeps its own messages in order", async () => {
  for (const seed of [1n, 2n, 3n, 4n]) {
    let messages: readonly unknown[] = []
    await simulate(
      async (world) => {
        const { sender, receiver, port } = await connect(world)
        await world.call(sender, "send", (exports) => exports.sendTwoPorts(port))
        messages = await settle(world, receiver)
      },
      { seed, delays: DELAYS },
    )
    const [carrier, ...moved] = messages as readonly [object, ...[string, number, string][]]
    expect(Object.keys(carrier)).toEqual(["first", "second"])
    const from = (index: number) =>
      moved.filter(([, port]) => port === index).map(([, , data]) => data)
    expect(from(0)).toEqual(["first, before the move", "first, after the move"])
    expect(from(1)).toEqual(["second, before the move", "second, after the move"])
  }
})

test("a send that fails moves nothing", async () => {
  for (const kind of ["function", "duplicate", "unlisted", "memory"] as const) {
    let failed: unknown
    let messages: readonly unknown[] = []
    let own: readonly unknown[] = []
    await simulate(async (world) => {
      const { sender, receiver, port } = await connect(world)
      failed = await world.call(sender, "send", (exports) => exports.failSend(port, kind))
      messages = await settle(world, receiver)
      own = sender.program.messages()
    })
    expect(failed).toEqual({ error: "DataCloneError", bytesLeft: 3 })
    expect(messages).toEqual([])
    expect(own).toEqual([`still connected after ${kind}`])
  }
})

test("a port moves once, and a moved buffer leaves its sender", async () => {
  await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    const twice = await world.call(sender, "twice", (exports) => exports.sendMovedTwice(port))
    expect(twice).toBe("DataCloneError")
    expect(await world.call(sender, "buffer", (exports) => exports.sendBuffer(port))).toBe(0)
    const messages = await settle(world, receiver)
    expect(messages[1]).toEqual(new Uint8Array([8, 7]))
  })
})

test("a message carries a copy, with shared structure and cycles", async () => {
  const shared = { list: [1n, new Date(5), new Map([["key", new Set([undefined, "x"])]])] }
  const message = { a: shared, b: shared, self: undefined as unknown }
  message.self = message
  await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    await world.call(sender, "post", (exports) => exports.post(port, message))
    const [received] = (await settle(world, receiver)) as [typeof message]
    expect(received).toEqual(message)
    expect(received).not.toBe(message)
    expect(received.a).toBe(received.b)
    expect(received.self).toBe(received)
    expect(received.a).not.toBe(shared)
  })
})

test("messages already sent outlive their sender, and a dead receiver hears nothing", async () => {
  await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    await world.call(sender, "post", (exports) => exports.post(port, "last words"))
    world.kill(sender)
    expect(await settle(world, receiver)).toEqual(["last words"])
  })
  const { verdict } = await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    world.kill(receiver)
    await world.call(sender, "post", (exports) => exports.post(port, "unheard"))
  })
  expect(verdict).toBe(Verdict.PASSED)
})

test("a post after the actor was cut off reaches nobody, and does not throw", async () => {
  let wentOn = false
  const { verdict } = await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    const posting = world.call(sender, "post", (exports) => {
      world.cut(sender)
      exports.post(port, "unheard")
      wentOn = true
    })
    await posting.catch(() => undefined)
    expect(await settle(world, receiver)).toEqual([])
  })
  expect(verdict).toBe(Verdict.PASSED)
  expect(wentOn).toBe(true)
})

test("seeds reach different interleavings of two senders", async () => {
  const orders = new Set<string>()
  for (let seed = 0n; seed < 20n; seed += 1n) {
    await simulate(
      async (world) => {
        const { sender, receiver, port } = await connect(world)
        const other = world.spawn("other", program)
        const [near, far] = world.channels.connect(other, receiver)
        await world.call(receiver, "listen", (exports) => exports.listen(asPort(far)))
        await Promise.all([
          world.call(sender, "post", (exports) => exports.post(port, "a")),
          world.call(other, "post", (exports) => exports.post(asPort(near), "b")),
        ])
        orders.add((await settle(world, receiver)).join())
      },
      { decisions: new SeededDecisions(seed), delays: DELAYS },
    )
  }
  expect(Array.from(orders).toSorted()).toEqual(["a,b", "b,a"])
})

test("a port counts for its holder until either side closes or dies", async () => {
  const counts: number[][] = []
  await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    const count = () => counts.push([sender, receiver].map((each) => world.resources(each).ports))
    count()
    await world.call(sender, "send", (exports) => exports.sendTwoPorts(port))
    await settle(world, receiver)
    count()
    await world.call(sender, "close", () => port.close())
    count()
    await new Promise<void>((resolve) => {
      world.schedule("kill", 0, () => {
        world.kill(receiver)
        resolve()
      })
    })
    count()
  })
  // The two channels made for the message stay connected, one end on each side.
  expect(counts).toEqual([
    [1, 1],
    [3, 3],
    [2, 2],
    [0, 0],
  ])
})

test("an error in the handler of a port that moved is its receiver's", async () => {
  const { violation } = await simulate(async (world) => {
    const { sender, receiver, port } = await connect(world)
    const channel = await world.call(sender, "send", (exports) => exports.sendPort(port))
    await settle(world, receiver)
    await world.call(receiver, "break", (exports) => exports.breakMoved())
    await world.call(sender, "post", (exports) => exports.post(channel, "hello"))
    await settle(world, receiver)
  })
  expect(violation?.cause).toBe("receiver: Error: the handler broke")
})
