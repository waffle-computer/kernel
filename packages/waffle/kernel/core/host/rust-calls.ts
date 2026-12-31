import { type Seat, Restart } from "../../abi/placement.ts"
import { clockResolution, unameRelease } from "../../abi/system.ts"
import type { AddedImport } from "../../modules.ts"
import { gpuImports } from "../../graphics/imports.ts"
import { GONE } from "../../abi/calls.ts"
import { signalZero, toBits } from "../../abi/process.ts"
import { EINTR, EINVAL, type Guest, SignalMode } from "../../abi/wire.ts"
import type { SystemImage } from "../../late/system-image.ts"
import { alarmOf } from "../../tables/alarms.ts"
import { TaskCalls } from "../../worker/task/callbacks.ts"
import { host } from "../../worker/task/host-calls.ts"
import type { Lifecycle } from "../../worker/task/spawn.ts"
import type { Task } from "../../worker/task/task.ts"
import type { Unfinished } from "../../worker/task/unfinished.ts"
import type { Opens } from "../host-calls.ts"
import type { RustCore } from "../core.ts"
import type { WorkerFiles } from "./worker-files.ts"
import { required, type WorkerInRust } from "./worker-in-rust.ts"

const ALL_SIGNALS = -1

/** The bridge handles ordinary signals and descriptors. These callbacks are for the host and for a child before its first call. */
export class RustCalls extends TaskCalls<WorkerInRust, WorkerFiles> {
  constructor(
    kernel: WorkerInRust,
    files: WorkerFiles,
    image: SystemImage,
    lifecycle: Lifecycle,
    readonly core: RustCore,
  ) {
    super(kernel, files, image, lifecycle, (owner, slot) => {
      required(core.ringAlarm(slot))
      return alarmOf(owner, slot)
    })
  }

  hostImports(seat: Seat<Task>, guest: Guest): Readonly<Record<string, AddedImport>> {
    seat.notes.push({
      putAside: () => {
        this.letGo(seat.proc, 0)
        return () => {}
      },
      forget: () => void this.letGo(seat.proc, 0),
      leave: () => this.letGoOfKept(seat.proc.slot),
    })
    return {
      ...gpuImports(seat, guest, this),
      "wasi_snapshot_preview1.clock_res_get": clockResolution(guest),
      "runtime_fs.uname_release": unameRelease(guest),
      "runtime_proc.fork_reserve": {
        arity: 0,
        call: () => this.forkReserve(seat.proc),
        restart: Restart.NOINTR,
        interrupted: () => EINTR,
      },
    }
  }

  wouldHoldBack(p: Task, mask?: bigint): boolean {
    return (
      !host.calling && this.core.holdsBack(p.slot, mask === undefined ? ALL_SIGNALS : toBits(mask))
    )
  }
  signal(p: Task, signal: number, mode: number): number {
    if (signal === 0) return signalZero(this, p, mode)
    if ((mode & SignalMode.MASK) !== (SignalMode.ABORT as number)) return -EINVAL
    p.over ??= signal
    return GONE
  }
  close(p: Task, fd: number): number {
    return required(this.core.close(p.home, fd))
  }
  dup(p: Task, fd: number, target: number, exact: boolean, cloexec: boolean): number {
    return required(this.core.dup(p.home, fd, target, exact, cloexec))
  }
  openForChild(p: Task, path: string, how: Opens, by: Unfinished): number {
    return required(this.core.open(p.slot, path, how, by))
  }
  changeDirectory(p: Task, fd: number): number {
    return required(this.core.fchdir(p.slot, fd))
  }
  workIn(p: Task, path: string, by: Unfinished): number {
    return required(this.core.chdir(p.slot, path, by))
  }
  getcwd(p: Task): string | number {
    return required(this.core.getcwd(p.slot))
  }
}
