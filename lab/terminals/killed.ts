/**
 * Ends a Worker at every step of a change to a terminal, an epoll, a socket, the way out of the system, a lock, a FIFO or a file that is watched. Afterwards the tables must be whole, what
 * others see must be all of the change or nothing, and those who live on must go on. Usage: killed.ts [PART OF A NAME...]
 */
import { addedTo, auditAdded, watchesFor } from "./install.ts"
import { FdFlag, Open } from "../abi/wire.ts"
import { auditFiles } from "../combined/audit.ts"
import { CombinedCalls } from "../combined/calls.ts"
import { AT_CWD, idle } from "../combined/core/world.ts"
import { Files } from "../combined/files.ts"
import { Kernel, Ready } from "../combined/kernel/kernel.ts"
import { Access, F, FILE_ACCESS, G, P, PAGE_OWNER, PROC_BASE, T, WOULD_BLOCK } from "../combined/kernel/layout.ts"
import { kernelLayout, newMemory } from "../combined/kernel/memory.ts"
import { SystemImage } from "../combined/system-image.ts"
import { Task } from "../combined/task.ts"
import { Change } from "../files/src/shared/witness.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { FileType, OpenFlag, ROOT_INO } from "../files/src/store.ts"
import { Ctl, EpollBit } from "./kernel/epoll.ts"
import { LockKind, LockMode, type LockRequest } from "./kernel/locks.ts"
import { Watching, WATCHING_BASE } from "./kernel/rows.ts"
import { Domain, newAddress, SocketType } from "./kernel/sockets.ts"
import { Master, newRead } from "./kernel/tty.ts"
import { ALL_CHANGES, Bit, Event, EVENT_BYTES, InotifyState } from "./kernel/watches.ts"
import { watchPath } from "./watch-calls.ts"

const READ_WRITE = (Access.Read | Access.Write) << FILE_ACCESS
const READ_AND_WRITE = Access.Read | Access.Write
const VICTIM = 0
const SURVIVOR = 1
const PORT = 700
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const at = kernelLayout({ pages: 64 })
/** Every world starts on the same memory, emptied. */
const memory = newMemory(at)
const nothing = new SystemImage({ entries: [], bytes: new SharedArrayBuffer(0) })

class SteppedFiles extends Files {
  step: (() => void) | undefined
  protected override set(address: number, value: number): void {
    super.set(address, value)
    this.step?.()
  }
  protected override mark(count: number): void {
    super.mark(count)
    this.step?.()
  }
}
/** A Worker with one program. */
interface Caller {
  readonly kernel: Kernel
  readonly files: Files
  readonly calls: CombinedCalls
  readonly task: Task
}
function newCaller(worker: number, step?: () => void): Caller {
  const kernel = new Kernel(memory, at, worker)
  const files = new SteppedFiles(memory, at, worker + 1)
  const calls = new CombinedCalls(kernel, files, nothing, idle)
  kernel.chaos = files.step = step
  const slot = kernel.createHost(worker)
  calls.enter(slot, ROOT_INO, "/")
  return { kernel, files, calls, task: new Task(slot, kernel.proc(slot, P.Pid)) }
}
class World {
  readonly words: Int32Array
  /** The Worker that ends, another one, and the page. */
  readonly victim: Kernel
  readonly survivor: Kernel
  readonly page: Kernel
  readonly dies: number
  readonly lives: number
  /** The same two with their system calls. */
  readonly ending: Caller
  readonly living: Caller
  private step: (() => void) | undefined
  constructor() {
    new Int32Array(memory).fill(0)
    SharedStore.format(memory, at, false)
    this.ending = newCaller(VICTIM, () => this.step?.())
    this.living = newCaller(SURVIVOR)
    this.victim = this.ending.kernel
    this.survivor = this.living.kernel
    this.page = new Kernel(memory, at, PAGE_OWNER)
    const files = new Files(memory, at, PAGE_OWNER + 1)
    this.page.handles = files
    watchesFor(this.page, files)
    this.words = this.page.words
    this.dies = this.ending.task.slot
    this.lives = this.living.task.slot
  }
  /** Opens a file at the root, and answers its descriptor. */
  open({ calls, task }: Caller, name: string, access: number, flags = 0): number {
    return calls.open(task, AT_CWD, name, true, access & Access.Write && flags === 0 ? Open.CREAT : 0, access, flags, 0o600)
  }
  /** How often the survivor was woken. */
  get woken(): number {
    return this.words[PROC_BASE + this.lives * P.WORDS + P.Wake]!
  }
  /** A terminal that the page draws, with a process of the survivor as its session. */
  terminal(): { terminal: number; file: number } {
    const { survivor, lives } = this
    const { terminals } = addedTo(survivor)
    const terminal = survivor.update(() => terminals.create(Master.PAGE, 24, 80))
    const child = survivor.fork(lives)
    survivor.setsid(child)
    const fd = survivor.update(() => terminals.open(child, terminal, READ_WRITE, 0, true))
    return { terminal, file: survivor.file(child, fd) }
  }
  shown(terminal: number): string {
    const into = new Uint8Array(65536)
    return decoder.decode(into.subarray(0, addedTo(this.page).terminals.look(terminal, into)))
  }
  typed(file: number): string {
    const into = new Uint8Array(4096)
    const count = addedTo(this.survivor).terminals.read(this.lives, file, true, into, newRead())
    return count < 0 ? "" : decoder.decode(into.subarray(0, count))
  }
  /** Runs `work` on the victim and lets it end after `steps` changes of a word. False when it was over before. */
  async kill(work: () => void, steps: number): Promise<boolean> {
    const { victim, words, page } = this
    const { tables } = this
    let left = steps
    let image: Int32Array | undefined
    this.step = () => {
      if (--left === 0) image = words.slice(0, tables)
    }
    work()
    this.step = undefined
    if (!image) return false
    // Nothing after that moment has happened. Nobody else ran in between.
    words.set(image)
    await page.recover(VICTIM)
    return true
  }
  /** Everything but the bytes of files. */
  private get tables(): number {
    return at.base + at.page
  }
  audit(): string[] {
    return this.page.audit().concat(auditAdded(this.page), auditFiles(this.page, this.living.files))
  }
}

interface Heard {
  readonly watch: number
  readonly mask: number
  readonly name: string
}
/** Hears of changes to files, for the survivor. */
class Listener {
  private readonly inotify: number
  constructor(private readonly caller: Caller) {
    this.inotify = caller.kernel.update(() => this.watches.open(InotifyState.PAGE))
  }
  private get watches() {
    return addedTo(this.caller.kernel).watches!
  }
  watch(path: string, mask: number): number {
    const { files, kernel } = this.caller
    return kernel.update(() => watchPath(files, this.watches, this.inotify, ROOT_INO, path, mask))
  }
  hear(): Heard[] {
    const heard: Heard[] = []
    const into = new Uint8Array(65536)
    const words = new Int32Array(into.buffer)
    for (let count: number; (count = this.caller.kernel.update(() => this.watches.takeFor(this.inotify, into))) > 0; )
      for (let at = 0; at < count; at += EVENT_BYTES + words[at / 4 + Event.NameBytes]!) {
        const name = into.subarray(at + EVENT_BYTES, at + EVENT_BYTES + words[at / 4 + Event.NameBytes]!)
        heard.push({ watch: words[at / 4]!, mask: words[at / 4 + Event.Mask]!, name: decoder.decode(name).replace(/\0+$/, "") })
      }
    return heard
  }
}
/** The files below the root that are there after `heard`, when there were none before. */
function told(heard: readonly Heard[]): string[] {
  let names: string[] = []
  /** What a directory took along, below it. */
  let moving: string[] = []
  for (const { mask, name } of heard) {
    if (mask & (Change.CREATED | Change.MOVED_TO)) names.push(name)
    if (mask & Change.MOVED_TO) names.push(...moving.map((path) => name + path))
    if (!(mask & (Change.DELETED | Change.MOVED_FROM))) continue
    moving = names.filter((path) => path.startsWith(`${name}/`)).map((path) => path.slice(name.length))
    names = names.filter((path) => path !== name && !path.startsWith(`${name}/`))
  }
  return names.toSorted()
}
function filesBelow(files: Files, dir = ROOT_INO, above = ""): string[] {
  const names: string[] = []
  const directories: (readonly [number, string])[] = []
  const handle = files.open(dir, ".", OpenFlag.DIRECTORY | OpenFlag.READ, 0)
  files.readdir(handle, 0, (name, ino, type) => {
    if (name === "." || name === "..") return true
    names.push(above + name)
    if (type === FileType.DIR) directories.push([ino, `${above}${name}/`])
    return true
  })
  files.close(handle)
  return names.concat(directories.flatMap(([ino, path]) => filesBelow(files, ino, path))).toSorted()
}
/** As many unread events as fit, or a few less. */
function fill({ files }: Caller, less: number): void {
  const names = ["a", "b"].map((letter) => letter.repeat(255))
  files.mkdir(ROOT_INO, names[0]!, 0o755)
  // Two of these take 544 bytes, and there is room for eight blocks.
  for (let turn = 0; turn < Math.floor(65528 / 272) * 4 - less; turn++) files.rename(ROOT_INO, names[turn % 2]!, ROOT_INO, names[(turn + 1) % 2]!)
}

/** Prepares a world, and answers what the victim does and what must hold when it is gone. */
type Case = (world: World) => { readonly act: () => void; readonly after: () => string | undefined }
const wanted = (what: string, got: unknown, ...allowed: readonly unknown[]): string | undefined =>
  allowed.some((each) => JSON.stringify(each) === JSON.stringify(got)) ? undefined : `${what} is ${JSON.stringify(got)}, not one of ${JSON.stringify(allowed)}`

const CASES: Record<string, Case> = {
  "a line that the page typed": (world) => {
    const { terminal, file } = world.terminal()
    // The page finds the lock taken, so the victim carries the note out when it drops it.
    world.victim.lock()
    addedTo(world.page).terminals.type(terminal, encoder.encode("abc\n"))
    return {
      act: () => world.victim.commit(),
      after: () => wanted("the line", world.typed(file), "abc\n") ?? wanted("its echo", world.shown(terminal), "abc\r\n"),
    }
  },
  "a new window size": (world) => {
    const { terminal } = world.terminal()
    world.victim.lock()
    addedTo(world.page).terminals.askSize(terminal, 30, 100)
    return {
      act: () => world.victim.commit(),
      after: () => wanted("the size and the notes", [addedTo(world.page).terminals.get(terminal, T.Rows), addedTo(world.page).terminals.get(terminal, T.Columns), world.words[G.Notes]], [30, 100, 0]),
    }
  },
  "a hangup": (world) => {
    const { terminal, file } = world.terminal()
    world.victim.lock()
    addedTo(world.page).terminals.askEnd(terminal)
    return {
      act: () => world.victim.commit(),
      after: () => {
        const { terminals } = addedTo(world.survivor)
        const ends = terminals.read(world.lives, file, true, new Uint8Array(4), newRead())
        const leader = world.page.fileWord(file, F.Refs) > 0
        return wanted("a read after it", ends, 0) ?? wanted("its session is still there", leader, true)
      },
    }
  },
  "a line that a program prints": (world) => {
    const { terminal, file } = world.terminal()
    const { terminals } = addedTo(world.victim)
    return { act: () => void terminals.write(world.lives, file, true, encoder.encode("hello\n"), false), after: () => wanted("the screen", world.shown(terminal), "", "hello\r\n") }
  },
  "a long write": (world) => {
    const { terminal, file } = world.terminal()
    const { terminals } = addedTo(world.victim)
    const long = new Uint8Array(100_000).fill(97)
    return {
      act() {
        const count = terminals.write(world.dies, file, false, long, false)
        terminals.write(world.dies, file, false, long.subarray(count), false)
      },
      // Nobody is left who could finish it.
      after() {
        while (world.shown(terminal).length > 0);
        return wanted("another one writes", addedTo(world.survivor).terminals.write(world.lives, file, true, encoder.encode("x"), false), 1)
      },
    }
  },
  "news for an epoll": (world) => {
    const { survivor, lives, victim } = world
    const { epolls } = addedTo(survivor)
    const [from, to] = survivor.pipe(lives, false) as readonly [number, number]
    const epoll = epolls.create(lives, false)
    epolls.control(lives, epoll, Ctl.ADD, from, Ready.In | EpollBit.ET, 7, 0)
    const pipe = survivor.fileWord(survivor.file(lives, to), F.Object)
    return {
      act: () => void victim.writePipe(world.dies, pipe, true, encoder.encode("x")),
      after: () => {
        const seen: number[] = []
        epolls.wait(lives, epoll, 8, true, (_index, _bits, low) => void seen.push(low))
        return wanted("the news", [survivor.held(pipe), seen.length], [0, 0], [1, 1])
      },
    }
  },
  "watching": (world) => {
    const { victim, dies } = world
    const { epolls } = addedTo(victim)
    const [from] = victim.pipe(dies, false) as readonly [number, number]
    return {
      act() {
        const epoll = epolls.create(dies, false)
        epolls.control(dies, epoll, Ctl.ADD, from, Ready.In, 1, 0)
        epolls.control(dies, epoll, Ctl.MOD, from, Ready.In | EpollBit.ONESHOT, 1, 0)
        epolls.wait(dies, epoll, 8, false, () => {})
        epolls.control(dies, epoll, Ctl.DEL, from, 0, 0, 0)
      },
      after: () => undefined,
    }
  },
  "the end of an epoll with many watches": (world) => {
    const { victim, dies } = world
    const { epolls, events } = addedTo(victim)
    const epoll = epolls.create(dies, false)
    for (let i = 0; i < 40; i++) epolls.control(dies, epoll, Ctl.ADD, events.create(dies, 1, false, true, false), Ready.In, i, 0)
    return { act: () => void victim.close(dies, epoll), after: () => undefined }
  },
  "an event": (world) => {
    const { survivor, victim, lives, dies } = world
    const fd = addedTo(survivor).events.create(lives, 0, false, true, false)
    const file = survivor.file(lives, fd)
    const eight = new Uint8Array(8)
    eight[0] = 5
    return {
      act: () => void addedTo(victim).events.write(dies, file, true, eight),
      after: () => {
        const into = new Uint8Array(8)
        const count = addedTo(survivor).events.read(lives, file, true, into)
        return wanted("the counter", [count, into[0]], [-6, 0], [8, 5])
      },
    }
  },
  "a connection to it": (world) => {
    const { survivor, victim, lives, dies } = world
    const address = { ...newAddress(), port: PORT }
    const listening = addedTo(victim).sockets.open(dies, Domain.INET4, SocketType.STREAM, true, false)
    addedTo(victim).sockets.bind(victim.file(dies, listening), address)
    addedTo(victim).sockets.listen(victim.file(dies, listening), 4)
    const client = addedTo(survivor).sockets.open(lives, Domain.INET4, SocketType.STREAM, true, false)
    const file = survivor.file(lives, client)
    const connected = addedTo(survivor).sockets.connect(lives, file, address, true)
    addedTo(survivor).sockets.write(lives, file, false, encoder.encode("hi"))
    return {
      act() {
        const { sockets } = addedTo(victim)
        const fd = sockets.accept(dies, victim.file(dies, listening), false, true, false)
        const into = new Uint8Array(4)
        sockets.read(dies, victim.file(dies, fd), false, into, false)
        sockets.write(dies, victim.file(dies, fd), false, into)
        victim.close(dies, fd)
      },
      after: () => {
        const { sockets } = addedTo(survivor)
        const into = new Uint8Array(16)
        const first = sockets.read(lives, file, false, into, false)
        const end = first !== 0 ? sockets.read(lives, file, false, into, false) : first
        const again = sockets.connect(lives, survivor.file(lives, sockets.open(lives, Domain.INET4, SocketType.STREAM, true, false)), address, false)
        // A connection that nobody has accepted is reset, as on Linux.
        return wanted("connect", connected, 0) ?? wanted("the first read", first, 0, 4, -15) ?? wanted("then the end", end, 0) ?? wanted("another connection", again, -14)
      },
    }
  },
  "a connection from it": (world) => {
    const { survivor, victim, lives, dies } = world
    const address = { ...newAddress(), port: PORT }
    const { sockets } = addedTo(survivor)
    const listening = sockets.open(lives, Domain.INET4, SocketType.STREAM, true, false)
    const listener = survivor.file(lives, listening)
    sockets.bind(listener, address)
    sockets.listen(listener, 4)
    return {
      act() {
        const mine = addedTo(victim).sockets
        const file = victim.file(dies, mine.open(dies, Domain.INET4, SocketType.STREAM, true, false))
        mine.connect(dies, file, address, true)
        mine.write(dies, file, false, encoder.encode("hi"))
      },
      after: () => {
        const fd = sockets.accept(lives, listener, false, true, false)
        if (fd < 0) return wanted("accept", fd, -6)
        const into = new Uint8Array(16)
        const count = sockets.read(lives, survivor.file(lives, fd), false, into, false)
        return wanted("what came", count, 0, 2)
      },
    }
  },
  "a datagram": (world) => {
    const { survivor, victim, lives, dies } = world
    const { sockets } = addedTo(survivor)
    const file = survivor.file(lives, sockets.open(lives, Domain.INET4, SocketType.DGRAM, true, false))
    const address = { ...newAddress(), port: PORT }
    sockets.bind(file, address)
    const mine = addedTo(victim).sockets
    const from = victim.file(dies, mine.open(dies, Domain.INET4, SocketType.DGRAM, true, false))
    return {
      act: () => void mine.send(dies, from, encoder.encode("datagram"), address),
      after: () => wanted("what came", sockets.read(lives, file, false, new Uint8Array(100), false), -6, 8),
    }
  },
  "a lock that somebody waits for": (world) => {
    const { survivor, victim, lives, dies, living, ending } = world
    const theirs = world.open(ending, "file", READ_AND_WRITE)
    const file = victim.file(dies, theirs)
    const locks = addedTo(survivor).locks
    const inode = ending.files.inoOf(victim.fileWord(file, F.Object))
    const request = (mode: LockMode, start: number, end: number): LockRequest => ({ kind: LockKind.PROCESS, inode, mode, start, end })
    addedTo(victim).locks.change(dies, file, request(LockMode.WRITE, 0, 99), false)
    const mine = survivor.file(lives, world.open(living, "file", READ_AND_WRITE))
    const first = locks.change(lives, mine, request(LockMode.WRITE, 45, 49), true)
    const before = world.woken
    return {
      act() {
        const { locks: held } = addedTo(victim)
        held.change(dies, file, request(LockMode.READ, 20, 29), false)
        held.change(dies, file, request(LockMode.NONE, 40, 59), false)
        held.change(dies, file, request(LockMode.WRITE, 200, 299), false)
        victim.close(dies, theirs)
      },
      after: () =>
        wanted("the first try", first, WOULD_BLOCK) ?? wanted("it was woken", world.woken > before, true) ?? wanted("the lock", locks.change(lives, mine, request(LockMode.WRITE, 0, 500), false), 0),
    }
  },
  "a lock of an open file": (world) => {
    const { survivor, victim, lives, dies, living, ending } = world
    const mine = survivor.file(lives, world.open(living, "file", READ_AND_WRITE))
    const request: LockRequest = { kind: LockKind.FLOCK, inode: living.files.inoOf(survivor.fileWord(mine, F.Object)), mode: LockMode.WRITE, start: 0, end: 1 }
    return {
      act() {
        const fd = world.open(ending, "file", READ_AND_WRITE)
        addedTo(victim).locks.change(dies, victim.file(dies, fd), request, false)
        victim.close(dies, fd)
      },
      after: () => wanted("the lock", addedTo(survivor).locks.change(lives, mine, request, false), 0),
    }
  },
  "a FIFO that somebody waits at": (world) => {
    const { survivor, victim, lives, dies, living, ending } = world
    living.files.node(ROOT_INO, "pipe", FileType.FIFO, 0o600, () => 0)
    const reader = survivor.file(lives, world.open(living, "pipe", Access.Read))
    const { fifos } = addedTo(survivor)
    const first = fifos.meet(lives, reader)
    const before = world.woken
    return {
      act() {
        const fd = world.open(ending, "pipe", Access.Write)
        const file = victim.file(dies, fd)
        const mine = addedTo(victim).fifos
        mine.meet(dies, file)
        victim.writePipe(dies, mine.pipeOf(file), false, encoder.encode("x"))
        victim.close(dies, fd)
      },
      after() {
        const opened = fifos.meet(lives, reader)
        const missed = opened === 0 && world.woken === before && survivor.held(fifos.pipeOf(reader)) > 0
        const again = world.open(living, "pipe", Access.Write, FdFlag.NONBLOCK)
        const second = fifos.meet(lives, reader)
        return wanted("the first try", first, WOULD_BLOCK) ?? wanted("it missed a wake-up", missed, false) ?? wanted("a new writer can open it", again >= 0, true) ?? wanted("and then the reader goes on", second, 0)
      },
    }
  },
}

/** Another computer. */
const FAR = { ...newAddress(), port: PORT, isLocal: false, host: Uint8Array.of(192, 0, 2, 7) }
/** Whoever is `caller` takes connections to other computers from here on. */
function holdGateway({ kernel, task }: Caller): { fd: number; number: number } {
  const { sockets } = addedTo(kernel)
  const fd = sockets.open(task.slot, Domain.INET4, SocketType.STREAM, true, false)
  return { fd, number: sockets.openGateway(kernel.file(task.slot, fd)) }
}
/** The survivor connects through the victim, and waits for it. The victim makes the connection or refuses it. */
const heldByVictim = (errno: number): Case => (world) => {
  const { survivor, victim, lives, dies } = world
  const { fd, number } = holdGateway(world.ending)
  survivor.setProc(lives, P.Gateway, number)
  const { sockets } = addedTo(survivor)
  const mine = sockets.open(lives, Domain.INET4, SocketType.STREAM, true, false)
  const file = survivor.file(lives, mine)
  const first = sockets.connect(lives, file, FAR, true)
  const waits = survivor.poll(lives, [{ fd: mine, want: READ_AND_WRITE, revents: 0 }], false)
  const before = world.woken
  return {
    act() {
      const { sockets: theirs } = addedTo(victim)
      const accepted = theirs.accept(dies, victim.file(dies, fd), false, true, false)
      const child = victim.file(dies, accepted)
      if (theirs.settle(child, errno) === 0 && errno === 0) theirs.write(dies, child, false, encoder.encode("hi"))
      victim.close(dies, accepted)
    },
    after() {
      const isWoken = world.woken > before
      const second = sockets.connect(lives, file, FAR, true)
      const into = new Uint8Array(16)
      const came = second === 0 ? sockets.read(lives, file, false, into, false) : 0
      // What had come before the reset is still there.
      const then = came > 0 ? sockets.read(lives, file, false, into, false) : -15
      const other = survivor.file(lives, sockets.open(lives, Domain.INET4, SocketType.STREAM, true, false))
      return wanted("the first connect", [first, waits], [-26, WOULD_BLOCK]) ?? wanted("it was woken", isWoken, true) ?? wanted("the second connect", second, ...(errno === 0 ? [0, -15] : [-15, -errno])) ??
        wanted("what came", came, 0, 2, -15) ?? wanted("the end", then, -15) ?? wanted("another connection", sockets.connect(lives, other, FAR, true), -40)
    },
  }
}

Object.assign(CASES, {
  "a connection through it to another computer": heldByVictim(0),
  "one that it refuses": heldByVictim(14),
  "its own connection to another computer": (world: World) => {
    const { survivor, victim, lives, dies } = world
    const { fd, number } = holdGateway(world.living)
    victim.setProc(dies, P.Gateway, number)
    const { sockets } = addedTo(survivor)
    const listener = survivor.file(lives, fd)
    return {
      act() {
        const { sockets: theirs } = addedTo(victim)
        const own = theirs.open(dies, Domain.INET4, SocketType.STREAM, true, false)
        theirs.connect(dies, victim.file(dies, own), FAR, true)
        victim.close(dies, own)
      },
      after() {
        const accepted = sockets.accept(lives, listener, false, true, false)
        if (accepted < 0) return wanted("accept", accepted, -6)
        const child = survivor.file(lives, accepted)
        const end = sockets.read(lives, child, false, new Uint8Array(16), false)
        return wanted("settling it", sockets.settle(child, 0), -15) ?? wanted("the end", end, 0)
      },
    }
  },
  // Each change is done and told, or neither.
  "files that somebody watches": (world: World) => {
    const { files, calls, task } = world.ending
    const listener = new Listener(world.living)
    listener.watch("/", ALL_CHANGES | Bit.RECURSIVE)
    return {
      act() {
        files.mkdir(ROOT_INO, "in", 0o755)
        const fd = world.open(world.ending, "in/a", Access.Write)
        calls.write(task, fd, encoder.encode("text"))
        files.chmod(ROOT_INO, "in/a", 0o600)
        files.link(ROOT_INO, "in/a", ROOT_INO, "in/b")
        files.rename(ROOT_INO, "in", ROOT_INO, "out")
        calls.close(task, fd)
        files.rename(ROOT_INO, "out/b", ROOT_INO, "c")
        files.unlink(ROOT_INO, "out/a")
        files.rmdir(ROOT_INO, "out")
      },
      after: () => wanted("what was told", told(listener.hear()), filesBelow(world.living.files)),
    }
  },
  "a watched file that goes": (world: World) => {
    const { living, ending } = world
    const file = living.files.open(ROOT_INO, "a", OpenFlag.CREAT | OpenFlag.WRITE, 0o644)
    living.files.close(file)
    const listeners = [new Listener(living), new Listener(living)]
    for (const each of listeners) each.watch("/a", ALL_CHANGES)
    return {
      act: () => void ending.files.unlink(ROOT_INO, "a"),
      after() {
        const [mine, same] = listeners.map((each) => each.hear().map(({ mask }) => mask))
        const isThere = filesBelow(living.files).length > 0
        const whole = [Change.ATTRIBUTES, Change.GONE, Bit.IGNORED]
        return wanted("both hear", same, mine) ?? wanted("what they hear", mine, isThere ? [] : whole, isThere ? [] : [Change.ATTRIBUTES])
      },
    }
  },
  "the last events that find room": (world: World) => {
    const { living, ending } = world
    const listener = new Listener(living)
    listener.watch("/", ALL_CHANGES)
    fill(living, 1)
    return {
      act: () => {
        for (const name of ["x", "y", "z"]) ending.files.mkdir(ROOT_INO, name, 0o755)
      },
      after() {
        const heard = listener.hear()
        const isLost = heard.at(-1)!.mask === (Bit.OVERFLOW as number)
        const names = ["x", "y", "z"].filter((name) => heard.some((each) => each.name === name))
        const made = filesBelow(living.files).filter((name) => name.length === 1)
        living.files.mkdir(ROOT_INO, "later", 0o755)
        const later = listener.hear().flatMap(({ mask, name }) => (mask & Change.CREATED ? [name] : []))
        return wanted("lost without a word", isLost || names.length === made.length, true) ?? wanted("what is heard afterwards", later, ["later"])
      },
    }
  },
  "somebody who watches many files": (world: World) => {
    const { living, ending, victim, dies } = world
    const watches = addedTo(victim).watches!
    const fd = watches.create(dies, true, false)
    const inotify = victim.fileWord(victim.file(dies, fd), F.Object)
    const watch = (path: string): number => victim.update(() => watchPath(ending.files, watches, inotify, ROOT_INO, path, ALL_CHANGES))
    for (let i = 0; i < 20; i++) {
      living.files.mkdir(ROOT_INO, `d${i}`, 0o755)
      watch(`/d${i}`)
      living.files.mkdir(ROOT_INO, `d${i}/in`, 0o755)
    }
    return {
      act() {
        victim.update(() => watches.remove(inotify, 3))
        watch("/d2")
        watches.read(dies, victim.file(dies, fd), true, new Uint8Array(4096))
        victim.close(dies, fd)
      },
      after: () => wanted("watches that are left", world.words[WATCHING_BASE + Watching.Count], 0),
    }
  },
} satisfies Record<string, Case>)

let bad = 0
for (const [name, prepare] of Object.entries(CASES)) {
  const parts = process.argv.slice(2)
  if (parts.length > 0 && !parts.some((part) => name.includes(part))) continue
  const found = new Map<string, number>()
  let steps = 0
  for (;;) {
    const world = new World()
    const { act, after } = prepare(world)
    if (!(await world.kill(act, steps + 1))) break
    steps++
    const wrong = after() ?? world.audit()[0]
    if (wrong && !found.has(wrong)) found.set(wrong, steps)
  }
  bad += found.size
  console.log(found.size === 0 ? "good" : "BAD ", name, `ended at each of ${steps} steps`, Array.from(found, ([what, step]) => `step ${step}: ${what}`).join("; "))
  if (steps === 0) bad++
}
process.exit(bad)
