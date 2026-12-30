export enum Ctl {
  ADD = 1,
  DEL = 2,
  MOD = 3,
}

/** Bits of `epoll_event.events` beside those of `poll`. */
export enum EpollBit {
  EXCLUSIVE = 1 << 28,
  /** For computers that sleep. It is taken, and means nothing here. */
  WAKEUP = 1 << 29,
  ONESHOT = 1 << 30,
  /** Bit 31, as a signed word. */
  ET = 1 << 31,
}

export enum TimerClock {
  REALTIME = 0,
  MONOTONIC = 1,
}

/** What a `read` of a `signalfd` brings for each signal: `struct signalfd_siginfo`. */
export const SIGNAL_RECORD = 128

export enum SignalRecord {
  Signo = 0,
  Code = 8,
  Pid = 12,
  Status = 40,
}

/** How `eventfd`, `timerfd_create`, `signalfd` and `epoll_create1` make a descriptor. */
export enum Flag {
  CLOEXEC = 1,
  NONBLOCK = 2,
  SEMAPHORE = 4,
}

/** `struct epoll_event`, `struct itimerspec`, and what `sigtimedwait` tells. */
export const EVENT_BYTES = 16

export const TIMER_BYTES = 32

export const SIGINFO_BYTES = 24

/** How `timerfd_settime` takes its time. */
export enum TimerFlag {
  ABSTIME = 1,
  CANCEL_ON_SET = 2,
}

/** Clocks that programs name only here. The first goes on like the monotonic one, and the others would wake a computer. */
export enum TimerClockName {
  BOOTTIME = 7,
  REALTIME_ALARM = 8,
  BOOTTIME_ALARM = 9,
}
