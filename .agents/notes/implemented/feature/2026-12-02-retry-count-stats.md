# Agent Note: 在响应返回前统计非目标模型响应次数

Status: implemented

## Problem

插件在 `createFetch`（`src/index.mjs:414`）里按 `served !== targetModel` 重试，但重试成功后
只把最终响应交给 Magpie，调用方无法知道这次请求是第一次就命中目标模型，还是重试了多次
才成功。模型映射、上游路由和重试成本都只能靠猜测，尤其在上游偶发返回非目标模型时无法
判断实际影响。

## Decision

`createFetch` 内维护 `nonTargetResponses`（`src/index.mjs:447`），只在收到
`message_start.message.model` 且其值不等于目标模型时加一（`src/index.mjs:488`）；
HTTP 408/429/5xx 等状态码导致的重试不进入这个计数。

成功响应统一附带两个响应头：

- `x-magpie-retry-count`：返回成功前收到的非目标模型响应次数，即因模型不匹配发生的重试次数
- `x-magpie-retry-attempts`：本次请求的总尝试次数

流式和非流式响应都通过 `responseHeaders`（`src/index.mjs:243`）写入这两个头；流式路径由
`streamResponse`（`src/index.mjs:300`）转发。重试次数大于 0 时额外输出
`[magpie-plugin-retry]` 日志（`src/index.mjs:500-503`）；重试耗尽时错误信息也带上
`nonTargetResponses`（`src/index.mjs:492`）。

## Alternatives considered

- **把统计放进响应 JSON 或 `usage`**：更显眼，但 Anthropic Messages 没有这个字段，可能
  被客户端或 Magpie 的 usage 统计误读；响应头不改变协议主体，兼容性更好。
- **把所有失败尝试都计入“重试次数”**：包括 HTTP 408/429/5xx，数字更接近“总重试次数”，
  但会把网络/限流和模型不匹配混在一起，无法回答“不是目标模型响应了几次”；因此只统计
  模型不匹配，总尝试次数另用 `x-magpie-retry-attempts` 表示。
- **做全局计数器或统计页面**：需要持久化、并发和展示面，超出单插件职责，也无法对应到
  某一次具体请求；当前按请求返回响应头和日志更直接。

## Consequences

- 调用方可在响应头看到本次请求的模型不匹配次数和总尝试次数，便于定位上游模型路由问题；
  不知道这两个头的客户端会忽略它们，不影响正常协议。
- 统计是单请求维度，不提供跨请求累计；日志只在发生重试时输出，避免正常请求刷屏。
- 响应头依赖 Magpie 不剥离未知头；若中间层丢弃响应头，只能从插件日志查看同一条统计。

## Verification

`npm run check` 的 18 个用例全部通过。新增断言覆盖流式和非流式响应：
`x-magpie-retry-count` 在一次请求先收到 2 次非目标模型响应后为 `2`、
`x-magpie-retry-attempts` 为 `3`；首次命中时为 `0` 和 `1`；重试耗尽用例断言错误信息包含
`2 non-target responses`。
