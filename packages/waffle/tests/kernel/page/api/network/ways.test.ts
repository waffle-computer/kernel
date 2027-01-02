/** `networkEgress`: a command reaches other computers in the way it was given, and no other command does. */
import { makeTask } from "../../../../../kernel/worker/task/task.ts"
import { countsOf } from "../../../audit/counts.ts"
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { DNS_PORT } from "../../../../../browser/net/net-constants.ts"
import {
  NetConnectError,
  type NetConnect,
  type NetworkEgress,
} from "../../../../../browser/net/outbound.ts"
import { listenersOf } from "../../../audit/sockets.ts"
import { PageProcess } from "../../../../../kernel/page/own/process.ts"
import type { CommandResult } from "../../../../../kernel/page/types/commands.ts"
import { Outside, SocketError } from "../../../../../kernel/sockets/outside.ts"
import { Domain, NetErrno } from "../../../../../kernel/tables/sockets.ts"
import { Errno, P } from "../../../../../kernel/tables/layout.ts"
import { inet } from "../../../core/socket-steps.ts"
import type { Beside } from "../../beside.ts"
import { Sockets } from "../../sockets.ts"
import { type Behaviour, type FakeProgram, type Made, makeRuntime } from "../fake-worker.ts"
import { endProcess } from "../../../processes.ts"
import { chooseForFile } from "../../../scene.ts"

await chooseForFile(afterAll)

const REACH = "/bin/reach"
const SLEEP = "/bin/sleep"
const PORT = 443
const MOST_BYTES = 100
const STARTED = { kind: "exited", code: 0, status: 0 }
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const isUnderWay: ReadonlySet<number> = new Set([-NetErrno.INPROGRESS, -NetErrno.ALREADY])

/** Another computer. It answers everything in capitals, with its own name in front. */
class Far {
  readonly asked: string[] = []
  signal: AbortSignal | undefined
  constructor(private readonly name: string) {}

  readonly connect: NetConnect = async ({ host, port }, signal) => {
    this.asked.push(`${host}:${port}`)
    this.signal = signal
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
      transform: (bytes, answer) =>
        answer.enqueue(encoder.encode(`${this.name} ${decoder.decode(bytes).toUpperCase()}`)),
    })
    return { readable, writable, remote: { address: host, family: "IPv4", port } }
  }
  readonly way: NetworkEgress = { connect: this.connect }
}

interface World extends Made {
  /** How many files are open, with those of the page. */
  open(): number
  /** Where somebody listens, with the page. */
  ports(): number[]
}
const made: Made[] = []
afterEach(async () => {
  for (const { runtime } of made.splice(0)) await runtime.dispose()
})
function world(): World {
  /** Sends its second argument to 203.0.113.N, and prints what comes back or the errno. */
  const reach: Behaviour = async (program) => {
    await program.write(1, await asked(all.beside, program))
    return 0
  }
  const programs = { [REACH]: reach, [SLEEP]: ({ sleep }: FakeProgram) => sleep() }
  const all = makeRuntime(programs)
  made.push(all)
  const { beside, worker } = all
  const open = (): number => countsOf(worker).files - beside.openFiles
  const ports = (): number[] => listenersOf(worker).map(({ port }) => port)
  return { ...all, open, ports }
}
async function asked(
  { world }: Beside,
  { slot, argv, calls }: Pick<FakeProgram, "slot" | "argv" | "calls">,
): Promise<string> {
  const sockets = new Sockets(world, makeTask(slot, world.kernel.proc(slot, P.Pid)))
  const to = inet(PORT, [203, 0, 113, Number(argv[1])])
  const fd = sockets.open(Domain.INET4)
  try {
    const errno = await later(isUnderWay, () => sockets.connect(fd, to))
    if (errno < 0) return `errno ${-errno}`
    const sent = sockets.send(fd, encoder.encode(argv[2]))
    if (sent < 0) return `errno ${-sent}`
    sockets.finish(fd)
    let got: Uint8Array | number = -Errno.AGAIN
    while (got === -Errno.AGAIN) {
      got = sockets.receive(fd, MOST_BYTES)
      await Bun.sleep(1)
    }
    return typeof got === "number" ? `errno ${-got}` : decoder.decode(got)
  } finally {
    calls.close(fd)
  }
}
/** The first answer that isn't one of `notYet`. */
async function later(notYet: ReadonlySet<number>, work: () => number): Promise<number> {
  for (;;) {
    const answer = work()
    if (!notYet.has(answer)) return answer
    await Bun.sleep(1)
  }
}
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(1)
}
const said = ({ exit, stdout }: CommandResult): unknown => [decoder.decode(stdout.bytes), exit]

test("each command has its own way, and one without it reaches nobody", async () => {
  const { runtime } = world()
  const [north, south] = [new Far("north"), new Far("south")]
  const results = await Promise.all([
    runtime.run(REACH, ["1", "hello"], { networkEgress: north.way }),
    runtime.run(REACH, ["2", "you"], { networkEgress: south.way }),
    runtime.run(REACH, ["3", "nobody"]),
    runtime.run(REACH, ["4", "nobody"], { networkEgress: {} }),
  ])
  const nobody = `errno ${NetErrno.NETUNREACH}`
  expect(results.map(said)).toEqual([
    ["north HELLO", STARTED],
    ["south YOU", STARTED],
    [nobody, STARTED],
    [nobody, STARTED],
  ])
  expect(north.asked).toEqual([`203.0.113.1:${PORT}`])
  expect(south.asked).toEqual([`203.0.113.2:${PORT}`])
})
test("a command without a way has none while another one with a way runs", async () => {
  const { runtime, started } = world()
  const far = new Far("far")
  const other = runtime.spawn(SLEEP, [], { networkEgress: far.way })
  await until(() => started.includes(SLEEP))
  expect(said(await runtime.run(REACH, ["1", "x"]))).toEqual([
    `errno ${NetErrno.NETUNREACH}`,
    STARTED,
  ])
  expect(far.asked).toEqual([])
  await other.kill()
})
test("the page's own name server isn't among the servers", async () => {
  const { runtime, ports } = world()
  const { connect } = new Far("far")
  const resolve: NetworkEgress["resolve"] = () => Promise.reject(new Error("no names"))
  await runtime.run(REACH, ["1", "x"], { networkEgress: { connect, resolve } })
  expect(ports()).toEqual([DNS_PORT])
  expect((await runtime.network()).getListenerSnapshot()).toEqual([])
})
test("a program hears why it can't be reached", async () => {
  const { runtime } = world()
  const connect: NetConnect = () => Promise.reject(new NetConnectError("ECONNREFUSED", "not here"))
  const result = await runtime.run(REACH, ["1", "x"], { networkEgress: { connect } })
  expect(said(result)).toEqual([`errno ${NetErrno.CONNREFUSED}`, STARTED])
})
test("an adopted daemon in its own session still uses the boot connector", async () => {
  const seen: unknown[] = []
  const init: Behaviour = async ({ calls, argv }) => {
    const { beside, worker } = all
    const parent = beside.fork(calls.task)
    const daemon = beside.fork(parent)
    beside.world.by.beginSession(daemon)
    endProcess(worker, parent.slot, 0)
    const { slot } = daemon
    seen.push(worker.proc(slot, P.Parent) === calls.task.slot)
    const child = beside.programIn(slot)
    for (const fd of [0, 1, 2]) child.close(fd)
    seen.push(await asked(beside, { slot, argv, calls: child }))
    endProcess(worker, slot, 0)
    return 0
  }
  const all = makeRuntime({ [REACH]: init })
  made.push(all)
  const system = await all.runtime.boot(REACH, {
    args: ["1", "hello"],
    networkEgress: new Far("boot").way,
  })
  await system.result
  expect(seen).toEqual([true, "boot HELLO"])
})
test("PID 1 gets the same refusal number as a command and returns the gateway", async () => {
  const { runtime, open } = world()
  await runtime.network()
  const before = open()
  const connect: NetConnect = async () => {
    throw new NetConnectError("ECONNREFUSED", "not here")
  }
  const system = await runtime.boot(REACH, { args: ["1", "x"], networkEgress: { connect } })
  expect(await new Response(system.console.output).text()).toBe(`errno ${NetErrno.CONNREFUSED}`)
  await system.result
  await until(() => open() === before)
})
test("a way that throws or answers something else is a reset for the program, and the next connection works", async () => {
  const { runtime } = world()
  const { connect } = new Far("far")
  const wrong: (() => unknown)[] = [
    () => {
      throw new Error("a fault in the page")
    },
    () => Promise.reject(new Error("another one")),
    () => undefined,
    () => ({}),
  ]
  for (const answer of wrong) {
    const networkEgress = { connect: answer as NetConnect }
    const result = await runtime.run(REACH, ["1", "x"], { networkEgress })
    expect(said(result)).toEqual([`errno ${NetErrno.CONNRESET}`, STARTED])
  }
  const result = await runtime.run(REACH, ["1", "x"], { networkEgress: { connect } })
  expect(said(result)).toEqual(["far X", STARTED])
})
test("the way is as it was when the command was made, and what isn't one is refused", async () => {
  const { runtime, started } = world()
  const [first, second] = [new Far("first"), new Far("second")]
  const networkEgress = { connect: first.connect }
  const command = runtime.spawn(REACH, ["1", "x"], { networkEgress })
  networkEgress.connect = second.connect
  expect(said(await command.result)).toEqual(["first X", STARTED])
  expect(second.asked).toEqual([])
  for (const wrong of [null, 5, { connect: "x" }, { resolve: {} }])
    expect(() => runtime.spawn(REACH, [], { networkEgress: wrong as never })).toThrow(TypeError)
  expect(started).toEqual([REACH])
})
test("a way is closed after its command, whether that ends by itself or is killed", async () => {
  const { runtime, started, open } = world()
  const { way } = new Far("far")
  await runtime.network()
  const before = open()
  await runtime.run(REACH, ["1", "x"], { networkEgress: way })
  await until(() => open() === before)
  const command = runtime.spawn(SLEEP, [], { networkEgress: way })
  await until(() => started.includes(SLEEP))
  expect(open()).toBeGreaterThan(before)
  await command.kill()
  await until(() => open() === before)
})
test("a kill while the way is being opened is answered at once, and the way is closed later", async () => {
  const { runtime, started, open } = world()
  await runtime.network()
  const before = open()
  const asked = Promise.withResolvers<void>()
  const go = Promise.withResolvers<void>()
  const { gateway } = Outside.prototype
  const spy = spyOn(Outside.prototype, "gateway").mockImplementation(async function (
    this: Outside,
    way,
  ) {
    asked.resolve()
    await go.promise
    return gateway.call(this, way)
  })
  const closed = spyOn(Outside.prototype, "closeGateway")
  const command = runtime.spawn(SLEEP, [], { networkEgress: new Far("far").way })
  await asked.promise
  expect(await command.kill()).toMatchObject({ exit: null, stopRequested: "kill" })
  go.resolve()
  await until(() => closed.mock.calls.length === 1)
  await closed.mock.results[0]!.value
  spy.mockRestore()
  closed.mockRestore()
  expect(open()).toBe(before)
  expect(started).toEqual([])
})
test("a command that finds no room for its way can't start, and the next one can", async () => {
  const { runtime } = world()
  const { way } = new Far("far")
  const full = spyOn(Outside.prototype, "gateway").mockRejectedValue(new SocketError(Errno.NFILE))
  const { exit } = await runtime.run(REACH, ["1", "x"], { networkEgress: way })
  full.mockRestore()
  expect(exit).toEqual({ kind: "start-failed", code: 11, error: "EAGAIN", status: null })
  expect(said(await runtime.run(REACH, ["1", "x"], { networkEgress: way }))).toEqual([
    "far X",
    STARTED,
  ])
})
test("a start that finds the name server's port taken says so", async () => {
  const { runtime } = world()
  const taken = new SocketError(NetErrno.ADDRINUSE)
  const spy = spyOn(Outside.prototype, "gateway").mockRejectedValue(taken)
  const { exit } = await runtime.run(REACH, ["1", "x"], { networkEgress: new Far("far").way })
  spy.mockRestore()
  expect(exit).toEqual({ kind: "start-failed", code: 98, error: "EADDRINUSE", status: null })
})
test("a command that gets so far only after the network has ended doesn't start it again", async () => {
  const start = spyOn(Outside, "start")
  const { pipes } = PageProcess.prototype
  const asked = Promise.withResolvers<void>()
  const go = Promise.withResolvers<void>()
  const late = spyOn(PageProcess.prototype, "pipes").mockImplementation(async function (
    this: PageProcess,
    count,
  ) {
    const all = await pipes.call(this, count)
    asked.resolve()
    await go.promise
    return all
  })
  const { runtime, started } = world()
  // Whatever closes with the runtime is closed before this.
  runtime.onDispose(async () => {
    go.resolve()
    await result
  })
  const command = runtime.spawn(SLEEP, [], { networkEgress: new Far("far").way })
  const result = command.result.catch(String)
  await asked.promise
  await runtime.dispose()
  expect(await result).toContain("disposed")
  expect([started, start.mock.calls]).toEqual([[], []])
  late.mockRestore()
  start.mockRestore()
})
test("the end of the runtime ends what a program still waits for", async () => {
  const { runtime } = world()
  let signal: AbortSignal | undefined
  const connect: NetConnect = (_, stop) => {
    signal = stop
    return new Promise(() => {})
  }
  const command = runtime.spawn(REACH, ["1", "x"], { networkEgress: { connect } })
  const result = command.result.catch(String)
  await until(() => signal !== undefined)
  expect(signal!.aborted).toBe(false)
  await runtime.dispose()
  expect(await result).toContain("disposed")
  await until(() => signal!.aborted)
})
