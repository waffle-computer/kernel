/**
 * A Worker that puts a program into the queue tells the others of what it has compiled. The browser drops that message when the
 * Worker ends first. Another one starts the program all the same, or ends it, and whoever reads from it goes on.
 */
// Without it the calls for named pipes would not be there, unless another test had loaded it.
import "../../../kernel/core-install.ts"
import { expect } from "bun:test"
import { InterruptProfile } from "../../../core/interrupt-profile.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { type HostOptions, Spread } from "../../../kernel/worker/options.ts"
import type { Program } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { auditKernel } from "../audit/kernel.ts"
import { bootReleased } from "../check.ts"
import { Files, Job, Kernel, PAGE_OWNER, USER } from "../core.ts"
import { testReleased } from "../program-tests.ts"
import { besideHost, sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { build, call, constant, DROP } from "./module.ts"
import { joins } from "./threaded.ts"

const HANG_MS = 20_000
const ENDING = 1
const SHELL = "dash"
const TOOL = "/work/tool"
/** What `joins` ends with when it has a number: 10 from its start function, which runs only once then, and 1, 2 and 3 from its threads. */
const JOINED = 16

/** Prints `text`. */
function printing(text: string): Uint8Array<ArrayBuffer> {
  const [list, moved, at] = [16, 24, 32]
  const bytes = new TextEncoder().encode(text)
  const words = new Uint8Array(Uint32Array.of(at, bytes.length).buffer)
  return build({
    imports: [
      {
        module: "wasi_snapshot_preview1",
        name: "fd_write",
        params: [I32, I32, I32, I32],
        results: [I32],
      },
    ],
    functions: [
      { code: [1, list, 1, moved].flatMap(constant).concat(call(0), DROP), export: "_start" },
    ],
    data: [
      { at: list, bytes: words },
      { at, bytes },
    ],
  })
}

/** The Worker that stays. */
class Staying extends SuspendHost {
  /** Another one with the same programs, which tells nobody what it has compiled. */
  another(Host: typeof SuspendHost, more: Partial<HostOptions>): SuspendHost {
    const { memory, at } = this.kernel
    const files = new Files(memory, at, ENDING + 1)
    const options = { ...this.options, share: () => {}, ...more }
    const host = new Host(new Kernel(memory, at, ENDING), files, this.image, options)
    host.open()
    return host
  }
}
/** Only shells begin here. All else that they start or fork leaves for the queue, and this one takes nothing from there. */
class Leaving extends SuspendHost {
  protected override takeJob(): undefined {}
  protected override mustLeave(_: unknown, program: Program): boolean {
    return program.name !== SHELL || !program.module
  }
  protected override isCrowded(): boolean {
    return true
  }
}
async function until(isSo: () => boolean): Promise<void> {
  while (!isSo()) await Bun.sleep(1)
}
async function bootStaying(): Promise<Staying> {
  const host = (await bootReleased({ Host: Staying, diagnostic: () => {} })) as Staying
  const { root } = await sceneOf(host)
  root.mkdir("/work", undefined, { uid: USER, gid: USER })
  return host
}
/** The page vouches for it, so it has a number. Its bytes are only in the file. */
async function install(host: Staying, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  host.image.vouched.add(await sourceOf(bytes), bytes.length)
  const { root } = await sceneOf(host)
  root.put(TOOL, bytes, 0o755)
}
/**
 * What `cat` reads in the Worker that stays until nobody has the other end of its pipe any more. `script` runs in the other
 * Worker, which ends once something of it is in the queue. `meanwhile` comes right after that.
 */
async function readFrom(
  host: Staying,
  script: string,
  meanwhile: () => void = () => {},
): Promise<string> {
  const { kernel } = host
  const { root } = await sceneOf(host)
  if (!root.isThere("/work/pipe")) root.mkfifo("/work/pipe", 0o666)
  let hasEnded = false
  const askTurn = (turn: () => void): void => void setImmediate(() => hasEnded || turn())
  const other = host.another(Leaving, { spread: Spread.CROWDED, askTurn })
  // A forked process waits in the queue only when the page could add a Worker for it.
  kernel.room = 1
  const reading = sh(host, "exec cat pipe")
  // Its caller ends with it.
  void sh(other, script)
  await until(() => kernel.queued === 1)
  hasEnded = true
  other.stop()
  meanwhile()
  const page = await besideHost(host, PAGE_OWNER)
  await new Undertaker(page.kernel, page.files).find({ number: ENDING, gone: Promise.resolve() })
  const { out } = await reading
  expect(kernel.queued).toBe(0)
  return out
}
/** Nothing is left of the Worker that has ended, and programs run as before. */
async function goesOn(host: SuspendHost): Promise<void> {
  expect((await sh(host, "(echo next) | cat; echo $?")).out).toBe("next\n0\n")
  expect(auditKernel(host.kernel)).toEqual([])
}
const test = (name: string, work: () => Promise<void>): void => testReleased(name, work, HANG_MS)

test("a program of the system starts in another Worker", async () => {
  const host = await bootStaying()
  expect(await readFrom(host, "exec seq 3 >pipe")).toBe("1\n2\n3\n")
  await goesOn(host)
})
test("a program that the page vouches for starts from its file", async () => {
  const host = await bootStaying()
  await install(host, printing("installed\n"))
  expect(await readFrom(host, `exec ${TOOL} >pipe`)).toBe("installed\n")
  await goesOn(host)
})
test("one whose file has other bytes by now ends, and prints nothing", async () => {
  const host = await bootStaying()
  await install(host, printing("installed\n"))
  const { root } = await sceneOf(host)
  const write = (): void => root.put(TOOL, printing("something else\n"), 0o755)
  expect(await readFrom(host, `exec ${TOOL} >pipe`, write)).toBe("")
  await goesOn(host)
})
test("one whose file is gone ends", async () => {
  const host = await bootStaying()
  await install(host, printing("installed\n"))
  const { root } = await sceneOf(host)
  expect(await readFrom(host, `exec ${TOOL} >pipe`, () => void root.unlink(TOOL))).toBe("")
  await goesOn(host)
})
test("a forked process goes on in another Worker", async () => {
  const host = await bootStaying()
  expect(await readFrom(host, "exec >pipe; (echo child); :")).toBe("child\n")
  await goesOn(host)
})
test("a Worker that has taken over the queue also gets a program for its threads", async () => {
  const host = await bootStaying()
  // Its waits have to let the others have a turn, because all of them are in this thread.
  await install(host, rewriteInterruptsOwned(joins, { profile: InterruptProfile.Supervised }))
  const other = host.another(SuspendHost, { shareMemory: (known) => host.learnMemory(known) })
  // As it does for all that it finds in the queue after the end of a Worker.
  host.kernel.addModule(host.image.entries.length, Job.Exec)
  expect((await sh(other, TOOL)).status).toBe(JOINED)
  expect(host.counters.threads).toBeGreaterThan(0)
  other.stop()
  await goesOn(host)
})
