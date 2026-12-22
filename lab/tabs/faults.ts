/**
 * What a sync access handle does when the device fails, for one file and one kind of call at a time, and beside it what a
 * closed handle does and one whose WebKit network process has ended. Usage: bun faults.ts ENGINE [restart]
 */
import { mkdtemp, rm } from "node:fs/promises"
import { closeSync, openSync, readSync, writeSync } from "node:fs"
import { SCRATCH } from "../combined/places.ts"
import { type Engine, ISOLATED, NETWORK_PROCESS, openTabs } from "./browser.ts"

const HERE = import.meta.dir
const HANG_MS = 8000
const ASLEEP_MS = 2000
/** `restart` leaves out everything but the restarts of WebKit's network process. */
const isRestartOnly = process.argv[3] === "restart"
const engine = (process.argv[2] ?? "chromium") as Engine
/** As in `fault.c`. */
const Op = { write: 0, read: 1, truncate: 2, flush: 3 } as const
type Op = keyof typeof Op
const OPS = Object.keys(Op) as Op[]
const Errno = { EIO: 5, ENOSPC: 28 } as const
const WORDS = 4 + OPS.length * 2
const ALWAYS = 1n << 40n

const scratch = await mkdtemp(`${SCRATCH}/wf-`)
const library = `${scratch}/fault.so`
const built = Bun.spawnSync(["gcc", "-shared", "-fPIC", "-O2", "-o", library, `${HERE}/fault.c`])
if (!built.success) throw new Error(built.stderr.toString())
const file = `${scratch}/faults`
await Bun.write(file, new BigInt64Array(WORDS))
const fd = openSync(file, "r+")
/** Say what fails from now on, and begin to count anew. */
function setFaults(inode: bigint, which: readonly Op[] = [], error: number = Errno.EIO, times = ALWAYS): void {
  const words = new BigInt64Array(WORDS)
  words.set([inode, BigInt(which.reduce((bits, op) => bits | (1 << Op[op]), 0)), BigInt(error), times])
  writeSync(fd, new Uint8Array(words.buffer), 0, words.byteLength, 0)
}
/** Calls on the file and how many of them failed, by kind. Shows that a fault was really there. */
function calls(): string {
  const words = new BigInt64Array(WORDS)
  readSync(fd, new Uint8Array(words.buffer), 0, words.byteLength, 0)
  return OPS.flatMap((op, i) => (words[4 + i] === 0n ? [] : [`${op} ${words[4 + OPS.length + i]} of ${words[4 + i]}`])).join(", ") || "none"
}

Object.assign(process.env, { LD_PRELOAD: library, FAULT_FILE: file })
const tabs = await openTabs(engine, (_, path) => {
  if (path === "/worker.js") return new Response(Bun.file(`${HERE}/faults-worker.js`), { headers: { ...ISOLATED, "content-type": "text/javascript" } })
  return new Response("<!doctype html><link rel=icon href=data:,>", { headers: { ...ISOLATED, "content-type": "text/html" } })
})
delete process.env.LD_PRELOAD

let files = 0
interface Subject {
  readonly inode: bigint
  readonly name: string
  ask(op: string, args?: object): Promise<string>
  close(): Promise<void>
}
/** A new tab with a new file and an open handle, and the file's inode, found by what is in it. */
async function subject(): Promise<Subject> {
  const page = await tabs.tab()
  const name = `file-${files++}`
  const magic = crypto.randomUUID()
  await page.evaluate(`globalThis.w = new Worker("/worker.js", { type: "module" }), 0`)
  const ask = async (op: string, args: object = {}): Promise<string> => {
    const answer = page.evaluate(`new Promise((done) => { w.onmessage = ({ data }) => done(data); w.postMessage(${JSON.stringify({ op, args })}) })`) as Promise<string>
    return Promise.race([answer, Bun.sleep(HANG_MS).then(() => "no answer")])
  }
  const opened = await ask("open", { name, magic })
  const found = Bun.spawnSync(["grep", "-rlF", magic, tabs.profile]).stdout.toString().trim().split("\n").filter(Boolean)
  if (found.length !== 1) throw new Error(`the file must be on disk once: ${JSON.stringify(found)}, open said ${opened}`)
  const inode = BigInt((await Bun.$`stat -c %i ${found[0]!}`.text()).trim())
  return { inode, name, ask, close: () => page.close() }
}
const say = (what: string, value: unknown): void => console.log(JSON.stringify({ engine, version: tabs.version, what, value }))

/** What the handle offers for each kind of system call. */
const CALLS: readonly (readonly [string, Op])[] = [["write", "write"], ["read", "read"], ["grow", "truncate"], ["shrink", "truncate"], ["flush", "flush"]]
async function deviceFails(call: string, op: Op, errno: keyof typeof Errno): Promise<void> {
  const { inode, name, ask, close } = await subject()
  if (call === "flush") await ask("write")
  setFaults(inode, [op], Errno[errno])
  const first = await ask(call)
  const size = await ask("size")
  const second = await ask(call)
  const during = calls()
  setFaults(inode)
  const healed = { [call]: await ask(call), flush: await ask("flush"), read: await ask("read"), size: await ask("size") }
  const reopened = { close: await ask("close"), again: await ask("again", { look: name }), read: await ask("read"), flush: await ask("flush") }
  say(`${call} fails with ${errno}`, { first, size, second, calls: during, healed, reopened })
  setFaults(0n)
  await close()
}
/** As Linux does it: the flush fails once, and the next one succeeds although the data never got there. */
async function flushFailsOnce(): Promise<void> {
  const { inode, ask, close } = await subject()
  await ask("write")
  setFaults(inode, ["flush"], Errno.EIO, 1n)
  say("one flush fails with EIO", { first: await ask("flush"), size: await ask("size"), second: await ask("flush"), calls: calls() })
  setFaults(0n)
  await close()
}
/** Everything fails for good, and the file is closed and opened again meanwhile. */
async function staysBroken(): Promise<void> {
  const { inode, name, ask, close } = await subject()
  setFaults(inode, OPS)
  const first = await ask("write")
  const reopened = { close: await ask("close"), again: await ask("again", { look: name }), size: await ask("size"), flush: await ask("flush"), read: await ask("read"), write: await ask("write") }
  say("everything fails with EIO, opened again meanwhile", { first, ...reopened, calls: calls() })
  setFaults(0n)
  await close()
}
async function closedHandle(): Promise<void> {
  const { ask, close } = await subject()
  await ask("close")
  say("a closed handle", { write: await ask("write"), read: await ask("read"), grow: await ask("grow"), flush: await ask("flush"), size: await ask("size"), close: await ask("close") })
  await close()
}
/** The handle after WebKit's network process has ended: a rule that tells a broken device from an ended file needs both. */
async function networkEnds(order: readonly string[]): Promise<void> {
  const { name, ask, close } = await subject()
  const [pid] = await tabs.processes(NETWORK_PROCESS)
  process.kill(pid!, "SIGKILL")
  const at: Record<string, string> = {}
  for (const op of order) at[op] = await ask(op)
  await Bun.sleep(500)
  const later: Record<string, string> = {}
  for (const op of order) later[op] = await ask(op)
  const reopened = { close: await ask("close"), again: await ask("again", { look: name }), size: await ask("size"), read: await ask("read"), grow: await ask("grow"), flush: await ask("flush") }
  say(`the network process ended, first ${order[0]}`, { at, later, reopened })
  await close()
}
/** The same for a Worker that sleeps meanwhile, as the disk Worker does. It hears of nothing until it goes back to its event loop. */
async function networkEndsAsleep(order: readonly string[]): Promise<void> {
  const { name, ask, close } = await subject()
  const answer = ask("asleep", { ms: ASLEEP_MS, calls: order.concat(order) })
  await Bun.sleep(ASLEEP_MS / 4)
  const [pid] = await tabs.processes(NETWORK_PROCESS)
  process.kill(pid!, "SIGKILL")
  const awake: unknown = JSON.parse(await answer)
  const later: Record<string, string> = {}
  for (const op of order) later[op] = await ask(op)
  const reopened = { close: await ask("close"), again: await ask("again", { look: name }), size: await ask("size"), read: await ask("read") }
  say(`the network process ended while the Worker slept, first ${order[0]}`, { awake, later, reopened })
  await close()
}

let isBad = false
const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
  try {
    await work()
  } catch (error) {
    isBad = true
    say(`${what} FAILED`, String((error as Error).stack ?? error).slice(0, 600))
  }
}
async function devices(): Promise<void> {
  await attempt("closed", closedHandle)
  for (const [call, op] of CALLS) await attempt(call, () => deviceFails(call, op, "EIO"))
  await attempt("flush once", flushFailsOnce)
  await attempt("stays broken", staysBroken)
  for (const [call, op] of [["write", "write"], ["grow", "truncate"], ["flush", "flush"]] as const) await attempt(call, () => deviceFails(call, op, "ENOSPC"))
}
if (!isRestartOnly) await devices()
if (engine === "webkit") {
  await attempt("network", () => networkEnds(["grow", "size", "write", "read", "flush"]))
  await attempt("network", () => networkEnds(["write", "flush", "read", "size", "shrink"]))
  for (const first of ["growFar", "writeFar", "write", "flush"]) await attempt("asleep", () => networkEndsAsleep([first, "size", "write", "flush", "read"]))
}
await tabs.close()
closeSync(fd)
await rm(scratch, { recursive: true, force: true })
process.exit(isBad ? 1 : 0)
