# magpie-plugin-retry

一个通用的 [Magpie](https://usemagpie.ai) provider 插件：客户端请求一个模型，
插件确保真正回答的是配置好的另一个模型；不匹配就自动重试。

适用于 new-api / one-api 这类中转：请求模型名是聚合别名，而流式响应里的
`message_start.message.model` 才会暴露真实后端模型。

## 工作方式

1. 插件登录后从上游 `GET /v1/models` 拉取模型并暴露；`models` 里的配置会合并进去并
   优先保留。
2. 每次请求转发到 `baseURL` 下的 Anthropic Messages 路径 `/messages`，并强制
   `stream: true`。
3. 解析 `event: message_start` 里的 `data.message.model`。
4. 如果响应模型等于该请求模型配置的 `target`，放行响应；流式响应保持事件顺序和
   内容，仅按第 5 步归一化 `usage`。
5. 放行前把 `usage` 归一化为 Anthropic 语义：上游若把缓存 token 已经算进
   `input_tokens`，先扣除 `cache_read_input_tokens` 与
   `cache_creation_input_tokens`，再交给 Magpie，避免缓存命中率与费用被重复统计。
   流式和非流式响应都会处理。
6. 如果不是目标模型：
   - 取消当前上游请求；
   - 按 `maxAttempts` 重试；
   - 仍不命中就返回错误，避免把错误模型冒充成目标模型。
7. 客户端请求非流式时，插件读取完整 SSE，聚合成 Anthropic Messages JSON。

## 要求

- Magpie `0.1.5363` 或更高版本
- 上游兼容 Anthropic Messages API（`/v1/messages`）
- 上游流式响应会在 `message_start.message.model` 中暴露真实模型
- 发布/开发时需要 Node.js 20+；日常使用不需要单独安装 Node

## 安装

### 从 npm 安装（发布后）

```sh
magpie plugin add npm:magpie-plugin-retry
```

### 从本地目录安装

```sh
magpie plugin add /Users/bill/WorkSpace/magpie-plugin-retry
```

`npm pack` 只用于检查发布内容；Magpie 的 `plugin add` 不能直接导入 `.tgz` 文件。

### 安装后

先按下一节完成配置，再登录并测试：

```sh
magpie plugin login retry api
magpie provider test retry
```

登录时会依次询问上游 Base URL 和 API Key，不需要先改插件选项。若已在插件选项里配置
`baseURL`，登录时留空即可复用该地址。Key 只保存在 Magpie 的账号存储里，不写进本包。

## 配置

### 在 Magpie 界面配置

打开 Magpie 的 **Plugins** 页面，在已安装的 **Model Retry** 一行点 **Options**，即可在
JSON 编辑器里修改本插件的选项并保存。本包的 `package.json` 已声明 `magpie.options`
示例，因此即使还没有保存过任何选项，这个按钮也会出现，编辑器会先填入示例内容。

需要清空已保存的选项时，在同一个编辑器里点 **Clear**。

### 用命令行配置

通过 `magpie plugin options <安装时的 spec> '<json>'` 设置。本地目录安装时 spec 是目录
路径；从 npm 安装时通常是 `npm:magpie-plugin-retry`。`baseURL` 可以直接在登录时填写，
也可以写在这里作为默认值。`models` 可选；不配置时会自动展示上游 `/v1/models` 返回的
全部模型，但未配置映射的模型会原样转发，不做重试校验。

```sh
# 本地目录安装
magpie plugin options /Users/bill/WorkSpace/magpie-plugin-retry '<json>'

# npm 安装
magpie plugin options npm:magpie-plugin-retry '<json>'
```

带重试映射的最小配置示例（Base URL 在登录时填写）：

```json
{
  "models": {
    "vendor/asked-model": {
      "target": "vendor/served-model",
      "name": "Vendor Served"
    }
  },
  "maxAttempts": 12
}
```

也可以把 `baseURL` 固定写在插件选项里，登录时对应问题留空即可。

`models` 的 key 是客户端请求模型，value 可以是目标模型字符串，也可以是带
`responseModel`（实际响应模型，兼容旧名 `target`）和 `name` 的对象：

```json
{
  "baseURL": "https://your-relay.example.com/v1",
  "models": {
    "vendor/asked-model": "vendor/served-model",
    "other/asked-model": {
      "responseModel": "other/served-model",
      "name": "Other Served"
    }
  }
}
```

`responseModel` 是这个请求模型必须匹配到的实际响应模型：插件会检查上游流式
`message_start.message.model`，只有等于 `responseModel` 才放行，否则重试。`target` 仍然
兼容。

也支持单组写法：

```json
{
  "baseURL": "https://your-relay.example.com/v1",
  "requestModel": "vendor/asked-model",
  "targetModel": "vendor/served-model"
}
```

### 配置项

| 选项 | 默认值 | 说明 |
|---|---|---|
| `baseURL` | 登录时填写 | 上游 API 地址，必须以 `/v1` 结尾；在这里配置后登录时可留空 |
| `apiKey` | 空 | 可选固定 Key；正常使用优先 `magpie plugin login`，登录 Key 优先 |
| `models` | 空（自动拉取上游模型列表） | 请求模型 → 实际响应模型映射；支持对象或数组；未配置映射的模型原样转发 |
| `requestModel` | 空 | 只配置一组映射时的请求模型 |
| `targetModel` | 空 | 只配置一组映射时的实际响应模型 |
| `providerId` | `retry` | Magpie provider id；改它等于换一个 provider |
| `providerName` | `Model Retry` | Magpie UI 中显示的 provider 名 |
| `maxAttempts` | `12` | 每次请求最多尝试次数，最大 50 |
| `maxConcurrency` | `4` | 每个账号并发请求数，最大 32 |
| `usageMode` | `auto` | `auto` 在 `input_tokens >= cache_read + cache_creation` 时扣减缓存；`whole` 始终扣减；`native` 不改写 |

插件没有内置默认映射；要启用重试，需要至少一个 `models` 映射。不配置 `models` 时只会
列出上游模型，所有请求都原样转发。

## 使用

配置完成后，完整模型 ID 是：

```text
retry/<请求模型>
```

例如配置了上面的示例后：

```text
retry/deepseek/DeepSeek-V4-Flash
```

DeepSeek Harness（DSH）切换命令：

```sh
magpie dsh retry/deepseek/DeepSeek-V4-Flash
```

其他 Agent 可用 `magpie models` 查看，或按 Magpie 的常规方式选择该 provider/model。

## 重试统计

对配置了 `models` 映射的 `/v1/messages` 请求，插件会在成功响应头中返回：

- `x-magpie-retry-count`：返回成功前收到的不匹配目标模型的响应次数，也就是因模型不匹配发生的重试次数
- `x-magpie-retry-attempts`：本次请求的总尝试次数

第一次就命中目标模型时 `x-magpie-retry-count` 为 `0`、`x-magpie-retry-attempts` 为 `1`。
HTTP 408/429/5xx 等状态码导致的重试不计入 `x-magpie-retry-count`，这里的统计只针对
“响应模型不是目标模型”。重试耗尽时，错误信息里也会带上不匹配响应次数；发生重试时
插件日志会输出一行 `[magpie-plugin-retry]` 统计。

## 验证

包内测试使用本地 mock 上游，不访问真实 relay：

```sh
npm test
npm run check
npm pack --dry-run
```

## 发布到 npm

```sh
cd /Users/bill/WorkSpace/magpie-plugin-retry
npm publish --access public
```

发布后可用 `magpie plugin add npm:magpie-plugin-retry` 安装。

## 限制与注意事项

- 插件依赖上游 Anthropic 流式响应暴露真实 `model`。若上游不返回这个字段，插件无法
  判断后端，会在重试耗尽后失败。
- 自动模型列表依赖上游 `GET /v1/models`；若上游不提供该接口或返回非标准格式，只显示
  `models` 里配置的模型。
- 重试会重复发送上下文，可能重复计费输入 token；命中率低时也会增加首 token 延迟。
- 上游 usage 的两种语义无法从单个响应完全区分。默认 `auto` 会把
  `input_tokens >= cache_read_input_tokens + cache_creation_input_tokens` 视为
  “input 已包含缓存”并扣减；如果原生 Anthropic 上游出现未缓存输入大于缓存总量的场景，
  请把 `usageMode` 设为 `native`。
- 插件只处理 Anthropic Messages 路径（`/v1/messages`），不处理 Chat Completions
  或 Responses 路径。
- 插件不能改变 new-api 的令牌分组；若上游侧没有目标模型渠道，插件也不能变出渠道。

## 许可证

MIT
