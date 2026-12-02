# Agent Note: 归一化上游 Anthropic usage 的缓存重复统计

Status: implemented

## Problem

Magpie 的 Anthropic 计费契约是 `Input = input_tokens`、`CacheRead = cache_read_input_tokens`、
`CacheWrite = cache_creation_input_tokens`，三个字段互不重叠；`HitRate()` 也是
`CacheRead / (Input + CacheRead + CacheWrite - CacheUnknown)`。部分中转（例如 new-api
的 OpenAI→Claude 转换）把缓存读取和缓存写入也算进 `input_tokens`，Magpie 再单独加上
`cache_read_input_tokens`，同一个缓存 token 就被统计两次，缓存命中率约减半、费用偏高。
插件原本在 `src/index.mjs:342-409` 聚合非流式响应、在 `src/index.mjs:297-319` 透传流式
响应，两者都原样保留 `usage`，因此无法规避该问题。

## Decision

插件在把上游响应交给 Magpie 前归一化 `usage`：默认 `usageMode: "auto"`，当
`input_tokens >= cache_read_input_tokens + cache_creation_input_tokens` 且缓存合计大于 0 时，
从 `input_tokens` 中扣除缓存合计；缓存字段本身保持不变。`usageMode: "whole"` 始终扣减，
`usageMode: "native"` 完全不改写。`normalizeUsage` 和 `normalizeUsageEvent` 位于
`src/index.mjs:56-86`。

流式响应由 `usageNormalizer`（`src/index.mjs:274-295`）按 SSE 事件边界解析并重写
`message_start.message.usage` 与 `message_delta.usage`，再由 `streamResponse`
（`src/index.mjs:297-319`）交给客户端；非流式聚合在 `sseToMessage`
（`src/index.mjs:342-409`）解析每个事件时做同样归一化。插件只处理已配置 `models` 映射的
`POST /v1/messages` 请求，其他请求仍原样透传。

## Alternatives considered

- **只在 Magpie 内加缓存统计模式**：issue #8251 的方向是让 Magpie 识别 whole-prompt
  上游，但用户要求在插件里默认修复，且不能假设用户会升级到带新统计模式的 Magpie；
  插件是在响应进入 Magpie 前唯一能保证改写的边界。
- **无条件扣减缓存字段**：实现最直接，但会破坏原生 Anthropic 语义；原生响应可能
  `input_tokens` 很小而 `cache_read_input_tokens` 很大（Magpie `usage_cache_test.go:41-50`
  的 `input_tokens: 12, cache_read: 300, cache_creation: 40`），无条件扣减会把有效的
  未缓存输入抹掉。因此用 `auto` 阈值判断，并保留 `native` 逃生口。
- **只修非流式聚合**：客户端请求非流式时才走 `sseToMessage`，而流式请求由 Magpie 直接
  解析上游 `message_start`，只修非流式会让流式会话继续重复统计；所以两条路径都改。

## Consequences

- **收益**：对把缓存计入 `input_tokens` 的上游，Magpie 看到的 `Input` 恢复为非缓存
  输入，缓存命中率和费用不再约减半；流式与非流式客户端一致。
- **代价与已知上限**：单个响应无法完全区分“input 已含缓存”和“原生 Anthropic 语义”，
  `auto` 只是基于 `input_tokens >= cache 合计` 的启发式；若原生上游出现未缓存输入大于
  缓存总量的情况，需把 `usageMode` 显式设为 `native`。插件也只覆盖 `/v1/messages`
  和已配置映射的请求。

## Verification

`npm test` 覆盖 18 个用例，其中新增：
`streaming response normalizes whole-prompt usage before Magpie counts it`、
`non-streaming response normalizes whole-prompt usage before Magpie counts it`、
`native Anthropic usage stays unchanged`、`usageMode native leaves whole-prompt usage untouched`。
这些用例使用本地 mock 上游，验证流式和聚合响应的 `input_tokens` 从 1000 变为 50，
同时保留 `cache_read_input_tokens: 900` 与 `cache_creation_input_tokens: 50`。
