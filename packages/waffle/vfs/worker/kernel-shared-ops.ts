import type { VfsEngine } from "../engine.js"
import type { FsContextTable } from "../kernel/index.js"
import { executeReadRects, ReadFileHandleTable } from "../shared/read-rects.js"
import type {
  ProducerMemoryAttachment,
  SharedMappingHost,
  SharedMappingManager,
} from "../shared/mappings.js"
import { ROOT_CALLER, type ContextKey } from "../types.js"
import {
  KernelRequestType,
  ProducerMemoryEventType,
  type KernelWorkerRequest,
  type KernelWorkerResponse,
} from "./protocol.js"
import { VfsReadRectsPortHost } from "./read-rects-port.js"

export interface SharedOpDispatchResult {
  readonly response: KernelWorkerResponse
  readonly transfer?: Transferable[]
  readonly undo?: () => Promise<void> | void
}

export function createKernelSharedMappingHost(params: {
  readonly isDisposed: () => boolean
  readonly askPage: <T>(
    build: (request: number) => {
      readonly type: typeof ProducerMemoryEventType.REQUEST
      readonly contextKey: ContextKey
      readonly request: number
    },
  ) => Promise<T | undefined>
  readonly emitDetached: (contextKey: ContextKey, attachSeq: number) => void
}): SharedMappingHost {
  return {
    requestProducerMemory: async (contextKey) => {
      if (params.isDisposed()) return undefined
      const answer = await params.askPage<ProducerMemoryAttachment | undefined>((request) => ({
        type: ProducerMemoryEventType.REQUEST,
        contextKey,
        request,
      }))
      if (!answer || !(answer.memory instanceof WebAssembly.Memory)) return undefined
      return answer
    },
    notifyProducerMemoryDetached: (contextKey, attachSeq) => {
      if (params.isDisposed()) return
      params.emitDetached(contextKey, attachSeq)
    },
  }
}

export type SharedOpsRequest = Extract<
  KernelWorkerRequest,
  {
    readonly type:
      | typeof KernelRequestType.DETACH_PRODUCER_MEMORY
      | typeof KernelRequestType.OPEN_READ_FILE_HANDLE
      | typeof KernelRequestType.RETAIN_READ_FILE_HANDLE
      | typeof KernelRequestType.CLOSE_READ_FILE_HANDLE
      | typeof KernelRequestType.READ_RECTS
      | typeof KernelRequestType.OPEN_READ_RECTS_PORT
  }
>

export class KernelSharedOps {
  private readonly readHandles = new ReadFileHandleTable()
  private readonly readRectsPorts = new Set<VfsReadRectsPortHost>()

  constructor(
    private readonly engine: VfsEngine,
    private readonly processTable: FsContextTable,
    private readonly sharedMappings: SharedMappingManager,
    private readonly detachProducer: (contextKey: ContextKey) => Promise<void>,
  ) {}

  async handle(req: SharedOpsRequest): Promise<SharedOpDispatchResult> {
    switch (req.type) {
      case KernelRequestType.DETACH_PRODUCER_MEMORY:
        await this.detachProducer(req.contextKey)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.OPEN_READ_FILE_HANDLE: {
        const handle = await this.readHandles.openPath(this.engine, req.path, ROOT_CALLER)
        return {
          response: { id: req.id, ok: true, result: handle },
          undo: () => this.readHandles.close(handle),
        }
      }
      case KernelRequestType.RETAIN_READ_FILE_HANDLE: {
        const handle = await this.readHandles.retainProcessFd(
          this.processTable,
          req.contextKey,
          req.fd,
        )
        return {
          response: { id: req.id, ok: true, result: handle },
          undo: () => this.readHandles.close(handle),
        }
      }
      case KernelRequestType.CLOSE_READ_FILE_HANDLE:
        await this.readHandles.close(req.handle)
        return { response: { id: req.id, ok: true } }
      case KernelRequestType.READ_RECTS: {
        const buffer = await executeReadRects(
          this.engine,
          this.sharedMappings,
          this.readHandles,
          req.request,
        )
        return { response: { id: req.id, ok: true, result: buffer }, transfer: [buffer] }
      }
      case KernelRequestType.OPEN_READ_RECTS_PORT: {
        const hostPort = new VfsReadRectsPortHost(req.port, (readReq) =>
          executeReadRects(this.engine, this.sharedMappings, this.readHandles, readReq),
        )
        this.readRectsPorts.add(hostPort)
        return {
          response: { id: req.id, ok: true },
          undo: () => {
            this.readRectsPorts.delete(hostPort)
            hostPort.close()
          },
        }
      }
    }
  }

  async dispose(attempt: (op: () => Promise<void>) => Promise<void>): Promise<void> {
    for (const portHost of this.readRectsPorts) portHost.close()
    this.readRectsPorts.clear()
    await attempt(() => this.readHandles.closeAll())
  }
}
