/** Two Workers, separate program memories and a shared file. Run with LAB_CORE=rust or rust-checked. */
import { strictEqual as equal, ok } from "node:assert"
import { futexWord } from "../../../kernel/shared-memory/home.ts"
import { JS_TAG, newBroken } from "../../../kernel/abi/gate.ts"
import { THROWN } from "../../../kernel/abi/module-shape.ts"
import { compileCore, modulesFrom } from "../../../kernel/core/load.ts"
import { PAGE_BYTES as PAGE } from "../../../kernel/core/memory-groups.ts"
import {
  MEMORY_MAP_BASE,
  MEMORY_OBJECT_BASE,
  MemoryMap as MapRow,
  MemoryObject as File,
  MemoryObjectKind as Kind,
  MemoryPart as Part,
} from "../../../kernel/tables/regions.ts"
import { Errno, Futex, G, M, P, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { WaitResult } from "../../../kernel/tables/process.ts"
import { Head } from "../../../kernel/tables/store.ts"
import { buildOf, Core, coreNamed } from "./builds.ts"
import { coreFile, withTheRest } from "./files.ts"
import { Play } from "./memory-groups/play.ts"
import { memoryWord } from "./memory-groups/table.ts"
import { FIRST, SECOND, Workers } from "./memory-groups/workers.ts"
import { checkStores, saveReached, strayStores } from "./store-check.ts"

const core = coreNamed(process.env.LAB_CORE)
await checkStores(core)
const { kernel, sharedBridge } = await compileCore(modulesFrom(buildOf(core, coreFile)))
const [A, B, C, D] = [0, 4, 1, 5] as const
const [FILE, OTHER, PART, ELSEWHERE, NEXT] = [1, 2, 3, 4, 5] as const
const [FROM, PIECES, FULL, FILLED, LAST] = [8, 4, 3, 1, 8] as const
const PAGES = 8
const OFFSET = 80
const AT = PAGE + OFFSET
const ALIAS = 3 * PAGE + OFFSET
const HOLE = 2 * PAGE + OFFSET
const WORD = (FROM * (PAGE / PIECES) + OFFSET) / WORD_BYTES
const BUSY = SECOND + 1
const TRAP = -1
const WAIT32 = "runtime_proc.__waffle_wait32"
const WAIT64 = "runtime_proc.__waffle_wait64"
const FOREVER = -1n
const HIGH = 0x8000000080000001n

function object(words: Int32Array, id: number): Int32Array {
  const base = MEMORY_OBJECT_BASE + (id - 1) * File.WORDS
  return words.subarray(base, base + File.WORDS)
}

function scene() {
  const workers = new Workers(kernel)
  const play = new Play(workers)
  const { words } = workers
  const file = object(words, FILE)
  const part = object(words, PART)
  const other = object(words, OTHER)
  const elsewhere = object(words, ELSEWHERE)
  const next = object(words, NEXT)
  file[File.Kind] = other[File.Kind] = Kind.File
  file[File.Parts] = PART
  other[File.Parts] = ELSEWHERE
  part[Part.NextOfFile] = NEXT
  for (const row of [part, elsewhere, next]) {
    row[Part.Kind] = Kind.Part
    row[Part.OfFile] = row === elsewhere ? OTHER : FILE
    row[Part.From] = row === next ? FROM + PIECES : FROM
    row[Part.Pieces] = row[Part.Filled] = PIECES
    row[Part.State] = FULL
  }
  part[Part.Busy] = BUSY
  let count = 0
  function map(slot: number, address: number, id: number) {
    const head = memoryWord(workers.of(slot, P.Memory) - 1, M.Maps)
    const region = object(words, id)
    const base = MEMORY_MAP_BASE + count * MapRow.WORDS
    const row = words.subarray(base, base + MapRow.WORDS)
    row[MapRow.Part] = id
    row[MapRow.Memory] = workers.of(slot, P.Memory)
    row[MapRow.Address] = address
    row[MapRow.Count] = 1
    row[MapRow.Flags] = FILLED | LAST
    row[MapRow.NextOfMemory] = words[head]!
    row[MapRow.NextOfPart] = region[Part.Maps]!
    words[head] = region[Part.Maps] = ++count
    return row
  }
  for (const slot of [A, B, C, D]) {
    equal(play.start(slot), slot)
    ok(workers.giveMemory(slot, PAGES) >= 0)
  }
  const first = map(A, PAGE, PART)
  const second = map(B, 3 * PAGE, PART)
  map(C, PAGE, ELSEWHERE)
  map(D, PAGE, NEXT)
  function unmap() {
    for (const slot of [A, B]) words[memoryWord(workers.of(slot, P.Memory) - 1, M.Maps)] = 0
    first.fill(0)
    second.fill(0)
    part[Part.Maps] = 0
  }
  const home = new SharedArrayBuffer(PAGE + PIECES * BigUint64Array.BYTES_PER_ELEMENT)
  const [calls, caller] = workers.by(A)
  const [peer, there] = workers.by(B)
  function enter(slot: number, at: number, expected: number) {
    const [own, who] = workers.by(slot)
    equal(own.enter_wait(who, at), expected)
  }
  function wake(slot: number, at: number, count: number) {
    const [own, who] = workers.by(slot)
    return own.wake_at(who, at, count)
  }
  function clear() {
    equal(file[File.Waiters], 0)
    equal(workers.of(A, P.Waiters), 0)
    equal(workers.of(A, P.FutexIn), 0)
    equal(workers.of(A, P.Futex), Futex.None)
    equal(part[Part.Busy], BUSY)
  }
  return {
    workers,
    words,
    file,
    part,
    unmap,
    other,
    map,
    home,
    calls,
    caller,
    peer,
    there,
    enter,
    wake,
    clear,
  }
}
type Scene = ReturnType<typeof scene>

function unexpected(): never {
  throw new Error("unexpected suspension or slow call")
}

function program(
  s: Scene,
  sleep = (): number => unexpected(),
  beforeLoad = (): void => {},
  now = (): number => 0,
) {
  const { words, workers, calls, caller, home, file, part } = s
  const memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  const loads: number[] = []
  function load(who: number, id: number, offset: number, width: number): bigint {
    equal(who, caller)
    equal(id, PART)
    equal(offset, OFFSET)
    equal(words[workers.at.base + Head.LOCK], 0)
    equal(part[Part.Busy], BUSY)
    equal(file[File.Waiters], 1)
    equal(workers.of(A, P.FutexIn), FILE)
    equal(workers.of(A, P.FutexAt), WORD)
    equal(workers.of(A, P.Futex), Futex.Waiting)
    loads.push(width)
    beforeLoad()
    return futexWord(home, offset, width)
  }
  const broken = newBroken()
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, 1000)
  const imports = withTheRest(sharedBridge, {
    kernel: { ...calls },
    program: { memory, pages: () => PAGES },
    host: { mapping_futex: load, now, wait_once: sleep, wait_for_lock: unexpected },
    slow: { [WAIT32]: unexpected, [WAIT64]: unexpected },
    turns: { budget, broken, [THROWN[1]]: JS_TAG },
  })
  const { exports } = new WebAssembly.Instance(sharedBridge, imports)
  const { current } = exports
  ok(current instanceof WebAssembly.Global)
  current.value = caller
  function run(name: string, ...args: (number | bigint)[]): number {
    const call = exports[name]
    ok(typeof call === "function")
    try {
      return call(...args)
    } catch (error) {
      throw broken.value ?? error
    }
  }
  return { run, loads, copy: new Uint32Array(memory.buffer) }
}

const cases: Record<string, (s: Scene) => void> = {
  "file, offset and FIFO across turn wrap"({
    file,
    other,
    workers,
    enter,
    wake,
    calls,
    caller,
    peer,
    there,
    clear,
  }) {
    file[File.Turns] = -2
    enter(B, ALIAS, PART)
    enter(A, AT, PART)
    enter(C, AT, ELSEWHERE)
    enter(D, AT, NEXT)
    equal(file[File.Waiters], 3)
    equal(other[File.Waiters], 1)
    equal(workers.of(B, P.FutexTurn), -1)
    equal(workers.of(A, P.FutexTurn), 0)
    equal(workers.of(A, P.FutexAt), WORD)
    equal(workers.of(D, P.FutexAt), WORD + PAGE / WORD_BYTES)
    equal(wake(A, AT, 0), 0)
    equal(wake(A, AT + WORD_BYTES, 2), 0)
    equal(wake(A, AT, 1), 1)
    equal(peer.leave_wait(there), WaitResult.Woken)
    equal(workers.of(A, P.Futex), Futex.Waiting)
    equal(wake(B, ALIAS, -1), 1)
    equal(calls.leave_wait(caller), WaitResult.Woken)
    equal(wake(A, AT, 1), 0)
    equal(wake(C, AT, 1), 1)
    equal(other[File.Waiters], 0)
    equal(wake(D, AT, 1), 1)
    clear()
  },
  "stale copies, zero deadline and all 64 bits"(s) {
    const { run, loads } = program(s)
    Atomics.store(new BigUint64Array(s.home), OFFSET / 8, HIGH)
    equal(run(WAIT32, PAGE, 0, FOREVER, OFFSET), WaitResult.Changed)
    equal(run(WAIT32, PAGE, Number(HIGH & 0xffffffffn), 0n, OFFSET), WaitResult.Late)
    equal(run(WAIT64, AT, HIGH & 0xffffffffn, FOREVER, 0), WaitResult.Changed)
    equal(run(WAIT64, AT, HIGH, 0n, 0), WaitResult.Late)
    equal(loads.join(), "4,4,8,8")
    s.clear()
  },
  "notify between registration and a failed comparison"(s) {
    const { run, loads } = program(s, unexpected, () => {
      equal(s.wake(B, ALIAS, 1), 1)
      Atomics.store(new Uint32Array(s.home), OFFSET / WORD_BYTES, 1)
    })
    equal(run(WAIT32, AT, 0, FOREVER, 0), WaitResult.Woken)
    equal(loads.length, 1)
    s.clear()
  },
  "a wake on the deadline wins over timeout"(s) {
    let time = 0
    const { run, loads } = program(
      s,
      () => {
        equal(s.wake(B, ALIAS, 1), 1)
        time = 2
        return 0
      },
      undefined,
      () => time,
    )
    equal(run(WAIT32, AT, 0, 1000000n, 0), WaitResult.Woken)
    equal(time, 2)
    equal(loads.length, 1)
    s.clear()
  },
  "a wake survives replacement of the sleeping program's mapping"(s) {
    const { run } = program(s, () => {
      s.unmap()
      s.map(A, PAGE, ELSEWHERE)
      s.map(B, 3 * PAGE, PART)
      equal(s.wake(A, AT, 1), 0)
      equal(s.wake(B, ALIAS, 1), 1)
      return 0
    })
    equal(run(WAIT64, AT, 0n, FOREVER, 0), WaitResult.Woken)
    s.clear()
  },
  "a signal ends the wait and releases the last unmapped part"(s) {
    const seen = s.words[G.OverWake]
    const { run } = program(s, () => {
      s.unmap()
      return Errno.INTR
    })
    equal(run(WAIT32, AT, 0, FOREVER, 0), WaitResult.Woken)
    ok(s.words[G.OverWake] !== seen)
    equal(s.calls.leave_wait(s.caller), WaitResult.Changed)
    s.clear()
  },
  "only the last file waiter requests a sweep"(s) {
    s.enter(B, ALIAS, PART)
    s.enter(D, AT, NEXT)
    s.unmap()
    const seen = s.words[G.OverWake]
    equal(s.peer.leave_wait(s.there), WaitResult.Changed)
    equal(s.file[File.Waiters], 1)
    equal(s.words[G.OverWake], seen)
    equal(s.wake(D, AT, 1), 1)
    ok(s.words[G.OverWake] !== seen)
    s.clear()
  },
  "a private hole, an unfilled copy and invalid addresses"(s) {
    const unfinished = s.map(A, 3 * PAGE, PART)
    unfinished[MapRow.Flags] = LAST
    const { run, loads, copy } = program(s)
    copy[HOLE / WORD_BYTES] = 42
    equal(run(WAIT32, HOLE, 0, FOREVER, 0), WaitResult.Changed)
    equal(s.workers.of(A, P.Turns), 0)
    equal(run(WAIT32, HOLE, 42, 0n, 0), WaitResult.Late)
    equal(run(WAIT64, ALIAS, 0n, 0n, 0), WaitResult.Late)
    equal(s.workers.of(A, P.Turns), 2)
    equal(run(WAIT32, AT, 0, 0n, 1), TRAP)
    equal(run(WAIT64, AT, 0n, 0n, WORD_BYTES), TRAP)
    equal(run(WAIT32, -1, 0, 0n, AT + 1), TRAP)
    equal(loads.length, 0)
    s.clear()
  },
  "a private address numerically equal to a sibling's shared key"(s) {
    s.workers.put(B, P.Home, A)
    s.workers.put(A, P.NextThread, B + 1)
    s.workers.put(A, P.Threads, 1)
    s.enter(A, AT, PART)
    s.enter(B, WORD, 0)
    equal(s.wake(A, WORD, 1), 1)
    equal(s.peer.leave_wait(s.there), WaitResult.Woken)
    equal(s.file[File.Waiters], 1)
    const { run } = program(s)
    equal(run("wake", -1, 1, AT + 1), TRAP)
    equal(run("wake", PAGE, 1, OFFSET), 1)
    equal(s.calls.leave_wait(s.caller), WaitResult.Woken)
    s.clear()
  },
  "a wake for all who wait for a word of a file leaves a private wait at the same number"(s) {
    s.workers.put(B, P.Home, A)
    s.workers.put(A, P.NextThread, B + 1)
    s.workers.put(A, P.Threads, 1)
    s.enter(A, AT, PART)
    s.enter(B, WORD, 0)
    equal(s.wake(A, AT, -1), 1)
    equal(s.calls.leave_wait(s.caller), WaitResult.Woken)
    equal(s.workers.of(B, P.Futex), Futex.Waiting)
    equal(s.wake(A, WORD, -1), 1)
    equal(s.peer.leave_wait(s.there), WaitResult.Woken)
    s.clear()
  },
  "a handler that resumes the call registers the new mapping"(s) {
    let sleeps = 0
    const { run, loads } = program(s, () => {
      if (++sleeps === 1) {
        equal(s.calls.leave_wait(s.caller), WaitResult.Changed)
        s.clear()
        s.unmap()
        return 0
      }
      equal(sleeps, 2)
      equal(s.workers.of(A, P.Waiters), 1)
      equal(s.wake(A, AT, 1), 1)
      return 0
    })
    equal(run(WAIT32, AT, 0, FOREVER, 0), WaitResult.Woken)
    equal(sleeps, 2)
    equal(loads.length, 1)
    s.clear()
  },
  "a high guest address and a file offset beyond four GiB"(s) {
    const high = 2 ** 32 - PAGE
    const pages = 2 ** 32 / PAGE
    s.map(B, high, PART)
    s.part[Part.From] = pages * PIECES
    s.enter(B, high + OFFSET, PART)
    equal(s.workers.of(B, P.FutexAt), (2 ** 32 + OFFSET) / WORD_BYTES)
    equal(s.wake(A, AT, 1), 1)
    equal(s.peer.leave_wait(s.there), WaitResult.Woken)
    s.clear()
  },
  "private waits still work after losing a member without mappings"(s) {
    s.unmap()
    s.words[memoryWord(s.workers.of(A, P.Memory) - 1, M.Torn)] = 1
    const { run, loads } = program(s, () => {
      equal(s.wake(A, HOLE, 1), 1)
      return 0
    })
    equal(run(WAIT32, HOLE, 0, FOREVER, 0), WaitResult.Woken)
    equal(loads.length, 0)
    s.clear()
  },
  "torn or moving memory never starts a wait"(s) {
    const memory = s.workers.of(A, P.Memory) - 1
    s.words[memoryWord(memory, M.Torn)] = 1
    s.enter(A, AT, -Errno.INTR)
    equal(s.wake(A, AT, 1), -Errno.INTR)
    s.workers.put(A, P.Memory, -1)
    s.enter(A, AT, -Errno.AGAIN)
    s.clear()
  },
  "a stopped holder releases its own part and the last wait together"(s) {
    s.enter(A, AT, PART)
    s.unmap()
    s.part[Part.Busy] = FIRST + 1
    s.part[Part.Known] = (1 << FIRST) | (1 << SECOND)
    s.workers.repair(FIRST)
    equal(s.workers.bury(FIRST), 0)
    equal(s.part[Part.Busy], 0)
    equal(s.part[Part.Known], 1 << SECOND)
    equal(s.file[File.Waiters], 0)
    equal(s.workers.of(A, P.FutexIn), 0)
  },
  "loss of the only thread releases a wait after unmap"(s) {
    s.enter(A, AT, PART)
    s.unmap()
    s.workers.repair(FIRST)
    equal(s.workers.bury(FIRST), 0)
    equal(s.file[File.Waiters], 0)
    equal(s.workers.of(A, P.FutexIn), 0)
  },
}

/** A stopped Worker may have committed or rolled back. Its thread and the
 * file's counters must agree on which of those happened. */
function stopDuring({ workers, file }: Scene, act: () => void) {
  const save = () => ({ rows: workers.save(), counters: file.slice() })
  const matches = (saved: ReturnType<typeof save>) =>
    workers.isAs(saved.rows) && file.every((value, i) => value === saved.counters[i])
  const before = save()
  act()
  const after = save()
  ok(!matches(before))
  let stops = 0
  for (;;) {
    workers.restore(before.rows)
    file.set(before.counters)
    const stopped = workers.stopAt(stops, act)
    workers.undo(FIRST)
    ok(matches(before) || matches(after), `partial futex update at stop ${stops}`)
    if (!stopped) break
    stops++
  }
  ok(stops > 0)
  return stops
}

if (core === Core.CHECKED) {
  const s = scene()
  const registration = stopDuring(s, () => s.enter(A, AT, PART))
  const release = stopDuring(s, () => equal(s.calls.leave_wait(s.caller), WaitResult.Changed))
  s.enter(B, ALIAS, PART)
  const wake = stopDuring(s, () => equal(s.wake(A, AT, 1), 1))
  equal(s.peer.leave_wait(s.there), WaitResult.Woken)
  s.clear()
  console.log(
    `ok: stopped at ${registration} registration, ${release} release and ${wake} wake steps`,
  )
}

for (const [name, check] of Object.entries(cases)) {
  check(scene())
  console.log(`ok: ${name}`)
}
await saveReached()
equal(strayStores.size, 0, Array.from(strayStores).join("\n"))
console.log(`${core}: ${Object.keys(cases).length} shared futex cases`)
