/**
 * The time that this thread has computed, for tests of turns. While it waits for a core on a busy computer, no turn is used
 * up, so a command is as short as on a computer that has nothing else to do. The engine's own threads, which compile and
 * collect garbage, don't count either.
 */
export function computedMs(): number {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}
