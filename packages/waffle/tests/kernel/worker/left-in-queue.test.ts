/**
 * A Worker that puts a program into the queue tells the others of what it has compiled. The browser drops that message when the
 * Worker ends first. Another one starts the program all the same, or ends it, and whoever reads from it goes on.
 */
// Without it the calls for named pipes would not be there, unless another test had loaded it.
import { WorkerJobs } from "../worker-jobs.ts"
import { expect } from "bun:test"
import { InterruptProfile } from "../../../core/interrupt-profile.ts"
import { rewriteInterruptsOwned } from "../../../interrupt/rewriter-internal.ts"
import { sourceOf } from "../../../kernel/late/source.ts"
import { Undertaker } from "../../../kernel/page/burial.ts"
import { type HostOptions, Spread } from "../../../kernel/worker/options.ts"
import type { Compiled, Program } from "../../../kernel/worker/program.ts"
import { SuspendHost } from "../../../kernel/worker/suspend-host.ts"
import { I32 } from "../../../kernel/worker/wasm-code.ts"
import { auditKernel } from "../audit/kernel.ts"
import { BIRTH, fixtureBinding } from "../apps/own-core.ts"
import { bootReleased, pageFor, usualCore } from "../check.ts"
import { Job, P, USER } from "../../../kernel/tables/layout.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { testReleased } from "../program-tests.ts"
import { sceneOf } from "../scene.ts"
import { sh } from "./driver.ts"
import { build, call, constant, DROP } from "./module.ts"
import { goesOnBeside, joins } from "./threaded.ts"

const HANG_MS = 20_000
const ENDING = 1
const LATE = 2
const SHELL = "dash"
const [TOOL, STARTER] = ["/work/tool", "/work/starter"]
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
  /** Whether it takes anything from the queue. */
  takes = true
  /** No thread here goes on before this. */
  gate = Promise.resolve()
  /** How many times it has looked at what a Worker has left. */
  looks = 0
  /** A shell has its copies in its own file. This one looks there only once it needs them, as it would for those in a file of their own. */
  private needsCopies = false
  protected override loadCompanion(program: Program): void {
    if (this.needsCopies) super.loadCompanion(program)
  }
  protected override awaitCompanion(p: Task, program: Program): number {
    this.needsCopies = true
    return super.awaitCompanion(p, program)
  }
  protected override takeJob(mayQueue?: boolean): ReturnType<SuspendHost["takeJob"]> {
    return this.takes ? super.takeJob(mayQueue) : undefined
  }
  override async wait(p: Task): Promise<void> {
    await super.wait(p)
    if (p.threaded) await this.gate
  }
  protected override inheritQueue(): void {
    super.inheritQueue()
    this.looks++
  }
  /** Another one with the same programs, which tells nobody what it has compiled. */
  another(Host: typeof SuspendHost, more: Partial<HostOptions>, worker = ENDING): SuspendHost {
    const { memory, at } = this.kernel
    pageFor(this.files).page.allow(worker, BIRTH)
    const binding = fixtureBinding(
      { memory, at, number: worker, bell: undefined, birth: BIRTH },
      this.core.modules,
      usualCore,
    )
    const host = new Host(binding, this.image, { ...this.options, share: () => {}, ...more })
    host.open()
    return host
  }
}
/** Only the shell that it is given begins here. All else that this one starts or forks leaves for the queue, and nothing comes from there. */
class Leaving extends SuspendHost {
  protected override takeJob(mayQueue?: boolean): ReturnType<SuspendHost["takeJob"]> {
    return this.counters.taken === 0 ? super.takeJob(mayQueue) : undefined
  }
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
  root.mkfifo("/work/pipe", 0o666)
  return host
}
/** The page vouches for it, so it has a number, which this answers. Its bytes are only in the file. */
async function install(
  host: Staying,
  bytes: Uint8Array<ArrayBuffer>,
  path = TOOL,
): Promise<number> {
  const number = host.image.vouched.add(await sourceOf(bytes), bytes.length)
  const { root } = await sceneOf(host)
  root.put(path, bytes, 0o755)
  return number
}
/** The page cleans up after a Worker that has stopped. Before that, it would still give it commands. */
async function bury({ files }: Staying, number: number): Promise<void> {
  await new Undertaker(pageFor(files).page).find({ number, gone: Promise.resolve() })
}
/**
 * A command goes to any other Worker that is idle, and to the one that asks only when there is none. So this comes before the
 * others are there. Answers once it has begun here.
 */
async function readPipe(host: Staying): Promise<{ readonly reading: ReturnType<typeof sh> }> {
  const { taken } = host.counters
  const reading = sh(host, "exec cat pipe")
  await until(() => host.counters.taken > taken)
  return { reading }
}
/** A Worker that has a turn only until it ends. Then the page cleans up after it. */
function mortal(
  host: Staying,
  Host: typeof SuspendHost,
  more: Partial<HostOptions>,
): {
  readonly end: () => void
  readonly cleanUp: () => Promise<void>
} {
  let hasEnded = false
  const askTurn = (turn: () => void): void => void setImmediate(() => hasEnded || turn())
  const other = host.another(Host, { askTurn, ...more })
  const end = (): void => {
    hasEnded = true
    other.stop()
  }
  return { end, cleanUp: () => bury(host, ENDING) }
}
/**
 * What `cat` reads in the Worker that stays until nobody has the other end of its pipe any more. `script` runs in the other
 * Worker, which ends once something of it is in the queue. `meanwhile` comes right after that, and `afterwards` once the page
 * has cleaned up.
 */
async function readFrom(
  host: Staying,
  script: string,
  meanwhile: () => void = () => {},
  afterwards: () => void = () => {},
): Promise<string> {
  const { reading } = await readPipe(host)
  const { end, cleanUp } = mortal(host, Leaving, { spread: Spread.CROWDED })
  // A forked process waits in the queue only when the page could add a Worker for it.
  const jobs = new WorkerJobs(host.kernel)
  jobs.setRoom(1)
  const written = sh(host, script)
  await until(() => jobs.queued === 1)
  end()
  meanwhile()
  await cleanUp()
  afterwards()
  const [{ out }] = await Promise.all([reading, written])
  expect(jobs.queued).toBe(0)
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
  new WorkerJobs(host.kernel).addModule(host.image.entries.length, Job.Exec)
  expect((await sh(host, TOOL)).status).toBe(JOINED)
  expect(other.counters.taken).toBeGreaterThan(0)
  expect(host.counters.threads).toBeGreaterThan(0)
  other.stop()
  await bury(host, ENDING)
  await goesOn(host)
})
test("an inherited thread waits for the numbered module even when the file is gone", async () => {
  const host = await bootStaying()
  const id = await install(
    host,
    rewriteInterruptsOwned(joins, { profile: InterruptProfile.Supervised }),
  )
  const program = host.programs.of(id)
  let sent: Compiled | undefined
  const { root } = await sceneOf(host)
  const other = host.another(SuspendHost, {
    share(compiled) {
      if (compiled.id !== id) return
      sent = compiled
      host.image.vouched.compiled(id)
      root.unlink(TOOL)
    },
    shareMemory: (known) => host.learnMemory(known),
  })
  try {
    new WorkerJobs(host.kernel).addModule(id, Job.Exec)
    const running = sh(host, TOOL)
    await until(() => program.waiting.length > 0)
    expect(program.work).toBeUndefined()
    host.learn(sent!)
    expect((await running).status).toBe(JOINED)
    expect(host.counters.threads).toBeGreaterThan(0)
  } finally {
    other.stop()
    await bury(host, ENDING)
  }
  await goesOn(host)
})
test("a Worker that starts only after the page has cleaned up takes it too", async () => {
  const host = await bootStaying()
  const late: SuspendHost[] = []
  const start = (): void => {
    expect(new WorkerJobs(host.kernel).queued).toBe(1)
    late.push(host.another(SuspendHost, {}, LATE))
  }
  const takesNothing = (): void => void (host.takes = false)
  expect(await readFrom(host, "exec seq 3 >pipe", takesNothing, start)).toBe("1\n2\n3\n")
  for (const each of late) each.stop()
  await bury(host, LATE)
  host.takes = true
  await goesOn(host)
})
test("a program whose last thread leaves only after that goes on as the next one", async () => {
  const host = await bootStaying()
  await install(host, printing("installed\n"))
  const bytes = rewriteInterruptsOwned(goesOnBeside(TOOL), { profile: InterruptProfile.Supervised })
  const starter = await install(host, bytes, STARTER)
  const { promise, resolve } = Promise.withResolvers<void>()
  host.gate = promise
  const { kernel } = host
  const { reading } = await readPipe(host)
  // The one that stays gets the second thread, but never hears of the next program.
  const { end, cleanUp } = mortal(host, SuspendHost, {
    share: (compiled) => void (compiled.id === starter && host.learn(compiled)),
    shareMemory: (known) => host.learnMemory(known),
  })
  const written = sh(host, `exec ${STARTER} >pipe`)
  const waitsForThread = (_: unknown, slot: number): boolean =>
    kernel.proc(slot, P.After) !== Job.None && kernel.proc(slot, P.FirstLeft) !== 0
  const isWaiting = (): boolean =>
    Array.from({ length: kernel.procHigh }, waitsForThread).includes(true)
  await until(isWaiting)
  end()
  await cleanUp()
  await until(() => host.looks > 0)
  expect(isWaiting()).toBe(true)
  resolve()
  const [{ out }] = await Promise.all([reading, written])
  expect(out).toBe("installed\n")
  await goesOn(host)
})
