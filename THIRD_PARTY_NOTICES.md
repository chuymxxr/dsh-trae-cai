# Third-Party Notices

## 1. dsh-trae-pat-pool (MIT)

TRAE wire protocol serialization (`lib/trae/wire.js`), enterprise `llm_raw_chat`
request/stream handling (`lib/trae/adapter.js`) and PAT `ExchangeToken` exchange
parameters (`lib/token-auth.js`) are derived in whole or in part from `dsh-trae-pat-pool`:

- Source: https://github.com/Luckyre/dsh-trae-pat-pool (installed reference: v0.16.3)
- License: MIT

```
MIT License

Copyright (c) 2026 Luckyre

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Removed from derived code: all multi-PAT pool rotation / failover, seat pooling,
shared quota summing, telemetry/cue reporting, share-link and session-usage
tracking. Each account in `dsh-trae-cai` has its own isolated model credential, token
cache, console cookie session and quota engine.

## 2. JsonLing/trae-cn-provider (MIT)

OAuth PKCE browser callback parameter layout (`userJwt` / `userInfo` / `host`,
`authCodeInfo` fallback), simplified `ExchangeToken` refresh parameters
(`ClientID: ono9krqynydwx5`, `ClientSecret: "-"` with string `UserID` against
the callback's own TRAE `host`), IDE header set (`x-app-version-code` numeric integer
>= `20260901`, real `DeviceName` hostname) and `llm_utils_chat` / `get_detail_param`
protocol facts reference:

- Source: https://github.com/JsonLing/trae-cn-provider
- License: MIT (Copyright (c) 2026 trae-cn-provider contributors)
- Protocol facts only (OAuth callback JSON shapes and gateway routing facts);
  `dsh-trae-cai` implements its own local loopback server, credential storage and SSE
  normalizer.
