/** What a service of the page hears of a program that connects, through the runtime's own calls: may it use the graphics card. */
import { afterAll, afterEach, expect, test } from "bun:test"
import { P } from "../../../../../kernel/tables/layout.ts"
import { Domain } from "../../../../../kernel/tables/sockets.ts"
import {
  LocalOp,
  type LocalSocketEvent,
  type RuntimeLocalListener,
} from "../../../../../kernel/page/types/network.ts"
import { mockDomEnvironment } from "../../../../fixtures/display/mock-display.ts"
import { makeTask } from "../../../../../kernel/worker/task/task.ts"
import { ProgramStarts } from "../../../program-start.ts"
import { unix } from "../../../core/socket-steps.ts"
import { chooseForFile } from "../../../scene.ts"
import { type Behaviour, type Made, makeRuntime } from "../fake-worker.ts"
import { Sockets } from "../../sockets.ts"

await chooseForFile(afterAll)

type Accepted = Extract<LocalSocketEvent, { readonly op: typeof LocalOp.Accepted }>
const CONNECT = "/bin/connect"
const DOOR = "/tmp/door"
const FOR_ALL = 0o666
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

/** It connects, goes on with another program when it is told so, and stays until somebody kills it. */
function world(): Made {
  const connect: Behaviour = async ({ slot, argv, sleep }) => {
    const { world } = made.beside
    const task = makeTask(slot, world.kernel.proc(slot, P.Pid))
    const sockets = new Sockets(world, task)
    const programs = new ProgramStarts(made.worker)
    // As a real Worker does when it begins the first program.
    programs.prepareExec(slot)
    expect(sockets.connect(sockets.open(Domain.UNIX), unix(DOOR))).toBe(0)
    if (argv.includes("exec")) programs.prepareExec(slot)
    return sleep()
  }
  const made = makeRuntime({ [CONNECT]: connect })
  cleanups.push(() => made.runtime.dispose())
  return made
}
async function listening({ runtime, beside }: Made) {
  const network = await runtime.network()
  const { handle: directory, release } = await runtime.filesystem.directoryHandle("/tmp")
  const credentials = { pid: 0, uid: 0, gid: 0 }
  const listener: RuntimeLocalListener = await network.listenLocal({
    directory,
    name: "door",
    credentials,
  })
  release()
  expect(beside.root.chmod(DOOR, FOR_ALL)).toBe(0)
  cleanups.push(() => listener.port.close())
  const heard: ((event: Accepted) => void)[] = []
  listener.port.onmessage = ({ data }: MessageEvent<LocalSocketEvent>) => {
    if (data.op === LocalOp.Accepted) heard.shift()?.(data)
  }
  return (): Promise<Accepted> => new Promise((resolve) => heard.push(resolve))
}

test("a service hears which programs may use the card, and only of a live session", async () => {
  mockDomEnvironment(cleanups)
  const made = world()
  const { runtime } = made
  const next = await listening(made)
  const session = (await runtime.display()).createGraphicsSession(() => {})
  const eligible = async (args: string[], graphics?: typeof session): Promise<unknown> => {
    const accepted = next()
    const program = runtime.spawn(CONNECT, args, graphics ? { graphics } : {})
    const { generation, graphicsEligible } = await accepted
    await program.kill()
    return [generation, graphicsEligible]
  }
  expect(await eligible([], session)).toEqual([1, true])
  expect(await eligible([])).toEqual([1, false])
  expect(await eligible(["exec"], session)).toEqual([1, false])
  // One that connects once its session has ended.
  const accepted = next()
  const program = runtime.spawn(CONNECT, [], { graphics: session })
  session.revoke()
  expect((await accepted).graphicsEligible).toBe(false)
  await program.kill()
})

test("a page without a display starts the network and offers nobody the card", async () => {
  const made = world()
  const next = await listening(made)
  const accepted = next()
  const program = made.runtime.spawn(CONNECT)
  expect(await accepted).toMatchObject({ generation: 1, graphicsEligible: false })
  await program.kill()
})
