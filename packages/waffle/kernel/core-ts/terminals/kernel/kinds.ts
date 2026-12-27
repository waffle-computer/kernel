/** Kinds of open files that the modules in this folder look after. The kernel leaves the numbers from 16 on to them. */
export enum Kind {
  /** What a program calls its terminal. */
  TERMINAL = 16,
  /** The other side of a terminal, when a program has it (`/dev/ptmx`). */
  MASTER = 17,
  SOCKET = 18,
  EVENT = 19,
  TIMER = 20,
  SIGNAL = 21,
  EPOLL = 22,
  FIFO = 23,
  /** Hears of changes to files. */
  INOTIFY = 24,
  /** Stands for a process, see `pidfd_open`. */
  PROCESS = 25,
  /** In a folder of the computer, see `kernel/node/folder`. */
  FOLDER = 26,
}
/** `fdflags` of an open file. */
export const NONBLOCK = 4
