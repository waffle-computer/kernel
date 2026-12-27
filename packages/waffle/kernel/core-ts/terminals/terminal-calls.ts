/** The system calls on terminals, for both sides of one. */
import { BLOCK, GONE, type Stat } from "../abi/calls.ts"
import { Restart, type Seat } from "../abi/placement.ts"
import { EFAULT, EINTR, EINVAL, ENOTTY, ENXIO, FT_CHAR, type Guest } from "../abi/wire.ts"
import type { CombinedCalls, FileCalls } from "../combined/calls.ts"
import { Device } from "../combined/devices.ts"
import { F, MAX_TERMINALS, P } from "../combined/kernel/layout.ts"
import type { AddedImport } from "../combined/modules.ts"
import type { Task } from "../combined/task.ts"
import { Kind } from "./kernel/kinds.ts"
import { asAsked, newRead, PTY_MAJOR, readMaster, type ReadState, type Terminals, writeMaster } from "./kernel/tty.ts"

export const PTMX = 0x502
/** Others may write to a terminal by way of the group `tty`, and only its owner may read. */
const TTY_MODE = 0o620
const TTY_GROUP = 5
/** The file store never gets so far. */
const TTY_INODES = 2 ** 32

/** Reads that wait, with their time limits. */
const reads = new WeakMap<Task, ReadState>()

export function addTerminalCalls(calls: CombinedCalls, terminals: Terminals): void {
  const { kernel } = calls
  const ioctl: FileCalls["ioctl"] = (p, file, request, arg, view) => {
    try {
      return unlessGone(p, terminals.ioctl(p.slot, file, request, arg, view))
    } catch (error) {
      if (error instanceof RangeError && String(error).includes("bounds")) return -EFAULT
      throw error
    }
  }
  /** A hang-up may have ended the program while it made this call. Then it gets no answer. */
  const unlessGone = (p: Task, result: number): number => (result < 0 && result !== BLOCK && calls.gone(p) ? GONE : result)
  /** The same for a descriptor and for the name in `/dev/pts`, by which `ttyname` knows that they are one. */
  const describe = (terminal: number, out: Stat): void => {
    out.ino = TTY_INODES + terminal
    out.rdev = PTY_MAJOR + terminal
    out.mode = TTY_MODE
    out.gid = TTY_GROUP
    out.uid = terminals.ownerOf(terminal)
  }
  calls.added[Kind.TERMINAL] = {
    type: FT_CHAR,
    name: (file) => `/dev/pts/${kernel.fileWord(file, F.Target)}`,
    describe: (file, out) => describe(kernel.fileWord(file, F.Target), out),
    read(p, file, into, nonblocking) {
      const state = reads.get(p) ?? newRead()
      const count = terminals.read(p.slot, file, nonblocking, into, state)
      if (count !== BLOCK) {
        reads.delete(p)
        // To a `read` that begins after it, a hang-up looks like the end of a file.
        return count <= 0 && calls.gone(p) ? GONE : count
      }
      reads.set(p, state)
      p.deadline = state.until
      return BLOCK
    },
    write(p, file, from, nonblocking, goesOn) {
      const count = terminals.write(p.slot, file, nonblocking, from, goesOn)
      const terminal = kernel.fileWord(file, F.Target)
      if (terminals.isWriting(p.slot, terminal)) p.endWrite ??= () => terminals.endWrite(p.slot, terminal)
      else p.endWrite = undefined
      return unlessGone(p, count)
    },
    ioctl,
  }
  calls.added[Kind.MASTER] = {
    type: FT_CHAR,
    name: () => "/dev/ptmx",
    describe: (_file, out) => void (out.rdev = PTMX),
    read: (p, file, into, nonblocking) => readMaster(terminals, p.slot, file, nonblocking, into),
    write: (p, file, from, nonblocking) => writeMaster(terminals, p.slot, file, nonblocking, from),
    ioctl,
  }
  calls.devices.set(Device.TTY, ({ home }, flags, fdFlags) => {
    const terminal = kernel.proc(home, P.Terminal) - 1
    return terminal < 0 ? -ENXIO : kernel.update(() => terminals.open(home, terminal, flags, fdFlags, false))
  })
  calls.devices.set(PTMX, ({ home }, flags, fdFlags) => terminals.openMaster(home, flags, fdFlags))
  for (let terminal = 0; terminal < MAX_TERMINALS; terminal++) {
    calls.devices.set(PTY_MAJOR + terminal, ({ home }, flags, fdFlags, takes) => kernel.update(() => terminals.open(home, terminal, flags, fdFlags, takes)))
    calls.deviceStats.set(PTY_MAJOR + terminal, (out) => describe(terminal, out))
  }
}

export function terminalImports(seat: Seat<Task>, guest: Guest, calls: CombinedCalls, terminals: Terminals): Record<string, AddedImport> {
  const { kernel } = calls
  const forget = (): void => {
    reads.delete(seat.proc)
    terminals.forgetRead(seat.proc.slot)
    seat.proc.writeEnds()
  }
  // As on Linux, a read that is made again after a handler has its whole time limit again, and others may write meanwhile.
  seat.notes.push({
    putAside() {
      forget()
      return () => {}
    },
    forget,
  })
  const store = (out: number, fd: number): number => {
    if (fd < 0) return fd
    guest.view.setInt32(out >>> 0, fd, true)
    return 0
  }
  return {
    // It waits only when it sends SIGTTOU to a job in the background.
    "runtime_proc.tty_ioctl": {
      arity: 3,
      call: (fd: number, request: number, arg: number) => {
        guest.follow()
        return calls.ioctl(seat.proc, fd, request >>> 0, arg >>> 0, guest.view)
      },
      restart: Restart.SYS,
      interrupted: () => -EINTR,
    },
    "runtime_proc.tty_openpt": (flags: number, out: number) => {
      if (!guest.holds(out >>> 0, 4)) return -EFAULT
      const how = asAsked(flags)
      return how ? store(out, terminals.openMaster(seat.proc.home, how.flags, how.fdFlags)) : -EINVAL
    },
    "runtime_proc.tty_open_peer": (master: number, flags: number, out: number) => {
      if (!guest.holds(out >>> 0, 4)) return -EFAULT
      const file = calls.fileOf(seat.proc, master)
      if (file < 0 || kernel.fileWord(file, F.Kind) !== (Kind.MASTER as number)) return file < 0 ? -8 : -ENOTTY
      return store(out, kernel.update(() => terminals.openPeer(seat.proc.home, kernel.fileWord(file, F.Target), flags)))
    },
  }
}
