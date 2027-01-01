import type { afterAll, afterEach, beforeAll } from "bun:test"

/** Those of the file whose tests need it. */
interface Hooks {
  readonly beforeAll: typeof beforeAll
  readonly afterEach: typeof afterEach
  readonly afterAll: typeof afterAll
}

/** From the moment that it `isFull`, no Worker of this file gets a new memory from the engine. After each test it has some again. */
export function fullEngine({ beforeAll, afterEach, afterAll }: Hooks): { isFull: boolean } {
  const engine = { isFull: false }
  const { Memory } = WebAssembly
  class Scarce extends Memory {
    constructor(asked: WebAssembly.MemoryDescriptor) {
      if (engine.isFull) throw new RangeError("could not allocate memory")
      super(asked)
    }
  }
  beforeAll(() => void (WebAssembly.Memory = Scarce))
  afterEach(() => void (engine.isFull = false))
  afterAll(() => void (WebAssembly.Memory = Memory))
  return engine
}
