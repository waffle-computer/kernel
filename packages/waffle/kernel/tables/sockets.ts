export enum SocketState {
  FREE = 0,
  NEW = 1,
  LISTENING = 2,
  CONNECTED = 3,
  /** A `connect` that did not wait was refused, and the program has not heard of it from another `connect` yet. */
  REFUSED = 4,
  /** `shutdown` in that state: it can never be connected. */
  DEAD = 5,
  /** It has its pipes, and whoever holds the way to other computers has not said yet whether it is connected. */
  CONNECTING = 6,
  /** Closed, and another one still has it as its peer. It has nothing left but its name. */
  GONE = 7,
}

export enum Domain {
  INET4 = 1,
  INET6 = 2,
  UNIX = 3,
}

export enum SocketType {
  STREAM = 1,
  DGRAM = 2,
}

export enum Shut {
  READ = 1,
  WRITE = 2,
  BOTH = 3,
}

/** WASI errno values that only sockets have. */
export enum NetErrno {
  ADDRINUSE = 3,
  ADDRNOTAVAIL = 4,
  AFNOSUPPORT = 5,
  ALREADY = 7,
  CONNABORTED = 13,
  CONNREFUSED = 14,
  CONNRESET = 15,
  DESTADDRREQ = 17,
  DOM = 18,
  INPROGRESS = 26,
  ISCONN = 30,
  MSGSIZE = 35,
  NETUNREACH = 40,
  NOTCONN = 53,
  NOTSOCK = 57,
  OPNOTSUPP = 58,
  PROTONOSUPPORT = 66,
  PROTOTYPE = 67,
}

/** What a socket remembers for its program. The first ones change nothing. */
export enum Option {
  REUSEADDR = 1,
  KEEPALIVE = 2,
  NODELAY = 4,
  V6ONLY = 8,
  BROADCAST = 16,
  /** `SO_LINGER` without any time: closing it is a reset. */
  RESET = 32,
  /** It was bound to every address. */
  ANY = 1 << 8,
  /** Its connection to another computer is made, and no `connect` has said so yet. */
  FRESH = 1 << 9,
  /** A listener for connections to other computers. */
  GATEWAY = 1 << 10,
  /** Who finds it by its port or its name: those who speak IPv4 and IPv6, and those on this computer who know a name. */
  HEARS_IPV4 = 1 << 11,
  HEARS_IPV6 = 1 << 12,
  HEARS_LOCAL = 1 << 13,
  /** It talks to its peer by IPv4. */
  PEER_IPV4 = 1 << 14,
}
