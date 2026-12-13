export class Preparation {
  readonly controller = new AbortController()
  private failure: { readonly error: unknown } | undefined
  private readonly cleanupErrors: unknown[] = []

  stop(error: unknown): void {
    if (this.failure) return
    this.failure = { error }
    this.controller.abort(error)
  }

  cleanup(error: unknown): void {
    if (!this.failure) this.stop(error)
    else if (error !== this.failure.error) this.cleanupErrors.push(error)
  }

  errors(): unknown[] {
    return this.failure ? [this.failure.error].concat(this.cleanupErrors) : []
  }

  async run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      this.stop(error)
      throw error
    }
  }
}
