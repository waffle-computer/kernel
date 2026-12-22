let total = 0

/** Adds in one step. The mutant reads and writes in two, so concurrent calls lose an amount. */
export async function add(amount: number): Promise<void> {
  total += amount
}

export function read(): number {
  return total
}
