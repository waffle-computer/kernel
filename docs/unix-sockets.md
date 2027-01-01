# Unix-domain stream sockets

Guests of one runtime can listen on and connect to pathname stream sockets, such as
`/tmp/vite.sock`, and Linux abstract names, such as `"\0nitro-worker.sock"`. A pathname socket is
a real node in Waffle's filesystem; an abstract name lives only in the runtime's network. The bytes
travel through the same in-memory streams as loopback TCP. Nothing reaches the host operating
system.

This release does not support shared memory between programs, file descriptors in socket messages or `readRects`.

Use `waffle-sockets.o` from the [Waffle sysroot](wasi-libc.md).
`sendmsg` with a nonzero file count fails with `ENOTSUP` on a valid stream.
`recvmsg` reports zero descriptors.

## Names

A pathname socket appears in its directory. A second bind to an existing
name fails with `EADDRINUSE`. A program connecting by path needs write
permission on the socket. Unlink the name when a guest server shuts down.
For a temporary socket use `/run` or `/tmp`. A [Linux host mount](guides/node-host.md#use-a-linux-directory)
cannot hold a socket.

## Abstract names

An abstract name begins with a zero byte. Pass the exact address length
to `bind` and `connect`. There is no file to remove. The name becomes
available again when the last reference closes.

## Trusted local services

A runtime host can bind a stream socket under a directory lease. A guest uses
[the kernel socket imports](host-abi.md#kernel-posix-sockets-runtime_net) to connect,
send bytes and read replies. The listener uses a `MessagePort` to talk to the service.

```ts
const directory = await runtime.filesystem.directoryHandle("/run")
const network = await runtime.network()
const listener = await network.listenLocal({
  directory: directory.handle,
  name: "service",
  credentials: { pid: 0, uid: 1000, gid: 1000 },
})
directory.release()
worker.postMessage({ port: listener.port }, [listener.port])
// After stopping the service
await listener.close()
```

Keep `listener` until a second after that Worker has ended. In Safari a page can stand still for good
when the object that a sent port leaves behind is freed while the Worker ends.

The port emits `accepted` with a client number and credentials. A request
names the client and has a unique numeric ID. The reply echoes the ID and
gives a WASI errno. Send a `Uint8Array` of 1 to 65,536 bytes with `send`.
Advance by the count returned. For `receive`, give a length in the same range and set
the descriptor capacity to zero. Empty data means EOF. Close the client
with `close`. Each client can have one pending send and one pending receive.

The listener's file and pipe helpers, including `openFile` and `createPipe`,
reject. A send with handles fails with `ENOTSUP`.

After the listener has closed, its port answers every request with `ECANCELED`, also one that was on
its way. Close the port when the service stops, so that the page can forget it.

The page listener owns the mode 0600 socket until close. A replacement at the same name
survives cleanup. Closing resets programs that the service has not accepted yet, as on Linux.
On a saved volume the file outlives a page that goes away without `close()`, and the next
`listenLocal` with that name fails with `EADDRINUSE`. Remove the file first, as a server on
Linux does.

Unix datagrams, seqpacket, autobind, hard links to sockets and
native operating system sockets remain unsupported.
