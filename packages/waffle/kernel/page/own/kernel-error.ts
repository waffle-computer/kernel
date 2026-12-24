/** What the kernel has refused the page. */
export class KernelError extends Error {
  constructor(
    readonly errno: number,
    what: string,
    cause?: unknown,
  ) {
    super(`${what}: errno ${errno}`, { cause })
  }
}
