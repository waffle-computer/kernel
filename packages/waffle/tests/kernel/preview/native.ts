/** Lets a server of this computer listen in here, for a test with one that no program in here can run yet. */
import { once } from "node:events"
import { connect, type Socket } from "node:net"
import type { Connection, Outside } from "../../../kernel/sockets/outside.ts"

const BACKLOG = 64
const ignore = (): void => {}

/** Programs in here find it at `port`. Answers how to end the listener. What is connected goes on. */
export async function listenFor(
  outside: Outside,
  port: number,
  native: number,
): Promise<() => Promise<void>> {
  const listener = await outside.listen(port, BACKLOG)
  const serve = async (): Promise<void> => {
    for (;;) void carry(await outside.accept(listener), native).catch(ignore)
  }
  void serve().catch(ignore)
  return () => listener.close()
}
async function carry(inner: Connection, native: number): Promise<void> {
  const socket = connect({ host: "127.0.0.1", port: native, allowHalfOpen: true })
  socket.on("error", ignore)
  try {
    await once(socket, "connect")
    await Promise.all([outward(inner, socket), inward(socket, inner)])
  } finally {
    socket.destroy()
    await inner.close()
  }
}
async function outward(inner: Connection, socket: Socket): Promise<void> {
  for (;;) {
    const bytes = await inner.read()
    if (!bytes) return void socket.end()
    if (!socket.write(bytes)) await once(socket, "drain")
  }
}
async function inward(socket: Socket, inner: Connection): Promise<void> {
  for await (const bytes of socket) await inner.write(bytes as Uint8Array)
  await inner.finish()
}
