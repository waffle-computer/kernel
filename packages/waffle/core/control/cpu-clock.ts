/** A running image's CPU clocks, in whole microseconds. None ever goes backwards. */
export interface CpuClock {
  /** Every finished stretch of the process's images, and the caller's up to now. */
  processTime(): number
  /** The calling thread's own time up to now. */
  threadTime(): number
  /** The time of the children the process waited for, and of those they waited for. */
  childrenTime(): number
  /** Leave the calling thread's time to the program its exec starts. */
  handOver(): void
}
