/** What Python's own modules do with sockets on one computer. */
import { lines, type ScriptCase } from "../case.ts"

const python = (...source: readonly string[]): Readonly<Record<string, string>> => ({
  "net.py": lines(...source),
})
const RUN = "python3 net.py"
const NO_FILES = { new: "files in messages aren't there yet" }
const NO_DATAGRAMS = { new: "Unix datagrams aren't there yet" }

const cases: readonly ScriptCase[] = [
  {
    name: "Python resolves names without asking anybody",
    python: true,
    files: python(
      "import socket",
      "stream = socket.SOCK_STREAM",
      "found = socket.getaddrinfo('localhost', 80, type=stream)",
      "print('localhost:', sorted({(one[0].name, one[4][0]) for one in found} - {('AF_INET', '127.0.1.1')}))",
      "print('numeric:', socket.getaddrinfo('192.0.2.1', 80, type=stream)[0][4])",
      "print('services:', socket.getservbyname('http', 'tcp'), socket.getservbyport(53, 'udp'))",
    ),
    script: RUN,
    out: lines(
      "localhost: [('AF_INET', '127.0.0.1'), ('AF_INET6', '::1')]",
      "numeric: ('192.0.2.1', 80)",
      "services: 80 domain",
    ),
  },
  {
    name: "Python's UDP in both families",
    python: true,
    files: python(
      "import socket",
      "for family, host in (socket.AF_INET, '127.0.0.1'), (socket.AF_INET6, '::1'):",
      "    with socket.socket(family, socket.SOCK_DGRAM) as a, socket.socket(family, socket.SOCK_DGRAM) as b:",
      "        a.bind((host, 0))",
      "        b.bind((host, 0))",
      "        b.sendto(b'ping', a.getsockname())",
      "        data, source = a.recvfrom(64)",
      "        a.sendto(data.upper(), source)",
      "        reply, replier = b.recvfrom(64)",
      "        print(family.name, reply.decode(), source == b.getsockname(), replier == a.getsockname())",
    ),
    script: RUN,
    out: lines("AF_INET PING True True", "AF_INET6 PING True True"),
  },
  {
    name: "Python's HTTP client",
    python: true,
    files: python(
      "import http.client, socket",
      "with socket.create_server(('127.0.0.1', 0)) as server:",
      "    client = http.client.HTTPConnection(*server.getsockname(), timeout=30)",
      "    client.request('GET', '/hello')",
      "    served, _ = server.accept()",
      "    with served:",
      "        request = b''",
      "        while not request.endswith(b'\\r\\n\\r\\n'):",
      "            request += served.recv(1024)",
      "        print(request.split(b'\\r\\n', 1)[0].decode())",
      "        served.sendall(b'HTTP/1.0 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nhi')",
      "    response = client.getresponse()",
      "    print(response.status, response.read().decode())",
      "    client.close()",
    ),
    script: RUN,
    out: lines("GET /hello HTTP/1.1", "200 hi"),
  },
  {
    name: "Python's asyncio with a server on a path",
    python: true,
    files: python(
      "import asyncio",
      "async def serve(reader, writer):",
      "    line = await reader.readline()",
      "    writer.write(line.upper())",
      "    await writer.drain()",
      "    writer.close()",
      "async def ask(text):",
      "    reader, writer = await asyncio.open_unix_connection('server')",
      "    writer.write(text + b'\\n')",
      "    answer = await reader.read()",
      "    writer.close()",
      "    return answer.decode().strip()",
      "async def main():",
      "    async with await asyncio.start_unix_server(serve, 'server'):",
      "        print(await asyncio.gather(ask(b'one'), ask(b'two'), ask(b'three')))",
      "asyncio.run(main())",
    ),
    script: RUN,
    out: lines("['ONE', 'TWO', 'THREE']"),
  },
  {
    name: "Python sends an open file",
    python: true,
    files: python(
      "import os, socket",
      "a, b = socket.socketpair()",
      "with open('log', 'w') as log:",
      "    socket.send_fds(a, [b'here'], [log.fileno()])",
      "text, files, flags, _ = socket.recv_fds(b, 64, 4)",
      "os.write(files[0], b'through the other number\\n')",
      "print(text.decode(), len(files), open('log').read(), end='')",
    ),
    script: RUN,
    out: lines("here 1 through the other number"),
    fails: NO_FILES,
  },
  {
    name: "Python's log handler writes to a datagram socket",
    python: true,
    files: python(
      "import logging, logging.handlers, socket",
      "log = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)",
      "log.bind('log')",
      "handler = logging.handlers.SysLogHandler('log')",
      "logging.getLogger().addHandler(handler)",
      "logging.warning('disk is %d%% full', 90)",
      "print(log.recv(256))",
      "handler.close()",
    ),
    script: RUN,
    out: lines("b'<12>disk is 90% full\\x00'"),
    fails: NO_DATAGRAMS,
  },
]
export default cases
