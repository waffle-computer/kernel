/** What goes over a connection of the page in one call of the kernel: bytes, and the open files that a program or a service passes with them. */

export interface Message {
  /** Empty only behind the last byte of the other side. No files come then. */
  readonly bytes: Uint8Array<ArrayBuffer>
  /** Descriptors of the page's process for sockets, in the order in which they were sent. Whoever gets the message has to close them. */
  readonly files: readonly number[]
  /** More files came than there was room for. Those are closed already. */
  readonly isTruncated: boolean
}

/** The calls about them. As those of `PageSockets`, each answers a number from 0 on, `BLOCK` or a negative errno. */
export interface PageMessages {
  /**
   * How many of these bytes found room, at least one. All of the files have gone with the first of them. After any other answer nothing
   * has gone. The kernel has references of its own to them, so the caller's descriptors stay open.
   */
  send(fd: number, from: Uint8Array, files: readonly number[]): number
  /**
   * What has come, at most `most` bytes, of which it needs at least 1, and `room` files. It never waits. It ends behind the first message
   * that has files. A message of up to 4,096 bytes goes into the queue in one piece. Of a longer one this brings only what found room
   * together with the files, and at most 8,192 bytes. The rest comes later, without files.
   */
  receive(fd: number, most: number, room: number): Message | number
}
