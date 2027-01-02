# Unix-domain stream sockets

Guests of one runtime can listen on and connect to pathname stream sockets, such as
`/tmp/vite.sock`, and Linux abstract names, such as `"\0nitro-worker.sock"`. A pathname socket is
a real node in Waffle's filesystem; an abstract name lives only in the runtime's network. The bytes
travel through the same in-memory streams as loopback TCP. Nothing reaches the host operating
system.

An open file can be one that several programs have [mapped](guides/shared-memory-files.md).

Use `waffle-sockets.o` from the [Waffle sysroot](wasi-libc.md).

## Open files in messages

`sendmsg` can send open files over a Unix stream, up to 253 with one message. They go with its first
byte, and `recvmsg` gives the receiver new descriptors for the same open files. A receive ends behind
the first message that brings files.

- The sender may close its descriptors after the call. The files stay open in the socket's queue.
- Files for which the receiver has no room are closed, and the call sets `MSG_CTRUNC`.
- `read` and `recv` take the bytes of such a message and close its files.
- A socket whose last reference is in a message that nobody can receive is closed too.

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

The port emits `accepted` with a client number and credentials. The socket
records the connecting image's `generation` at connect time. It matches
`DisplayGpuClient.generation` and stays with an inherited socket across `exec`.
The first image of a process has generation 1, and each `exec` adds one.

When the page accepts the connection, it sets `graphicsEligible` to true if that
same image is still running with an active graphics session grant. Closing a GPU
connection keeps the grant. Exit, `exec` or revocation before acceptance makes
the answer false. A fork child has neither field until it calls `exec`.

A request names the client and has a unique numeric ID. The reply echoes the ID and
gives a WASI errno. Send a `Uint8Array` of 1 to 65,536 bytes with `send`.
Advance by the count returned. For `receive`, give a length in the same range and in
`capacity` how many files the service takes. Empty data means EOF. Close the client
with `close`. Each client can have one pending send and one pending receive.

### Files and pipes

A service and a program can pass open files to each other, as with `SCM_RIGHTS`.

A service knows a file by an ID, which means nothing to another listener:

- `openFile` opens a regular file for reading, if the user in `credentials` may read it.
- `createMemfd` makes a sealed file in memory from bytes.
- `createPipe` makes a pipe and answers an ID for each end. `readPipe` and `writePipe` move its bytes.
- `send` takes up to 253 IDs in `handles`. The files go with the first byte, all or none, and
  the service keeps its own.
- The reply to `receive` has `handles` for the files that came, each with whether it can be read and whether it is a
  pipe. `truncated` says that more came than there was room for. Those are closed.
- `read` reads a file at an offset and leaves the position that a program shares with it.
- `retainReadFileHandle` keeps a file for `readRects`, also after its ID is released.
  `closeReadFileHandle` gives it back.

Call `release` for each ID that the service no longer needs, also after sending it. Closing the
listener releases all of them.

After the listener has closed, its port answers every request with `ECANCELED`, also one that was on
its way. Close the port when the service stops, so that the page can forget it.
When the service closes the port or its Worker ends first, the listener closes too, in browsers that tell
the page. Call `close` as well, because not every browser does.

The page listener owns the mode 0600 socket until close. A replacement at the same name
survives cleanup. Closing resets programs that the service has not accepted yet, as on Linux.
On a saved volume the file outlives a page that goes away without `close()`, and the next
`listenLocal` with that name fails with `EADDRINUSE`. Remove the file first, as a server on
Linux does.

Unix datagrams, seqpacket, autobind, hard links to sockets and
native operating system sockets remain unsupported.
