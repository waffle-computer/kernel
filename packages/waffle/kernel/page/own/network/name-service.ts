/** Finds the addresses of a name for the page in the same places as the C library does for a program. */
import { readQuery } from "../../../../browser/net/dns-message.ts"
import type { ConnectSource } from "../../../../browser/net/lookup/address-order.ts"
import type { DnsExchange } from "../../../../browser/net/lookup/dns-send.ts"
import { mappedIpv6 } from "../../../../browser/net/lookup/inet-text.ts"
import { IPV6_BYTES } from "../../../../browser/net/net-constants.ts"
import { type LookupRequest, lookupName } from "./name-lookup.ts"
import type { NetworkEgress } from "../../../../browser/net/outbound.ts"
import { isMapped, isOwnAddress } from "../../../../browser/net/own-address.ts"
import { Errno } from "../../../../vfs/errno.ts"
import { Questions } from "../../../sockets/questions.ts"
import type { RuntimeNetworkLookupResult } from "../../types/network.ts"
import type { Contents } from "../files/contents.ts"
import { isErrno } from "../files/steps.ts"

const HOSTS = "/etc/hosts"
const MOST_HOSTS = 1 << 20
/** What a socket here has as its own address, whichever address of this computer it talks to. */
const OWN_V4 = Uint8Array.of(127, 0, 0, 1)
const OWN_V6 = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1)
const OWN_MAPPED = mappedIpv6(OWN_V4)

export class NameService {
  private readonly questions = new Questions()

  /**
   * `hasMapped` says whether a socket of IPv6 that talks to an address of IPv4 has one in that form too, as on Linux. With the
   * core in TypeScript it has `::1`.
   */
  constructor(
    private readonly contents: Contents,
    private readonly hasMapped: boolean,
  ) {}

  /** The lookup ends early when `stop` is aborted. What it rejects with then says nothing. */
  find(
    request: LookupRequest,
    egress: NetworkEgress | undefined,
    stop: AbortSignal,
  ): Promise<RuntimeNetworkLookupResult[]> {
    const exchange: DnsExchange = (message, signal) => {
      const { query } = readQuery(message, false) ?? {}
      if (!query) throw new Error("the lookup asks something that is no question")
      return this.questions.ask(query, message, egress, signal)
    }
    const hosts = (): Promise<Uint8Array> => this.hosts()
    return lookupName(request, { hosts, exchange, source: this.sourceFor(egress) }, stop)
  }

  /** Like the C library, it goes on without the file when there is none or it can't be opened. Any other failure is thrown. */
  private async hosts(): Promise<Uint8Array> {
    const none = new Uint8Array(0)
    try {
      const file = (await this.contents.readAnyway(HOSTS, MOST_HOSTS)) ?? none
      if (file instanceof Uint8Array) return file
    } catch (error) {
      if (isErrno(error, Errno.ENOTDIR, Errno.EACCES, Errno.EISDIR)) return none
      throw error
    }
    throw new Error(`the contents of ${HOSTS} are not here yet`)
  }

  /**
   * A program reaches this computer in any case, and others when it has a way out for datagrams. A socket that talks to
   * another computer has no address in here.
   */
  private sourceFor(egress: NetworkEgress | undefined): ConnectSource {
    return (address) => {
      if (isOwnAddress(address)) return this.ownFor(address)
      return egress?.datagram && new Uint8Array(address.length)
    }
  }
  private ownFor(address: Uint8Array): Uint8Array {
    if (address.length !== IPV6_BYTES) return OWN_V4
    return this.hasMapped && isMapped(address) ? OWN_MAPPED : OWN_V6
  }
}
