import { expect, test } from "bun:test"
import { EBADF, EINTR, ESTALE, SUCCESS } from "../core/control/errno.js"
import { recordHandlerError } from "../core/control/handler-error.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  SignalDispatchKind,
  type SignalDispatcherHandle,
} from "../core/control/signal-restart.js"
import { descriptorHandle } from "../core/descriptor-binding.js"
import { MAX_REPLACEMENTS_FOLLOWED } from "../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../core/fd-flags.js"
import { reopenDescriptor } from "../core/fd-reopen.js"
import { DescriptorSlotChanged } from "../core/relay/endpoint.js"
import { RIGHTS_ALL, RIGHT_FD_READ } from "../core/rights.js"
import { withDescriptor } from "../core/wasi/descriptor-call.js"
import {
  EPOLL_EVENT_BYTES,
  EPOLL_EVENT_DATA_OFFSET,
  EpollCtlOp,
} from "../core/wasi/event-fd-constants.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { ProcessABI, type ProcessService } from "../proc/abi.js"
import {
  runEpollCreate1,
  runEpollCtl,
  runEpollPwait,
  type EpollAbiHost,
} from "../proc/abi/epoll.js"
import {
  installEventFdMaterializers,
  runEventfd,
  runSignalfd,
  runTimerfdCreate,
  runTimerfdGettime,
  runTimerfdSettime,
} from "../proc/abi/event-streams.js"
import type { SignalDispatcher } from "../proc/abi/signal-dispatcher.js"
import {
  SignalClaim,
  SignalDisposition,
  createLocalSignalTransport,
  requestSignal,
  setSignalDisposition,
  takeSignal,
} from "../proc/signals.js"
import { Signal } from "../proc/types.js"
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js"
import { SLOT_GEN, SLOT_WORDS } from "../vfs/kernel/slot-table.js"
import { FcntlFdCmd, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { describeSlot } from "../vfs/transport/slot-description.js"
import type { KernelLane } from "./fixtures/kernel-lane.js"
import { guestModule } from "./fixtures/publication-wasm.js"
import { withSiblingKernelLanes } from "./fixtures/sibling-lanes.js"

// Thread B has a descriptor cached. Thread A replaces it after B validated its cache and before
// B's request reaches the kernel. Linux acts on the old file or the new one, so B's call must
// succeed on the new one.

const PATH = 512
const FD_OUT = 1024
const SPEC = 1088
const SPEC_BYTES = 32
const SPEC_INTERVAL_SECONDS = 0
const SPEC_VALUE_SECONDS = 16
const EVENT = 1152
const EVENTS_OUT = 1216
const COUNT_OUT = 1280
const MASK = 1296
const FREE_FD = 40
const CLOCK_MONOTONIC = 1
const INITIAL_VALUE = 7
const TAG = 42n

const guest = guestModule("wasi_snapshot_preview1", [
  {
    name: "path_open",
    parameters: ["i32", "i32", "i32", "i32", "i32", "i64", "i64", "i32", "i32"],
  },
  { name: "fd_close", parameters: ["i32"] },
  { name: "fd_renumber", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_flags", parameters: ["i32", "i32"] },
  { name: "fd_fdstat_set_rights", parameters: ["i32", "i64", "i64"] },
])

function open(lane: KernelLane, name: string): number {
  const path = new TextEncoder().encode(name)
  new Uint8Array(lane.memory.buffer, PATH, path.length).set(path)
  const errno = lane.call("path_open", 3, 0, PATH, path.length, 0, RIGHTS_ALL, 0n, 0, FD_OUT)
  expect(errno).toBe(SUCCESS)
  return new DataView(lane.memory.buffer).getUint32(FD_OUT, true)
}

/** Run `interfere` once, just before `lane` sends its next request `opcode` (`command`). */
function beforeRequest(
  lane: KernelLane,
  opcode: number,
  interfere: () => void,
  command?: number,
): { readonly sent: number } {
  const { client } = lane.fs
  const invoke = client.invokeSync.bind(client)
  const fcntl = client.fcntlFdSync.bind(client)
  const requests = { sent: 0 }
  const count = () => {
    if (requests.sent++ === 0) interfere()
  }
  client.invokeSync = (sent, ...rest) => {
    if (sent === opcode) count()
    return invoke(sent, ...rest)
  }
  client.fcntlFdSync = (fd, cmd, ...rest) => {
    if (opcode === VfsOpcode.FCNTL_FD && cmd === command) count()
    return fcntl(fd, cmd, ...rest)
  }
  return requests
}

/** The open file description at `fd`, as the kernel has it now. */
const description = (lane: KernelLane, fd: number) => describeSlot(lane.fs.client, fd).descId

interface Case {
  readonly name: string
  readonly opcode: number
  readonly command?: number
  /** B's call on `fd`. Returns the descriptor that must name the replacement's description. */
  readonly call: (b: KernelLane, fd: number) => number
}

const FILE_CASES: readonly Case[] = [
  { name: "dup", opcode: VfsOpcode.DUP, call: (b, fd) => b.wasi.descriptors.dup(fd) },
  {
    name: "F_DUPFD",
    opcode: VfsOpcode.DUP,
    call: (b, fd) => b.wasi.descriptors.dupFrom(fd, FREE_FD, true),
  },
  {
    name: "dup2",
    opcode: VfsOpcode.DUP2,
    call: (b, fd) => b.wasi.descriptors.dupTo(fd, FREE_FD, false),
  },
  {
    name: "fd_renumber",
    opcode: VfsOpcode.DUP2,
    call: (b, fd) => {
      const target = b.wasi.descriptors.dup(3)
      expect(b.call("fd_renumber", fd, target)).toBe(SUCCESS)
      return target
    },
  },
  {
    name: "F_SETFD",
    opcode: VfsOpcode.FCNTL_FD,
    command: FcntlFdCmd.F_SETFD,
    call: (b, fd) => {
      expect(b.wasi.descriptors.setCloexec(fd, true)).toBe(SUCCESS)
      expect(describeSlot(b.fs.client, fd).cloexec).toBe(true)
      return fd
    },
  },
  {
    name: "fd_fdstat_set_flags",
    opcode: VfsOpcode.FCNTL_FD,
    command: FcntlFdCmd.F_SETFL,
    call: (b, fd) => {
      expect(b.call("fd_fdstat_set_flags", fd, FDFLAG_NONBLOCK)).toBe(SUCCESS)
      expect(b.fs.client.readSlot(fd)?.nonBlock).toBe(true)
      return fd
    },
  },
  {
    name: "fd_fdstat_set_rights",
    opcode: VfsOpcode.NARROW_GRANT,
    call: (b, fd) => {
      expect(b.call("fd_fdstat_set_rights", fd, RIGHT_FD_READ, 0n)).toBe(SUCCESS)
      expect(describeSlot(b.fs.client, fd).grant.base).toBe(RIGHT_FD_READ)
      return fd
    },
  },
]

for (const { name, opcode, command, call } of FILE_CASES) {
  test(`${name} acts on the file another thread put at its descriptor`, () => {
    withSiblingKernelLanes(guest, (a, b) => {
      a.fs.writeFile("/old", new Uint8Array(1))
      a.fs.writeFile("/new", new Uint8Array(2))
      const fd = open(a, "old")
      const replacement = open(a, "new")
      const expected = description(a, replacement)
      expect(b.wasi.descriptors.get(fd)).toBeDefined()
      const requests = beforeRequest(
        b,
        opcode,
        () => expect(a.call("fd_renumber", replacement, fd)).toBe(SUCCESS),
        command,
      )
      const named = call(b, fd)
      expect(requests.sent).toBeGreaterThanOrEqual(2)
      expect(description(a, named)).toBe(expected)
    })
  })
}

test("fd_reopen of a directory opens the one another thread put at its descriptor", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    const fd = a.wasi.descriptors.dup(3)
    const replacement = a.wasi.descriptors.dup(3)
    expect(b.wasi.descriptors.get(fd)).toBeDefined()
    beforeRequest(b, VfsOpcode.DUP, () =>
      expect(a.call("fd_renumber", replacement, fd)).toBe(SUCCESS),
    )
    const reopened = reopenDescriptor(b.wasi.descriptors, b.fs, fd, 0, 0, 0n)
    expect(reopened).toBeGreaterThan(fd)
    expect(b.wasi.descriptors.get(reopened)?.resource.kind).toBe("directory")
  })
})

test("a descriptor closed under the call is EBADF after one request", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    a.fs.writeFile("/old", new Uint8Array(1))
    const fd = open(a, "old")
    expect(b.wasi.descriptors.get(fd)).toBeDefined()
    const requests = beforeRequest(b, VfsOpcode.DUP, () => a.call("fd_close", fd))
    expect(b.wasi.descriptors.dup(fd)).toBe(-EBADF)
    expect(requests.sent).toBe(1)
  })
})

test("a descriptor replaced before every request ends in EBADF", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    const control = b.fs.descriptorControl
    const fd = a.wasi.descriptors.dup(3)
    let requests = 0
    control.dupHandle = () => {
      requests++
      return -ESTALE
    }
    expect(b.wasi.descriptors.dup(fd)).toBe(-EBADF)
    expect(requests).toBe(MAX_REPLACEMENTS_FOLLOWED)
  })
})

test("a dup whose new descriptor is replaced at once is not repeated", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    a.fs.writeFile("/old", new Uint8Array(1))
    const source = open(a, "old")
    const other = open(a, "old")
    // B holds fewer rights than the kernel's grant, so its dup narrows the new slot as well.
    const held = b.wasi.descriptors.get(source)!
    held.rightsBase = RIGHT_FD_READ
    const dups = beforeRequest(b, VfsOpcode.DUP, () => {})
    let replaced = -1
    beforeRequest(b, VfsOpcode.NARROW_GRANT, () => {
      replaced = source === 4 ? 6 : source + 2
      expect(a.call("fd_renumber", other, replaced)).toBe(SUCCESS)
    })
    expect(b.wasi.descriptors.dup(source)).toBe(replaced)
    expect(dups.sent).toBe(1)
  })
})

test("rights are narrowed on a descriptor whose slot is mid-publish", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    a.fs.writeFile("/old", new Uint8Array(1))
    const source = open(a, "old")
    b.wasi.descriptors.get(source)!.rightsBase = RIGHT_FD_READ
    const cells = b.fs.client.slotTableCells!
    const invoke = b.fs.client.invokeSync.bind(b.fs.client)
    let finish = () => {}
    // Once the dup's reply is here, its slot reads as the kernel leaves it partway through a publish.
    b.fs.client.invokeSync = (opcode, ...rest) => {
      const reply = invoke(opcode, ...rest)
      if (opcode !== VfsOpcode.DUP) return reply
      const word = Number(reply.res) * SLOT_WORDS + SLOT_GEN
      const generation = Atomics.load(cells, word)
      Atomics.store(cells, word, generation - 1)
      finish = () => Atomics.store(cells, word, generation)
      return reply
    }
    let copy = -1
    try {
      const narrow = b.fs.descriptorControl.narrowGrant
      b.fs.descriptorControl.narrowGrant = (...args) => {
        finish()
        return narrow(...args)
      }
      copy = b.wasi.descriptors.dup(source)
    } finally {
      finish()
    }
    expect(describeSlot(a.fs.client, copy).grant.base).toBe(RIGHT_FD_READ)
  })
})

/**
 * The host the event calls run on in `lane`, and its descriptor table's event streams. A wait runs
 * `onWait` instead of sleeping.
 */
function eventHost(lane: KernelLane, onWait?: () => void): () => EpollAbiHost {
  const signals = createLocalSignalTransport()
  const host: EpollAbiHost = {
    fs: lane.fs,
    descriptors: lane.wasi.descriptors,
    signalView: {
      physicalOutcome: signals.outcome,
      physicalInterrupt: signals.interrupt,
      signals,
      spawnDiagnostic: "",
    },
    signalClaim: SignalClaim.MAIN,
    inChildMode: () => false,
    ...(onWait ? { wait: onWait } : {}),
    view: (ptr, length) => new DataView(lane.memory.buffer, ptr, length),
    span: (ptr, length) => new Uint8Array(lane.memory.buffer, ptr, length),
    hasPendingLanding: () => false,
    signalBackend: {
      assertNotLanding() {},
      hasPendingLanding: () => false,
      checkActive() {},
      checkFatal() {},
      interrupted: () => 0,
      signal: () => 0,
      defaultSignal: () => 0,
      signalMask: () => 0,
      signalPending: () => 0,
      claimSignal: () => 0,
      sigsuspend: () => 0,
      sigtimedwait: () => 0,
    },
  }
  installEventFdMaterializers(lane.wasi.descriptors, () => host)
  return () => host
}

interface EventCase {
  readonly name: string
  readonly opcode: number
  /** Create the descriptor the call starts on, or its replacement, in lane A. */
  readonly create: (host: () => EpollAbiHost, replacement: boolean) => number
  /** B's call on `fd`, which must act on the replacement. */
  readonly check: (host: () => EpollAbiHost, fd: number, view: DataView) => void
}

function armedTimer(host: () => EpollAbiHost, replacement: boolean): number {
  const fd = runTimerfdCreate(host, CLOCK_MONOTONIC, 0)
  const spec = host().view(SPEC, SPEC_BYTES)
  spec.setBigInt64(SPEC_INTERVAL_SECONDS, replacement ? 200n : 100n, true)
  spec.setBigInt64(SPEC_VALUE_SECONDS, 1000n, true)
  expect(runTimerfdSettime(host, fd, 0, SPEC, 0)).toBe(0)
  return fd
}

function readyEpoll(host: () => EpollAbiHost, replacement: boolean): number {
  const epoll = runEpollCreate1(host, 0)
  if (!replacement) return epoll
  watchReads(host, epoll, runEventfd(host, INITIAL_VALUE, 0))
  return epoll
}

/** Add `fd` to `epoll` with `TAG` as its data. */
function watchReads(host: () => EpollAbiHost, epoll: number, fd: number): void {
  const event = host().view(EVENT, EPOLL_EVENT_BYTES)
  event.setUint32(0, PollEvent.POLLIN, true)
  event.setBigUint64(EPOLL_EVENT_DATA_OFFSET, TAG, true)
  expect(runEpollCtl(host, epoll, EpollCtlOp.ADD, fd, EVENT)).toBe(0)
}

const EVENT_CASES: readonly EventCase[] = [
  {
    name: "an eventfd read",
    opcode: VfsOpcode.EVENTFD_READ,
    create: (host, replacement) => runEventfd(host, replacement ? INITIAL_VALUE : 1, 0),
    check: (host, fd) => {
      const value = new Uint8Array(8)
      const read = withDescriptor(host().descriptors, fd, RIGHT_FD_READ, ({ resource }) => {
        if (!("tryRead" in resource) || !resource.tryRead) throw new Error("not an eventfd")
        return resource.tryRead([value])
      })
      expect(read).toBe(value.length)
      expect(value[0]).toBe(INITIAL_VALUE)
    },
  },
  {
    name: "timerfd_settime",
    opcode: VfsOpcode.TIMERFD_SETTIME,
    create: armedTimer,
    check: (host, fd, view) => {
      expect(runTimerfdSettime(host, fd, 0, SPEC, SPEC + SPEC_BYTES)).toBe(0)
      expect(view.getBigInt64(SPEC + SPEC_BYTES + SPEC_INTERVAL_SECONDS, true)).toBe(200n)
    },
  },
  {
    name: "timerfd_gettime",
    opcode: VfsOpcode.TIMERFD_GETTIME,
    create: armedTimer,
    check: (host, fd, view) => {
      expect(runTimerfdGettime(host, fd, SPEC)).toBe(0)
      expect(view.getBigInt64(SPEC + SPEC_INTERVAL_SECONDS, true)).toBe(200n)
    },
  },
  {
    name: "a signalfd mask change",
    opcode: VfsOpcode.SIGNALFD_OPEN,
    create: (host) => {
      host().view(MASK, 8).setBigUint64(0, 1n, true)
      return runSignalfd(host, -1, MASK, 0)
    },
    check: (host, fd) => expect(runSignalfd(host, fd, MASK, 0)).toBe(fd),
  },
  {
    name: "epoll_pwait",
    opcode: VfsOpcode.EPOLL_WAIT_POLL,
    create: readyEpoll,
    check: (host, fd, view) => {
      expect(runEpollPwait(host, fd, EVENTS_OUT, 1, 0n, 0, COUNT_OUT)).toBe(0)
      expect(view.getInt32(COUNT_OUT, true)).toBe(1)
      expect(view.getBigUint64(EVENTS_OUT + EPOLL_EVENT_DATA_OFFSET, true)).toBe(TAG)
    },
  },
  {
    name: "epoll_ctl on a replaced epoll descriptor",
    opcode: VfsOpcode.EPOLL_CTL,
    create: readyEpoll,
    check: (host, fd) => {
      const watched = runEventfd(host, 0, 0)
      expect(runEpollCtl(host, fd, EpollCtlOp.ADD, watched, EVENT)).toBe(0)
    },
  },
  {
    name: "epoll_ctl on a replaced target",
    opcode: VfsOpcode.EPOLL_CTL,
    create: (host) => runEventfd(host, 0, 0),
    check: (host, fd) => {
      const epoll = runEpollCreate1(host, 0)
      expect(runEpollCtl(host, epoll, EpollCtlOp.ADD, fd, EVENT)).toBe(0)
    },
  },
]

for (const { name, opcode, create, check } of EVENT_CASES) {
  test(`${name} acts on the descriptor another thread put there`, () => {
    withSiblingKernelLanes(guest, (a, b) => {
      const hostA = eventHost(a)
      const hostB = eventHost(b)
      const fd = create(hostA, false)
      const replacement = create(hostA, true)
      expect(Math.min(fd, replacement)).toBeGreaterThan(0)
      expect(b.wasi.descriptors.get(fd)).toBeDefined()
      const requests = beforeRequest(b, opcode, () =>
        expect(a.call("fd_renumber", replacement, fd)).toBe(SUCCESS),
      )
      check(hostB, fd, new DataView(b.memory.buffer))
      expect(requests.sent).toBe(2)
    })
  })
}

test("epoll_ctl forgets only the descriptor that was replaced", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    const hostA = eventHost(a)
    const hostB = eventHost(b)
    const epoll = runEpollCreate1(hostA, 0)
    const target = runEventfd(hostA, 0, 0)
    const replacement = runEventfd(hostA, 0, 0)
    const { descriptors } = b.wasi
    const epollEntry = descriptors.get(epoll)
    const targetEntry = descriptors.get(target)
    const requests = beforeRequest(b, VfsOpcode.EPOLL_CTL, () =>
      expect(a.call("fd_renumber", replacement, target)).toBe(SUCCESS),
    )
    watchReads(hostB, epoll, target)
    expect(requests.sent).toBe(2)
    expect(descriptors.peek(epoll)).toBe(epollEntry!)
    expect(descriptors.peek(target)).not.toBe(targetEntry)
  })
})

/** `runtime_proc.read` and `write` in `lane`. */
function transfers(lane: KernelLane) {
  const { imports } = new ProcessABI({
    pid: 1,
    processIdentity: { pid: 1, parentPid: 0 },
    memory: lane.memory,
    descriptors: lane.wasi.descriptors,
    fs: lane.fs,
    service: {} as ProcessService,
    signals: workerProcessState(createWorkerProcessTransport()).signals,
    wake: new Int32Array(new SharedArrayBuffer(4)),
  })
  return { read: imports.read!, write: imports.write! }
}

test("runtime_proc.read and write act once on the eventfd another thread put there", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    const hostA = eventHost(a)
    eventHost(b)
    const view = new DataView(b.memory.buffer)
    const { read, write } = transfers(b)
    const value = (fd: number) => {
      const bytes = new DataView(a.memory.buffer)
      expect(transfers(a).read(fd, PATH, 8)).toBe(8)
      return bytes.getBigUint64(PATH, true)
    }
    for (const call of ["read", "write"] as const) {
      const old = runEventfd(hostA, 1, 0)
      const alias = a.wasi.descriptors.dup(old)
      const replacement = runEventfd(hostA, INITIAL_VALUE, 0)
      const kept = a.wasi.descriptors.dup(replacement)
      expect(b.wasi.descriptors.get(old)).toBeDefined()
      const opcode = call === "read" ? VfsOpcode.EVENTFD_READ : VfsOpcode.EVENTFD_WRITE
      const requests = beforeRequest(b, opcode, () =>
        expect(a.call("fd_renumber", replacement, old)).toBe(SUCCESS),
      )
      view.setBigUint64(PATH, 2n, true)
      expect(call === "read" ? read(old, PATH, 8) : write(old, PATH, 8)).toBe(8)
      expect(requests.sent).toBe(2)
      if (call === "read") expect(view.getBigUint64(PATH, true)).toBe(BigInt(INITIAL_VALUE))
      else expect(value(kept)).toBe(BigInt(INITIAL_VALUE) + 2n)
      expect(value(alias)).toBe(1n)
    }
  })
})

/** The waits a blocked call makes before its wake, and the most it may make in all. */
const REPLACED_AT = 1
const WOKEN_AT = 2
const WAITS_CAP = 6

/** Replace the descriptor in the first wait, and wake its old description in the second. */
function replacedWhileBlocked(replace: () => void, wake: () => void): () => void {
  let waits = 0
  return () => {
    waits++
    if (waits === REPLACED_AT) replace()
    if (waits === WOKEN_AT) wake()
    if (waits > WAITS_CAP) throw new Error("the wait moved away from its description")
  }
}

for (const kind of ["epoll", "eventfd"] as const) {
  test(`a blocked epoll_pwait keeps its epoll after another thread puts an ${kind} there`, () => {
    withSiblingKernelLanes(guest, (a, b) => {
      const hostA = eventHost(a)
      const epoll = runEpollCreate1(hostA, 0)
      const watched = runEventfd(hostA, 0, 0)
      watchReads(hostA, epoll, watched)
      const replacement = kind === "epoll" ? runEpollCreate1(hostA, 0) : runEventfd(hostA, 0, 0)
      const hostB = eventHost(
        b,
        replacedWhileBlocked(
          () => expect(a.call("fd_renumber", replacement, epoll)).toBe(SUCCESS),
          () => expect(a.fs.events!.eventfdWrite(eventHandle(a, watched), 1n, 0)).toBe(0),
        ),
      )
      expect(runEpollPwait(hostB, epoll, EVENTS_OUT, 1, -1n, 0, COUNT_OUT)).toBe(0)
      const view = new DataView(b.memory.buffer)
      expect(view.getInt32(COUNT_OUT, true)).toBe(1)
      expect(view.getBigUint64(EVENTS_OUT + EPOLL_EVENT_DATA_OFFSET, true)).toBe(TAG)
    })
  })
}

test.each([
  ["replaced", "does not move to the new epoll"],
  ["closed", "reports the interrupt"],
] as const)("an interrupted epoll_pwait whose epoll another thread %s %s", (change) => {
  withSiblingKernelLanes(guest, (a, b) => {
    const hostA = eventHost(a)
    const epoll = runEpollCreate1(hostA, 0)
    const replacement = readyEpoll(hostA, true)
    const hostB = eventHost(b, () => requestSignal(signals, Signal.SIGUSR1))
    const { signals } = hostB().signalView
    const { signalState, interrupt } = signals
    setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
    const held: boolean[] = []
    // Another thread takes the signal, so no handler runs here and the wait would start again.
    const dispatcher: SignalDispatcherHandle = {
      hasDispatcher: true,
      endRequestPending: false,
      deliveryHinted: false,
      dispatchPendingSignals: () => {
        held.push(b.fs.client.holdsDescriptor(epoll))
        expect(takeSignal(signalState, interrupt)).toBe(Signal.SIGUSR1)
        const result =
          change === "closed"
            ? a.call("fd_close", epoll)
            : a.call("fd_renumber", replacement, epoll)
        expect(result).toBe(SUCCESS)
        return {
          kind: SignalDispatchKind.dispatched,
          handlersRun: 0,
          restart: true,
          endsDownload: false,
        }
      },
      dispatchAfterEffect() {},
    }
    const backend = { ...hostB().signalBackend, dispatcher: dispatcher as SignalDispatcher }
    const host = { ...hostB(), signalBackend: backend }
    expect(runEpollPwait(() => host, epoll, EVENTS_OUT, 1, -1n, 0, COUNT_OUT)).toBe(-EINTR)
    expect(held).toEqual([false])
  })
})

/** A dispatcher whose handler throws `error`, as the real one records and rethrows it. */
function throwingDispatcher(error: unknown): SignalDispatcherHandle {
  return {
    hasDispatcher: true,
    endRequestPending: false,
    deliveryHinted: false,
    dispatchPendingSignals: () => {
      recordHandlerError(error)
      throw error
    },
    dispatchAfterEffect() {},
  }
}

for (const [name, error] of [
  ["a trap", new WebAssembly.RuntimeError("unreachable")],
  ["a replaced descriptor's own error", new DescriptorSlotChanged()],
] as const) {
  test(`${name} that leaves a handler leaves the interrupted call and repeats nothing`, () => {
    withSiblingKernelLanes(guest, (a, b) => {
      const epoll = runEpollCreate1(eventHost(a), 0)
      // Before B looks the epoll up, so that B's table knows how to open event descriptors.
      const hostB = eventHost(b, () => requestSignal(signals, Signal.SIGUSR1))
      const dispatcher = throwingDispatcher(error)
      let attempts = 0
      const interrupted = () => {
        attempts++
        return runInterruptibleImport<number>(
          dispatcher,
          () => {
            throw new RestartError(RestartClass.NOHAND)
          },
          () => -EINTR,
        )
      }
      const { descriptors } = b.wasi
      const entry = descriptors.get(epoll)!
      expect(thrownBy(() => withDescriptor(descriptors, epoll, 0n, interrupted))).toBe(error)
      expect(thrownBy(() => descriptors.withReplacements(epoll, interrupted))).toBe(error)
      expect(attempts).toBe(2)
      expect(descriptors.peek(epoll)).toBe(entry)

      const { signals } = hostB().signalView
      const { signalState, interrupt } = signals
      setSignalDisposition(signalState, Signal.SIGUSR1, SignalDisposition.HANDLE, interrupt)
      const backend = { ...hostB().signalBackend, dispatcher: dispatcher as SignalDispatcher }
      const host = { ...hostB(), signalBackend: backend }
      const wait = () => runEpollPwait(() => host, epoll, EVENTS_OUT, 1, -1n, 0, COUNT_OUT)
      expect(thrownBy(wait)).toBe(error)
      expect(descriptors.peek(epoll)).toBe(entry)
    })
  })
}

function thrownBy(action: () => unknown): unknown {
  try {
    action()
  } catch (error) {
    return error
  }
  throw new Error("nothing was thrown")
}

test("a blocked eventfd read keeps its eventfd after another thread puts one there", () => {
  withSiblingKernelLanes(guest, (a, b) => {
    const hostA = eventHost(a)
    const fd = runEventfd(hostA, 0, 0)
    const alias = a.wasi.descriptors.dup(fd)
    const replacement = runEventfd(hostA, 0, 0)
    const hostB = eventHost(
      b,
      replacedWhileBlocked(
        () => expect(a.call("fd_renumber", replacement, fd)).toBe(SUCCESS),
        () => expect(a.fs.events!.eventfdWrite(eventHandle(a, alias), 1n, 0)).toBe(0),
      ),
    )
    const value = new Uint8Array(8)
    const read = withDescriptor(hostB().descriptors, fd, RIGHT_FD_READ, ({ resource }) => {
      if (!("read" in resource)) throw new Error("not an eventfd")
      return resource.read([value]) as number
    })
    expect(read).toBe(value.length)
    expect(value[0]).toBe(1)
  })
})

const eventHandle = (lane: KernelLane, fd: number) =>
  descriptorHandle(lane.wasi.descriptors.get(fd)!)!
