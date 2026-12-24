/** Which program has a port. */
import { afterEach, expect, test } from "bun:test"
import { addedTo } from "../../../kernel/core-install.ts"
import { ownersOf } from "../../../kernel/preview/owner.ts"
import { APP_BASE, App, Domain, newAddress, P, SocketType } from "../core.ts"
import { Place, type Process } from "./place.ts"

const PORT = 3000
const JOB = 77
const running: Place[] = []
afterEach(async () => {
  for (const { outside } of running.splice(0)) await outside.stop()
})
async function open(): Promise<Place> {
  const place = await Place.open()
  running.push(place)
  return place
}
const programs = (...all: readonly Process[]) =>
  all.map(({ pid }) => ({ kind: "process", pid, job: pid }) as const)

test("each listener belongs to the program that holds it", async () => {
  const place = await open()
  const [one, two] = [place.process(), place.process()]
  const [first, second, third] = [one.listen(PORT), two.listen(PORT + 1), one.listen(PORT + 2)]
  const owners = ownersOf(place.page)
  const found = [first, second, third].map(({ listener }) => owners.get(listener.number)!)
  expect(found).toEqual(programs(one, two, one))
  expect(owners.size).toBe(3)
})

test("a server that forks keeps its port, and a child has it once the server has ended", async () => {
  const place = await open()
  const shell = place.process()
  // The rows are not in the order of the family.
  const child = place.process()
  const parent = place.process(shell)
  const second = place.process(parent)
  place.worker.setProc(child.slot, P.Parent, parent.slot)
  const server = parent.listen(PORT)
  child.share(server)
  second.share(server)
  const owner = () => ownersOf(place.page).get(server.listener.number)!
  expect([owner()]).toEqual(programs(parent))
  parent.end()
  expect([owner()]).toEqual(programs(child))
  child.end()
  expect([owner()]).toEqual(programs(second))
  second.end()
  expect(owner()).toBeUndefined()
})

test("a program says which command it belongs to", async () => {
  const place = await open()
  const program = place.process()
  const { listener } = program.listen(PORT)
  const { worker } = place
  const app = 5
  worker.setProc(program.slot, P.App, app + 1)
  worker.update(() => worker.set(APP_BASE + app * App.WORDS + App.First, JOB))
  const owner = ownersOf(place.page).get(listener.number)
  expect(owner).toEqual({ kind: "process", pid: program.pid, job: JOB })
})

test("a socket with a name in a folder has no port, whatever the number of its file", async () => {
  const place = await open()
  const [other, program] = [place.process(), place.process()]
  const { listener } = program.listen(PORT)
  const { sockets } = addedTo(place.worker)
  const fd = sockets.open(other.slot, Domain.UNIX, SocketType.STREAM, true, true)
  const address = { ...newAddress(), domain: Domain.UNIX, inode: listener.number }
  expect(sockets.bind(place.worker.file(other.slot, fd), address)).toBe(0)
  expect(Array.from(ownersOf(place.page).values())).toEqual(programs(program))
})

test("a listener of the page itself belongs to no program", async () => {
  const place = await open()
  await place.outside.listen(PORT, 1)
  expect(Array.from(ownersOf(place.page).values())).toEqual([{ kind: "manual" }])
})

test("connections, datagrams, pipes and other files are nobody's port", async () => {
  const place = await open()
  const [server, client] = [place.process(), place.process()]
  const { listener } = server.listen(PORT)
  const connection = await place.outside.dial(server.listener)
  await place.outside.datagrams(PORT)
  // Their targets are small numbers, as those of the sockets are.
  for (let count = 0; count < 4; count++) client.kernel.pipe(client.slot, false)
  expect(Array.from(ownersOf(place.page))).toEqual([[listener.number, programs(server)[0]!]])
  await connection.close()
})
