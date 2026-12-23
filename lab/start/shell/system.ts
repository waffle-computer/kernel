/// <reference lib="webworker" />
/** Waffle OS's first process with its control socket, in a Worker beside the one that runs the first shell. */
import { BLOCK } from "../../abi/calls.ts"
import { ROOT_INO } from "../../files/src/store.ts"
import { block, environment } from "../../combined/host.ts"
import { Access, FD_PREOPEN, FILE_ACCESS, P, USER } from "../../combined/kernel/layout.ts"
import { Task } from "../../combined/task.ts"
import { terminalsOf } from "../../terminals/install.ts"
import { Master } from "../../terminals/kernel/tty.ts"
import type { StartHost } from "../host.ts"
import { mark } from "../marks.ts"
import { ops } from "../worker.ts"
import { listenAt } from "./listener.ts"

export interface SystemPlan {
  readonly socket: string
  readonly port: MessagePort
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly rows: number
  readonly columns: number
  /** `/etc/init.toml`. */
  readonly config: string
}
const INIT = "init"
const CONFIG = "/etc/init.toml"
const READ_WRITE = (Access.Read | Access.Write) << FILE_ACCESS

function newTerminal(host: StartHost, rows: number, columns: number): number {
  const terminal = host.kernel.update(() => terminalsOf(host.kernel).create(Master.PAGE, rows, columns))
  if (terminal < 0) throw new Error(`no terminal: ${terminal}`)
  return terminal
}
/** Answers the number of its terminal, which is not yet anybody's. The first shell on it takes it. */
ops.system = async (host, { socket, port, argv, env, rows, columns, config }: SystemPlan): Promise<number> => {
  const { kernel, calls } = host
  mark("system: begins")
  void host.preload(INIT)
  const { files } = host
  await files.put(CONFIG, new TextEncoder().encode(config))
  // `init` makes a socket of its own beside it.
  await files.patient(() => files.giveDir(socket.slice(0, socket.lastIndexOf("/"))))
  await listenAt(host, socket, port)
  const terminal = newTerminal(host, rows, columns)
  const parent = kernel.createHost(kernel.worker)
  // Nothing in it changes users yet, and what its shells write has to belong to the one of the first shell.
  for (const word of [P.Uid, P.Gid]) kernel.setProc(parent, word, USER)
  const failed = await files.patient(() => calls.enter(parent, ROOT_INO, "/"))
  const slot = failed < 0 ? failed : kernel.fork(parent)
  if (slot < 0) throw new Error(`no process: ${slot}`)
  kernel.beFirst(slot)
  kernel.update(() => terminalsOf(kernel).open(slot, terminal, READ_WRITE, 0, false))
  for (const fd of [1, 2]) kernel.dup(slot, 0, fd, true, false)
  calls.openIn({ home: slot }, ROOT_INO, "/", true, 0, Access.Read, 0, 0, FD_PREOPEN)
  // Nobody waits for it. The page learns from `whenOver` how it ends.
  kernel.end(parent, 0)
  await host.startFirst(slot, argv[0]!, block(argv), block(environment(env)))
  mark("system: init runs")
  return terminal
}
/** A terminal for a shell that `init` will start. */
ops.terminal = (host, { rows, columns }: { rows: number; columns: number }) => Promise.resolve(newTerminal(host, rows, columns))
/** Settled when everything that was written before is on the disk. Answers an errno or 0. */
ops.save = async (host) => {
  const { kernel, calls } = host
  const me = new Task(kernel.createHost(kernel.worker), 0)
  me.outside = true
  for (;;) {
    const seen = kernel.proc(me.slot, P.Wake)
    const result = calls.sync(me)
    if (result !== BLOCK) {
      kernel.end(me.slot, 0)
      return result
    }
    kernel.parkedAt = seen
    await host.wait(me)
  }
}
