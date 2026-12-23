/**
 * The time that this process has computed, for tests of turns. While the process waits for a core on a busy computer, no turn
 * is used up, so a command is as short as on a computer that has nothing else to do.
 */
export function computedMs(): number {
  const { user, system } = process.cpuUsage()
  return (user + system) / 1000
}
