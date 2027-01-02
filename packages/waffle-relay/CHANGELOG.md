# @waffle-os/relay

## 0.0.216

### Patch Changes

- d582188: A target takes an upload whole or hears a reset. When a program writes, closes and ends, the relay now delivers everything to a target that reads slowly, also after the program is gone. A target that reads slowly no longer counts as idle. An upload that breaks off, because of an abort, a lost page, the idle limit or a relay that stops before it has sent everything, ends with a TCP reset. Before, the target got a part of it and an ordinary end, and took the part for the whole. Update the server and the client together.
- Updated dependencies [9cbaa3f]
- Updated dependencies [e88bb28]
- Updated dependencies [ae36816]
- Updated dependencies [ae36816]
- Updated dependencies [b26bb19]
- Updated dependencies [ae36816]
- Updated dependencies [f9057cb]
- Updated dependencies [b66f772]
- Updated dependencies [ae36816]
- Updated dependencies [12f4d78]
- Updated dependencies [b26bb19]
- Updated dependencies [c95ee61]
- Updated dependencies [64a1826]
- Updated dependencies [2c3334f]
- Updated dependencies [c14ed61]
- Updated dependencies [4ac6dd9]
- Updated dependencies [1ba6f8e]
- Updated dependencies [0dd50d4]
- Updated dependencies [eef4d86]
- Updated dependencies [1f1e049]
- Updated dependencies [87f9e88]
- Updated dependencies [ae36816]
- Updated dependencies [c95ee61]
- Updated dependencies [6025e3f]
  - @waffle-os/runtime@0.0.216

## 0.0.215

### Patch Changes

- d42feb2: A program gets everything that arrived before its relayed connection ended. A target that answers and then resets its connection, such as a server that refuses a large upload, no longer takes its answer with it, on WebSocket and on WebTransport. A program that reads late gets the remaining bytes, then end of file or `ECONNRESET`. An answer longer than the client's window needs a program that reads while it writes: a write after the refusal gets no credit, and five seconds without reading end the connection behind the first window. Update the server and the client together.
- Updated dependencies [26ca124]
- Updated dependencies [e53afdc]
- Updated dependencies [6b79d47]
- Updated dependencies [9941d06]
- Updated dependencies [e53afdc]
- Updated dependencies [9910fc0]
- Updated dependencies [3801b9f]
- Updated dependencies [e53afdc]
- Updated dependencies [e53afdc]
- Updated dependencies [e53afdc]
- Updated dependencies [e53afdc]
- Updated dependencies [89b7dd1]
- Updated dependencies [e53afdc]
- Updated dependencies [71f2893]
- Updated dependencies [4e12e5a]
- Updated dependencies [6f29beb]
- Updated dependencies [911b111]
- Updated dependencies [7347a89]
  - @waffle-os/runtime@0.0.215

## 0.0.214

### Patch Changes

- 83ae272: In a browser the relay client lets go of its WebSocket when it gets a message it cannot accept. It used to close with code 1008, which a browser refuses from a page, so the socket stayed open. After a wrong answer to a TCP open, `connect` held on until its deadline and the connector's `close()` did not settle. On an open TCP stream, reads and writes did not fail. On UDP the connector's `close()` did not settle either, also after an `onDatagram` handler threw. The client now closes with 4003. This also holds for a handler that throws a `RelayConnectError`, which used to close with 1000. If a socket adapter's `close` or `terminate` throws, the client takes that for the end of the socket.
- Updated dependencies [08e70de]
- Updated dependencies [4db419f]
- Updated dependencies [85b93bf]
- Updated dependencies [b870bea]
- Updated dependencies [269b6c0]
- Updated dependencies [4a189d5]
- Updated dependencies [1724ec6]
- Updated dependencies [9e736f8]
- Updated dependencies [e177b3a]
- Updated dependencies [08e70de]
- Updated dependencies [13eb93e]
- Updated dependencies [89fc2e5]
- Updated dependencies [979d018]
- Updated dependencies [56af6cf]
- Updated dependencies [b8eaa0c]
- Updated dependencies [e95c7c2]
- Updated dependencies [465ae3a]
- Updated dependencies [a1ba403]
- Updated dependencies [2726d94]
- Updated dependencies [85b93bf]
- Updated dependencies [859bd79]
- Updated dependencies [85b93bf]
- Updated dependencies [b3a1168]
- Updated dependencies [c2648aa]
- Updated dependencies [a5f165c]
- Updated dependencies [c172a46]
- Updated dependencies [ebdc85e]
- Updated dependencies [87e5a26]
- Updated dependencies [08e70de]
- Updated dependencies [08e70de]
- Updated dependencies [49b7617]
- Updated dependencies [dfd97d3]
- Updated dependencies [6024c6c]
- Updated dependencies [ef69aec]
- Updated dependencies [c208cdb]
- Updated dependencies [6788e7d]
- Updated dependencies [5c34d58]
- Updated dependencies [8b81d8b]
- Updated dependencies [f76836d]
- Updated dependencies [67f1f61]
- Updated dependencies [a04e4fb]
- Updated dependencies [976a95c]
- Updated dependencies [08e70de]
- Updated dependencies [0e9cc27]
- Updated dependencies [395a7b7]
  - @waffle-os/runtime@0.0.214

## 0.0.213

### Patch Changes

- 03fb689: A program that is prepared when it is built checks for a signal only where it can run on for long: in every loop, once on every circle of calls, and where a large tree of calls hangs under a function. All other functions are entered for free. A `memory.fill` or `memory.copy` of a large part of the memory now ends within a few milliseconds of a signal, where one of 1 GiB used to finish first.

  Rebuild prepared programs with Wafflify revision 8 and `waffleHostInterface` 11. The runtime refuses the receipts of older preparations with `ENOEXEC`.

- 7d3cba5: The README shows how to give one command the relay's connections and name lookups with `networkEgress`, and how to close the relay after it.
- Updated dependencies [86f7b57]
- Updated dependencies [8332299]
- Updated dependencies [9e89fee]
- Updated dependencies [973f3e6]
- Updated dependencies [7c43739]
- Updated dependencies [df32589]
- Updated dependencies [ceeea0e]
- Updated dependencies [7cd5f15]
- Updated dependencies [ec5782e]
- Updated dependencies [d9e45d5]
- Updated dependencies [f4f6d59]
- Updated dependencies [52f955b]
- Updated dependencies [4de9936]
- Updated dependencies [f6f61dd]
- Updated dependencies [f736eb6]
- Updated dependencies [d81bc0c]
- Updated dependencies [601d531]
- Updated dependencies [b361d06]
- Updated dependencies [e99b3d6]
- Updated dependencies [bc21696]
- Updated dependencies [6cbb35e]
- Updated dependencies [9b60a04]
- Updated dependencies [fd6dafc]
- Updated dependencies [a09e536]
- Updated dependencies [985fc4f]
- Updated dependencies [b28f3a7]
- Updated dependencies [340bd79]
- Updated dependencies [7296023]
- Updated dependencies [72d10dc]
- Updated dependencies [8635c67]
- Updated dependencies [33fd465]
- Updated dependencies [6a152f4]
- Updated dependencies [0567b8a]
- Updated dependencies [23b41e8]
- Updated dependencies [8baaec7]
- Updated dependencies [6342838]
- Updated dependencies [bfc7021]
- Updated dependencies [98c8f57]
- Updated dependencies [1fbbeed]
- Updated dependencies [973f3e6]
- Updated dependencies [d423c51]
- Updated dependencies [89a8fe9]
- Updated dependencies [85364de]
- Updated dependencies [26cc630]
- Updated dependencies [7df4a7b]
- Updated dependencies [cb7a21d]
- Updated dependencies [d69709c]
- Updated dependencies [69b14d5]
- Updated dependencies [44b0f38]
- Updated dependencies [86f7b57]
- Updated dependencies [bbdcd76]
- Updated dependencies [6a152f4]
- Updated dependencies [5c2a1b4]
- Updated dependencies [44bbe17]
- Updated dependencies [d72413e]
- Updated dependencies [765da40]
- Updated dependencies [07b29f4]
- Updated dependencies [b124ef6]
- Updated dependencies [44ef677]
- Updated dependencies [d72413e]
- Updated dependencies [b9ae364]
- Updated dependencies [e99b3d6]
- Updated dependencies [1f3f4df]
- Updated dependencies [df89ed0]
- Updated dependencies [3f32d25]
- Updated dependencies [b62af1c]
- Updated dependencies [18a809a]
- Updated dependencies [2ab4cfc]
- Updated dependencies [5a08761]
- Updated dependencies [78b1270]
- Updated dependencies [857ee12]
- Updated dependencies [e6b3150]
- Updated dependencies [5c09814]
- Updated dependencies [03fb689]
- Updated dependencies [0faac13]
- Updated dependencies [a9a7eb9]
- Updated dependencies [76f6cca]
- Updated dependencies [0bca6ef]
- Updated dependencies [7b7c969]
- Updated dependencies [6a6de1a]
- Updated dependencies [f429f25]
- Updated dependencies [5ab1a86]
- Updated dependencies [b98ec50]
- Updated dependencies [da66427]
- Updated dependencies [bc21696]
- Updated dependencies [dc0d4f4]
- Updated dependencies [f736eb6]
- Updated dependencies [f519dbc]
- Updated dependencies [86f7b57]
- Updated dependencies [06cae7e]
- Updated dependencies [dc782bd]
- Updated dependencies [4a9edfc]
- Updated dependencies [6bdce73]
- Updated dependencies [23523ba]
- Updated dependencies [3dd5041]
- Updated dependencies [d81bc0c]
- Updated dependencies [c707107]
- Updated dependencies [c0c1fca]
- Updated dependencies [9b0dd75]
- Updated dependencies [9b32291]
- Updated dependencies [42bdccd]
- Updated dependencies [cc25ba0]
- Updated dependencies [e4f3a23]
- Updated dependencies [dedd35c]
- Updated dependencies [b1f3daf]
- Updated dependencies [da40ad0]
- Updated dependencies [dc782bd]
- Updated dependencies [666943c]
- Updated dependencies [beb6b54]
- Updated dependencies [78b1270]
- Updated dependencies [d1369c6]
- Updated dependencies [1f3f4df]
- Updated dependencies [1f3f4df]
- Updated dependencies [6a152f4]
- Updated dependencies [64972b0]
- Updated dependencies [ec9c6b2]
- Updated dependencies [7548ad1]
- Updated dependencies [7d3cba5]
- Updated dependencies [7548ad1]
- Updated dependencies [c5aa9a1]
- Updated dependencies [7548ad1]
- Updated dependencies [2908a94]
- Updated dependencies [57c66d6]
- Updated dependencies [a3210ae]
- Updated dependencies [29e91ea]
- Updated dependencies [0650750]
- Updated dependencies [eb1b911]
- Updated dependencies [cd2a24a]
- Updated dependencies [4ae92e1]
- Updated dependencies [78b1270]
- Updated dependencies [782720a]
- Updated dependencies [ddb6c78]
- Updated dependencies [90920de]
- Updated dependencies [272d278]
- Updated dependencies [8635c67]
- Updated dependencies [3ff3a04]
- Updated dependencies [86f7b57]
- Updated dependencies [5bf97d5]
- Updated dependencies [8ee67e2]
- Updated dependencies [db15dc3]
- Updated dependencies [6674bcf]
- Updated dependencies [96f4f0d]
- Updated dependencies [df89ed0]
- Updated dependencies [df89ed0]
- Updated dependencies [f49f83e]
- Updated dependencies [aabfa98]
- Updated dependencies [afe0a89]
- Updated dependencies [c4a021b]
- Updated dependencies [72937aa]
- Updated dependencies [9e7e388]
- Updated dependencies [46c903d]
- Updated dependencies [0a9a77f]
- Updated dependencies [24f3066]
- Updated dependencies [dc782bd]
- Updated dependencies [c959a7c]
- Updated dependencies [2d75f11]
- Updated dependencies [b98ec50]
- Updated dependencies [0faac13]
- Updated dependencies [b98ec50]
- Updated dependencies [5b4c566]
- Updated dependencies [a841202]
- Updated dependencies [b2092a0]
- Updated dependencies [9c6b943]
- Updated dependencies [d0bc157]
- Updated dependencies [b0924ee]
- Updated dependencies [910130f]
- Updated dependencies [f5651ba]
- Updated dependencies [f1c272d]
- Updated dependencies [1f3f4df]
- Updated dependencies [cdd3414]
- Updated dependencies [6477e39]
- Updated dependencies [6a152f4]
- Updated dependencies [76d39e5]
- Updated dependencies [17493a7]
- Updated dependencies [ac827df]
- Updated dependencies [f519dbc]
- Updated dependencies [0589d26]
- Updated dependencies [86f7b57]
- Updated dependencies [f12c52c]
- Updated dependencies [52f0f5c]
- Updated dependencies [62447b4]
- Updated dependencies [10a3aac]
- Updated dependencies [0882ad5]
- Updated dependencies [ca37eb5]
- Updated dependencies [a32a2ec]
- Updated dependencies [f4446c4]
- Updated dependencies [b1fd7eb]
- Updated dependencies [9cd3f58]
- Updated dependencies [4020e8b]
- Updated dependencies [e2abcad]
- Updated dependencies [3fcd826]
- Updated dependencies [6a152f4]
- Updated dependencies [1f3f4df]
- Updated dependencies [1f3f4df]
- Updated dependencies [8d3f94a]
- Updated dependencies [1f3f4df]
- Updated dependencies [62bbce0]
- Updated dependencies [7c31a58]
- Updated dependencies [2857585]
- Updated dependencies [686ed4f]
- Updated dependencies [5554ffd]
- Updated dependencies [370ebbd]
- Updated dependencies [582e1b3]
- Updated dependencies [0bca6ef]
- Updated dependencies [2fd5d4b]
- Updated dependencies [7cc5b5e]
- Updated dependencies [8825c17]
- Updated dependencies [855ba96]
- Updated dependencies [7e87243]
- Updated dependencies [ecef2bc]
- Updated dependencies [78b1270]
- Updated dependencies [301ed0f]
- Updated dependencies [4e4d0e3]
- Updated dependencies [73b1dd3]
- Updated dependencies [25695b6]
- Updated dependencies [0e48040]
- Updated dependencies [25f500f]
- Updated dependencies [5701197]
- Updated dependencies [c6a465c]
- Updated dependencies [90c1479]
- Updated dependencies [8b51f25]
- Updated dependencies [aa89398]
- Updated dependencies [e42caef]
- Updated dependencies [318db7f]
- Updated dependencies [a499194]
- Updated dependencies [977422a]
- Updated dependencies [18000ad]
- Updated dependencies [7a04f82]
- Updated dependencies [80d6dd1]
- Updated dependencies [6678d24]
- Updated dependencies [81f7b5a]
- Updated dependencies [db35228]
- Updated dependencies [3b5654e]
- Updated dependencies [bc21696]
- Updated dependencies [12e1f8f]
- Updated dependencies [d47ff2a]
- Updated dependencies [acdf542]
- Updated dependencies [4f28914]
- Updated dependencies [b506e82]
- Updated dependencies [db538ae]
- Updated dependencies [d0020ca]
- Updated dependencies [8ee67e2]
- Updated dependencies [11591db]
- Updated dependencies [62a69cf]
- Updated dependencies [1bf6530]
- Updated dependencies [cb39166]
- Updated dependencies [a1de6f9]
- Updated dependencies [bc21696]
- Updated dependencies [9727812]
- Updated dependencies [a90f457]
- Updated dependencies [311d4f2]
- Updated dependencies [59c8a60]
- Updated dependencies [98f1ec9]
- Updated dependencies [2641887]
- Updated dependencies [30a4108]
- Updated dependencies [d85703b]
- Updated dependencies [0faac13]
- Updated dependencies [b99dcb5]
- Updated dependencies [26b9b43]
- Updated dependencies [5e34590]
- Updated dependencies [ada7d87]
- Updated dependencies [048a414]
- Updated dependencies [c56eaf9]
- Updated dependencies [365ace5]
- Updated dependencies [0a9a77f]
- Updated dependencies [0d21994]
- Updated dependencies [c365588]
- Updated dependencies [a499194]
- Updated dependencies [884d0bc]
- Updated dependencies [66ec1ed]
- Updated dependencies [58f1de8]
- Updated dependencies [56520a3]
- Updated dependencies [03f1471]
- Updated dependencies [7d3cba5]
- Updated dependencies [b98ec50]
- Updated dependencies [620f700]
- Updated dependencies [83b0a01]
- Updated dependencies [357db1a]
- Updated dependencies [441b5e3]
- Updated dependencies [3a96382]
- Updated dependencies [ee272d1]
- Updated dependencies [39931f1]
- Updated dependencies [dff03f8]
- Updated dependencies [88ffb0b]
- Updated dependencies [84e1581]
- Updated dependencies [d10d356]
- Updated dependencies [32592d0]
- Updated dependencies [b98ec50]
- Updated dependencies [b61a7b8]
- Updated dependencies [43ecac4]
- Updated dependencies [ae4d225]
- Updated dependencies [63ebf6e]
- Updated dependencies [5e9bcf3]
- Updated dependencies [d3d1c6d]
- Updated dependencies [654c604]
- Updated dependencies [ee67812]
- Updated dependencies [4ca72dc]
- Updated dependencies [04408fe]
- Updated dependencies [e2895c9]
- Updated dependencies [ed64822]
- Updated dependencies [ede4dd3]
- Updated dependencies [c37fde8]
- Updated dependencies [7d3cba5]
- Updated dependencies [9ff2d93]
- Updated dependencies [a4a59f0]
- Updated dependencies [3aaab58]
- Updated dependencies [7d3cba5]
- Updated dependencies [5140abe]
- Updated dependencies [f423617]
- Updated dependencies [dc782bd]
- Updated dependencies [0cd4335]
- Updated dependencies [ada7d87]
- Updated dependencies [37b7b67]
- Updated dependencies [e25cec9]
- Updated dependencies [92fdbc3]
- Updated dependencies [a90f457]
- Updated dependencies [459584e]
- Updated dependencies [d0d28e9]
- Updated dependencies [7b7c969]
- Updated dependencies [7eca7d6]
- Updated dependencies [1f3d6e7]
- Updated dependencies [2000adf]
- Updated dependencies [6a152f4]
- Updated dependencies [0504b50]
- Updated dependencies [88ba5f4]
- Updated dependencies [d08f39f]
- Updated dependencies [a111c1f]
- Updated dependencies [6280bab]
- Updated dependencies [f6f61dd]
- Updated dependencies [740218f]
- Updated dependencies [fcc210c]
- Updated dependencies [fdf30d3]
- Updated dependencies [d79e0aa]
- Updated dependencies [f4d11c7]
- Updated dependencies [6a152f4]
- Updated dependencies [c858f03]
- Updated dependencies [02e504c]
- Updated dependencies [0b1896f]
- Updated dependencies [2ff7f29]
- Updated dependencies [0eebd05]
  - @waffle-os/runtime@0.0.213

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
