/** Ports between a page and its programs, in a real browser. The other ends are in the hands of the programs' scripts. */
import { startWith } from "../../../../../kernel/page/api/start.ts"
import { coreIn } from "../../../../../kernel/page/system.ts"
import { startSystem } from "../../../../../kernel/page/own/machine.ts"
import type { ConnectedProgram } from "../../../../../kernel/page/types/programs.ts"
import type { Locks } from "../../../../../store/disk/web-locks.ts"
import { ADAPTERS } from "../../../adapters/folder.ts"
import { STOPPED } from "../boot/tools.ts"
import { ENV, type PageCase, Place, sleep, textOf } from "../case.ts"
import { until, withOptions } from "../catalog/cases.ts"
import { addScripts, bytesAt, CANNOT_START, endOf, moduleOf, REFUSED } from "./cases.ts"

type Connect = (program: ConnectedProgram) => void
const JS = "/usr/bin/js"
/** Longer than a program whose Worker was ended could go on: Chromium gives a script that computes two seconds. */
const SETTLE_MS = 300
/** A page that waits without a turn of its event loop gives up after this. */
export const PATIENCE_MS = 20_000
/** Long enough for a start that needs nothing from the page. */
export const BUSY_MS = 800
/** Seconds, and longer than that. */
const LASTS_S = 3
/** So many programs are ended, one after the other. Nearly all of them are in the middle of a call then, see `SLOW_ANSWERS`. */
const ENDED_READERS = 4
const LONG_FILE = "/work/long"
const LONG_FILE_KB = 640
/** Long enough for a program that has just begun to come to its reads. */
const READS_BY_MS = 50
/** The words of a buffer that a case shares with its programs. */
export const Word = { Go: 0, Done: 1, Answer: 2, COUNT: 4 } as const
export const sharedWords = (): Int32Array =>
  new Int32Array(new SharedArrayBuffer(Word.COUNT * Int32Array.BYTES_PER_ELEMENT))
/** Keeps the page from its event loop, as a long task does. */
export function block(ms: number, isOver: () => boolean = () => false): void {
  const end = performance.now() + ms
  while (!isOver() && performance.now() < end);
}
const endOfAll = (programs: readonly ConnectedProgram[]): Promise<void> =>
  until(() => programs.every(({ ended }) => ended.aborted))

/** Says what the page has said, with the first message that waits in its port. */
const REPEATS = `return new Promise((done) => {
  os.port.onmessage = ({ data }) => done(os.write(data + "\\n"))
})`
/** Tells the page that it runs, and never ends. */
const SAYS_SO = "os.port.postMessage(1); return new Promise(() => {})"
/** Counts for ever, in memory that the page has given it. */
const COUNTS = `return new Promise(() => {
  os.port.onmessage = ({ data: words }) => { for (;;) Atomics.add(words, 0, 1) }
})`
/** Asks nobody whether the page can keep up. Not without end, because Safari could take all memory before the page hears of the first. */
const FLOODS = "for (let i = 0; i < 1e5; i++) os.port.postMessage(1); for (;;);"
/** The page ends such a program when it has heard so many. */
const ENOUGH = 100
/** More than a page hears before the program that sent them is gone. */
const LAST_WORDS = 1000
const SAYS_MUCH = `for (let i = 0; i < ${LAST_WORDS}; i++) os.port.postMessage(i)`
/** An adapter whose program is heard before its first instruction. */
const GREETING = "export default (guest, lane) => (lane.port.postMessage(0), { imports: {} })"
/** Waits for the output of a child that has none. The child outlives it. */
const READS = `const { pid, fd } = os.start("exec sleep 1000")
os.port.postMessage(0)
os.finish(pid, fd)`
/** Reads a file for ever, 64 KiB at a time. */
const READS_ON = `os.port.postMessage(0); for (;;) os.read("${LONG_FILE}")`
/** Ends once the page says so. */
const STAYS = "os.port.postMessage(0); return new Promise((done) => (os.port.onmessage = done))"
/** Has a child that the page hears of. Neither ends by itself. */
const FIRST = `const { pid, fd } = os.start("exec js -e 'os.port.postMessage(0); return new Promise(() => {})'")
os.finish(pid, fd)`
/** Starts a program when the page says so, and lets it be. */
const STARTS_LATER = `return new Promise((done) => {
  os.port.onmessage = ({ data: words }) => {
    Atomics.wait(words, ${Word.Go}, 0)
    const { pid, fd } = os.start("exec js -e 0")
    done(os.finish(pid, fd))
  }
})`
/** Starts a program, ends it once the page has heard of it, and tells how it ended. */
const KILLS = `return new Promise((done) => {
  os.port.onmessage = ({ data: words }) => {
    const { pid, fd } = os.start("exec js -e 0")
    Atomics.wait(words, ${Word.Go}, 0)
    os.kill(pid, 9)
    words[${Word.Answer}] = os.finish(pid, fd).status
    Atomics.store(words, ${Word.Done}, 1)
    done()
  }
})`
/** Has a child that writes to its memory and talks to it without the page. Says what it got. */
const PARENT = `return (async () => {
  const { pid, fd } = os.start("exec js /tmp/child.js")
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true })
  const words = new Int32Array(memory.buffer)
  const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
  const { port1, port2: port } = new MessageChannel()
  os.port.onmessage = () => os.port.postMessage({ to: pid, message: { memory, module, port } }, [port])
  const said = await new Promise((done) => (port1.onmessage = ({ data }) => done(data)))
  Atomics.store(words, 0, 1)
  Atomics.notify(words, 0)
  os.write(words[1] + " " + said + " " + os.finish(pid, fd).out)
})()`
const CHILD = `return new Promise((done) => {
  os.port.postMessage({ to: 0 })
  os.port.onmessage = async ({ data: { memory, module, port } }) => {
    const words = new Int32Array(memory.buffer)
    words[1] = module instanceof WebAssembly.Module ? 42 : 1
    port.postMessage("directly")
    await Atomics.waitAsync(words, 0, 0).value
    done(os.write("from the child\\n"))
  }
})`
/** So many programs start, each in a Worker that looks for the page's lock while the page is without it. */
const THEFTS = 4
/** A page gives up a Worker that says nothing for 20 seconds. This is longer than one such wait, and shorter than the runner's limit. */
const THEFTS_MS = 50_000
/** Stops a Worker before its first step, until the page's lock is away. */
const STOPS = `const stops = new Int32Array(new SharedArrayBuffer(4))
postMessage({ stops })
Atomics.wait(stops, 0, 0)`
/** Ends a Worker from inside when the page says so, as the browser can. The scripts of a program have no `close`. */
const ENDS = `const end = close.bind(self)
addEventListener("message", (event) => {
  if (!event.data?.ends) return
  event.stopImmediatePropagation()
  end()
})`
/**
 * In the Worker that answers programs: a call on a stack that can wait, such as a long read, is made at once, and then it takes this
 * much longer until its program has the answer.
 */
const SLOW_ANSWERS = `const make = WebAssembly.promising
WebAssembly.promising = (call) => {
  const made = make(call)
  return (...args) => {
    const answer = made(...args)
    for (const end = performance.now() + 5; performance.now() < end;);
    return answer
  }
}`
/** Longer than the page needs to hear that a Worker is gone, and to end a system. */
const LOST_MS = 10_000
/** Wants to be heard by everybody, as whoever has a child. */
const STRANGER = `for (let to = 1; to < 200; to++) os.port.postMessage({ to, pid: to, parentPid: to, message: {} })`

/** What the Worker for a program says first, here. */
interface Said {
  readonly stops?: Int32Array
  readonly otherLocks?: true
  readonly lives?: true
}
/** What became of one Worker, as a case that hangs tells it. */
const Stage = {
  Silent: "has said nothing",
  Begun: "has begun and is held before its first step",
  Looks: "looks for the page's lock, which is away",
  Looked: "has looked in vain, and the page is to have its lock again",
  Over: "has looked in vain, and the page has its lock again",
  Found: "has found the page's lock, which should have been away",
  EndedSilent: "was ended before it said anything",
  EndedLooking: "was ended before it had looked",
} as const
type AfterLook = typeof Stage.Looked | typeof Stage.Found
interface Theft {
  readonly begins: Promise<Int32Array>
  readonly looks: Promise<AfterLook>
  /** The page has ended it. */
  readonly ended: Promise<void>
  stage: (typeof Stage)[keyof typeof Stage]
}
/**
 * The browser's locks and the Workers for programs, as in Safari when it suspends a page. The page's lock is taken away each time
 * that a Worker begins, and the page asks for it again only when the Worker has looked for it. A browser may be as slow.
 */
class Thefts {
  /** The page's lock. */
  name = ""
  /** For each Worker, in the order in which the page made them. */
  private readonly thefts: Theft[] = []
  private isStopped = false
  /** Settled when the page may ask for it. */
  private away = Promise.resolve()
  /** The page has it again. */
  private back = (): void => {}
  /** One after the other. The page has its lock when it is settled. */
  private last = Promise.resolve()
  private readonly script = moduleOf(
    `import "${moduleOf(STOPS)}"\nimport "${location.origin}/runner.js"`,
  )
  private readonly locks: Locks = {
    request: async <T>(
      name: string,
      options: LockOptions,
      use: (lock: Lock | null) => T,
    ): Promise<Awaited<T>> => {
      if (name !== this.name || options.ifAvailable)
        return navigator.locks.request(name, options, use)
      await this.away
      return navigator.locks.request(name, options, (lock) => {
        this.back()
        return use(lock)
      })
    },
  }
  readonly start = startWith(async () => ({
    startMachine: (_, onError, life, supplies) => {
      const { sources } = life.plan
      return startSystem(
        { sources, core: coreIn(sources), locks: this.locks },
        onError,
        life,
        supplies,
      )
    },
  }))
  /** So many Workers have looked in vain. */
  get looked(): number {
    return this.count(Stage.Looked) + this.count(Stage.Over)
  }
  /** So many found the lock although it was stolen for them. */
  get found(): number {
    return this.count(Stage.Found)
  }
  /** So many said nothing until the page gave them up. WebKit made such a one in CI, and nobody knows why. */
  get silent(): number {
    return this.count(Stage.EndedSilent)
  }
  private count(stage: Theft["stage"]): number {
    return this.thefts.filter((theft) => theft.stage === stage).length
  }
  readonly runner = (): Worker => {
    const worker = new Worker(this.script, { type: "module" })
    const begins = Promise.withResolvers<Int32Array>()
    const looks = Promise.withResolvers<AfterLook>()
    const ended = Promise.withResolvers<void>()
    const theft: Theft = {
      begins: begins.promise,
      looks: looks.promise,
      ended: ended.promise,
      stage: Stage.Silent,
    }
    this.thefts.push(theft)
    worker.addEventListener("message", (event: MessageEvent<Said | undefined>) => {
      const { stops, otherLocks, lives } = event.data ?? {}
      if (otherLocks) looks.resolve(Stage.Looked)
      if (lives) looks.resolve(Stage.Found)
      if (!stops) return
      // The kernel doesn't know this message.
      event.stopImmediatePropagation()
      theft.stage = Stage.Begun
      begins.resolve(stops)
    })
    const terminate = worker.terminate.bind(worker)
    worker.terminate = () => {
      if (theft.stage === Stage.Silent) theft.stage = Stage.EndedSilent
      ended.resolve()
      terminate()
    }
    this.last = this.last.then(() => this.steal(theft))
    return worker
  }
  private async steal(theft: Theft): Promise<void> {
    const { begins, looks, ended } = theft
    // From one that was ended nothing comes any more, and the next one must not wait for it.
    const stops = await Promise.race([begins, ended])
    if (!stops || this.isStopped) return
    const hasLooked = Promise.race([looks, ended.then(() => Stage.EndedLooking)])
    this.away = hasLooked.then(() => {})
    // Asking whether somebody has it is not enough: a browser says so too while the page only waits for it behind somebody who looks.
    const isBack = new Promise<void>((resolve) => (this.back = resolve))
    // Whoever steals it gives it back at once, so it is free.
    await navigator.locks.request(this.name, { steal: true }, () => {})
    theft.stage = Stage.Looks
    Atomics.store(stops, 0, 1)
    Atomics.notify(stops, 0)
    theft.stage = await hasLooked
    await isBack
    if (theft.stage === Stage.Looked) theft.stage = Stage.Over
  }
  /** Also for the Worker that waits for the next program. */
  over(): Promise<void> {
    return this.last
  }
  /** The runtime is about to end, and its lock doesn't come back. */
  stop(): void {
    this.isStopped = true
  }
  describe(): string {
    return this.thefts.map(({ stage }, i) => `Worker ${i} ${stage}`).join("; ")
  }
}

/** So long a port that went on to a program stays here after its end, see `kernel/lane/sent-ports.ts`. */
const KEPT_MS = 1000
/** As the guide has it: a program and its own child can send each other whatever a port takes. */
class Family {
  private readonly programs = new Map<number, { program: ConnectedProgram; sent: MessagePort[] }>()
  /** Who sent something to whom. */
  readonly passed: (readonly [from: number, to: number])[] = []
  readonly connect: Connect = (program) => {
    const { programs } = this
    const { pid, parentPid, process, port, ended } = program
    const sent: MessagePort[] = []
    programs.set(pid, { program, sent })
    ended.addEventListener("abort", () => {
      port.close()
      if (programs.get(pid)?.program === program) programs.delete(pid)
      setTimeout(() => sent.splice(0), KEPT_MS)
    })
    port.onmessage = ({ data, ports }: MessageEvent<{ to: number; message?: unknown }>) => {
      const child = programs.get(data.to)
      if (data.to === 0) return programs.get(parentPid)?.program.port.postMessage(pid)
      if (child?.program.parent !== process) return
      this.passed.push([pid, data.to])
      child.program.port.postMessage(data.message, [...ports])
      child.sent.push(...ports)
    }
  }
}

const startCases: readonly PageCase[] = [
  {
    name: "a program has its port before its first instruction, and the page knows from the kernel which one it is",
    right: [true, true, "undefined"],
    async got(place) {
      const told: string[] = []
      const programs: ConnectedProgram[] = []
      await addScripts(place, JS, {
        connect(program) {
          const { pid, parentPid, port } = program
          programs.push(program)
          // Meanwhile the adapter is loaded, and only the port is missing.
          block(SETTLE_MS)
          told.push(`${pid} ${parentPid}`)
          port.postMessage(told.at(-1))
        },
      })
      await addScripts(place, "/usr/bin/plain")
      const { out } = await place.sh(
        `js -e '${REPEATS}' > /tmp/said & echo "$! $$"; wait; cat /tmp/said`,
      )
      // Its parent is the page, which is none of them.
      await place.runtime.run(JS, ["-e", REPEATS])
      const isOfPage = programs.every(({ pid }) => pid !== programs[1]!.parentPid)
      const plain = await place.sh("plain -e 'os.write(String(os.port))'")
      return [out === `${told[0]}\n${told[0]}\n`, isOfPage, plain.out]
    },
  },
  {
    name: "after an `exec` the page gets another port of the same process, once the first program has ended",
    right: ["starts", "ends", "starts", "ends", true],
    async got(place) {
      const order: string[] = []
      const programs: ConnectedProgram[] = []
      const connect: Connect = (program) => {
        programs.push(program)
        order.push("starts")
        program.ended.addEventListener("abort", () => order.push("ends"))
      }
      const { runtime } = place
      runtime.registerAdapter("nothing", `/${ADAPTERS}/nothing.js`, { connect })
      const source = (): Promise<Uint8Array> => bytesAt("/programs/dash.wasm")
      runtime.registerProgram("/usr/bin/shell", { adapter: "nothing", source })
      const again = "echo $$; exec /usr/bin/shell -c 'echo $$'"
      const { stdout } = await runtime.run("/usr/bin/shell", ["-c", again], { env: ENV })
      await endOfAll(programs)
      const said = programs.map(({ pid }) => `${pid}\n`).join("")
      return [...order, textOf(stdout.bytes) === said]
    },
  },
  {
    name: "a program starts although the browser has just taken the page's lock away, as Safari does to a page that it suspends",
    right: ["0\n".repeat(THEFTS), true, []],
    async got(place) {
      const heard: string[] = []
      const onError = (error: unknown): void => void heard.push(String(error))
      const thefts = new Thefts()
      const { runner, start } = thefts
      await place.runtime.dispose()
      const own = new Place({ onError, workers: { runner } }, start)
      let step = "the first command"
      const work = async (): Promise<unknown> => {
        await own.sh("true")
        thefts.name = await lockOfPage()
        await addScripts(own, JS)
        let said = ""
        for (let i = 0, more = 1; i < THEFTS; i++) {
          step = `program ${i + 1} of ${THEFTS}`
          const { silent } = thefts
          const { out } = await own.sh("js -e 0; echo $?")
          // Its Worker never began. That says nothing about the lock, so one more program may start instead.
          if (out !== "0\n" && thefts.silent > silent && more-- > 0) i--
          else said += out
        }
        step = "the Worker for the next program"
        await thefts.over()
        return [said, thefts.looked >= THEFTS && thefts.found === 0, heard]
      }
      try {
        return await inTime(work(), THEFTS_MS, () => `${step} did not end: ${thefts.describe()}`)
      } finally {
        thefts.stop()
        await own.runtime.dispose()
      }
    },
  },
  {
    name: "a `connect` that throws fails the start, and `onError` says why",
    right: [REFUSED, `${CANNOT_START}\n`, true],
    async got(place) {
      const heard: string[] = []
      const onError = (error: unknown): void => void heard.push(String(error))
      return withOptions(place, { onError }, async (own) => {
        await addScripts(own, JS, {
          connect() {
            throw new Error("not today")
          },
        })
        const ends = [await endOf(own, JS), (await own.sh("js -e 0 2> /dev/null; echo $?")).out]
        await until(() => heard.length === 2)
        return [...ends, heard.every((text) => text.endsWith("failed: Error: not today"))]
      })
    },
  },
]
/** Answers as `work` does, or fails after `ms` with what `why` says then. */
async function inTime<T>(work: Promise<T>, ms: number, why: () => string): Promise<T> {
  const late = Promise.withResolvers<never>()
  const timer = setTimeout(() => late.reject(new Error(why())), ms)
  try {
    return await Promise.race([work, late.promise])
  } finally {
    clearTimeout(timer)
  }
}
/** The one that a page has for as long as its runtime lives. The names of its Workers' locks are longer and begin with it. */
async function lockOfPage(): Promise<string> {
  const { held = [] } = await navigator.locks.query()
  const names = held.map(({ name }) => String(name)).filter((name) => name.startsWith("page-"))
  const [shortest] = names.toSorted((one, other) => one.length - other.length)
  if (!shortest) throw new Error("the page has no lock")
  return shortest
}
const shareCases: readonly PageCase[] = [
  {
    name: "a program shares memory, a module and a port with its child, and nobody else gets between them",
    right: ["42 directly from the child\n", true],
    async got(place) {
      const { filesystem } = place.runtime
      const { connect, passed } = new Family()
      await addScripts(place, JS, { connect })
      const files = { parent: PARENT, child: CHILD, stranger: STRANGER }
      for (const [name, text] of Object.entries(files))
        await filesystem.writeFile(`/tmp/${name}.js`, text)
      const { out } = await place.sh(
        `cd /tmp; for i in 1 2 3; do js stranger.js; done & js parent.js & echo $! > pid; wait
        for i in 1 2 3; do js stranger.js; done`,
      )
      const parent = Number(await filesystem.readText("/tmp/pid"))
      return [out, passed.length === 1 && passed[0]![0] === parent]
    },
  },
  {
    name: "a page ends a program that floods it, and hears nothing more from it",
    right: [ENOUGH, "137\n"],
    async got(place) {
      const programs: ConnectedProgram[] = []
      let heard = 0
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          program.port.onmessage = () => {
            if (++heard === ENOUGH) program.kill()
          }
        },
      })
      // The command itself goes on.
      const { out } = await place.sh(`js -e '${FLOODS}'; echo $?`)
      await endOfAll(programs)
      return [heard, out]
    },
  },
  {
    name: "a page that disposes the runtime hears nothing more from a program that floods it",
    right: 1,
    async got(place) {
      let heard = 0
      let disposed: Promise<void> | undefined
      await addScripts(place, JS, {
        connect({ port }) {
          port.onmessage = () => {
            heard++
            disposed ??= place.runtime.dispose()
          }
        },
      })
      await place.runtime.run(JS, ["-e", FLOODS]).catch(() => {})
      await disposed
      await sleep(SETTLE_MS)
      return heard
    },
  },
  {
    name: "a page hears all that a program has sent before it ended by itself",
    right: LAST_WORDS,
    async got(place) {
      const programs: ConnectedProgram[] = []
      let heard = 0
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          program.port.onmessage = () => void heard++
        },
      })
      await place.runtime.run(JS, ["-e", SAYS_MUCH])
      await endOfAll(programs)
      await until(() => heard >= LAST_WORDS)
      for (const { port } of programs) port.close()
      return heard
    },
  },
  {
    name: "a page that ends a program ends its process, although that runs another program by now",
    right: "137\n",
    async got(place) {
      const { runtime } = place
      const programs: ConnectedProgram[] = []
      runtime.registerAdapter("greeting", moduleOf(GREETING), {
        connect(program) {
          programs.push(program)
          program.port.onmessage = () => {
            // The program needs nothing from the page for its `exec`.
            block(BUSY_MS)
            program.kill()
          }
        },
      })
      const source = (): Promise<Uint8Array> => bytesAt("/programs/dash.wasm")
      runtime.registerProgram("/usr/bin/shell", { adapter: "greeting", source })
      const { out } = await place.sh(`shell -c 'exec sleep ${LASTS_S}'; echo $?`)
      await endOfAll(programs)
      return out
    },
  },
  {
    name: "a page ends one program in the middle of a call, and the shell that started it goes on",
    right: "137\n",
    async got(place) {
      const programs: ConnectedProgram[] = []
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          program.port.onmessage = () => program.kill()
        },
      })
      // The child stays in the command's tree, so the command ends with the shell.
      const { out } = await place.sh(`js -e '${READS}'; echo $?`, { onLeaderExit: "stop" })
      await endOfAll(programs)
      return out
    },
  },
  {
    name: "a page ends programs in the middle of their reads, and another one goes on",
    right: ["137 ".repeat(ENDED_READERS), "exited 0"],
    got(place) {
      const lanes = moduleOf(
        `import "${moduleOf(SLOW_ANSWERS)}"\nimport "${location.origin}/lane-worker.js"`,
      )
      return withOptions(place, { workers: { lanes } }, async (own) => {
        const { runtime } = own
        await own.sh(`head -c ${LONG_FILE_KB}k /dev/zero > ${LONG_FILE}`)
        const programs: ConnectedProgram[] = []
        const stays = Promise.withResolvers<void>()
        await addScripts(own, JS, {
          connect(program) {
            const isFirst = programs.push(program) === 1
            const end = (): void => void setTimeout(() => program.kill(), READS_BY_MS)
            program.port.onmessage = isFirst ? () => stays.resolve() : end
          },
        })
        const other = runtime.run(JS, ["-e", STAYS])
        await stays.promise
        let statuses = ""
        for (let i = 0; i < ENDED_READERS; i++) {
          const { exit } = await runtime.run(JS, ["-e", READS_ON])
          statuses += `${exit!.status} `
        }
        programs[0]!.port.postMessage(0)
        const { exit } = await other
        await endOfAll(programs)
        return [statuses, `${exit!.kind} ${exit!.code}`]
      })
    },
  },
]
/** Runs a program that counts, and answers how far it comes after its end. `end` ends it. */
async function countsOn(
  place: Place,
  end: (running: ReturnType<Place["runtime"]["spawn"]>) => Promise<unknown>,
): Promise<readonly [hasCounted: boolean, more: number]> {
  const words = sharedWords()
  const programs: ConnectedProgram[] = []
  await addScripts(place, JS, {
    connect(program) {
      programs.push(program)
      program.port.postMessage(words)
    },
  })
  const running = place.runtime.spawn(JS, ["-e", COUNTS])
  await until(() => Atomics.load(words, 0) > 0)
  await end(running)
  await endOfAll(programs)
  const last = Atomics.load(words, 0)
  await sleep(SETTLE_MS)
  return [last > 0, Atomics.load(words, 0) - last]
}
const endCases: readonly PageCase[] = [
  {
    name: "a program writes to no shared memory after its `ended`, although SIGKILL found it computing",
    right: [true, 0],
    got: (place) => countsOn(place, (running) => running.kill()),
  },
  {
    name: "the same when the page disposes the runtime",
    right: [true, 0],
    got: (place) =>
      countsOn(place, (running) => {
        running.result.catch(() => {})
        return place.runtime.dispose()
      }),
  },
  {
    name: "a page that ends process number 1 ends the whole system",
    right: [STOPPED, 2],
    async got(place) {
      const programs: ConnectedProgram[] = []
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          // It is the child that sends something.
          program.port.onmessage = () => programs[0]!.kill()
        },
      })
      const { result } = await place.runtime.boot(JS, { args: ["-e", FIRST], env: ENV })
      const outcome = await result
      await endOfAll(programs)
      return [outcome, programs.length]
    },
  },
  {
    name: "the same before process number 1 has its port",
    right: [STOPPED, 1],
    async got(place) {
      const programs: ConnectedProgram[] = []
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          program.kill()
        },
      })
      const { result } = await place.runtime.boot(JS, { args: ["-e", FIRST], env: ENV })
      const outcome = await result
      await endOfAll(programs)
      return [outcome, programs.length]
    },
  },
  {
    name: "a system ends when the browser ends the Worker of its process number 1",
    right: { kind: "init-exited", exit: { kind: "signaled", code: 9, status: 128 + 9 } },
    async got(place) {
      const workers: Worker[] = []
      const script = moduleOf(`import "${moduleOf(ENDS)}"\nimport "${location.origin}/runner.js"`)
      const runner = (): Worker => {
        const worker = new Worker(script, { type: "module" })
        workers.push(worker)
        return worker
      }
      return withOptions(place, { workers: { runner } }, async (own) => {
        const runs = Promise.withResolvers<void>()
        await addScripts(own, JS, {
          connect({ port }) {
            port.onmessage = () => runs.resolve()
          },
        })
        const { result } = await own.runtime.boot(JS, { args: ["-e", SAYS_SO], env: ENV })
        await runs.promise
        // The first program has the first Worker. The next one waits for another program.
        workers[0]!.postMessage({ ends: true })
        return inTime(result, LOST_MS, () => "the result of the system stays open")
      })
    },
  },
  {
    name: "a program that is killed while it waits for its port is over before the page has a turn",
    right: [true, 128 + 9, 2],
    async got(place) {
      const words = sharedWords()
      const programs: ConnectedProgram[] = []
      let isOver = false
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          if (programs.length === 1) return program.port.postMessage(words)
          Atomics.store(words, Word.Go, 1)
          Atomics.notify(words, Word.Go)
          block(PATIENCE_MS, () => Atomics.load(words, Word.Done) === 1)
          isOver = Atomics.load(words, Word.Done) === 1
        },
      })
      await place.runtime.run(JS, ["-e", KILLS], { env: ENV })
      await endOfAll(programs)
      return [isOver, words[Word.Answer], programs.length]
    },
  },
  {
    name: "a page that disposes the runtime when it hears of a program ends that one too",
    right: [1, true],
    async got(place) {
      const programs: ConnectedProgram[] = []
      let disposed: Promise<void> | undefined
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          disposed = place.runtime.dispose()
        },
      })
      await place.runtime.run(JS, ["-e", "return new Promise(() => {})"]).catch(() => {})
      await disposed
      await endOfAll(programs)
      return [programs.length, true]
    },
  },
  {
    name: "a page that has disposed the runtime hears of no program that waits for its port",
    right: 1,
    async got(place) {
      const words = sharedWords()
      const programs: ConnectedProgram[] = []
      // Then the shell is there, which only the page could bring later.
      await place.sh("true")
      await addScripts(place, JS, {
        connect(program) {
          programs.push(program)
          program.port.postMessage(words)
        },
      })
      const running = place.runtime.run(JS, ["-e", STARTS_LATER], { env: ENV })
      await until(() => programs.length > 0)
      // The other one's Worker is loading, and needs the page for that.
      await sleep(BUSY_MS)
      // Then it starts without the page, and asks it for a port that it can't give now.
      Atomics.store(words, Word.Go, 1)
      Atomics.notify(words, Word.Go)
      block(BUSY_MS)
      // The question waits in the page's event loop, and the end of all programs must not throw it away.
      place.runtime.onDispose(() => sleep(SETTLE_MS))
      const disposed = place.runtime.dispose()
      await running.catch(() => {})
      await disposed
      await endOfAll(programs)
      return programs.length
    },
  },
]
export const portCases = startCases.concat(shareCases, endCases)
