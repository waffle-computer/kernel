/** What the scenario and the simulated program say to each other. */

/** Where the program is, for the page and for a program that starts another. */
export const PROGRAM_PATH = "/bin/program"

/** Environment variable: how long the program waits for input before it asks to sleep. */
export const IDLE_MS = "IDLE_MS"
/** Environment variable: whether a read goes on after a signal, as with `SA_RESTART`. */
export const RESTARTS = "RESTARTS"
/** Environment variable: this is the program that nobody disturbs. */
export const OTHER = "OTHER"
/** A line that starts so ends the program with the status that follows. */
export const EXIT = "exit "

/** What the program says once it can take signals, and each time it took one. */
export const READY = "ready"
export const SIGNALED = "signal"

/** The program's answer to its `count`th line or signal, with how many descriptors it has. */
export function says(line: string, count: number, descriptors: number): string {
  return `<${line}|${count}|${descriptors}>\n`
}
