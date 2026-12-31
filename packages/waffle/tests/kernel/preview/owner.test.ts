/** Which program has a port. */
import { setProcessWord } from "../processes.ts"
import { afterAll, afterEach, expect, test } from "bun:test"
import { ownersOf } from "../../../kernel/preview/owner.ts"
import { APP_BASE, App, Socket } from "../../../kernel/tables/rows.ts"
import { Domain } from "../../../kernel/tables/sockets.ts"
import { F, FileKind, P, ProcState } from "../../../kernel/tables/layout.ts"
import { SOCKET_BASE } from "../core.ts"
import { unix } from "../core/socket-steps.ts"
import { Place, type Process } from "./place.ts"
import { chooseForFile } from "../scene.ts"

await chooseForFile(afterAll)

const PORT = 3000
const JOB = 77
/** The number of a process is read once more behind all that its row says. */
const LAST_LOOK = 2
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
  const [shell, gone] = [place.process(), place.process()]
  const parent = place.process(shell)
  const server = parent.listen(PORT)
  // The rows are not in the order of the family.
  gone.end()
  const [child, second] = [parent.fork(), parent.fork()]
  expect(child.slot).toBeLessThan(parent.slot)
  const owner = () => ownersOf(place.page).get(server.listener.number)!
  expect([owner()]).toEqual(programs(parent))
  parent.end()
  expect([owner()]).toEqual(programs(child))
  child.end()
  expect([owner()]).toEqual(programs(second))
  second.end()
  expect(owner()).toBeUndefined()
})

test("a server that forks twice for each connection stays the owner", async () => {
  const place = await open()
  const { page, worker } = place
  const gone = place.process()
  const server = place.process()
  const { listener, fd } = server.listen(PORT)
  gone.end()
  const child = server.fork()
  const between = child.fork()
  child.end()
  expect(worker.proc(child.slot, P.State)).toBe(ProcState.Zombie)
  expect(server.collect(child)).toBe(0)
  expect(worker.proc(child.slot, P.State)).toBe(ProcState.Free)
  // It gets the row that the first child had, before that of the server. Its parent has ended.
  const grandchild = between.fork()
  between.end()
  expect(grandchild.slot).toBe(child.slot)
  expect(grandchild.slot).toBeLessThan(server.slot)
  expect(new Set([server, child, between, grandchild].map(({ pid }) => pid)).size).toBe(4)
  // Both have the listener, so the look has to choose between them.
  expect(worker.file(grandchild.slot, fd)).toBe(worker.file(server.slot, fd))
  expect([ownersOf(page).get(listener.number)!]).toEqual(programs(server))
})

/** Whom a look names when the row of the server gets another process, right before the look at it ends or right after. */
async function ownerOfReplaced(isSeen: boolean) {
  const place = await open()
  const { page, worker } = place
  const old = place.process()
  const { listener } = old.listen(PORT)
  const [before] = programs(old)
  const look = page.proc.bind(page)
  let looks = 0
  page.proc = (slot, word) => {
    const value = look(slot, word)
    if (slot !== old.slot || word !== P.Pid || ++looks !== LAST_LOOK) return value
    old.end()
    expect(place.process().slot).toBe(slot)
    setProcessWord(worker, slot, P.App, 1)
    worker.words[APP_BASE + App.First] = JOB
    return isSeen ? look(slot, word) : value
  }
  const owner = ownersOf(page).get(listener.number)
  expect(looks).toBe(LAST_LOOK)
  return { owner, before }
}
test("a row that gets another process during the look never mixes the two", async () => {
  const { owner, before } = await ownerOfReplaced(false)
  expect(owner).toEqual(before)
})
test("a process that has lost its row before the look at it ends is not named", async () => {
  const { owner } = await ownerOfReplaced(true)
  expect(owner).toBeUndefined()
})

test("a program says which command it belongs to", async () => {
  const place = await open()
  const program = place.process()
  const { listener } = program.listen(PORT)
  const { worker } = place
  const app = 5
  setProcessWord(worker, program.slot, P.App, app + 1)
  worker.words[APP_BASE + app * App.WORDS + App.First] = JOB
  const owner = ownersOf(place.page).get(listener.number)
  expect(owner).toEqual({ kind: "process", pid: program.pid, job: JOB })
})

test("a socket with a name in a folder has no port, whatever the number of its file", async () => {
  const place = await open()
  const [other, program] = [place.process(), place.process()]
  const { listener } = program.listen(PORT)
  const { sockets } = other
  const fd = sockets.open(Domain.UNIX)
  expect(sockets.bind(fd, unix("/socket"))).toBe(0)
  const { worker } = place
  const file = worker.fileWord(worker.file(other.slot, fd), F.Target)
  worker.words[SOCKET_BASE + file * Socket.WORDS + Socket.Inode] = listener.number
  expect(Array.from(ownersOf(place.page).values())).toEqual(programs(program))
})

test("a listener of the page itself belongs to no program", async () => {
  const place = await open()
  await place.outside.listen(PORT, 1)
  expect(Array.from(ownersOf(place.page).values())).toEqual([{ kind: "manual" }])
})

test("connections, datagrams, pipes and other files are nobody's port", async () => {
  const place = await open()
  // The older program would be the owner if one of its files counted as the listener.
  const [client, server] = [place.process(), place.process()]
  // They wait for nobody, and have the first numbers. So the listener gets one that a pipe has too.
  for (let count = 0; count < 4; count++)
    expect(client.sockets.open(Domain.INET4)).toBeGreaterThanOrEqual(0)
  const { listener, fd } = server.listen(PORT)
  const { worker } = place
  const connection = await place.outside.dial(listener)
  await place.outside.datagrams(PORT)
  const pipes = Array.from({ length: 4 }, () => client.pipe())
  expect(new Set(pipes.flat()).size).toBe(2 * pipes.length)
  const wordsOf = (word: F) =>
    pipes.map((ends) => ends.map((end) => worker.fileWord(worker.file(client.slot, end), word)))
  expect(wordsOf(F.Kind)).toEqual(pipes.map(() => [FileKind.PipeRead, FileKind.PipeWrite]))
  // Their targets are small numbers, as those of the sockets are.
  const socket = worker.fileWord(worker.file(server.slot, fd), F.Target)
  expect(wordsOf(F.Target).flat()).toContain(socket)
  expect(Array.from(ownersOf(place.page))).toEqual([[listener.number, programs(server)[0]!]])
  await connection.close()
})
