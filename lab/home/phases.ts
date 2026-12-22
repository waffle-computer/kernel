/** Where the time of one command goes. Each mark adds the time since the mark before it. */
export enum Phase {
  /** The shell's own work, up to its request to fork. */
  SHELL,
  /** The shell unwinds its stack into memory. */
  UNWIND,
  /** Copy the shell's memory aside, or into a second instance. */
  COPY,
  /** The child rebuilds the stack. */
  CHILD,
  /** The child's own work up to `exec`: signals, PATH lookup. */
  CHILD_WORK,
  /** The `exec` call: find the file, build arguments, close descriptors. */
  EXEC,
  /** The old stack is thrown away. */
  LEAVE,
  /** Make the new program's instance. */
  INSTANCE,
  /** Enter it, up to its first system call. */
  ENTER,
  /** The program's own work, up to its exit. */
  RUN,
  /** Exit: close descriptors, tell the parent. */
  EXIT,
  /** The program's stack is thrown away. */
  LEFT,
  /** Put the shell's memory back. */
  RESTORE,
  /** The shell rebuilds its stack. */
  PARENT,
  /** The shell's SIGCHLD handler and `wait`, up to the collected status. */
  WAIT,
}
export class Phases {
  readonly sums = new Float64Array(Phase.WAIT + 1)
  private last = performance.now()
  mark(phase: Phase): void {
    const time = performance.now()
    this.sums[phase]! += time - this.last
    this.last = time
  }
  /** Microseconds per command. */
  report(commands: number): Record<string, number> {
    const rows: Record<string, number> = {}
    this.sums.forEach((ms, phase) => (rows[Phase[phase]!] = Math.round((ms / commands) * 1e4) / 10))
    return rows
  }
}
