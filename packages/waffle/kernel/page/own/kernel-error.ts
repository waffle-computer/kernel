/** The kernel has refused something that the page asked for. */
export class KernelError extends Error {
  constructor(
    readonly errno: number,
    what: string,
    cause?: unknown,
  ) {
    super(`${what}: errno ${errno}`, { cause })
  }
}
