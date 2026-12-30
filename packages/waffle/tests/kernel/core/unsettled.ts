/**
 * A file that somebody else changes each time that a reader looks at it. A reader without the lock never sees it at rest, so after
 * some looks it has to take the lock, where nobody changes any file. And a descriptor that another thread changes between two
 * steps of a long read. In a process of its own:
 * `LAB_CORE=rust-checked bun packages/waffle/tests/kernel/core/unsettled.ts [CASE...]`.
 */
import { expectProgramClosed, openedProgram } from "../program-files.ts"
import { programsFor } from "../../../kernel/worker/starting.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { RIGHT_READ } from "../../../kernel/abi/wire.ts"
import { DupFlag, Device } from "../../../kernel/abi/file-calls.ts"
import type { Runs } from "../../../kernel/tables/commands.ts"
import { Unfinished } from "../../../kernel/worker/task/unfinished.ts"
import { Head, InodeField } from "../../../kernel/tables/store.ts"
import { newWorker, OTHER, stopClock } from "../world.ts"
import { coreNamed } from "./builds.ts"
import { CheckedCore } from "./checked.ts"
import { coreFile } from "./files.ts"
import { type Cases, type Findings, isInRust, runCases } from "./findings.ts"
import { asBytes, begins } from "./proc-scene.ts"
import { bytesOf, chmod, identityOf, open, read, readAt, stat } from "./programs.ts"
import { BUFFER, Program } from "./program.ts"
import { secondThread } from "./relatives.ts"
import { chooseCore } from "./version.ts"

const PATH = "/open/busy"
const BYTES = 7000
const TEXT = Uint8Array.from({ length: BYTES }, (_, index) => 1 + (index % 251))
/** A look at the whole file has fewer steps, and a reader gives up after fewer looks. */
const MOST_STEPS = 10_000

/** Reads the file and answers what it brought. */
type Reads = () => Uint8Array
/** `reads` is made once in peace, and then while the file changes at every step at which nobody has the lock. */
function meets(f: Findings, prepare: (h: Hand) => Reads): void {
  const owner = new Hand(false)
  const { at, kernel, tasks, words } = owner.world
  owner.world.root.put(PATH, TEXT, 0o666)
  const seq = at.base + at.inode + owner.look(PATH).ino * InodeField.WORDS + InodeField.SEQ
  let isBusy = false
  let [changes, steps] = [0, 0]
  const step = (): void => {
    if (!isBusy) return
    if (++steps > MOST_STEPS) throw new Error("it looks for ever")
    if (words[at.base + Head.LOCK] !== 0) return
    // Two more than before: a change that is over.
    Atomics.add(words, seq, 2)
    changes++
  }
  const world = newWorker(kernel.memory, at, OTHER, tasks, step).with({ isForOneCall: false })
  const h = new Hand(false).with(world)
  const reads = prepare(h)
  const want = reads()
  f.equal("how much is read in peace", want.length, BYTES)
  f.equal("what is read in peace", Bun.hash(want), Bun.hash(TEXT))
  isBusy = true
  const got = reads()
  isBusy = false
  f.equal("what is read of a busy one", Bun.hash(got), Bun.hash(want))
  f.isTrue(`it was busy: ${changes}`, changes > 1)
  const { core } = h.world.kernel
  if (!(core instanceof CheckedCore)) throw new Error("this needs the build with pauses")
  for (const name of ["fd_read", "fd_pread"])
    f.equal(`${name} in TypeScript`, core.tally.calls[name]!.missed, 0)
  f.isWhole(owner)
}
/** `/dev/zero` is read in several steps, and in the turn that others have between two of them it gets another file. */
function swapped(f: Findings, what: string, make: (program: Program, fd: number) => unknown): void {
  const [LENGTH, OTHERS] = [100_000, 7]
  const h = new Hand(false)
  const { calls, root } = h.world
  root.device("/dev/zero", Device.ZERO)
  const text = new Uint8Array(LENGTH).fill(OTHERS)
  root.put(PATH, text, 0o666)
  const [program, other] = [new Program(h), new Program(h)]
  other.by = secondThread(h)
  f.equal("open", program.open("/dev/zero", RIGHT_READ), 0)
  const fd = program.opened!
  const file = open(h, PATH)
  let turns = 0
  calls.tick = () => {
    if (turns++ === 0) f.equal("dup2", other.dup(file, fd, DupFlag.EXACT), 0)
    return 0
  }
  program.bytes.fill(1, BUFFER, BUFFER + LENGTH)
  program.list([BUFFER, LENGTH])
  program.budget.value = 2
  f.equal(what, make(program, fd), 0)
  f.equal(`${what}: others had their turn`, turns, 1)
  f.equal(`${what}: how much`, program.moved, LENGTH)
  const isZero = program.bytes.subarray(BUFFER, BUFFER + LENGTH).every((byte) => byte === 0)
  f.isTrue(`${what}: only zeros`, isZero)
  program.list([BUFFER, 1])
  f.equal("the next read", program.read(fd), 0)
  f.equal("is of the other file", program.bytes[BUFFER], OTHERS)
  f.equal("all of that file", Bun.hash(root.read(PATH)), Bun.hash(text))
  isInRust(f, h, "fd_read", "fd_pread")
  f.isWhole(h)
}
const LINKED_FILE = "/home/u/file"
const [SHORT, LINKED] = ["/", "/homel/file"].map((path) => ({
  path,
  args: asBytes(`${path}\0`),
  name: path,
})) as [Runs, Runs]
const cases: Cases = {
  read: (f) =>
    meets(f, (h) => {
      const files = [open(h, PATH), open(h, PATH)]
      return () => {
        f.equal("read", read(h, files.pop()!, BYTES + 1), 0)
        return bytesOf(h)
      }
    }),
  pread: (f) =>
    meets(f, (h) => {
      const fd = open(h, PATH)
      return () => {
        f.equal("pread", readAt(h, fd, 0, BYTES + 1), 0)
        return bytesOf(h)
      }
    }),
  "the file of a program": (f) =>
    meets(f, (h) => {
      f.equal("chmod", chmod(h, PATH, 0o755), 0)
      const { slot } = h.task
      const programs = programsFor(h.world.calls)
      const by = new Unfinished(slot)
      const openIt = (): number => {
        const facts = openedProgram(h.world.calls, programs.open(h.task, PATH, by))
        return facts.handle
      }
      const handles = [openIt(), openIt()]
      return () => {
        const [into, handle] = [new Uint8Array(BYTES + 1), handles.pop()!]
        const count = programs.read(slot, handle, into, 0, by)
        if (!Number.isInteger(count) || count < 0 || count > into.length)
          throw new Error(`program read: ${count}`)
        programs.close(slot, handle, by)
        expectProgramClosed(h.world.calls, handle)
        return into.slice(0, count)
      }
    }),
  "a device whose descriptor stands for another file": (f) =>
    swapped(f, "read", (program, fd) => program.read(fd)),
  "the same at a place": (f) => swapped(f, "pread", (program, fd) => program.readAt(fd, 0)),
  // The process begins another program at each moment of a look at which nobody has the lock. `proc-later.ts` has the others.
  "the path of a program that becomes shorter"(f) {
    const owner = new Hand(false)
    owner.addProc()
    const { at, kernel, tasks, words } = owner.world
    const { pid, slot } = owner.task
    const seen = (h: Hand, path: string): string => {
      f.equal(`stat ${path}`, stat(h, path), 0)
      return identityOf(h)
    }
    const files = ["/", LINKED_FILE].map((path) => seen(owner, path))
    let [steps, last] = [0, 0]
    const step = (): void => {
      if (words[at.base + Head.LOCK] !== 0) return
      if (++steps === last) begins(owner.world, slot, SHORT)
    }
    const world = newWorker(kernel.memory, at, OTHER, tasks, step).with({ isForOneCall: false })
    const h = new Hand(false).with(world)
    const answers = new Set<string>()
    do {
      begins(owner.world, slot, LINKED, LINKED_FILE)
      steps = 0
      last++
      answers.add(seen(h, `/proc/${pid}/exe`))
    } while (steps >= last)
    f.isTrue("nobody changed it", last > 1)
    f.equal("the programs", Array.from(answers).toSorted().join(), files.toSorted().join())
    isInRust(f, h, "path_filestat_ext")
    f.isWhole(owner)
  },
}

stopClock()
await chooseCore(coreNamed(process.env.LAB_CORE), coreFile)
await runCases(cases, () => false)
