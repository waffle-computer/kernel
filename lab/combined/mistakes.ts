/**
 * Mistakes that the scripts did not show, each with what must hold instead. Usage: bun mistakes.ts
 */
import { readAnyExec } from "../abi/exec-json.ts"
import { type BlockingImport, Jspi, jspiPlacement, newSeat, parkPlacement, Restart, type Seat } from "../abi/placement.ts"
import { LEAVE } from "../abi/trap.ts"
import { Stat } from "../abi/calls.ts"
import { Access, Guest, SignalMode, Whence, writeByteString } from "../abi/wire.ts"
import { Head, LOCK_OWNER, LOCK_WAITERS, PAGE } from "../files/src/shared/layout.ts"
import { SharedStore, SIZE_MOST } from "../files/src/shared/shared-store.ts"
import { KeptLock, type Locks } from "../files/src/shared/web-locks.ts"
import { Errno, newStat, OpenFlag, ROOT_INO, SOURCE_WORDS } from "../files/src/store.ts"
import { TIME_NOW } from "../files/src/time.ts"
import { auditFiles } from "./audit.ts"
import { Device } from "./devices.ts"
import { boot } from "./check.ts"
import { sh } from "./driver.ts"
import { Files } from "./files.ts"
import { Kernel } from "./kernel/kernel.ts"
import { F, P, PAGE_OWNER, PIPE_BUF, PIPE_BYTES, WOULD_BLOCK } from "./kernel/layout.ts"
import { kernelLayout, newMemory } from "./kernel/memory.ts"
import { chmodOpen, truncatePath } from "./more-calls.ts"
import { installNow, SystemImage } from "./system-image.ts"
import { Task } from "./task.ts"

const results: Record<string, boolean> = {}
const USR1 = 10
const TERM = 15
const FULL = new Uint8Array(PIPE_BYTES)
/** A kernel without a file store. */
function bare(): Kernel {
  const at = kernelLayout()
  return new Kernel(newMemory(at), at, 0)
}
const refused = (work: () => unknown): boolean => {
  try {
    work()
    return false
  } catch {
    return true
  }
}
{
  const at = kernelLayout()
  const memory = newMemory(at)
  results["nobody can use a store before it knows whether its files are saved"] = refused(() => new Files(memory, at, PAGE_OWNER + 1))
  SharedStore.format(memory, at, true)
  results["and everybody can afterwards"] = new Files(memory, at, PAGE_OWNER + 1).isDurable
}
const readAll = (n: number): Uint8Array => new Uint8Array(n)

{
  const kernel = bare()
  const slot = kernel.createHost(0)
  const pid = kernel.proc(slot, P.Pid)
  kernel.dispose(slot, USR1, SignalMode.HANDLE as number, false)
  kernel.critical(slot, 1)
  kernel.kill(pid, USR1)
  kernel.kill(pid, TERM)
  results["nothing is delivered and nothing kills while signals are deferred"] = !kernel.deliverable(slot) && kernel.proc(slot, P.Kill) === 0
  kernel.critical(slot, -1)
  results["a fatal signal that came meanwhile ends the process afterwards"] = kernel.proc(slot, P.Kill) === TERM
  results["a handled one is due once"] = kernel.deliverable(slot) && kernel.claimSignal(slot) === USR1 && kernel.claimSignal(slot) === 0
}

/** Who is awake after `taken` bytes left a full pipe that two writers wait for. */
function writers(first: number, second: number, taken: number): readonly [boolean, boolean] {
  const kernel = bare()
  const slot = kernel.createHost(0)
  const pair = kernel.pipe(slot, false) as readonly [number, number]
  const pipe = kernel.fileWord(kernel.file(slot, pair[0]), F.Object)
  kernel.writePipe(slot, pipe, false, FULL)
  const waiting = [first, second].map((size) => {
    const child = kernel.fork(slot)
    if (kernel.writePipe(child, pipe, false, readAll(size)) !== WOULD_BLOCK) throw new Error("there was room")
    return { child, seen: kernel.proc(child, P.Wake) }
  })
  kernel.readPipe(slot, pipe, false, readAll(taken))
  return waiting.map(({ child, seen }) => kernel.proc(child, P.Wake) !== seen) as unknown as readonly [boolean, boolean]
}
results["one byte of room wakes a writer of one byte"] = writers(1, 1, 1)[0]
results["it does not wake writers that need more"] = !writers(100, 2 * PIPE_BUF, 1).includes(true)
results["a writer of 100 bytes goes on after 100"] = writers(100, 2 * PIPE_BUF, 100)[0]
results["a large writer goes on after PIPE_BUF"] = writers(2 * PIPE_BUF, 2 * PIPE_BUF, PIPE_BUF)[0]

/** A Worker that was marked wins the lock once more, and somebody notes that they wait just as it gives the lock back. */
function endedWithLock(): number {
  const layout = kernelLayout()
  const memory = newMemory(layout)
  const ended = 3
  new Kernel(memory, layout, PAGE_OWNER).condemn(ended)
  const { load } = Atomics
  let noted = false
  const noting = (words: Int32Array, at: number): number => {
    const seen = load(words, at)
    if (noted || at !== (Head.LOCK as number) || (seen & LOCK_OWNER) !== ended + 1) return seen
    noted = true
    Atomics.or(words, at, LOCK_WAITERS)
    return seen
  }
  Object.assign(Atomics, { load: noting })
  try {
    new Kernel(memory, layout, ended).lock()
  } catch {
    // It is told to stop.
  } finally {
    Object.assign(Atomics, { load })
  }
  if (!noted) throw new Error("nobody noted anything")
  return Atomics.load(new Int32Array(memory, layout.base * Int32Array.BYTES_PER_ELEMENT), Head.LOCK)
}
results["a Worker that is being ended gives the lock back, whoever begins to wait for it"] = endedWithLock() === 0

/** One lock of a browser. It is free as soon as the page is suspended, and the page is told later. All it is told comes in order. */
class LateLocks implements Locks {
  private told = Promise.resolve()
  private isFree = true
  private lose = (): void => {}
  private tell<T>(work: () => T): Promise<Awaited<T>> {
    const next = this.told.then(() => Bun.sleep(1)).then(work)
    this.told = next.then(() => {}, () => {})
    return next as Promise<Awaited<T>>
  }
  request<T>(_: string, { ifAvailable = false }: LockOptions, use: (lock: Lock | null) => T): Promise<Awaited<T>> {
    const isMine = this.isFree
    if (ifAvailable) return this.tell(() => use(isMine ? ({} as Lock) : null))
    this.isFree = false
    return new Promise((resolve, reject) => {
      this.lose = () => void this.tell(() => reject(new DOMException("the page was suspended", "AbortError")))
      void this.tell(() => void Promise.resolve(use({} as Lock)).then(resolve as (value: Awaited<T>) => void, reject))
    })
  }
  suspend(): void {
    this.isFree = true
    this.lose()
  }
}
{
  const locks = new LateLocks()
  const kept = new KeptLock(locks, "page")
  await kept.held
  results["a page that has its lock did not lose it"] = !(await kept.wasAway(0))
  locks.suspend()
  const isToldYet = kept.changes > 0
  results["a page that lost its lock knows that before it is told"] = (await kept.wasAway(0)) && !isToldYet
  await kept.held
  locks.suspend()
  const count = kept.changes
  while (kept.changes === count) await Bun.sleep(0)
  // It asks for the lock again now. A Worker that starts here finds it free, and says so when the page has it again.
  const before = kept.changes
  await kept.held
  results["a page that was without its lock when a Worker started knows that when it has it again"] = await kept.wasAway(before)
}

/** What `exec` reads when the program's path lies at `path`. The record begins with that address. */
function execWithPathAt(path: number): string | number {
  const guest = new Guest()
  guest.bind(new WebAssembly.Memory({ initial: 1 }))
  const record = 64
  writeByteString("/bin/x\0", guest.bytes, path)
  guest.view.setUint32(record, path, true)
  const request = readAnyExec(guest, record, 12)
  return typeof request === "number" ? request : request.executable
}
results["a program starts wherever its path lies in memory"] = Array.from({ length: 256 }, (_, i) => execWithPathAt(0x200 + i)).every((path) => path === "/bin/x")

// `bash` waits until it is compiled. Meanwhile a shell that is ready looks up other programs.
const together = await boot()
await sh(together, ":")
const both = await Promise.all([sh(together, "echo $BASH", { argv: ["/usr/bin/bash", "-c", "echo $BASH"] }), sh(together, "clear; which clear")])
results["programs that start while theirs is compiled each get their own"] = both[0].out === "/usr/bin/bash\n"
if (both[0].status !== 0) console.log(JSON.stringify(both))

// A signal that comes while libc puts itself together after a fork is handled when it is done, and once.
const lines: string[] = []
const host = await boot((line) => void lines.push(line))
const { calls, kernel } = host
{
  const { files } = calls
  const task = new Task(kernel.createHost(0), 0)
  const cut = (path: string, size: number): string => {
    const errno = truncatePath(calls, task, 0, path, size)
    const handle = files.open(ROOT_INO, path, OpenFlag.READ, 0)
    const bytes = new Uint8Array(16)
    const text = new TextDecoder("latin1").decode(bytes.subarray(0, files.read(handle, bytes, 0)))
    files.close(handle)
    return errno === 0 ? text : `errno ${errno}`
  }
  files.putNow("/tmp/of-group-3", new TextEncoder().encode("own bytes"))
  files.chown(ROOT_INO, "/tmp/of-group-3", 0, 3)
  results["a file that is cut by its name keeps its own bytes"] = cut("/tmp/of-group-3", 3) === "own"
  results["and a program of the system image keeps the program's"] = cut("/usr/bin/clear", 4) === "\0asm"
  const pages = 40
  const other = files.open(ROOT_INO, "/tmp/other", OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
  files.write(other, new Uint8Array(pages * PAGE).fill(5), 0)
  const large = files.open(ROOT_INO, "/tmp/large", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
  const one = new Uint8Array(PAGE).fill(1)
  const wrote = [SIZE_MOST, 6 * 2 ** 30, SIZE_MOST - 4].map((position) => {
    files.seek(large, position, Whence.SET, false)
    return files.writeNext(large, one)
  })
  results["a program cannot write past what a file can hold"] = JSON.stringify(wrote) === JSON.stringify([-Errno.FBIG, -Errno.FBIG, 4])
  const kept = new Uint8Array(pages * PAGE)
  results["and hurts no other file when it tries"] = files.read(other, kept, 0) === kept.length && kept.every((byte) => byte === 5)
  for (const handle of [other, large]) files.close(handle)
}
{
  // The kernel looks up nothing on the way to a file that is open, so it must say itself for whom it changes one.
  const { files } = calls
  const task = new Task(kernel.createHost(0), 0)
  kernel.setProc(task.slot, P.Uid, 7)
  const change = (path: string): readonly number[] => {
    const fd = calls.open(task, 0, path, true, 0, Access.READ, 0, 0)
    files.actFor(0, 0)
    const mode = chmodOpen(calls, task, fd, 0o777)
    files.actFor(0, 0)
    return [mode, calls.setTimes(task, fd, 5n, 5n), calls.setTimes(task, fd, TIME_NOW, TIME_NOW)]
  }
  files.actFor(0, 0)
  files.putNow("/tmp/of-user-0", new Uint8Array(1))
  files.putNow("/tmp/of-user-7", new Uint8Array(1))
  files.actFor(0, 0)
  files.chown(ROOT_INO, "/tmp/of-user-0", 0, 0)
  files.chown(ROOT_INO, "/tmp/of-user-7", 7, 7)
  results["a user cannot change the rights and times of somebody else's open file"] = JSON.stringify(change("/tmp/of-user-0")) === JSON.stringify([-Errno.PERM, -Errno.PERM, -Errno.ACCES])
  results["and can change those of an own one"] = JSON.stringify(change("/tmp/of-user-7")) === "[0,0,0]"
}
{
  const { files } = calls
  const task = new Task(kernel.createHost(0), 0)
  const [stored, piped] = [new Stat(), new Stat()]
  calls.fstat(task, calls.open(task, 0, "/tmp/of-group-3", true, 0, Access.READ, 0, 0), stored)
  calls.fstat(task, (kernel.pipe(task.slot, false) as readonly [number, number])[0], piped)
  results["a pipe is on another device than a file, which can have the same number"] = piped.dev !== stored.dev

  const handle = files.open(ROOT_INO, "/tmp/large", OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.READ, 0o644)
  files.truncate(handle, SIZE_MOST - 3)
  kernel.update(() => files.setAppend(handle, true))
  const written = [files.writeNext(handle, new Uint8Array(5)), files.writeNext(handle, new Uint8Array(5))]
  results["a write stops where the longest file ends, and the next one says so"] = written[0] === 3 && written[1] === -Errno.FBIG && files.size(handle) === SIZE_MOST
  files.close(handle)
  files.unlink(ROOT_INO, "/tmp/large")
}
{
  // `cp -p` and `tar` give a new program the date of the old one.
  const { files } = calls
  const dated = (): void => {
    const handle = files.open(ROOT_INO, "/tmp/program", OpenFlag.WRITE, 0)
    files.utimes(handle, 1n, 1n)
    files.close(handle)
  }
  await sh(host, "cp /usr/bin/cat /tmp/program")
  dated()
  const before = await sh(host, "echo old | /tmp/program")
  await sh(host, "cat /usr/bin/execs >/tmp/program")
  dated()
  const after = await sh(host, "/tmp/program show new")
  results["a program that was replaced is not run again, although it has the same date"] = before.out === "old\n" && after.out.startsWith("3 [/tmp/program] [show] [new]")
}
{
  // A file of the volume names its program by what the bytes are. The next page may have others, in another order.
  const { files } = calls
  const { entries } = host.image
  const next = new SystemImage({ entries: entries.filter(({ name }) => name !== "execs").toReversed(), bytes: new SharedArrayBuffer(0) })
  for (const name of ["cat", "execs"]) files.link(ROOT_INO, `/usr/bin/${name}`, ROOT_INO, `/tmp/my-${name}`)
  const programAt = (path: string): string | number => {
    const stat = newStat()
    const errno = files.stat(ROOT_INO, path, true, stat)
    return errno || (stat.aux === 0 ? "its own" : (page.entries[page.find(stat.source)]?.name ?? "nobody's"))
  }
  let page = host.image
  const names = (): string => ["/tmp/my-cat", "/usr/bin/cat", "/tmp/my-execs", "/usr/bin/execs"].map(programAt).join()
  const before = names()
  page = next
  installNow(files, next)
  const after = names()
  page = host.image
  installNow(files, page)
  results["a file of a program stays that program when the page has others, and is none that the page does not have"] = before === "cat,cat,execs,execs" && after === `cat,cat,nobody's,${-Errno.NOENT}`
  results["and a program that comes back is there again"] = names() === before

  // As after a release with main's kernel, which brings a program's contents into the volume when it first runs.
  await sh(host, "cp /usr/bin/dash /tmp/my-dash")
  const started = await sh(host, "echo from it", { argv: ["/tmp/my-dash", "-c", "echo from it"] }).catch((error: unknown) => ({ out: String(error) }))
  results["the first program may have its contents in the volume"] = started.out === "from it\n" && programAt("/tmp/my-dash") === "its own"
  files.unlink(ROOT_INO, "/tmp/my-dash")

  files.imageFile("/tmp/elsewhere", new Int32Array(SOURCE_WORDS).fill(7), 100)
  const read = await sh(host, "ls /tmp/elsewhere; cat /tmp/elsewhere; echo $?; echo more >>/tmp/elsewhere; echo $?; /tmp/elsewhere; echo $?")
  results["what the page does not know cannot be read, added to or run"] = read.out === "/tmp/elsewhere\n1\n2\n126\n" && read.err.includes("I/O error")
  const emptied = await sh(host, "echo own >/tmp/elsewhere; cat /tmp/elsewhere")
  results["but it can be replaced"] = emptied.out === "own\n" && programAt("/tmp/elsewhere") === "its own"
  files.device("/dev/null", Device.NULL)
  files.unlink(ROOT_INO, "/tmp/elsewhere")
  const wrong = auditFiles(kernel, files).concat(kernel.audit())
  results["nothing is lost or used twice after all this"] = wrong.length === 0
  if (!Object.values(results).every(Boolean)) console.log(before, after, JSON.stringify([read, emptied, wrong]))
}
{
  // The signal that ends a process comes after its call has decided to wait, and before that notes the wake count.
  const ended = (): { seat: Seat<Task>; spec: BlockingImport; sleeps: (p: Task) => boolean } => {
    const task = new Task(kernel.createHost(0), 0)
    const call = (): number => {
      kernel.kill(kernel.proc(task.slot, P.Pid), TERM)
      return kernel.blockUntil(task.slot)
    }
    return {
      seat: newSeat(task),
      spec: { call, interrupted: call, restart: Restart.SYS, arity: 1 },
      sleeps: ({ slot }) => kernel.proc(slot, P.Wake) === kernel.parkedAt,
    }
  }
  /** Stands for a sleep that nothing ends. */
  const ASLEEP = new Error("it sleeps on")
  const fall = (sleeps: boolean): void => {
    if (sleeps) throw ASLEEP
  }
  const suspended = ended()
  const waiting = jspiPlacement<Task>(calls, async (p) => fall(suspended.sleeps(p))).blocking(suspended.seat, suspended.spec)
  const why = await Jspi.promising(waiting)().catch((error: unknown) => error)
  results["a program that is ended just before it waits leaves"] = why === LEAVE
  const parked = ended()
  const parking = parkPlacement<Task>(calls, (p) => fall(parked.sleeps(p))).blocking(parked.seat, parked.spec) as () => number
  let whyParked: unknown
  try {
    parking()
  } catch (error) {
    whyParked = error
  }
  results["also where waiting stops its Worker"] = whyParked === LEAVE
}
const resume = calls.forkResume.bind(calls)
let injected = 0
Object.assign(calls, {
  forkResume: (p: Parameters<typeof resume>[0]) => {
    if (p.forkResult > 0 && injected++ === 0) kernel.kill(p.pid, USR1)
    return resume(p)
  },
})
lines.length = 0
const { out } = await sh(host, `trap 'echo caught' USR1; ( : ); echo after`)
const at = (what: RegExp): number[] => lines.flatMap((line, i) => (what.test(line) ? [i] : []))
const claimed = at(/ claim\(.*\) = 10\n/)
const unlocked = at(new RegExp(` signal\\(0, ${SignalMode.CRITICAL_EXIT_DISPATCH}\\) = 0\\n`))
results["the shell's trap ran once"] = out === "caught\nafter\n"
results["and its handler only after libc had unlocked"] = claimed.length === 1 && unlocked.some((line) => line < claimed[0]!)
if (!Object.values(results).every(Boolean)) console.log(JSON.stringify({ out, claimed, unlocked }), lines.filter((line) => /signal|claim|fork/.test(line)).join("").slice(0, 3000))

console.log(JSON.stringify(results, null, 1))
process.exit(Object.values(results).every(Boolean) ? 0 : 1)
