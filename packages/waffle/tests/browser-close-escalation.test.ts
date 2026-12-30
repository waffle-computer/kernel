import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chromium, firefox, webkit, type BrowserContext } from "playwright"
import { closeWithinLimit } from "./browser-close.ts"
import {
  describeProcesses,
  launchTracked,
  LaunchedBrowserProcesses,
  leaderAt,
  liveInGroup,
  signalGroup,
  UnprovenGroupError,
  type BrowserLeader,
  type GroupExit,
  type GroupExitRound,
  type BrowserProcessTree,
  type Signalled,
} from "../testing/browser-processes.ts"
import {
  closeBrowserResources,
  fencedExitWait,
  stopBrowserResource,
  type BrowserResourceOwner,
  type ExitWait,
} from "../testing/process-recycling-browser-runner-control.ts"
import { navigateTestPage } from "../testing/browser-navigation.ts"
import { BrowserRunnerLifecycle } from "../testing/browser-runner-lifecycle.ts"
import { ESRCH, ProcessHandle } from "../testing/pidfd.ts"
import { exitingAmong, inExit, type ProcReader } from "../testing/process-exit.ts"
import { EXITED_STATES } from "./support/exited-states.ts"
import { holdOpen } from "./support/held-pipe.ts"
import { ThreadHold } from "./support/thread-hold.ts"
import { testCap } from "./subprocess-caps.ts"

const linuxTest = process.platform === "linux" ? test : test.skip
/** How long a fixture waits for its processes to start or stop. */
const FIXTURE_MS = 10_000
/**
 * How long a SIGKILLed process gets to be gone. The kernel ends its threads in its own time, which
 * takes seconds on a loaded host, so this only catches a hang.
 */
const KILLED_MS = 45_000
/** The cap for a test that waits for a killed browser to be gone. */
const KILLED_BROWSER_TEST_MS = testCap(2, KILLED_MS)

function stat(pid: number): { state: string; parent: number } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8")
    const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
    return { state: fields[0] ?? "", parent: Number(fields[1]) }
  } catch {
    return undefined
  }
}
const alive = (pid: number): boolean => {
  const found = stat(pid)
  return found !== undefined && !EXITED_STATES.has(found.state)
}
/** The `stat` of every thread of `pid`; a thread that exits before its read is undefined. */
function threadStats(pid: number): (string | undefined)[] {
  const read = (task: string): string | undefined => {
    try {
      return readFileSync(`/proc/${pid}/task/${task}/stat`, "latin1")
    } catch {
      return undefined
    }
  }
  return readdirSync(`/proc/${pid}/task`).map(read)
}

async function eventually(
  condition: () => boolean | Promise<boolean>,
  what: string,
  capMs = FIXTURE_MS,
): Promise<void> {
  const deadline = performance.now() + capMs
  while (!(await condition())) {
    if (performance.now() >= deadline) throw new Error(`${what} within ${capMs} ms`)
    await Bun.sleep(10)
  }
}

async function waitForFile(path: string): Promise<string> {
  let text = ""
  await eventually(() => {
    text = existsSync(path) ? readFileSync(path, "utf8") : ""
    return text !== ""
  }, `${path} was not written`)
  return text
}

/** Settles `operation` once its browser is gone; a rejection is expected after a kill. */
async function settledWithin(operation: Promise<unknown>, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle`)), KILLED_MS)
  })
  try {
    await Promise.race([operation.catch(() => {}), late])
  } finally {
    clearTimeout(timer)
  }
}

/** Runs every step even when one throws, and returns the errors in order. */
async function runAll(steps: readonly (() => unknown)[]): Promise<unknown[]> {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

/** Runs `body`, then every cleanup even when one throws. The body's error wins. */
async function guarded(
  body: () => Promise<void>,
  cleanups: readonly (() => unknown)[],
): Promise<void> {
  const errors = await runAll([body])
  errors.push(...(await runAll(cleanups)))
  if (errors.length) throw errors[0]
}

/** Waits for the signalled processes to exit, then releases their handles. */
async function confirmGone(signalled: Signalled, what: string): Promise<void> {
  try {
    await eventually(async () => (await signalled.remaining()).length === 0, what, KILLED_MS)
  } finally {
    signalled.release()
  }
}

/** Waits for the held thread to die, then lets its process finish exiting. */
const threadCollected = (hold: ThreadHold): Promise<void> =>
  eventually(() => hold.release(), "the held thread did not die")

const idle = "setInterval(() => {}, 1000)"

const caught = (error: unknown): unknown => error
const pidOf = (handle: ProcessHandle): number => handle.pid
/** Signal 0 through `handle`: ESRCH once it is closed or its process was reaped. */
const probe = (handle: ProcessHandle): number => handle.signal(0)

/** `pid`'s children, from every thread's list. */
function childrenOf(pid: number): number[] {
  const text = readdirSync(`/proc/${pid}/task`)
    .map((thread) => readFileSync(`/proc/${pid}/task/${thread}/children`, "utf8"))
    .join(" ")
  return text.split(" ").filter(Boolean).map(Number)
}

/** Holds `pid` when it is `parent`'s child, opening the pidfd before the check. */
function childHandle(pid: number, parent: number): ProcessHandle | undefined {
  const handle = ProcessHandle.open(pid)
  if (handle && stat(pid)?.parent === parent && handle.alive()) return handle
  handle?.close()
  return undefined
}

/**
 * A stand-in browser: a process group leader with an untagged helper child, like MiniBrowser's
 * tree. The leader is spawned in the constructor. `cleanups()` stops the leader before reading
 * its children, so it holds every helper even when `ready()` never ran, and each step runs on
 * its own.
 */
class FakeBrowser {
  readonly leader: ReturnType<typeof Bun.spawn>
  readonly helperFile: string
  #helpers: ProcessHandle[] = []
  constructor(
    root: string,
    readonly tree: LaunchedBrowserProcesses,
    /** Leader code that runs once the helper's PID is written. */
    then = "",
    /** The helper's code. */
    helperCode = idle,
    engine: "firefox" | "webkit" = "webkit",
  ) {
    this.helperFile = join(root, "helper")
    const script = `const env = { ...process.env };
delete env.WAFFLE_BROWSER_PROCESS;
const helper = Bun.spawn([process.execPath, "-e", ${JSON.stringify(helperCode)}], { env, stdout: "ignore", stderr: "ignore" });
await Bun.write(${JSON.stringify(this.helperFile)}, String(helper.pid));
${idle};
${then}`
    this.leader = Bun.spawn([process.execPath, "-e", script], {
      env: tree.options(engine, {}).env,
      detached: true,
      stdout: "ignore",
      stderr: "inherit",
    })
  }
  /** Holds the helper, records the tree as a launch does, and returns the helper's PID. */
  async ready(): Promise<number> {
    const pid = Number(await waitForFile(this.helperFile))
    const helper = childHandle(pid, this.leader.pid)
    if (!helper) throw new Error(`helper ${pid} is not the fake browser's child`)
    this.#helpers.push(helper)
    this.tree.record()
    return pid
  }
  get exited(): boolean {
    return this.leader.exitCode !== null || this.leader.signalCode !== null
  }
  helperRunning(): boolean {
    return this.#helpers.some((helper) => !helper.exited())
  }
  /** Holds the leader's current children; its PID is ours until Bun reaps it. */
  #holdChildren(): void {
    if (this.exited) return
    const held = new Set(this.#helpers.map((helper) => helper.pid))
    for (const pid of childrenOf(this.leader.pid).filter((child) => !held.has(child))) {
      const helper = childHandle(pid, this.leader.pid)
      if (helper) this.#helpers.push(helper)
    }
  }
  #killHelpers(): void {
    for (const helper of this.#helpers) helper.signal(9)
  }
  #release(): void {
    for (const helper of this.#helpers) helper.close()
    this.#helpers = []
  }
  /** Independent cleanup steps: a stopped leader cannot start another helper meanwhile. */
  cleanups(): (() => unknown)[] {
    return [
      () => this.leader.kill("SIGSTOP"),
      () => this.#holdChildren(),
      () => this.#killHelpers(),
      () => this.leader.kill("SIGKILL"),
      () =>
        eventually(
          () => this.exited && !this.helperRunning(),
          "fake browser did not stop",
          KILLED_MS,
        ),
      () => this.#release(),
    ]
  }
  async stop(): Promise<void> {
    const errors = await runAll(this.cleanups())
    if (errors.length) throw errors[0]
  }
}

/** The heading of a list of threads. */
const THREADS = /^ *PID +LWP +STAT +WCHAN +COMMAND$/m
/**
 * Its process, the thread, a state, what it waits for, and a name, which the kernel cuts at 15
 * characters.
 */
const THREAD = /^ *(\d+) +(\d+) +[A-Z]\S* +\S+ +(\S.{0,14})$/
/** Each list of threads that was printed. A line of another shape is there as a whole. */
function threadLists(calls: readonly (readonly unknown[])[]): (string | string[])[][] {
  const lists = calls.flatMap(([text]) => String(text).split(THREADS).slice(1))
  const read = (line: string): string | string[] => THREAD.exec(line)?.slice(1) ?? line
  return lists.map((list) => list.trim().split("\n").map(read))
}
function mainThread(pid: number): string[] {
  return [String(pid), String(pid), readFileSync(`/proc/${pid}/comm`, "utf8").trim()]
}
const haveMoreThreads = (pids: readonly number[]) => (): boolean =>
  pids.every((pid) => readdirSync(`/proc/${pid}/task`).length > 1)
const ofOthers = (pids: readonly number[], threads: (string | string[])[]) =>
  threads.filter(([pid]) => !pids.includes(Number(pid)))

/** A tagged, detached stand-in for a launched browser. */
async function standInBrowser(
  env: Record<string, string | undefined> | undefined,
  children: ReturnType<typeof Bun.spawn>[],
): Promise<string> {
  const child = Bun.spawn([process.execPath, "-e", idle], {
    env,
    detached: true,
    stdout: "ignore",
    stderr: "ignore",
  })
  children.push(child)
  await eventually(() => alive(child.pid), "the stand-in browser did not start")
  return "launched browser"
}
function killAll(children: readonly ReturnType<typeof Bun.spawn>[]): void {
  for (const child of children) child.kill("SIGKILL")
}

const never = <T = void>(): Promise<T> => new Promise<T>(() => {})
const noExitWatch = (): GroupExit => {
  throw new Error("This tree's leader is never gone")
}
function hungOwner(processes?: BrowserProcessTree): BrowserResourceOwner {
  return { creation: Promise.resolve({ close: never }), processes, stopped: false }
}
function closingOwner(closed: { value: boolean }): BrowserResourceOwner {
  const close = async (): Promise<void> => {
    closed.value = true
  }
  return { creation: Promise.resolve({ close }), stopped: false }
}
const noContexts = (): Set<BrowserResourceOwner> => new Set<BrowserResourceOwner>()
const released = (pids: number[], remaining: number[] = []): Signalled => ({
  pids,
  remaining: async () => remaining,
  release: () => {},
})

/**
 * A tracker whose exit watch, on its first scan, has the helper fork a child into the group and
 * exit before the scan's liveness checks run.
 */
class ForkOnFirstScan extends LaunchedBrowserProcesses {
  scans = 0
  /** The forked child, held from the moment its PID is known. */
  child: ProcessHandle | undefined
  /** The helper that forks; the first scan is released only once it has exited. */
  helper: ProcessHandle | undefined
  constructor(private readonly files: { go: string; child: string }) {
    super()
  }
  /** The first scan's fork, while it may still be acquiring the child; cleanup joins it. */
  forking: Promise<void> | undefined
  protected override async scanned(): Promise<void> {
    this.scans++
    if (this.scans !== 1) return
    this.forking = this.fork()
    await this.forking
  }
  /** Bounded: each wait is capped by the fixture's own bound. */
  private async fork(): Promise<void> {
    await Bun.write(this.files.go, "fork")
    this.child = ProcessHandle.open(Number(await waitForFile(this.files.child)))
    const helper = this.helper
    if (!helper) throw new Error("ForkOnFirstScan needs the helper's handle")
    await eventually(() => helper.exited(), "the forking helper did not exit")
  }
}
/** Helper code: once `go` exists, start a child that runs until `stop` exists, then exit. */
function forkingHelper(files: { go: string; child: string; stop: string }): string {
  const child = `setInterval(async () => { if (await Bun.file(${JSON.stringify(files.stop)}).exists()) process.exit(0); }, 10);`
  return `const timer = setInterval(async () => {
  if (!(await Bun.file(${JSON.stringify(files.go)}).exists())) return;
  clearInterval(timer);
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(child)}], { stdout: "ignore", stderr: "ignore" });
  child.unref();
  await Bun.write(${JSON.stringify(files.child)}, String(child.pid));
  process.exit(0);
}, 10);`
}

/** A tracker whose listing runs a test hook instead of `ps`. */
class ListingHook extends LaunchedBrowserProcesses {
  constructor(private readonly listing: () => Promise<string>) {
    super()
  }
  override describe(): Promise<string> {
    return this.listing()
  }
}

describe("browser close escalation", () => {
  let errors: ReturnType<typeof spyOn<Console, "error">>
  let root = ""
  beforeEach(() => {
    errors = spyOn(console, "error").mockImplementation(() => {})
    root = mkdtempSync(join(tmpdir(), "wclose-"))
  })
  afterEach(() => {
    errors.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })
  const printed = (): string => errors.mock.calls.map((call) => call.join(" ")).join("\n")

  linuxTest(
    "a browser whose close never settles is killed and teardown goes on",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      await guarded(async () => {
        const helper = await fake.ready()
        expect((await fake.tree.members()).toSorted()).toEqual([fake.leader.pid, helper].toSorted())
        const laterClosed = { value: false }
        const hung = hungOwner(fake.tree)
        const browsers = new Set([hung, closingOwner(laterClosed)])
        expect(await closeBrowserResources(noContexts(), browsers, 200)).toEqual([])
        expect([hung.stopped, laterClosed.value, browsers.size]).toEqual([true, true, 0])
        expect(fake.helperRunning()).toBe(false)
        expect(await fake.tree.members()).toEqual([])
        const output = printed()
        expect(output).toContain("did not settle during teardown; its processes:")
        expect(output).toMatch(/PID +PPID +PGID +STAT +WCHAN/)
        expect(output).not.toMatch(THREADS)
        expect(output).toContain("SIGKILL stopped ")
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a Firefox whose close never settles also has its threads listed, once and without command lines",
    async () => {
      const tree = new LaunchedBrowserProcesses()
      const fake = new FakeBrowser(root, tree, "", idle, "firefox")
      await guarded(async () => {
        const pids = [fake.leader.pid, await fake.ready()]
        await eventually(haveMoreThreads(pids), "the stand-in browser has no second thread")
        const main = pids.map(mainThread)
        const owner = hungOwner(tree)
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
        const lists = threadLists(errors.mock.calls)
        expect(lists).toHaveLength(1)
        const [threads = []] = lists
        expect(threads).toEqual(expect.arrayContaining(main))
        expect(threads.length).toBeGreaterThan(main.length)
        expect(ofOthers(pids, threads)).toEqual([])
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a context and its browser that both hang are killed once, and the browser is not signalled",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      await guarded(async () => {
        await fake.ready()
        const context = hungOwner(fake.tree)
        const browser = hungOwner(fake.tree)
        const failures = await closeBrowserResources(new Set([context]), new Set([browser]), 200)
        expect(failures).toEqual([])
        expect([context.stopped, browser.stopped]).toEqual([true, true])
        expect(printed()).toContain("its processes had already exited, so none was signalled")
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a killed browser waits for a thread held in the kernel with SIGKILL pending",
    async () => {
      const pipe = join(root, "held")
      const openPipe = `import { open } from "node:fs/promises";
while (true) {
  const file = await open(${JSON.stringify(pipe)}, "r+");
  await file.close();
  await Bun.sleep(10);
}`
      const release = holdOpen(pipe)
      let fake: FakeBrowser | undefined
      try {
        fake = new FakeBrowser(root, new LaunchedBrowserProcesses(), "", openPipe)
        const helper = await fake.ready()
        const blocked = () => threadStats(helper).some((line) => line?.includes(") D "))
        await eventually(blocked, "no thread blocked opening the pipe")
        const owner = hungOwner(fake.tree)
        const stopping = stopBrowserResource(new Set([owner]), owner, 50, { killMs: 100 })
        const extended = () => printed().includes("are already exiting")
        await Promise.race([stopping, eventually(extended, "the wait was not extended")])
        await eventually(() => stat(helper)?.state === "Z", "the main thread did not exit")
        expect(blocked()).toBe(true)
        expect(owner.stopped).toBe(false)
        await release()
        await stopping
        expect(owner.stopped).toBe(true)
        expect(fake.helperRunning()).toBe(false)
      } finally {
        await release()
        await fake?.stop()
      }
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a killed browser whose last thread has yet to be released is waited for, not failed",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      let hold: ThreadHold | undefined
      // An unreleased hold pins its process, so the PID is still ours to kill.
      const endHold = async (): Promise<void> => {
        const held = hold
        if (!held || held.release()) return
        process.kill(held.pid, "SIGKILL")
        await threadCollected(held)
      }
      await guarded(async () => {
        const helper = await fake.ready()
        const held = await ThreadHold.any(helper)
        hold = held
        const owner = hungOwner(fake.tree)
        const stopping = stopBrowserResource(new Set([owner]), owner, 50, {
          killMs: 100,
          exitingMs: 60_000,
        })
        const extended = (): boolean =>
          printed().includes("are already exiting 100 ms after SIGKILL")
        await Promise.race([stopping, eventually(extended, "the wait was not extended")])
        // The process runs nothing more, but one dead thread keeps it from having exited.
        expect(stat(helper)?.state).toBe("Z")
        expect([owner.stopped, fake.helperRunning()]).toEqual([false, true])
        await threadCollected(held)
        await stopping
        expect([owner.stopped, fake.helperRunning()]).toEqual([true, false])
        expect(await fake.tree.members()).toEqual([])
        expect(printed()).toContain("SIGKILL stopped ")
      }, [endHold, ...fake.cleanups()])
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a browser that exits during the listing is not signalled",
    async () => {
      // The listing needs the fake that the tree below starts.
      const started: { fake?: FakeBrowser } = {}
      const tree = new ListingHook(async () => {
        await started.fake?.stop()
        return "listing taken after the browser exited"
      })
      const fake = new FakeBrowser(root, tree)
      started.fake = fake
      await guarded(async () => {
        await fake.ready()
        const owner = hungOwner(tree)
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
        expect(owner.stopped).toBe(true)
        expect(printed()).toContain("SIGKILL stopped nothing; they exited during the listing")
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a helper that forks during an inventory and exits keeps the wait open until the fork exits",
    async () => {
      const files = {
        go: join(root, "go"),
        child: join(root, "child"),
        stop: join(root, "stop"),
      }
      const tree = new ForkOnFirstScan(files)
      const fake = new FakeBrowser(root, tree, "", forkingHelper(files))
      const cancel = new AbortController()
      const keptPolling = (): boolean => tree.scans >= 4
      // Every step runs even when the body fails early: the wait ends, the fork is told to stop
      // and is killed through its handle, and the helpers go with the fake browser.
      const cleanups: (() => unknown)[] = [
        () => cancel.abort("test cleanup"),
        () => Bun.write(files.stop, "stop"),
        // A scan still acquiring the child would open its handle after this cleanup ran.
        () => tree.forking?.catch(caught),
        () => tree.child?.signal(9),
        () => tree.child?.close(),
        () => tree.helper?.close(),
      ]
      await guarded(async () => {
        const helper = await fake.ready()
        tree.helper = ProcessHandle.open(helper)
        fake.leader.kill("SIGKILL")
        await fake.leader.exited
        const owner = hungOwner(tree)
        const stopping = stopBrowserResource(new Set([owner]), owner, 200, {
          graceMs: 15_000,
          signal: cancel.signal,
        })
        await eventually(keptPolling, "the exit watch did not keep polling")
        const child = tree.child
        if (!child) throw new Error("the helper did not fork")
        expect(alive(helper)).toBe(false)
        expect(child.exited()).toBe(false)
        // The helper exited during the first round, after that round's scan; its fork is alive.
        expect(owner.stopped).toBe(false)
        await Bun.write(files.stop, "stop")
        await stopping
        expect(owner.stopped).toBe(true)
        expect(child.exited()).toBe(true)
        expect(printed()).toContain("its group emptied without a signal")
      }, cleanups.concat(fake.cleanups()))
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a browser whose leader exited is not signalled, and teardown fails while its helper lives",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      await guarded(async () => {
        const helper = await fake.ready()
        fake.leader.kill("SIGKILL")
        await fake.leader.exited
        const owner = hungOwner(fake.tree)
        const failures = await closeBrowserResources(noContexts(), new Set([owner]), 200, {
          graceMs: 200,
        })
        expect(failures).toHaveLength(1)
        const failure = failures[0] as Error
        expect(failure.message).toContain("Process browser orphans did not exit within 200 ms")
        expect(failure.message).toContain(`cannot be proven to be the browser's`)
        expect(String(failure.cause)).toContain("did not settle during teardown")
        expect(owner.stopped).toBe(false)
        expect(alive(helper)).toBe(true)
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a browser whose main thread exited while another thread runs is killed, not taken as exited",
    async () => {
      // The main thread exits only after the test recorded the tree, as a launch would.
      const go = join(root, "go")
      const exitMainThread = `import { dlopen, FFIType } from "bun:ffi";
while (!(await Bun.file(${JSON.stringify(go)}).exists())) await Bun.sleep(10);
dlopen("libc.so.6", { pthread_exit: { args: [FFIType.ptr], returns: FFIType.void } }).symbols.pthread_exit(null);`
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses(), exitMainThread)
      const leader = ProcessHandle.open(fake.leader.pid)
      const mainThreadExited = (): boolean => stat(fake.leader.pid)?.state === "Z"
      await guarded(
        async () => {
          await fake.ready()
          await Bun.write(go, "")
          // The main thread is a zombie while Bun's other threads keep the process running.
          await eventually(mainThreadExited, "the main thread did not exit")
          expect(leader?.exited()).toBe(false)
          // The exited main thread alone reads as in exit; the process, whose threads still run,
          // does not, so an orphan wait never extends for it.
          const pid = fake.leader.pid
          const status = readFileSync(`/proc/${pid}/status`, "latin1")
          const main = readFileSync(`/proc/${pid}/task/${pid}/stat`, "latin1")
          expect([inExit(status, [main]), inExit(status, threadStats(pid))]).toEqual([true, false])
          const owner = hungOwner(fake.tree)
          expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
          expect(owner.stopped).toBe(true)
          expect(leader?.exited()).toBe(true)
          expect(fake.helperRunning()).toBe(false)
          expect(printed()).toContain(`SIGKILL stopped ${fake.leader.pid}`)
        },
        fake.cleanups().concat(() => leader?.close()),
      )
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a member lookup that fails closes the pidfds the scan already opened",
    async () => {
      const second = `Bun.spawn([process.execPath, "-e", ${JSON.stringify(idle)}], { env, stdout: "ignore", stderr: "ignore" });`
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses(), second)
      const opened: ProcessHandle[] = []
      const open = ProcessHandle.open.bind(ProcessHandle)
      const twoHelpers = (): boolean => childrenOf(fake.leader.pid).length === 2
      const failing = (helper: number) => (pid: number) => {
        if (pid !== fake.leader.pid && pid !== helper) throw new Error(`injected open failure`)
        const handle = open(pid)
        if (handle) opened.push(handle)
        return handle
      }
      await guarded(async () => {
        const helper = await fake.ready()
        await eventually(twoHelpers, "the second helper did not start")
        const leader = await leaderAt(fake.leader.pid)
        if (!leader) throw new Error("the fake browser does not lead its group")
        const spy = spyOn(ProcessHandle, "open").mockImplementation(failing(helper))
        const failure = await signalGroup(leader, "SIGKILL").catch(caught)
        spy.mockRestore()
        expect(String(failure)).toContain("injected open failure")
        expect(opened.map(pidOf).toSorted()).toEqual([fake.leader.pid, helper].toSorted())
        // A closed handle reports ESRCH; both processes are still running, unsignalled.
        expect(opened.map(probe)).toEqual([ESRCH, ESRCH])
        expect([alive(fake.leader.pid), alive(helper)]).toEqual([true, true])
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest(
    "a fake browser whose readiness fails still has its helper stopped",
    async () => {
      const fake = new FakeBrowser(root, new LaunchedBrowserProcesses())
      const helper = { pid: 0 }
      const failure = await guarded(async () => {
        helper.pid = Number(await waitForFile(fake.helperFile))
        throw new Error("injected readiness failure")
      }, fake.cleanups()).catch((error: unknown) => error)
      expect(String(failure)).toContain("injected readiness failure")
      expect(helper.pid).toBeGreaterThan(0)
      expect(alive(helper.pid)).toBe(false)
    },
    KILLED_BROWSER_TEST_MS,
  )

  test("an inventory that never finishes fails teardown without a signal", async () => {
    let killed = false
    const owner = hungOwner({
      recorded: true,
      members: never<number[]>,
      kill: async () => {
        killed = true
        return released([])
      },
      describe: async () => "",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser process inventory did not finish within")
    expect(String((failure as Error).cause)).toContain("did not settle during teardown")
    expect([killed, owner.stopped]).toEqual([false, false])
  }, 15_000)

  linuxTest("a recording failure keeps the launched browser and reports the error", async () => {
    const open = spyOn(ProcessHandle, "open").mockImplementation(() => {
      throw new Error("pidfd_open(1) failed: errno 24")
    })
    const children: ReturnType<typeof Bun.spawn>[] = []
    const launch = (options: { env?: Record<string, string | undefined> }) =>
      standInBrowser(options.env, children)
    await guarded(async () => {
      const { creation, processes } = launchTracked("webkit", {}, launch)
      expect(await creation).toBe("launched browser")
      expect(processes.recorded).toBe(false)
      expect(String(processes.recordError)).toContain("errno 24")
    }, [() => open.mockRestore(), () => killAll(children)])
  })

  linuxTest(
    "a listing that never finishes does not hold back the kill",
    async () => {
      const fake = new FakeBrowser(root, new ListingHook(never<string>))
      await guarded(async () => {
        await fake.ready()
        const owner = hungOwner(fake.tree)
        expect(await closeBrowserResources(noContexts(), new Set([owner]), 200)).toEqual([])
        expect(fake.helperRunning()).toBe(false)
        expect(printed()).toContain("process listing did not finish within")
      }, fake.cleanups())
    },
    KILLED_BROWSER_TEST_MS,
  )

  linuxTest("a ps that never exits is killed and abandoned at its deadline", async () => {
    let pid = 0
    const listing = await describeProcesses([process.pid], {
      deadlineMs: 200,
      command: ["bash", "-c", 'trap "" TERM; exec sleep 60', "ps"],
      spawned: (spawned) => {
        pid = spawned
      },
    })
    expect(listing).toContain("ps did not finish within 200 ms")
    expect(pid).toBeGreaterThan(0)
    await eventually(() => !alive(pid), "the abandoned ps was not killed")
  })

  linuxTest("only our tagged child that leads its own group is recorded", async () => {
    const tree = new LaunchedBrowserProcesses()
    const env = tree.options("webkit", {}).env
    const quiet = { stdout: "ignore", stderr: "ignore" } as const
    const untagged = Bun.spawn([process.execPath, "-e", idle], { detached: true, ...quiet })
    const ungrouped = Bun.spawn([process.execPath, "-e", idle], { env, ...quiet })
    const started = (): boolean => alive(untagged.pid) && alive(ungrouped.pid)
    await guarded(async () => {
      await eventually(started, "children started")
      tree.record()
      expect([tree.recorded, tree.recordError]).toEqual([false, undefined])
    }, [() => untagged.kill("SIGKILL"), () => ungrouped.kill("SIGKILL")])
  })

  test("a hung close with no recorded processes still fails teardown", async () => {
    const owner = hungOwner()
    const failures = await closeBrowserResources(noContexts(), new Set([owner]), 50)
    expect(failures).toHaveLength(1)
    expect(String(failures[0])).toContain(
      "Process browser resource closure did not settle during teardown",
    )
    expect(owner.stopped).toBe(false)
  })

  test("a failed recording is reported with the hang", async () => {
    const owner = hungOwner({
      recorded: false,
      recordError: new Error("pidfd_open unavailable"),
      members: async () => [],
      kill: async () => released([]),
      describe: async () => "",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("did not settle during teardown")
    expect(printed()).toContain("recording its processes failed: Error: pidfd_open unavailable")
  })

  test("a failed kill lists only survivors and preserves the original hang", async () => {
    const survivor = 4243
    const group = [4242, survivor]
    const owner = hungOwner({
      recorded: true,
      members: async () => group,
      kill: async () => released(group, [survivor]),
      describe: async (pids) => `listed ${pids.join(", ")}`,
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(printed()).toContain(`listed ${group.join(", ")}`)
    expect((failure as Error).message).toBe(
      `Process browser processes outlived SIGKILL: ${survivor}\nlisted ${survivor}`,
    )
    expect(String((failure as Error).cause)).toContain("did not settle during teardown")
    expect(owner.stopped).toBe(false)
  }, 15_000)

  test("a killed process that never finishes exiting fails teardown at the exit cap", async () => {
    const owner = hungOwner({
      recorded: true,
      members: async () => [4242],
      kill: async () => released([4242], [4242]),
      describe: async (pids) => `listed ${pids.join(", ")}`,
      exitWatch: noExitWatch,
      exiting: async (pids) => Array.from(pids),
    })
    const wait = { killMs: 50, exitingMs: 300 }
    const failure = await stopBrowserResource(new Set([owner]), owner, 50, wait).catch(caught)
    expect((failure as Error).message).toBe(
      "Process browser processes did not finish exiting after SIGKILL: 4242\nlisted 4242",
    )
    expect(owner.stopped).toBe(false)
  })

  /**
   * A process table whose leader is gone, leaving orphan 4242 in its group. Each exit-watch poll
   * returns the next of `rounds`, repeating the last; `inExit` lists the processes already in exit.
   */
  function orphanTree(
    rounds: readonly (() => Promise<GroupExitRound>)[],
    { listing, inExit = [] }: { listing?: () => Promise<string>; inExit?: readonly number[] } = {},
  ) {
    let polls = 0
    let signals = 0
    let exitReads = 0
    let inFlight = 0
    let overlapped = false
    const orphan = 4242
    const tree: BrowserProcessTree = {
      recorded: true,
      members: async () => [orphan],
      kill: async () => {
        signals++
        throw new UnprovenGroupError(4200, [orphan])
      },
      describe: async (pids) =>
        listing
          ? listing()
          : `    PID    PPID    PGID STAT WCHAN    ELAPSED COMMAND\n  ${pids.join(",")}       1    4200 ILl  do_exit       12 WPEWebProcess`,
      exitWatch: () => ({
        poll: async () => {
          const round = rounds[Math.min(polls, rounds.length - 1)]
          polls++
          if (!round) throw new Error("orphanTree needs a round")
          overlapped ||= inFlight > 0
          inFlight++
          try {
            return await round()
          } finally {
            inFlight--
          }
        },
      }),
      exiting: async (pids) => {
        exitReads++
        return pids.filter((pid) => inExit.includes(pid))
      },
    }
    return {
      tree,
      signals: () => signals,
      polls: () => polls,
      exitReads: () => exitReads,
      overlapped: () => overlapped,
    }
  }
  const running = async (): Promise<GroupExitRound> => ({ running: [4242], settled: false })
  /** The round after the last member left: empty, but only the next one settles. */
  const emptied = async (): Promise<GroupExitRound> => ({ running: [], settled: false })
  const settled = async (): Promise<GroupExitRound> => ({ running: [], settled: true })
  /** Repeats `round` until `ms` from now, then steps through `after`, repeating its last. */
  const until = (
    ms: number,
    round: () => Promise<GroupExitRound>,
    after: readonly (() => Promise<GroupExitRound>)[],
  ) => {
    const end = performance.now() + ms
    let step = 0
    return () => {
      if (performance.now() < end) return round()
      const next = after[Math.min(step++, after.length - 1)]
      if (!next) throw new Error("until needs a round after")
      return next()
    }
  }
  const orphanFailure = (tree: BrowserProcessTree, wait: ExitWait) => {
    const owner = hungOwner(tree)
    const failure = stopBrowserResource(new Set([owner]), owner, 50, wait).then(
      () => new Error("teardown did not fail"),
      (error: unknown) => error as Error,
    )
    return { owner, failure }
  }
  test("an orphan group that empties within the grace confirms teardown unsignalled", async () => {
    const { tree, signals, exitReads } = orphanTree([running, running, emptied, settled])
    const owner = hungOwner(tree)
    await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 5000 })
    expect(owner.stopped).toBe(true)
    expect([signals(), exitReads()]).toEqual([1, 0])
    expect(printed()).toContain("its group emptied without a signal (4242 were left)")
  })
  test("an orphan still running past the grace fails teardown with its listing", async () => {
    const { tree, signals, exitReads } = orphanTree([running])
    const { owner, failure } = orphanFailure(tree, { graceMs: 300, exitingMs: 60_000 })
    const error = await failure
    const message = error.message
    expect(String(error.cause)).toContain("did not settle during teardown")
    expect(message).toContain("Process browser orphans did not exit within 300 ms")
    expect(message).toContain("Browser leader 4200 is gone, so processes 4242")
    expect(message).toContain("4242       1    4200 ILl  do_exit")
    expect([owner.stopped, signals(), exitReads()]).toEqual([false, 1, 1])
  })
  test("an orphan already in exit when the grace ends gets until the exit cap to finish", async () => {
    // The last member leaves after the grace: one empty round, then the settled one.
    const { tree, signals, polls, exitReads } = orphanTree(
      [until(600, running, [emptied, settled])],
      { inExit: [4242] },
    )
    const owner = hungOwner(tree)
    await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 100, exitingMs: 10_000 })
    expect([owner.stopped, signals(), exitReads()]).toEqual([true, 1, 1])
    expect(polls()).toBeGreaterThan(2)
    expect(printed()).toContain("4242 are already exiting after the 100 ms grace")
    expect(printed()).toContain("its group emptied without a signal (4242 were left)")
  })
  test("an orphan that stays in exit past the exit cap still fails teardown", async () => {
    const { tree } = orphanTree([running], { inExit: [4242] })
    const { owner, failure } = orphanFailure(tree, { graceMs: 100, exitingMs: 400 })
    const message = (await failure).message
    expect(message).toContain("Process browser orphans did not finish exiting within 400 ms")
    expect(message).toContain("still running: 4242")
    expect(owner.stopped).toBe(false)
  })
  test("one orphan not in exit when the grace ends gets no extension", async () => {
    const both = async (): Promise<GroupExitRound> => ({ running: [4242, 4343], settled: false })
    const { tree, exitReads } = orphanTree([both], { inExit: [4242] })
    const { owner, failure } = orphanFailure(tree, { graceMs: 100, exitingMs: 60_000 })
    const message = (await failure).message
    expect(message).toContain("Process browser orphans did not exit within 100 ms")
    expect(message).toContain("still running: 4242, 4343")
    expect([owner.stopped, exitReads()]).toEqual([false, 1])
  })
  test("the caller's deadline caps the exit wait", async () => {
    const { tree } = orphanTree([running], { inExit: [4242] })
    const deadline = performance.now() + 2000
    const { owner, failure } = orphanFailure(tree, { graceMs: 100, exitingMs: 60_000, deadline })
    const message = (await failure).message
    const waited = Number(/did not finish exiting within (\d+) ms/.exec(message)?.[1])
    expect(waited).toBeGreaterThan(100)
    expect(waited).toBeLessThanOrEqual(2000)
    expect(owner.stopped).toBe(false)
  })
  test("a fence set after the stop began still caps its exit wait", async () => {
    // A cleanup that starts while an earlier stop is already waiting sets its fence later.
    const { tree } = orphanTree([running], { inExit: [4242] })
    let fence = Infinity
    const wait = fencedExitWait(() => fence, { graceMs: 100, exitingMs: 60_000 })
    const { owner, failure } = orphanFailure(tree, wait)
    await Bun.sleep(150)
    fence = performance.now() + 2000
    const message = (await failure).message
    const waited = Number(/did not finish exiting within (\d+) ms/.exec(message)?.[1])
    expect(waited).toBeGreaterThan(100)
    expect(waited).toBeLessThan(60_000)
    expect(owner.stopped).toBe(false)
  }, 15_000)
  test("a poll still running when the grace ends is the exit wait's first round", async () => {
    // The watch's quiet rounds prove the group empty only when its polls do not overlap.
    const slow = async (): Promise<GroupExitRound> => {
      await Bun.sleep(300)
      return { running: [4242], settled: false }
    }
    const { tree, polls, overlapped } = orphanTree([slow, emptied, settled], { inExit: [4242] })
    const owner = hungOwner(tree)
    await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 100, exitingMs: 10_000 })
    expect([owner.stopped, overlapped(), polls()]).toEqual([true, false, 3])
  })
  test("a pending SIGKILL must cover every thread still outside do_exit", () => {
    // Field 31 is the thread's pending mask, in decimal. Use a name with spaces and a closing parenthesis.
    const held = (pending: number) => `7 (Bun) Pool) D ${"0 ".repeat(27)}${pending} 0 0`
    const killed = held(256)
    const otherSignal = held(512)
    expect(inExit("", [killed, undefined])).toBe(true)
    expect(inExit("SigPnd:\t0000000000000100\n", [killed, otherSignal])).toBe(false)
    expect(inExit("ShdPnd:\t8000000000000100\n", [otherSignal])).toBe(true)
    expect(inExit("ShdPnd:\t8000000000000200\n", [otherSignal])).toBe(false)
  })
  test("a core dump, exited threads and vanished threads count as leaving", () => {
    const task = (state: string, flags: number) =>
      `4242 (WPEWebProcess) ${state} 1 4200 4200 0 -1 ${flags} 0 0 0 0 0 0 0 0 20 0 3 0 12345`
    const PF_EXITING = 0x4
    const PF_POSTCOREDUMP = 0x8
    const PF_FORKNOEXEC = 0x40
    const dumping = "Name:\tWPEWebProcess\nCoreDumping:\t1\n"
    const live = "Name:\tWPEWebProcess\nCoreDumping:\t0\n"
    expect(inExit(dumping, [task("I", PF_FORKNOEXEC), task("D", PF_FORKNOEXEC)])).toBe(true)
    // Threads waiting for a core dump sleep in do_exit with PF_POSTCOREDUMP, before PF_EXITING.
    expect(inExit(live, [task("I", PF_POSTCOREDUMP), task("Z", PF_EXITING)])).toBe(true)
    expect(inExit(live, [task("Z", PF_EXITING), task("I", PF_EXITING)])).toBe(true)
    // A thread that is gone has exited.
    expect(inExit(live, [undefined, task("I", PF_EXITING)])).toBe(true)
    expect(inExit(live, [])).toBe(true)
    expect(inExit(live, [task("Z", PF_EXITING), task("S", PF_FORKNOEXEC)])).toBe(false)
    expect(inExit(live, [task("S", PF_FORKNOEXEC)])).toBe(false)
  })
  linuxTest("a running process is not in exit and a vanished one is", async () => {
    // Above the largest pid_max, so no process has it.
    const gone = 2 ** 22 + 1
    expect(await new LaunchedBrowserProcesses().exiting([process.pid, gone])).toEqual([gone])
  })
  /** `/proc` as a process in exit shows it, so only a failed read can make it count as running. */
  const exitingProc: ProcReader = {
    file: async (path) =>
      path.endsWith("/status") ? "CoreDumping:\t0\n" : "7 (WPE) Z 1 7 7 0 -1 12 0 0",
    directory: async () => ["7"],
  }
  const failing = (code: string) => async (): Promise<never> => {
    throw Object.assign(new Error(code), { code })
  }
  test("a process whose state cannot be read counts as still running, and a gone one does not", async () => {
    expect(await exitingAmong([7], { proc: exitingProc })).toEqual([7])
    const { file, directory } = exitingProc
    const threadFails = (code: string): ProcReader["file"] => {
      const fail = failing(code)
      return (path) => (path.endsWith("/stat") ? fail() : file(path))
    }
    const readers = (code: string): ProcReader[] => [
      { file: failing(code), directory },
      { file, directory: failing(code) },
      { file: threadFails(code), directory },
    ]
    const found = (code: string) =>
      Promise.all(readers(code).map((proc) => exitingAmong([7], { proc })))
    expect(await found("EACCES")).toEqual([[], [], []])
    expect(await found("EMFILE")).toEqual([[], [], []])
    expect(await found("ENOENT")).toEqual([[7], [7], [7]])
    expect(await found("ESRCH")).toEqual([[7], [7], [7]])
  })
  test("a read of a process's state that never finishes ends as still running", async () => {
    // Only process 8's reads hang; process 7 is still reported.
    const proc: ProcReader = {
      ...exitingProc,
      file: (path) => (path.startsWith("/proc/8/") ? never<string>() : exitingProc.file(path)),
    }
    expect(await exitingAmong([7, 8], { proc, limitMs: 50 })).toEqual([7])
  })
  test("the grace is a deadline: a pause past it cannot reach a later settled round", async () => {
    // The first round still runs; the poll pause is longer than the grace, so the settled second
    // round can only be read after the deadline.
    const { tree, polls } = orphanTree([running, settled])
    const owner = hungOwner(tree)
    const failure = await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 25 }).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser orphans did not exit within 25 ms")
    expect([owner.stopped, polls()]).toEqual([false, 1])
  })
  test("the grace also bounds an inventory that never finishes", async () => {
    const { tree } = orphanTree([never<GroupExitRound>])
    const owner = hungOwner(tree)
    const failure = await stopBrowserResource(new Set([owner]), owner, 50, { graceMs: 50 }).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser orphans did not exit within 50 ms")
    expect(owner.stopped).toBe(false)
  })
  test("the caller's signal ends the orphan wait long before its grace", async () => {
    // A listing that never finishes must not hold a cancelled teardown either.
    const { tree } = orphanTree([running], { listing: never<string> })
    const owner = hungOwner(tree)
    const cancel = new AbortController()
    const stopping = stopBrowserResource(new Set([owner]), owner, 50, {
      graceMs: 600_000,
      signal: cancel.signal,
    }).catch((error: unknown) => error)
    await Bun.sleep(100)
    cancel.abort("caller deadline")
    const failure = await stopping
    expect(String(failure)).toContain(
      "Process browser orphan wait was cancelled before its 600000 ms grace ended",
    )
    expect(String(failure)).toContain("still running: 4242")
    expect(String(failure)).toContain("process listing skipped: teardown was cancelled")
    expect(owner.stopped).toBe(false)
  }, 15_000)

  test("a failed signal fails teardown with the hang as its cause", async () => {
    const owner = hungOwner({
      recorded: true,
      members: async () => [process.pid],
      kill: async () => {
        throw new Error("Cannot send SIGKILL to 1: errno 1")
      },
      describe: async () => "unsignalable",
      exitWatch: noExitWatch,
      exiting: async () => [],
    })
    const failure = await stopBrowserResource(new Set([owner]), owner, 50).catch(
      (error: unknown) => error,
    )
    expect(String(failure)).toContain("Process browser SIGKILL failed: Cannot send SIGKILL")
    expect(String((failure as Error).cause)).toContain("did not settle during teardown")
    expect(owner.stopped).toBe(false)
  })
})

for (const [name, engine] of [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
] as const)
  linuxTest.skipIf(!existsSync(engine.executablePath()))(
    `a ${name} launch records the browser's whole process group`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wclose-"))
      const { creation, processes } = launchTracked(
        name,
        { headless: true, env: { ...process.env, TMPDIR: root } },
        (options) => engine.launchPersistentContext(join(root, "profile"), options),
      )
      await guarded(async () => {
        const context = await creation
        await navigateTestPage(await context.newPage(), "about:blank")
        expect(processes.recorded).toBe(true)
        expect((await processes.members()).length).toBeGreaterThan(1)
        await confirmGone(await processes.kill(), "browser processes outlived SIGKILL")
        expect(await processes.members()).toEqual([])
      }, [
        // Only processes still proven to be this browser's are signalled; none remain on success.
        async () => confirmGone(await processes.kill(), "browser processes outlived SIGKILL"),
        // Playwright rejects a close after the browser was killed; it must still settle.
        () =>
          settledWithin(
            creation.then((context) => context.close()),
            "context close",
          ),
        () => rmSync(root, { recursive: true, force: true }),
      ])
    },
    KILLED_BROWSER_TEST_MS,
  )

for (const [name, engine] of [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
] as const)
  linuxTest.skipIf(!existsSync(engine.executablePath()))(
    `a ${name} launch never calls the host's session bus`,
    async () => {
      const root = mkdtempSync(join(tmpdir(), "wclose-"))
      // A bus that accepts connections and never answers: a browser that called it would wait for
      // its replies until the test's cap.
      let connections = 0
      const bus = Bun.listen({
        unix: join(root, "bus"),
        socket: {
          open: () => {
            connections++
          },
          data: () => {},
        },
      })
      const { creation, processes } = launchTracked(
        name,
        {
          headless: true,
          env: { ...process.env, TMPDIR: root, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus.unix}` },
        },
        (options) => engine.launchPersistentContext(join(root, "profile"), options),
      )
      await guarded(async () => {
        const context = await creation
        await navigateTestPage(await context.newPage(), "about:blank")
        expect(connections).toBe(0)
        await confirmGone(await processes.kill(), "browser processes outlived SIGKILL")
      }, [
        async () => confirmGone(await processes.kill(), "browser processes outlived SIGKILL"),
        () =>
          settledWithin(
            creation.then((context) => context.close()),
            "context close",
          ),
        () => bus.stop(true),
        () => rmSync(root, { recursive: true, force: true }),
      ])
    },
    KILLED_BROWSER_TEST_MS,
  )

/** Direct children of this process: Playwright starts each browser as one. */
function children(): number[] {
  const text = readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8")
  return text.split(" ").filter(Boolean).map(Number)
}

/** Stops a WebKit that `open` launched, so it never answers a close, then runs `close`. */
async function closeStoppedWebKit<Opened>(
  open: (lifecycle: BrowserRunnerLifecycle) => Promise<{ context: BrowserContext; opened: Opened }>,
  close: (lifecycle: BrowserRunnerLifecycle, opened: Opened) => Promise<void>,
): Promise<void> {
  const errors = spyOn(console, "error").mockImplementation(() => {})
  const root = mkdtempSync(join(tmpdir(), "wclose-"))
  const lifecycle = new BrowserRunnerLifecycle(60_000, 1000, undefined, "caller")
  let leader: BrowserLeader | undefined
  await guarded(async () => {
    await lifecycle.init(root)
    const before = new Set(children())
    const { context, opened } = await open(lifecycle)
    await navigateTestPage(await context.newPage(), "about:blank")
    const launched = children().filter((pid) => !before.has(pid))
    expect(launched).toHaveLength(1)
    leader = await leaderAt(launched[0]!)
    if (!leader) throw new Error(`${launched[0]} does not lead its own process group`)
    // A stopped MiniBrowser tree never answers Playwright's graceful close.
    const stopped = await signalGroup(leader, "SIGSTOP")
    stopped.release()
    expect(stopped.pids.length).toBeGreaterThan(1)
    await close(lifecycle, opened)
    const output = errors.mock.calls.map((call) => call.join(" ")).join("\n")
    expect(output).toContain("did not settle during teardown; its processes:")
    expect(output).toContain("MiniBrowser")
    expect(output).toContain("SIGKILL stopped ")
    expect(await liveInGroup(leader.pid)).toEqual([])
  }, [
    // Only processes still proven to be this browser's are signalled; none remain on success.
    async () =>
      leader && confirmGone(await signalGroup(leader, "SIGKILL"), "WebKit outlived SIGKILL"),
    () => settledWithin(lifecycle.close(), "runner teardown"),
    () => errors.mockRestore(),
    () => rmSync(root, { recursive: true, force: true }),
  ])
}

const webkitTest = linuxTest.skipIf(!existsSync(webkit.executablePath()))

webkitTest(
  "a WebKit whose close hangs is killed and the runner's teardown completes",
  () =>
    closeStoppedWebKit(
      async (lifecycle) => {
        const profile = await lifecycle.directory(lifecycle.scratch, "profile-")
        return { context: await lifecycle.persistent("webkit", profile), opened: undefined }
      },
      (lifecycle) => lifecycle.close(),
    ),
  KILLED_BROWSER_TEST_MS,
)

webkitTest(
  "a WebKit whose close hangs is killed by closeBrowser, while its context's own close stays pending",
  () =>
    closeStoppedWebKit(
      async (lifecycle) => {
        const browser = await lifecycle.launch("webkit")
        const context = await browser.newContext()
        return { context, opened: { browser, context } }
      },
      async (lifecycle, { browser, context }) => {
        await expect(closeWithinLimit(context, 1000)).rejects.toThrow("did not close within")
        await lifecycle.closeBrowser(browser)
      },
    ),
  KILLED_BROWSER_TEST_MS,
)

describe("closeWithinLimit", () => {
  test("a close that never settles fails, and the error names the file that asked for it", async () => {
    const never = { close: () => new Promise<void>(() => {}) }
    const failure = await closeWithinLimit(never, 10).catch(caught)
    expect(String(failure)).toContain("did not close within 10 ms")
    expect((failure as Error).stack).toContain("browser-close-escalation.test.ts")
  })

  test("a close that settles keeps its own outcome", async () => {
    await closeWithinLimit({ close: () => Promise.resolve() })
    const rejected = closeWithinLimit({ close: () => Promise.reject(new Error("already closed")) })
    await expect(rejected).rejects.toThrow("already closed")
  })
})
