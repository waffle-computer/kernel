# @waffle-os/relay

## 0.0.212

### Patch Changes

- Updated dependencies [888162a]
- Updated dependencies [215ddeb]
- Updated dependencies [e9f2a2d]
- Updated dependencies [a91f01f]
- Updated dependencies [e0fc139]
- Updated dependencies [e9f2a2d]
- Updated dependencies [0d81897]
- Updated dependencies [80f0a44]
- Updated dependencies [e9f2a2d]
- Updated dependencies [1cdae77]
- Updated dependencies [e9f2a2d]
- Updated dependencies [93b3660]
- Updated dependencies [e9f2a2d]
- Updated dependencies [c7ff7a2]
- Updated dependencies [e9f2a2d]
- Updated dependencies [2cc2606]
- Updated dependencies [c5d9eab]
- Updated dependencies [ff74553]
- Updated dependencies [d49b022]
- Updated dependencies [9b5ab45]
- Updated dependencies [924f462]
- Updated dependencies [5da61f1]
- Updated dependencies [2db39ca]
- Updated dependencies [b5e324b]
- Updated dependencies [5716739]
- Updated dependencies [ecdb216]
- Updated dependencies [6d7e6bb]
- Updated dependencies [e9f2a2d]
- Updated dependencies [5da61f1]
- Updated dependencies [b936264]
- Updated dependencies [a02688d]
  - @waffle-os/runtime@0.0.212

## 0.0.211

### Patch Changes

- Updated dependencies [1a60799]
- Updated dependencies [2dedb74]
- Updated dependencies [a99399c]
- Updated dependencies [b74ee08]
- Updated dependencies [dd6d9db]
- Updated dependencies [563f574]
- Updated dependencies [b3a126f]
- Updated dependencies [e685608]
- Updated dependencies [d7f893d]
- Updated dependencies [b2a4408]
- Updated dependencies [2a38406]
- Updated dependencies [43392aa]
- Updated dependencies [91e7810]
- Updated dependencies [086019c]
- Updated dependencies [af990ba]
- Updated dependencies [5339e67]
- Updated dependencies [477a636]
- Updated dependencies [930ff86]
- Updated dependencies [898fe29]
- Updated dependencies [ebd7cc2]
- Updated dependencies [235d0ce]
- Updated dependencies [2e4b4ce]
- Updated dependencies [fc17211]
- Updated dependencies [5bf8fab]
- Updated dependencies [f47afe2]
- Updated dependencies [c92414a]
- Updated dependencies [64c8311]
- Updated dependencies [2a38406]
  - @waffle-os/runtime@0.0.211

## 0.0.210

### Patch Changes

- Updated dependencies [f7fa500]
- Updated dependencies [5596900]
- Updated dependencies [5596900]
- Updated dependencies [bc43354]
- Updated dependencies [5596900]
- Updated dependencies [3a2a6ca]
- Updated dependencies [795c406]
- Updated dependencies [5d59cbc]
- Updated dependencies [04e0d02]
- Updated dependencies [ff2aa51]
- Updated dependencies [7d44f72]
- Updated dependencies [3d79cfd]
  - @waffle-os/runtime@0.0.210

## 0.0.209

### Patch Changes

- 94b5387: Wafflify now builds lazy rewind bodies in a companion module when a program forks. It also drops redundant branch hints from rewind bodies and simplifies uniform branches. Rebuild prepared programs with Wafflify revision 7 for continuation ABI 2 and `waffleHostInterface` 10.
- Updated dependencies [0947062]
- Updated dependencies [137e5f0]
- Updated dependencies [4722538]
- Updated dependencies [9a6688e]
- Updated dependencies [a7ffc90]
- Updated dependencies [019f24b]
- Updated dependencies [0b38f38]
- Updated dependencies [f88670c]
- Updated dependencies [16af4cb]
- Updated dependencies [e2a71b7]
- Updated dependencies [a84abf9]
- Updated dependencies [b85e4b9]
- Updated dependencies [fdbe1d1]
- Updated dependencies [2a647da]
- Updated dependencies [4dc5169]
- Updated dependencies [b557803]
- Updated dependencies [89e1884]
- Updated dependencies [a39c6c5]
- Updated dependencies [1f4639e]
- Updated dependencies [3b6567f]
- Updated dependencies [e096b73]
- Updated dependencies [4197de3]
- Updated dependencies [f80810f]
- Updated dependencies [2d7db1a]
- Updated dependencies [f85f121]
- Updated dependencies [94b5387]
  - @waffle-os/runtime@0.0.209

## 0.0.208

### Patch Changes

- Updated dependencies [7957cdd]
- Updated dependencies [e105315]
- Updated dependencies [a82c9eb]
- Updated dependencies [9547a57]
- Updated dependencies [2ccdd8f]
- Updated dependencies [1150064]
- Updated dependencies [94209cd]
- Updated dependencies [4797f48]
- Updated dependencies [a406a3c]
- Updated dependencies [f7c8508]
- Updated dependencies [848f62b]
- Updated dependencies [742a43b]
- Updated dependencies [05ec4a8]
- Updated dependencies [7ea27c9]
- Updated dependencies [02a7475]
  - @waffle-os/runtime@0.0.208

## 0.0.207

### Patch Changes

- Updated dependencies [7a7091d]
- Updated dependencies [94801a5]
- Updated dependencies [16ba84f]
- Updated dependencies [0c48f78]
- Updated dependencies [8160a46]
- Updated dependencies [479b4a1]
- Updated dependencies [3cd7a46]
- Updated dependencies [2741800]
- Updated dependencies [a3f7d94]
- Updated dependencies [48c7988]
- Updated dependencies [36b842c]
- Updated dependencies [6dbaf6a]
- Updated dependencies [a5e74a8]
- Updated dependencies [9d6df93]
- Updated dependencies [190336d]
- Updated dependencies [f54368e]
- Updated dependencies [5ce3480]
- Updated dependencies [ec32319]
- Updated dependencies [011e4d8]
- Updated dependencies [e23641b]
- Updated dependencies [55d0a37]
- Updated dependencies [fe00161]
- Updated dependencies [36b842c]
- Updated dependencies [ca0233c]
- Updated dependencies [2162d57]
- Updated dependencies [043857a]
- Updated dependencies [f1bc216]
- Updated dependencies [dedd735]
- Updated dependencies [15ff8ab]
- Updated dependencies [4959cb9]
  - @waffle-os/runtime@0.0.207

## 0.0.206

### Patch Changes

- Updated dependencies [0d72008]
- Updated dependencies [ca6c131]
- Updated dependencies [84c49e7]
- Updated dependencies [6d307f2]
- Updated dependencies [22e2832]
- Updated dependencies [4ac6f3c]
- Updated dependencies [9ae49a6]
- Updated dependencies [75a519a]
- Updated dependencies [b45576a]
- Updated dependencies [d0cd02f]
- Updated dependencies [d8a50b2]
- Updated dependencies [54b2697]
  - @waffle-os/runtime@0.0.206

## 0.0.205

### Patch Changes

- e96723f: Program downloads, command input, network requests and the relay client no longer freeze a page in Safari. They called `releaseLock()` on stream readers, and a garbage collection that starts during that call can stop the page or Worker for good ([WebKit bug 326046](https://bugs.webkit.org/show_bug.cgi?id=326046)).

  A stream you pass to Waffle now stays locked after Waffle is done with it. This affects a command's `stdin`, the streams an outbound connector returns, and the output of a terminal passed to `shareTerminal`. Give each command its own `stdin` stream: a finished one passed to a second command used to read as empty and now throws. Waffle also cancels a `stdin` stream or preview request body that gives it something other than bytes.

- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [a084270]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
- Updated dependencies [e96723f]
  - @waffle-os/runtime@0.0.205

## 0.0.204

### Patch Changes

- Updated dependencies [3473a96]
- Updated dependencies [97fa2fb]
- Updated dependencies [7b73eeb]
- Updated dependencies [5ff8c3f]
- Updated dependencies [defb534]
- Updated dependencies [a766688]
- Updated dependencies [22b93ac]
- Updated dependencies [f19fb9e]
- Updated dependencies [35b6678]
- Updated dependencies [cba4afa]
- Updated dependencies [0082961]
- Updated dependencies [a927686]
- Updated dependencies [3454a8a]
- Updated dependencies [e8256c9]
- Updated dependencies [d0f3573]
- Updated dependencies [9170d04]
- Updated dependencies [998ddf3]
- Updated dependencies [9c5eca8]
- Updated dependencies [98c4922]
- Updated dependencies [df2cd44]
- Updated dependencies [e9a2667]
- Updated dependencies [9bb7bca]
  - @waffle-os/runtime@0.0.204

## 0.0.203

### Patch Changes

- Updated dependencies [d9fd974]
- Updated dependencies [b3bcb44]
- Updated dependencies [19db240]
- Updated dependencies [e73c1e9]
  - @waffle-os/runtime@0.0.203

## 0.0.202

### Patch Changes

- Updated dependencies [3231cbb]
- Updated dependencies [1785da2]
- Updated dependencies [cc6e6d1]
- Updated dependencies [99d7ff2]
- Updated dependencies [257b460]
- Updated dependencies [fce7b4e]
- Updated dependencies [4263e06]
- Updated dependencies [760865f]
- Updated dependencies [e4172d6]
- Updated dependencies [09e27bc]
- Updated dependencies [ad2c6ca]
- Updated dependencies [e3fd166]
- Updated dependencies [f05c8d7]
  - @waffle-os/runtime@0.0.202

## 0.0.201

### Patch Changes

- Updated dependencies [a379279]
- Updated dependencies [48ad490]
- Updated dependencies [a15c9da]
- Updated dependencies [90a79be]
- Updated dependencies [1e84877]
- Updated dependencies [debc8b0]
- Updated dependencies [5472e2a]
- Updated dependencies [9d40f34]
- Updated dependencies [7274b06]
- Updated dependencies [8f24c29]
- Updated dependencies [5cd5951]
- Updated dependencies [0bc54f6]
- Updated dependencies [33e6863]
- Updated dependencies [99945e4]
- Updated dependencies [a8855b9]
- Updated dependencies [b2175c3]
- Updated dependencies [afcdafc]
- Updated dependencies [ab34bc9]
- Updated dependencies [b7a912c]
- Updated dependencies [cd460b8]
- Updated dependencies [34cb577]
- Updated dependencies [8f09906]
- Updated dependencies [77d5e34]
- Updated dependencies [57e3e00]
- Updated dependencies [a9ce102]
- Updated dependencies [0f43fad]
- Updated dependencies [2fb0e90]
  - @waffle-os/runtime@0.0.201

## 0.0.200

### Patch Changes

- Updated dependencies [47759c0]
- Updated dependencies [066e6b2]
- Updated dependencies [65764cc]
  - @waffle-os/runtime@0.0.200

## 0.0.199

### Patch Changes

- Updated dependencies [b64a3d6]
- Updated dependencies [7e528d6]
- Updated dependencies [6b33fe7]
  - @waffle-os/runtime@0.0.199

## 0.0.198

### Patch Changes

- Updated dependencies [b2bc9d4]
- Updated dependencies [2b205ea]
- Updated dependencies [a9b43e5]
- Updated dependencies [2e217bf]
- Updated dependencies [b76f446]
  - @waffle-os/runtime@0.0.198

## 0.0.197

### Patch Changes

- Updated dependencies [d719c8f, ee63d37]
  - @waffle-os/runtime@0.0.197

## 0.0.196

### Patch Changes

- Updated dependencies [bddb518]
- Updated dependencies [d8c68f6]
  - @waffle-os/runtime@0.0.196

## 0.0.195

### Patch Changes

- Updated dependencies [1c7a7ac]
- Updated dependencies [4f48f66]
- Updated dependencies [33cfe9c]
- Updated dependencies [6e54fa5]
- Updated dependencies [37ff8ed]
- Updated dependencies [4f3bc21]
- Updated dependencies [07dd0a9]
  - @waffle-os/runtime@0.0.195

## 0.0.194

### Patch Changes

- Updated dependencies [5036470]
- Updated dependencies [367d251]
- Updated dependencies [6074a54]
- Updated dependencies [1d8c389]
  - @waffle-os/runtime@0.0.194

## 0.0.193

### Patch Changes

- Updated dependencies [c6a010d]
  - @waffle-os/runtime@0.0.193

## 0.0.192

### Patch Changes

- Updated dependencies [1c20f8a]
- Updated dependencies [7652f0e]
- Updated dependencies [a7217e7]
  - @waffle-os/runtime@0.0.192

## 0.0.191

### Patch Changes

- Updated dependencies [889476f]
- Updated dependencies [e93c248]
  - @waffle-os/runtime@0.0.191

## 0.0.190

### Patch Changes

- Updated dependencies [4efcba7]
- Updated dependencies [1766fdf]
  - @waffle-os/runtime@0.0.190

## 0.0.189

### Patch Changes

- Updated dependencies [8ea15f5]
- Updated dependencies [938dc36]
- Updated dependencies [3771476]
  - @waffle-os/runtime@0.0.189

## 0.0.188

### Patch Changes

- Updated dependencies [fea4f10]
  - @waffle-os/runtime@0.0.188

## 0.0.187

### Patch Changes

- Updated dependencies [aa6be00]
- Updated dependencies [ad22065]
  - @waffle-os/runtime@0.0.187

## 0.0.186

### Patch Changes

- Updated dependencies [372468c]
  - @waffle-os/runtime@0.0.186

## 0.0.185

### Patch Changes

- 6b1bd93: Refresh pinned relay WebSocket (`ws` 8.23.2) and runtime Rust/dev dependencies (`socket2` 0.6.7).
- Updated dependencies [588b410]
- Updated dependencies [6b1bd93]
- Updated dependencies [8eb21c9]
- Updated dependencies [01cb2ac]
  - @waffle-os/runtime@0.0.185

## 0.0.184

### Patch Changes

- 117fac2: Use Waffle libc 0.4.23 for explicit pthread exit and cleanup. Report up to four online CPUs through sysconf and procfs so automatic pools fit the per-process thread limit. Program tooling can now build, verify and stage continuation fork programs, including pthread commands.
- Updated dependencies [ccb5e90]
- Updated dependencies [f3c338b]
- Updated dependencies [0d3df25]
- Updated dependencies [06c35aa]
- Updated dependencies [0d4b767]
- Updated dependencies [117fac2]
  - @waffle-os/runtime@0.0.184

## 0.0.183

### Patch Changes

- Updated dependencies [336e416]
- Updated dependencies [607bca9]
- Updated dependencies [9629a3e]
- Updated dependencies [e4e0370]
- Updated dependencies [b6d265c]
- Updated dependencies [0201588]
- Updated dependencies [e57ad48]
- Updated dependencies [abf29ec]
- Updated dependencies [35e2f34]
- Updated dependencies [4eddce1]
- Updated dependencies [dde4373]
- Updated dependencies [ea66f52]
  - @waffle-os/runtime@0.0.183

## 0.0.182

### Patch Changes

- Updated dependencies [4708d89]
- Updated dependencies [b99227c]
- Updated dependencies [eb1048d]
- Updated dependencies [381e628]
  - @waffle-os/runtime@0.0.182

## 0.0.181

### Patch Changes

- Updated dependencies [920444c]
- Updated dependencies [faab0cb]
- Updated dependencies [62c7afa]
- Updated dependencies [1b6e797]
- Updated dependencies [c7409ca]
  - @waffle-os/runtime@0.0.181

## 0.0.180

### Patch Changes

- 12bc24b: The package metadata and the program-tool preparation now name `waffle-computer/kernel`, where the repository lives.
- bad1552: Programs now get each character device's Linux number in `st_rdev`, so two character devices can be told apart: `/dev/null` 1:3, `/dev/zero` 1:5, `/dev/full` 1:7, `/dev/random` 1:8, `/dev/urandom` 1:9, `/dev/tty` 5:0, `/dev/ptmx` 5:2 and `/dev/pts/N` 136:N. A terminal with no pseudo-terminal behind it, such as the page's own stdio, reports the console's 5:1. Tools such as GNU `cmp` compare `st_rdev` to tell whether two character devices are the same file, and with every device at 0 they would take a terminal stdout for `/dev/null`. The libc profile's extended filestat grows from 88 to 96 bytes to carry the number, flagged by bit 4, so `fd_filestat_ext` and `path_filestat_ext` now require `buf_len == 96`, and the host interface is 7. A guest linked against an older sysroot passes 88 and gets `EINVAL`, so rebuild it against `waffle-v0.4.11`.

  The pinned wasi-libc is now `waffle-v0.4.11`, which reads the number into `st_rdev` and makes `poll` report a pipe whose writers have closed and whose buffer is empty as `POLLHUP` alone, as Linux does, instead of `POLLIN | POLLHUP`. A host-supplied pipe `Stream` must report its queued bytes in `Readiness.nbytes` while readable, or `poll` takes it for drained.

- 91b6b2e: Host interface 8 requires receipts from `wafflify` revision 5. Program families staged against this runtime declare `waffleHostInterface` 8 so the installer can reject families built for an earlier runtime before loading their programs.
- a2b0b64: README and hosting guide links point at `waffle-computer/kernel`, and the relay image is documented as `ghcr.io/waffle-computer/waffle-relay`.
- Updated dependencies [72729d8]
- Updated dependencies [5761fba]
- Updated dependencies [bb5f451]
- Updated dependencies [3ae74b1]
- Updated dependencies [b583471]
- Updated dependencies [7ce6e18]
- Updated dependencies [7d11afc]
- Updated dependencies [8419f0f]
- Updated dependencies [6ba5933]
- Updated dependencies [12bc24b]
- Updated dependencies [b7b3ea5]
- Updated dependencies [c86b1bb]
- Updated dependencies [ae400a3]
- Updated dependencies [105b014]
- Updated dependencies [1f5abdf]
- Updated dependencies [c960981]
- Updated dependencies [ec1ffed]
- Updated dependencies [c492c4e]
- Updated dependencies [bad1552]
- Updated dependencies [dd20381]
- Updated dependencies [21548ae]
- Updated dependencies [47f661e]
- Updated dependencies [19544b4]
- Updated dependencies [12442d7]
- Updated dependencies [461006d]
- Updated dependencies [6e70fb2]
- Updated dependencies [86072e3]
- Updated dependencies [e8e64dd]
- Updated dependencies [86c7eb1]
- Updated dependencies [9db1f35]
- Updated dependencies [f832f51]
- Updated dependencies [d037f94]
- Updated dependencies [5e3209a]
- Updated dependencies [cb127ae]
- Updated dependencies [6e9c46d]
- Updated dependencies [38483e5]
- Updated dependencies [ce4125d]
- Updated dependencies [8bd1945]
- Updated dependencies [0f268f8]
- Updated dependencies [d2d38af]
- Updated dependencies [ef3c43b]
- Updated dependencies [9ec6923]
- Updated dependencies [29bc81b]
- Updated dependencies [3902992]
- Updated dependencies [2727aee]
- Updated dependencies [1425d3c]
- Updated dependencies [91b6b2e]
- Updated dependencies [fb7cd04]
- Updated dependencies [8d6abe4]
- Updated dependencies [d92f66a]
- Updated dependencies [d6979b7]
- Updated dependencies [6cbcf26]
- Updated dependencies [b55e842]
- Updated dependencies [24944cf]
- Updated dependencies [a74d5d9]
- Updated dependencies [f37bb24]
- Updated dependencies [70e840f]
- Updated dependencies [1611afe]
- Updated dependencies [a3d3ce1]
- Updated dependencies [8d2befb]
- Updated dependencies [a523afd]
- Updated dependencies [90cb5be]
- Updated dependencies [4e2b06d]
- Updated dependencies [510f1cb]
- Updated dependencies [7fb897c]
- Updated dependencies [5cac2c1]
- Updated dependencies [e3bde8a]
- Updated dependencies [65bbda5]
- Updated dependencies [7e4e0f2]
- Updated dependencies [518b0ea]
- Updated dependencies [5b1d60d]
- Updated dependencies [e5f5e5b]
- Updated dependencies [288ab39]
- Updated dependencies [aab756c]
- Updated dependencies [c0a1c0a]
- Updated dependencies [0a12906]
- Updated dependencies [e08f059]
- Updated dependencies [9aacda0]
- Updated dependencies [9fab594]
- Updated dependencies [cf2f8d6]
- Updated dependencies [0b055c5]
- Updated dependencies [82d9504]
- Updated dependencies [dd8015c]
- Updated dependencies [0e81eb0]
- Updated dependencies [5a830d5]
- Updated dependencies [0558707]
- Updated dependencies [8755972]
- Updated dependencies [91b6b2e]
- Updated dependencies [d423bb6]
- Updated dependencies [3ea6456]
- Updated dependencies [61f11f4]
- Updated dependencies [24f97df]
- Updated dependencies [b315be3]
- Updated dependencies [3e6429e]
- Updated dependencies [5d215bd]
- Updated dependencies [c24d5bb]
- Updated dependencies [5ad9044]
- Updated dependencies [94e9989]
- Updated dependencies [9c3e621]
- Updated dependencies [ab4d523]
- Updated dependencies [27e59f3]
- Updated dependencies [54043f9]
- Updated dependencies [64e3df2]
- Updated dependencies [d63b8cb]
- Updated dependencies [f317c9f]
- Updated dependencies [0fffa88]
- Updated dependencies [e113bc5]
- Updated dependencies [a59d36f]
- Updated dependencies [eaf3d25]
- Updated dependencies [cb2ce0d]
- Updated dependencies [f21233e]
- Updated dependencies [ccb12f1]
- Updated dependencies [2498666]
- Updated dependencies [6380e16]
- Updated dependencies [1f0b190]
- Updated dependencies [116380b]
- Updated dependencies [3bcbcd8]
- Updated dependencies [950c657]
- Updated dependencies [9da78fc]
- Updated dependencies [08ab0aa]
- Updated dependencies [dbb2014]
- Updated dependencies [a4b7786]
- Updated dependencies [0d94128]
- Updated dependencies [a440212]
- Updated dependencies [dd4879c]
- Updated dependencies [6a1c6e8]
- Updated dependencies [bc9f2ff]
- Updated dependencies [3ae516d]
- Updated dependencies [870cd3b]
- Updated dependencies [f86d058]
- Updated dependencies [a2b0b64]
- Updated dependencies [24fe206]
- Updated dependencies [f67ba16]
- Updated dependencies [3602837]
- Updated dependencies [3f42447]
- Updated dependencies [bfaebd4]
- Updated dependencies [6dd655a]
- Updated dependencies [80320ea]
- Updated dependencies [acaa09e]
- Updated dependencies [4ebe664]
- Updated dependencies [ee38a1d]
- Updated dependencies [158b749]
- Updated dependencies [a078bf0]
- Updated dependencies [5431a12]
- Updated dependencies [3a35e39]
- Updated dependencies [92529aa]
- Updated dependencies [3072e93]
- Updated dependencies [10a7b05]
- Updated dependencies [2dcbeec]
- Updated dependencies [49b4807]
- Updated dependencies [b9caa37]
- Updated dependencies [080587e]
- Updated dependencies [7108506]
- Updated dependencies [3654ac4]
- Updated dependencies [ad7e229]
- Updated dependencies [95743f0]
- Updated dependencies [91891df]
- Updated dependencies [e9679a7]
- Updated dependencies [d818aa4]
- Updated dependencies [4efd6ee]
- Updated dependencies [6e532eb]
- Updated dependencies [99aa655]
- Updated dependencies [c0dfda8]
- Updated dependencies [4c4fc5e]
- Updated dependencies [0ad98a6]
- Updated dependencies [2db2fd2]
- Updated dependencies [cd3ce04]
- Updated dependencies [10775f2]
- Updated dependencies [ea7edc6]
- Updated dependencies [0600d79]
- Updated dependencies [d883d26]
- Updated dependencies [6e12fb6]
- Updated dependencies [f90d36c]
- Updated dependencies [228d92e]
- Updated dependencies [b61995f]
- Updated dependencies [56aba9a]
- Updated dependencies [2e9fe50]
- Updated dependencies [6e1916b]
- Updated dependencies [80fd803]
- Updated dependencies [5371a05]
- Updated dependencies [9d8814a]
- Updated dependencies [85fd813]
- Updated dependencies [3c14ca3]
- Updated dependencies [b6ea2ed]
- Updated dependencies [c4080d2]
- Updated dependencies [6250ae1]
- Updated dependencies [9110f8a]
- Updated dependencies [e7d0f94]
- Updated dependencies [e57c1b7]
- Updated dependencies [ea235bb]
  - @waffle-os/runtime@0.0.180

## 0.0.179

### Patch Changes

- 27a5e36: UDP through the relay honors IPv4's smaller payload limit. The relay client refuses a datagram of more than 65,507 bytes to an IPv4 or IPv4-mapped peer with `EACCES` before framing it, and the native relay closes an association whose frame carries one with 1008, before rate limits or admission, instead of failing its `sendto` and dropping it.
- Updated dependencies
  - @waffle-os/runtime@0.0.179

## 0.0.178

### Patch Changes

- dc635ea: Relay tokens carry a `udp` scope beside `dst`, under the same MAC, and `mintRelayToken` accepts it. The relay client gains `resolve(query, signal)`, which sends one DNS message through the native relay's new `POST /v1/dns` route, and `@waffle-os/relay/node` exports `createNodeFetch(origin)` so Node and Bun hosts supply the page Origin. The native relay answers only names inside the operator's and the token's DNS scope, rebuilds every reply, and refuses private answers for names without an override.
- A numeric open may carry up to two hostnames the client resolved. The relay admits it when one of those names is granted at that port, has no `connect` override, and still resolves to the address; the client canonicalizes the names and refuses malformed ones before fetching a token.
- 65622ac: `resolve` works from a browser page: it called the page's `fetch` as a method of an internal object, which browsers reject with "Illegal invocation", so every DNS exchange failed with `ENETUNREACH`.
- 6b3f402: The relay client gains `datagram.open(family, signal)`, one UDP association over the native relay's new `GET /v1/udp` WebSocket route, and `createNodeWebSocket` caps that route's messages at 66,056 bytes. The relay admits each new peer through pinned admission for UDP, accepts replies only from peers it sent to, and expires each lease at the earliest of the token's expiry, the admitting answer's TTL and five idle minutes. `tcp.limits` gains `udpDatagramsPerSecond` and `udpBytesPerSecond`.
- Updated dependencies
  - @waffle-os/runtime@0.0.178

## 0.0.177

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.177

## 0.0.176

### Patch Changes

- Updated dependencies [7f7477f]
- Updated dependencies [056c706]
- Updated dependencies [f6d95b6]
  - @waffle-os/runtime@0.0.176

## 0.0.175

### Patch Changes

- c0dec1c: The native relay logs a WebSocket carrier that drops without a close frame as `carrier-loss` instead of `protocol`.
- 2a573c1: The native relay creates its rotating WebTransport certificate in process with WebCrypto. It no longer runs `openssl` or writes certificate scratch files, so OpenSSL and `WAFFLE_RELAY_TMPDIR` are no longer needed at runtime.
- Updated dependencies [59e46f7]
- Updated dependencies [69d0ea9]
- Updated dependencies [d54f968]
- Updated dependencies [dfc0844]
- Updated dependencies [84446b2]
- Updated dependencies [3e915a4]
- Updated dependencies [fff1475]
- Updated dependencies [2278e45]
- Updated dependencies [a79dfd3]
- Updated dependencies [30b6548]
- Updated dependencies [bc7c3c3]
  - @waffle-os/runtime@0.0.175

## 0.0.174

### Patch Changes

- The native relay closes authenticated WebTransport sessions after 30 seconds without an admitted stream (`tcp.webtransport.sessionIdleTimeoutMs`), so pages that close without ending their session release the slot (#863).
- Updated dependencies [b23ddfa]
- Updated dependencies [e3fc537]
- Updated dependencies [9b2f7b0]
- Updated dependencies [2fa6bc5]
- Updated dependencies [355dca0]
- Updated dependencies [6fe58f7]
- Updated dependencies
- Updated dependencies [a1c2d39]
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @waffle-os/runtime@0.0.174

## 0.0.173

### Patch Changes

- Updated dependencies [3217c6b]
- Updated dependencies [f516642]
- Updated dependencies [1c9d1b1]
- Updated dependencies [253536e]
- Updated dependencies [17306a8]
- Updated dependencies [3e939e8]
- Updated dependencies [c22c5ca]
  - @waffle-os/runtime@0.0.173

## 0.0.172

### Patch Changes

- ffeaa75: `close()` on a relay with WebTransport no longer fails when it lands as a certificate rotation finishes, and a rejected `close()` can be called again instead of returning the same failure forever.
- Updated dependencies [77ffda8]
- Updated dependencies [3d1d633]
  - @waffle-os/runtime@0.0.172

## 0.0.171

### Patch Changes

- 16c00d3: The Node relay's `tcp.webtransport.bind` accepts port 0 for a loopback bind without `advertisedUrl`. The kernel assigns the port and session discovery advertises the one the endpoint bound, so callers no longer have to pick a UDP port before the relay starts.
- 2ca374d: The relay's browser client now closes a WebTransport session only after each of its streams' aborts has reached the stream. It used to abort the streams and close the transport in the same turn. A stream with a write in flight defers its abort until that write settles, so the abort could arrive after the transport closed, an order Chromium does not handle (seen through 156). This covers sessions that are still opening a stream too. No timer skips the wait. A connector keeps at most one retired transport waiting this way: a new session waits for it within its probe deadline. If it can't, only that attempt falls back to WebSocket (or fails without it), and later connects try WebTransport again. `close()` and `revoke()` still settle on their usual cleanup deadline and report a transport left open as unsettled cleanup. A transport whose `close()` throws still makes `close()` reject.
- 8839786: The relay reference now documents the WebTransport open-refusal order the server already uses: the complete open-error reply, a transport FIN, then STOP_SENDING(1), with no logical FIN frame. The stop never goes first, because Firefox before 160 discards a stream's unread input, the reply included, when STOP_SENDING arrives.
- Updated dependencies [a62ca50]
  - @waffle-os/runtime@0.0.171

## 0.0.170

### Patch Changes

- Updated dependencies [5c2ca76]
  - @waffle-os/runtime@0.0.170

## 0.0.169

### Patch Changes

- Updated dependencies [648338e]
  - @waffle-os/runtime@0.0.169

## 0.0.168

### Patch Changes

- Updated dependencies [697e16f]
  - @waffle-os/runtime@0.0.168

## 0.0.167

### Patch Changes

- Updated dependencies [705fe30]
  - @waffle-os/runtime@0.0.167

## 0.0.166

### Patch Changes

- Updated dependencies [b7b159c]
  - @waffle-os/runtime@0.0.166

## 0.0.165

### Patch Changes

- Updated dependencies [234f572]
  - @waffle-os/runtime@0.0.165

## 0.0.164

### Patch Changes

- Updated dependencies [9bd0e3e]
  - @waffle-os/runtime@0.0.164

## 0.0.163

### Patch Changes

- Updated dependencies [0773312]
  - @waffle-os/runtime@0.0.163

## 0.0.162

### Patch Changes

- e6eb36b: Wait for npm to serve the host-interface-4 runtime and relay archives before creating their GitHub releases.
- Updated dependencies [e6eb36b]
  - @waffle-os/runtime@0.0.162

## 0.0.161

### Patch Changes

- 9e0fd5b: Adopt host interface 4 and the scoped runtime exports. Waffle supplies browser workers by
  default and provides a Vite plugin for worker bundling and cross-origin isolation. Applications
  can use rooted filesystem operations, durable save receipts, rooted watches, idle workspace
  recovery, and runtime-owned listener snapshots.
- Updated dependencies [9e0fd5b]
  - @waffle-os/runtime@0.0.161

## 0.0.160

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.160

## 0.0.159

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.159

## 0.0.158

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.158

## 0.0.157

### Patch Changes

- Updated dependencies [2f1bdf9]
  - @waffle-os/runtime@0.0.157

## 0.0.156

### Patch Changes

- Updated dependencies [5b04bb4]
- Updated dependencies [b329a95]
  - @waffle-os/runtime@0.0.156

## 0.0.155

### Patch Changes

- Updated dependencies [b9cf302]
- Updated dependencies [2f96081]
- Updated dependencies [03b4fec]
  - @waffle-os/runtime@0.0.155

## 0.0.154

### Patch Changes

- Updated dependencies [b24d6b2]
- Updated dependencies [444fd2e]
- Updated dependencies [18e9436]
- Updated dependencies [8bd8e78]
- Updated dependencies [b15d5db]
- Updated dependencies [423ec71]
- Updated dependencies [e6f8031]
- Updated dependencies [b30cf56]
- Updated dependencies [2954b6f]
- Updated dependencies [07e624e]
- Updated dependencies [2522750]
  - @waffle-os/runtime@0.0.154

## 0.0.153

### Patch Changes

- Updated dependencies [b1b3746]
  - @waffle-os/runtime@0.0.153

## 0.0.152

### Patch Changes

- Updated dependencies [7f79856]
- Updated dependencies [665ec3f]
  - @waffle-os/runtime@0.0.152

## 0.0.151

### Patch Changes

- Updated dependencies [9434640]
  - @waffle-os/runtime@0.0.151

## 0.0.150

### Patch Changes

- Updated dependencies [41cbd84]
  - @waffle-os/runtime@0.0.150

## 0.0.149

### Patch Changes

- Updated dependencies [b20308c]
  - @waffle-os/runtime@0.0.149

## 0.0.148

### Patch Changes

- Updated dependencies [c0cc42a]
  - @waffle-os/runtime@0.0.148

## 0.0.147

### Patch Changes

- Updated dependencies [89049f7]
- Updated dependencies [492d6bf]
- Updated dependencies [26bb243]
- Updated dependencies [15658cc]
  - @waffle-os/runtime@0.0.147

## 0.0.146

### Patch Changes

- Updated dependencies [4e70af9]
  - @waffle-os/runtime@0.0.146
