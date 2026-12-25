/** What a product adds to the way to one server: the router gets it under the port. */
import type { RuntimeNetworkListenerRoute } from "../../../kernel/page/types/network.ts"
import type { PreviewServer } from "../../../preview/preview.ts"

export const serverOf = (route: RuntimeNetworkListenerRoute): PreviewServer => ({
  request: (_, request, sink, options) => route.request(request, sink, options),
  connect: (_, sink, options) => route.connect(sink, options),
})
