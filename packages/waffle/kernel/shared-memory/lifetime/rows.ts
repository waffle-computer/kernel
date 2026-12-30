import { Answer, type RustCore } from "../../core.ts"
import { MappingCalls } from "../calls.ts"

export interface Row {
  readonly id: number
  readonly map: ReturnType<MappingCalls["map"]>
}

/** The mappings of a memory, also those without `Filled`. Nobody else may change that list meanwhile. */
export class Rows {
  readonly calls: MappingCalls

  constructor(readonly core: RustCore) {
    this.calls = new MappingCalls(core)
  }

  /** Repeats a call until it has had the kernel's lock. It throws in a Worker that was told to stop. */
  patient(call: (calls: MappingCalls) => number): number {
    for (;;) {
      const answer = call(this.calls)
      if (answer !== Answer.BUSY) return answer
      this.core.around.awaitLock()
    }
  }

  of(slot: number): readonly Row[] {
    const caller = this.core.caller(slot)
    const rows: Row[] = []
    for (let after = 0; ;) {
      const id = this.patient((calls) => calls.call("mapping_copy", caller, after))
      if (id === 0) return rows
      // Also when there was no answer. The list would begin again for ever.
      if (!(id > 0)) throw new Error(`cannot list the mappings of a program (${id})`)
      rows.push({ id, map: this.calls.map() })
      after = id
    }
  }
}
