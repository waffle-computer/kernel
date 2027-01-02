import type { RustCore } from "../../core.ts"
import type { FromPage, ToPage } from "./mail.ts"
import { workerBuffers, type WorkerBuffers } from "./worker.ts"

/** A tab gives each mount its own volume name, even on the same disk Worker. */
export interface ToDisk {
  readonly volume: string
  readonly bufferMail: FromPage
}

export interface FromDisk {
  readonly volume: string
  readonly bufferNews: ToPage
}

const tellPage = (message: FromDisk): void => postMessage(message)

export class DiskInbox {
  private mounted: { volume: string; local: WorkerBuffers } | undefined

  constructor(private readonly post: (message: FromDisk) => void = tellPage) {}

  mount(volume: string, core: RustCore): () => void {
    const local = workerBuffers(core, (bufferNews) => this.post({ volume, bufferNews }))
    const current = { volume, local }
    this.mounted = current
    return () => {
      if (this.mounted === current) this.mounted = undefined
      local.close()
    }
  }

  receive({ volume, bufferMail }: ToDisk): void {
    if (this.mounted?.volume === volume) this.mounted.local.receive(bufferMail)
  }
}
