// Magpie provider plugin: ask for one model, require another model to answer.
//
// The upstream's Anthropic /v1/messages endpoint may hide the real backend
// model in non-stream replies, but expose it in streaming message_start
// events. This plugin therefore always asks upstream for a stream, checks
// message_start.message.model, and retries until the configured target model
// answers. Non-stream clients get the stream collapsed back into one
// Anthropic Messages JSON response.

const DEFAULT_PROVIDER_ID = "retry";
const DEFAULT_PROVIDER_NAME = "Model Retry";
const DEFAULT_MAX_ATTEMPTS = 12;
const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const USAGE_MODES = new Set(["auto", "whole", "native"]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseBaseURL(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return { error: "Base URL required" };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { error: "Base URL must be an absolute http(s) URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "Base URL must be an absolute http(s) URL" };
  }
  return { value: text };
}

function parseBody(body) {
  if (body == null) return null;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (body instanceof Uint8Array) {
    try {
      return JSON.parse(new TextDecoder().decode(body));
    } catch {
      return null;
    }
  }
  return null;
}

function isObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function usageNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeUsage(usage, mode) {
  if (!isObject(usage) || mode === "native") return usage;
  const cached =
    usageNumber(usage.cache_read_input_tokens) + usageNumber(usage.cache_creation_input_tokens);
  if (cached <= 0) return usage;
  const input = usage.input_tokens;
  if (typeof input !== "number" || !Number.isFinite(input)) return usage;
  if (mode === "auto" && input < cached) return usage;
  return { ...usage, input_tokens: Math.max(input - cached, 0) };
}

function normalizeUsageEvent(event, mode) {
  if (!isObject(event)) return event;
  let normalized = event;
  const messageUsage = event.message?.usage;
  if (isObject(messageUsage)) {
    const usage = normalizeUsage(messageUsage, mode);
    if (usage !== messageUsage) {
      normalized = { ...normalized, message: { ...normalized.message, usage } };
    }
  }
  if (isObject(event.usage)) {
    const usage = normalizeUsage(event.usage, mode);
    if (usage !== event.usage) normalized = { ...normalized, usage };
  }
  return normalized;
}

function normalizeMapping(requestModel, value) {
  if (typeof value === "string" && value.trim()) {
    return { target: value.trim(), name: requestModel };
  }
  if (!isObject(value)) return null;
  const target = value.target ?? value.targetModel ?? value.responseModel ?? value.served;
  if (typeof target !== "string" || !target.trim()) return null;
  return {
    target: target.trim(),
    name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : requestModel,
    limit: isObject(value.limit) ? value.limit : undefined,
    reasoning: value.reasoning,
    toolCall: value.toolCall,
    modalities: value.modalities,
  };
}

function normalizeModels(options) {
  const entries = new Map();
  const add = (requestModel, value) => {
    if (typeof requestModel !== "string" || !requestModel.trim()) return;
    const mapping = normalizeMapping(requestModel.trim(), value);
    if (mapping) entries.set(requestModel.trim(), mapping);
  };

  if (Array.isArray(options.models)) {
    for (const item of options.models) {
      if (!isObject(item)) continue;
      add(item.requestModel ?? item.request ?? item.model, item);
    }
  } else if (isObject(options.models)) {
    for (const [requestModel, value] of Object.entries(options.models)) add(requestModel, value);
  } else if (options.requestModel || options.targetModel) {
    add(options.requestModel, {
      target: options.targetModel,
      name: options.requestModel,
    });
  }

  return Object.fromEntries(entries);
}

function upstreamModelID(value) {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (isObject(value) && typeof value.id === "string" && value.id.trim()) return value.id.trim();
  return "";
}

async function fetchUpstreamModels(baseURL, apiKey, signal) {
  const endpoint = `${baseURL.replace(/\/+$/, "")}/models`;
  const request = (headers) => fetch(endpoint, { headers, signal });
  let response = await request({ authorization: `Bearer ${apiKey}` });
  if (response.status === 401 || response.status === 403) {
    await response.text().catch(() => {});
    response = await request({ "x-api-key": apiKey });
  }
  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 200);
    throw new Error(`Upstream model list HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error("Upstream model list was not JSON");
  }
  const rows = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : [];
  const ids = new Set();
  for (const row of rows) {
    const id = upstreamModelID(row);
    if (id) ids.add(id);
  }
  return [...ids];
}

function looksNonText(modelID) {
  return /(?:^|[-_/])(?:bge|embed|embedding|rerank|sensevoice|whisper|tts|audio)(?:$|[-_/.])/i.test(
    modelID,
  );
}

function listedModelEntry(modelID, baseURL, template) {
  const base = template ?? {};
  const nonText = looksNonText(modelID);
  return {
    ...base,
    id: modelID,
    name: modelID,
    api: {
      ...(base.api ?? {}),
      id: modelID,
      url: baseURL,
      npm: "@ai-sdk/anthropic",
    },
    cost: base.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: base.limit ?? { context: 1000000, output: 128000 },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: false,
      toolcall: true,
      input: { text: true },
      output: { text: !nonText },
      ...(base.capabilities ?? {}),
      ...(nonText ? { output: { text: false } } : {}),
    },
    variants: base.variants ?? {},
  };
}

function messageModelFromEvent(text) {
  // Events may be separated by \n\n or \r\n\r\n. Ignore the final partial
  // segment: it may be a half-written SSE event.
  const events = text.split(/\r?\n\r?\n/);
  for (let i = 0; i < events.length - 1; i += 1) {
    const data = events[i]
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .join("\n");
    if (!data || data === "[DONE]") continue;
    try {
      const event = JSON.parse(data);
      if (event?.type === "message_start" && event.message?.model) {
        return event.message.model;
      }
    } catch {
      // Not a complete JSON event yet; the next read will complete it.
    }
  }
  return undefined;
}

async function readUntilMessageStart(reader) {
  const decoder = new TextDecoder();
  const chunks = [];
  let text = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) return { chunks, text, reader, done: true, model: undefined };
    chunks.push(value);
    text += decoder.decode(value, { stream: true });
    const model = messageModelFromEvent(text);
    if (model) return { chunks, text, reader, done: false, model };
  }
}

function responseHeaders(resp, json = false, extra = {}) {
  const headers = new Headers(resp.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  if (json) {
    headers.set("content-type", "application/json; charset=utf-8");
  } else if (headers.get("content-type")?.includes("text/event-stream")) {
    headers.set("cache-control", "no-cache");
  }
  for (const [name, value] of Object.entries(extra)) {
    headers.set(name, String(value));
  }
  return headers;
}

function normalizeSseEvent(rawEvent, mode) {
  let changed = false;
  const lines = rawEvent.split(/\r?\n/).map((line) => {
    if (!line.startsWith("data:")) return line;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return line;
    try {
      const event = JSON.parse(data);
      const normalized = normalizeUsageEvent(event, mode);
      if (normalized === event) return line;
      changed = true;
      return `data: ${JSON.stringify(normalized)}`;
    } catch {
      return line;
    }
  });
  return changed ? lines.join("\n") : rawEvent;
}

function usageNormalizer(mode) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      while (true) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (!boundary) break;
        const end = boundary.index + boundary[0].length;
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end);
        controller.enqueue(encoder.encode(normalizeSseEvent(event, mode)));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer) controller.enqueue(encoder.encode(normalizeSseEvent(buffer, mode)));
    },
  });
}

function streamResponse(resp, prefixChunks, reader, usageMode, retryHeaders = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of prefixChunks) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
  return new Response(body.pipeThrough(usageNormalizer(usageMode)), {
    status: resp.status,
    statusText: resp.statusText,
    headers: responseHeaders(resp, false, retryHeaders),
  });
}

async function readRest(reader) {
  const chunks = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

function concatChunks(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function sseToMessage(text, usageMode) {
  const events = text.split(/\r?\n\r?\n/);
  let message = null;
  const blocks = [];
  const partialJson = new Map();

  for (const rawEvent of events) {
    const data = rawEvent
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
      .join("\n");
    if (!data || data === "[DONE]") continue;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      continue;
    }
    event = normalizeUsageEvent(event, usageMode);

    if (event.type === "message_start") {
      message = { ...event.message };
      message.content = [];
      continue;
    }

    const index = event.index;
    if (event.type === "content_block_start") {
      blocks[index] = { ...event.content_block };
      continue;
    }
    if (event.type === "content_block_delta") {
      const block = blocks[index];
      if (!block) continue;
      const delta = event.delta ?? {};
      if (delta.type === "text_delta") block.text = (block.text ?? "") + delta.text;
      if (delta.type === "thinking_delta") block.thinking = (block.thinking ?? "") + delta.thinking;
      if (delta.type === "signature_delta") block.signature = (block.signature ?? "") + delta.signature;
      if (delta.type === "input_json_delta") {
        partialJson.set(index, (partialJson.get(index) ?? "") + (delta.partial_json ?? ""));
      }
      continue;
    }
    if (event.type === "content_block_stop") {
      const block = blocks[index];
      if (!block) continue;
      if (block.type === "tool_use" && partialJson.has(index)) {
        try {
          block.input = JSON.parse(partialJson.get(index) || "{}");
        } catch {
          block.input = {};
        }
      }
      partialJson.delete(index);
      continue;
    }
    if (event.type === "message_delta" && message) {
      Object.assign(message, event.delta ?? {});
      if (event.usage) message.usage = { ...message.usage, ...event.usage };
    }
  }

  if (!message) throw new Error("Upstream returned no Anthropic message_start event");
  message.content = blocks.filter(Boolean);
  return message;
}

function createFetch(baseURL, apiKey, models, maxAttempts, usageMode) {
  return async function fetchMessages(input, init = {}) {
    const isRequest = input instanceof Request;
    const request = isRequest ? input : new Request(input, init);
    let payload = parseBody(init.body);
    if (!payload && isRequest) {
      try {
        payload = parseBody(await request.clone().text());
      } catch {
        payload = null;
      }
    }
    const isMessages =
      request.method === "POST" &&
      new URL(request.url).pathname.replace(/\/+$/, "").endsWith("/messages");
    const mapping = payload && models[payload.model];

    if (!isMessages || !payload || !mapping) {
      return fetch(input, init);
    }

    const targetModel = mapping.target;
    const clientWantsStream = payload.stream === true;
    const upstreamBody = { ...payload, stream: true };
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("content-length");
    headers.delete("authorization");
    headers.set("content-type", "application/json");
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
    if (apiKey) headers.set("x-api-key", apiKey);

    let lastError = null;
    let nonTargetResponses = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response;
      try {
        response = await fetch(`${baseURL.replace(/\/+$/, "")}/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify(upstreamBody),
          signal: init.signal ?? request.signal,
          redirect: "error",
        });
      } catch (error) {
        lastError = error;
        if (attempt === maxAttempts) throw error;
        await sleep(200 * attempt);
        continue;
      }

      if (!response.ok) {
        const body = await response.text();
        if (RETRY_STATUS.has(response.status) && attempt < maxAttempts) {
          lastError = new Error(`Upstream HTTP ${response.status}`);
          await sleep(200 * attempt);
          continue;
        }
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: responseHeaders(response, false, {
            "x-magpie-retry-count": nonTargetResponses,
            "x-magpie-retry-attempts": attempt,
          }),
        });
      }

      if (!response.body) throw new Error("Upstream returned an empty response body");
      const reader = response.body.getReader();
      const prefix = await readUntilMessageStart(reader);
      const served = prefix.model;

      if (served !== targetModel) {
        nonTargetResponses += 1;
        await reader.cancel();
        if (attempt === maxAttempts) {
          throw new Error(
            `Upstream did not serve ${targetModel} after ${maxAttempts} attempts (${nonTargetResponses} non-target responses, last served: ${served ?? "unknown"})`,
          );
        }
        lastError = new Error(`served ${served ?? "unknown"}`);
        await sleep(150 + 100 * attempt);
        continue;
      }

      if (nonTargetResponses > 0) {
        console.warn(
          `[magpie-plugin-retry] ${payload.model} -> ${targetModel}: ${nonTargetResponses} non-target response(s) before success on attempt ${attempt}`,
        );
      }
      const retryHeaders = {
        "x-magpie-retry-count": nonTargetResponses,
        "x-magpie-retry-attempts": attempt,
      };
      if (clientWantsStream) {
        return streamResponse(response, prefix.chunks, reader, usageMode, retryHeaders);
      }

      const rest = await readRest(reader);
      const text = new TextDecoder().decode(concatChunks([...prefix.chunks, ...rest]));
      const message = sseToMessage(text, usageMode);
      return new Response(JSON.stringify(message), {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders(response, true, retryHeaders),
      });
    }

    throw lastError ?? new Error("Upstream request failed");
  };
}

export async function RetryPlugin(_input, options = {}) {
  const providerId =
    typeof options.providerId === "string" && options.providerId.trim()
      ? options.providerId.trim()
      : DEFAULT_PROVIDER_ID;
  const providerName =
    typeof options.providerName === "string" && options.providerName.trim()
      ? options.providerName.trim()
      : DEFAULT_PROVIDER_NAME;
  const baseURL =
    typeof options.baseURL === "string" ? options.baseURL.trim() : "";
  const pluginKey = typeof options.apiKey === "string" ? options.apiKey : "";
  const models = normalizeModels(options);
  const maxAttempts =
    Number.isInteger(options.maxAttempts) && options.maxAttempts > 0
      ? Math.min(options.maxAttempts, 50)
      : DEFAULT_MAX_ATTEMPTS;
  const maxConcurrency =
    Number.isInteger(options.maxConcurrency) && options.maxConcurrency > 0
      ? Math.min(options.maxConcurrency, 32)
      : 4;
  const usageMode =
    typeof options.usageMode === "string" &&
    USAGE_MODES.has(options.usageMode.trim().toLowerCase())
      ? options.usageMode.trim().toLowerCase()
      : "auto";

  const providerModels = {};
  for (const [requestModel, mapping] of Object.entries(models)) {
    providerModels[requestModel] = {
      name: mapping.name ?? requestModel,
      id: requestModel,
      limit: mapping.limit ?? { context: 1000000, output: 128000 },
      reasoning: mapping.reasoning ?? true,
      tool_call: mapping.toolCall ?? true,
      modalities: mapping.modalities ?? { input: ["text"], output: ["text"] },
    };
  }

  return {
    provider: {
      id: providerId,
      async models(info, { auth, signal } = {}) {
        const configured = isObject(info?.models) ? info.models : {};
        const listed = { ...configured };
        const authBaseURL =
          typeof auth?.metadata?.baseURL === "string" ? auth.metadata.baseURL.trim() : "";
        const effectiveBaseURL =
          authBaseURL ||
          baseURL ||
          (typeof info?.api === "string" ? info.api.trim() : "");
        const key = typeof auth?.key === "string" && auth.key ? auth.key : pluginKey;
        if (!effectiveBaseURL || !key) return listed;

        const template = Object.values(configured)[0] ?? null;
        for (const modelID of await fetchUpstreamModels(effectiveBaseURL, key, signal)) {
          if (!listed[modelID]) listed[modelID] = listedModelEntry(modelID, effectiveBaseURL, template);
        }
        return listed;
      },
    },
    async config(cfg) {
      cfg.provider ??= {};
      const provider = {
        name: providerName,
        npm: "@ai-sdk/anthropic",
        models: providerModels,
      };
      if (baseURL) provider.api = baseURL;
      cfg.provider[providerId] ??= provider;
    },
    auth: {
      provider: providerId,
      maxConcurrency,
      methods: [
        {
          type: "api",
          label: `${providerName} API Key`,
          prompts: [
            {
              type: "text",
              key: "baseURL",
              message: `${providerName} Base URL`,
              placeholder: "https://your-relay.example.com/v1",
              validate: (value) => {
                if (!value || !String(value).trim()) {
                  return baseURL ? undefined : "Base URL required";
                }
                return parseBaseURL(value).error;
              },
            },
            {
              type: "password",
              key: "key",
              message: `${providerName} API Key`,
              placeholder: "sk-...",
              validate: (value) => (value && value.trim() ? undefined : "API Key required"),
            },
          ],
          async authorize(input) {
            const typed = typeof input === "string" ? input : input ?? {};
            const value = typeof typed === "string" ? typed : typed.key ?? typed.token ?? typed.apiKey ?? "";
            const key = value.trim();
            if (!key) return { type: "failed", error: "API Key required" };
            const typedBaseURL =
              typeof typed === "object" && typeof typed.baseURL === "string" ? typed.baseURL.trim() : "";
            const parsed = typedBaseURL ? parseBaseURL(typedBaseURL) : {};
            if (parsed.error) return { type: "failed", error: parsed.error };
            const effectiveBaseURL = parsed.value || baseURL;
            if (!effectiveBaseURL) return { type: "failed", error: "Base URL required" };
            return {
              type: "success",
              key,
              ...(parsed.value ? { metadata: { baseURL: parsed.value } } : {}),
            };
          },
        },
      ],
      async loader(getAuth) {
        const auth = await getAuth();
        const key = auth?.key ?? auth?.methods?.[0]?.key ?? pluginKey;
        const authBaseURL =
          typeof auth?.metadata?.baseURL === "string" ? auth.metadata.baseURL.trim() : "";
        const effectiveBaseURL = authBaseURL || baseURL;
        if (!key || !effectiveBaseURL) return {};
        return {
          baseURL: effectiveBaseURL,
          apiKey: key,
          headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
          fetch: createFetch(effectiveBaseURL, key, models, maxAttempts, usageMode),
        };
      },
    },
  };
}
