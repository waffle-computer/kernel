import { Errno, VfsErrnoError } from "../errno.js"
import {
  consumesFileStage,
  RemoteMethod,
  RemoteValueKind,
  type RemoteObjectRef,
  type RemoteValue,
} from "./protocol.js"

/** Copy only the options a caller set, so absent keys never cross the Worker boundary. */
export function definedOptions<T extends object>(options: T): Partial<T> {
  const out: Partial<T> = {}
  for (const key of Object.keys(options) as (keyof T)[]) {
    if (options[key] !== undefined) out[key] = options[key]
  }
  return out
}

/**
 * Page-side proxy client for kernel `RemoteObjectTable` handles (`RootedFilesystem` roots,
 * handles, and async iterators).
 */
export class RemoteObjectClient {
  private readonly handles = new WeakMap<object, number>()
  // A caller may still run abort() in finally after the kernel consumed the stage.
  private readonly consumed = new WeakSet<object>()

  constructor(
    private readonly invokeObjectCall: (
      handle: number,
      method: string,
      args: readonly unknown[],
    ) => Promise<RemoteValue>,
  ) {}

  handleOf(value: unknown): number {
    const handle = typeof value === "object" && value !== null ? this.handles.get(value) : undefined
    if (handle === undefined) {
      throw new VfsErrnoError(Errno.EBADF, "Handle is not an owner-issued RootedFilesystem")
    }
    return handle
  }

  revive(value: RemoteValue): unknown {
    if (value.kind === RemoteValueKind.VALUE) return value.value
    if (value.kind === RemoteValueKind.READ) return value.bytes
    return this.remoteObject(value.ref)
  }

  /** A page proxy whose methods call the kernel object; `then` stays absent so it never awaits. */
  private remoteObject(ref: RemoteObjectRef): object {
    const props: Record<string, unknown> = {}
    for (const [propName, value] of Object.entries(ref.props)) props[propName] = this.revive(value)
    const methods = new Map<string, (...args: unknown[]) => unknown>()
    const proxy: object = new Proxy(props, {
      get: (target, key) => {
        if (typeof key === "symbol") return undefined
        if (key in target) return target[key]
        if (key === "then") return undefined
        let method = methods.get(key)
        if (!method) {
          method = this.remoteMethod(ref.handle, key, proxy)
          methods.set(key, method)
        }
        return method
      },
    })
    this.handles.set(proxy, ref.handle)
    return proxy
  }

  private remoteMethod(
    handle: number,
    methodName: string,
    proxy: object,
  ): (...args: unknown[]) => unknown {
    if (methodName === RemoteMethod.ABORT) {
      return async () => {
        if (!this.consumed.has(proxy)) await this.callRemote(handle, methodName, [])
      }
    }
    if (methodName === RemoteMethod.WATCH || methodName === RemoteMethod.READDIR) {
      return (...args: unknown[]) => this.remoteIterable(handle, methodName, args)
    }
    if (methodName === RemoteMethod.READ) {
      return async (into: unknown, ...rest: unknown[]) => {
        const target = into as Uint8Array
        const bytes = (await this.callRemote(
          handle,
          methodName,
          [{ remoteReadLength: target.byteLength }].concat(rest as never[]),
        )) as Uint8Array
        target.set(bytes)
        return bytes.byteLength
      }
    }
    return (...args: unknown[]) => this.callRemote(handle, methodName, args)
  }

  /** `readdir`/`watch` return synchronously; the kernel iterator opens on the first `next`. */
  private remoteIterable(handle: number, methodName: string, args: readonly unknown[]): object {
    const options = (args[args.length - 1] ?? {}) as { readonly signal?: AbortSignal }
    const signal = methodName === RemoteMethod.WATCH ? options.signal : undefined
    const sent =
      methodName === RemoteMethod.WATCH
        ? [{ ...options, signal: undefined }].map(definedOptions)
        : Array.from(args)
    // A kernel that ended its watches answers a later watch with no iterator: it ends at once.
    let opened: Promise<number | undefined> | undefined
    let closing: Promise<{ readonly done: true; readonly value: undefined }> | undefined
    const open = () => {
      if (opened) return opened
      // Publish before sending so teardown reentered during postMessage awaits the same open.
      let resolveOpen!: (value: PromiseLike<number | undefined> | number | undefined) => void
      opened = new Promise<number | undefined>((resolve) => {
        resolveOpen = resolve
      })
      resolveOpen(
        this.callRemote(handle, methodName, sent).then((it) =>
          it === undefined ? undefined : this.handleOf(it),
        ),
      )
      return opened
    }
    const onAbort = () => void finish()
    // All teardown paths share one close promise. An open that failed reported it to the read
    // that started it, and one never started has nothing to close.
    const finish = () => {
      if (closing) return closing
      signal?.removeEventListener("abort", onAbort)
      closing = (async () => {
        const it = await opened?.catch(() => undefined)
        if (it !== undefined) await this.callRemote(it, "return", []).catch(() => undefined)
        return { done: true as const, value: undefined }
      })()
      return closing
    }
    if (signal && !signal.aborted) signal.addEventListener("abort", onAbort, { once: true })
    const iterator = {
      next: async () => {
        const it = closing || signal?.aborted ? undefined : await open()
        if (it === undefined || closing || signal?.aborted) return finish()
        return this.callRemote(it, "next", [])
      },
      return: finish,
      [Symbol.asyncIterator]: () => iterator,
    }
    return iterator
  }

  private async callRemote(
    handle: number,
    method: string,
    args: readonly unknown[],
  ): Promise<unknown> {
    const wire = Array.from(args, (arg) => {
      const remote = typeof arg === "object" && arg !== null ? this.handles.get(arg) : undefined
      return remote === undefined ? arg : { remoteHandle: remote }
    })
    const value = await this.invokeObjectCall(handle, method, wire)
    if (consumesFileStage(method)) {
      const [, stage] = args
      this.consumed.add(stage as object)
    }
    return this.revive(value)
  }
}
