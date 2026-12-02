import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import http from "node:http";
import test from "node:test";

import { RetryPlugin } from "../src/index.mjs";

const MODEL = "deepseek/DeepSeek-V4-Flash";
const TARGET = "deepseek/deepseek-v4.1-flash-1017";

function sendSse(
  res,
  model,
  text = "ok",
  messageUsage = { input_tokens: 1, output_tokens: 0 },
  deltaUsage = { output_tokens: 2 },
) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_test",
        type: "message",
        role: "assistant",
        model,
        content: [],
        usage: messageUsage,
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: deltaUsage,
    },
    { type: "message_stop" },
  ];
  for (const event of events) {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
}

async function startUpstream(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ headers: req.headers, body });
      Promise.resolve(handler(req, res, body, requests.length)).catch((error) => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(String(error));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function makePlugin(baseURL, options = {}) {
  const plugin = await RetryPlugin(
    {},
    {
      baseURL,
      models: {
        [MODEL]: { target: TARGET, name: "DeepSeek V4 Flash (V4.1-1017)" },
      },
      ...options,
    },
  );
  return plugin.auth.loader(async () => ({ key: "test-key" }));
}

test("streaming request retries until the target model answers", async () => {
  const upstream = await startUpstream((_req, res, _body, attempt) => {
    sendSse(res, attempt < 3 ? "deepseek-v4-flash" : TARGET);
  });
  try {
    const auth = await makePlugin(upstream.url);
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: true,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, new RegExp(TARGET.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(upstream.requests.length, 3);
    assert.equal(upstream.requests[0].body.stream, true);
    assert.equal(upstream.requests[0].headers["x-api-key"], "test-key");
    assert.equal(response.headers.get("x-magpie-retry-count"), "2");
    assert.equal(response.headers.get("x-magpie-retry-attempts"), "3");
  } finally {
    await upstream.close();
  }
});

test("streaming response normalizes whole-prompt usage before Magpie counts it", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, TARGET, "cached", {
      input_tokens: 1000,
      output_tokens: 0,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
    });
  });
  try {
    const auth = await makePlugin(upstream.url);
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: true,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    const body = await response.text();
    const events = body
      .split(/\r?\n\r?\n/)
      .map((raw) =>
        raw
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .filter(Boolean)
          .join("\n"),
      )
      .filter(Boolean)
      .map((data) => JSON.parse(data));
    const start = events.find((event) => event.type === "message_start");

    assert.equal(response.headers.get("x-magpie-retry-count"), "0");
    assert.equal(response.headers.get("x-magpie-retry-attempts"), "1");
    assert.equal(start.message.usage.input_tokens, 50);
    assert.equal(start.message.usage.cache_read_input_tokens, 900);
    assert.equal(start.message.usage.cache_creation_input_tokens, 50);
  } finally {
    await upstream.close();
  }
});

test("non-streaming client gets aggregated Anthropic Messages JSON", async () => {
  const upstream = await startUpstream((_req, res, _body, attempt) => {
    sendSse(res, attempt < 3 ? "deepseek/DeepSeek-V4-Flash" : TARGET, "hello");
  });
  try {
    const auth = await makePlugin(upstream.url);
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/json/);
    const message = await response.json();
    assert.equal(message.type, "message");
    assert.equal(message.model, TARGET);
    assert.deepEqual(message.content, [{ type: "text", text: "hello" }]);
    assert.equal(message.usage.output_tokens, 2);
    assert.equal(upstream.requests.length, 3);
    assert.equal(upstream.requests[0].body.stream, true);
    assert.equal(response.headers.get("x-magpie-retry-count"), "2");
    assert.equal(response.headers.get("x-magpie-retry-attempts"), "3");
  } finally {
    await upstream.close();
  }
});

test("non-streaming response normalizes whole-prompt usage before Magpie counts it", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, TARGET, "cached", {
      input_tokens: 1000,
      output_tokens: 0,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
    });
  });
  try {
    const auth = await makePlugin(upstream.url);
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    const message = await response.json();
    assert.deepEqual(message.usage, {
      input_tokens: 50,
      output_tokens: 2,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
    });
  } finally {
    await upstream.close();
  }
});

test("native Anthropic usage stays unchanged", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, TARGET, "native", {
      input_tokens: 12,
      output_tokens: 0,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 40,
    });
  });
  try {
    const auth = await makePlugin(upstream.url);
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    const message = await response.json();
    assert.equal(message.usage.input_tokens, 12);
  } finally {
    await upstream.close();
  }
});

test("usageMode native leaves whole-prompt usage untouched", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, TARGET, "native-mode", {
      input_tokens: 1000,
      output_tokens: 0,
      cache_read_input_tokens: 900,
      cache_creation_input_tokens: 50,
    });
  });
  try {
    const auth = await makePlugin(upstream.url, { usageMode: "native" });
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    const message = await response.json();
    assert.equal(message.usage.input_tokens, 1000);
  } finally {
    await upstream.close();
  }
});

test("reports exhaustion instead of passing a non-target model through", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, "deepseek-v4-flash");
  });
  try {
    const auth = await makePlugin(upstream.url, { maxAttempts: 2 });
    await assert.rejects(
      auth.fetch(
        new Request(`${upstream.url}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: MODEL,
            stream: true,
            max_tokens: 16,
            messages: [{ role: "user", content: "hi" }],
          }),
        }),
      ),
      /after 2 attempts \(2 non-target responses, last served: deepseek-v4-flash\)/,
    );
    assert.equal(upstream.requests.length, 2);
  } finally {
    await upstream.close();
  }
});

test("other model IDs pass through without rewriting the request", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "message", model: "other" }));
  });
  try {
    const auth = await makePlugin(upstream.url);
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "other",
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    assert.equal(response.status, 200);
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0].body.stream, false);
  } finally {
    await upstream.close();
  }
});

test("custom request and target models are configurable", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, "vendor/served-model", "custom");
  });
  try {
    const auth = await makePlugin(upstream.url, {
      models: {
        "vendor/asked-model": {
          target: "vendor/served-model",
          name: "Vendor Served",
        },
      },
    });
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "vendor/asked-model",
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    const message = await response.json();
    assert.equal(message.model, "vendor/served-model");
    assert.deepEqual(message.content, [{ type: "text", text: "custom" }]);
    assert.equal(upstream.requests.length, 1);
    assert.equal(upstream.requests[0].body.model, "vendor/asked-model");
    assert.equal(upstream.requests[0].body.stream, true);
  } finally {
    await upstream.close();
  }
});

test("responseModel configures the actual response model to pin", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, "vendor/actual-response-model", "pinned");
  });
  try {
    const auth = await makePlugin(upstream.url, {
      models: {
        "vendor/asked-model": {
          responseModel: "vendor/actual-response-model",
        },
      },
    });
    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "vendor/asked-model",
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    const message = await response.json();
    assert.equal(message.model, "vendor/actual-response-model");
    assert.deepEqual(message.content, [{ type: "text", text: "pinned" }]);
  } finally {
    await upstream.close();
  }
});

test("package suggests options so Magpie's Plugins page shows the editor", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.magpie.options);
  assert.equal(typeof pkg.magpie.options.models, "object");
});

test("config exposes configured request models under the custom provider id", async () => {
  const plugin = await RetryPlugin(
    {},
    {
      providerId: "my-retry",
      providerName: "My Retry",
      models: {
        "one/asked": "one/served",
        "two/asked": { target: "two/served", name: "Two Served" },
      },
    },
  );
  const cfg = {};
  await plugin.config(cfg);

  assert.equal(cfg.provider["my-retry"].name, "My Retry");
  assert.deepEqual(Object.keys(cfg.provider["my-retry"].models), ["one/asked", "two/asked"]);
  assert.equal(cfg.provider["my-retry"].models["two/asked"].name, "Two Served");
});

test("no default base URL or model mapping is baked in", async () => {
  const plugin = await RetryPlugin({}, {});
  const cfg = {};
  await plugin.config(cfg);

  assert.deepEqual(cfg.provider.retry.models, {});
  assert.equal(cfg.provider.retry.api, undefined);
});

test("provider.models lists the upstream models when no mapping is configured", async () => {
  const upstream = await startUpstream((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "vendor/model-a" }, { id: "vendor/model-b" }],
        }),
      );
      return;
    }
    res.writeHead(500);
    res.end("unexpected request");
  });
  try {
    const plugin = await RetryPlugin({}, { baseURL: upstream.url });
    const models = await plugin.provider.models(
      { models: {} },
      { auth: { key: "test-key" } },
    );

    assert.deepEqual(Object.keys(models).sort(), ["vendor/model-a", "vendor/model-b"]);
    assert.equal(models["vendor/model-a"].name, "vendor/model-a");
    assert.equal(models["vendor/model-a"].api.url, upstream.url);
    assert.equal(upstream.requests[0].headers.authorization, "Bearer test-key");
  } finally {
    await upstream.close();
  }
});

test("provider.models keeps configured mappings and adds the upstream models", async () => {
  const upstream = await startUpstream((req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "vendor/served" }, { id: "vendor/other" }] }));
      return;
    }
    res.writeHead(500);
    res.end("unexpected request");
  });
  try {
    const plugin = await RetryPlugin(
      {},
      {
        baseURL: upstream.url,
        models: {
          "vendor/asked": { target: "vendor/served", name: "Asked Model" },
        },
      },
    );
    const models = await plugin.provider.models(
      {
        models: {
          "vendor/asked": {
            id: "vendor/asked",
            name: "Asked Model",
            api: { id: "vendor/asked", url: upstream.url, npm: "@ai-sdk/anthropic" },
            limit: { context: 1000000, output: 128000 },
            capabilities: {
              temperature: true,
              reasoning: true,
              toolcall: true,
              input: { text: true },
              output: { text: true },
            },
          },
        },
      },
      { auth: { key: "test-key" } },
    );

    assert.equal(models["vendor/asked"].name, "Asked Model");
    assert.ok(models["vendor/served"]);
    assert.ok(models["vendor/other"]);
  } finally {
    await upstream.close();
  }
});

test("provider.models reports an upstream model-list failure", async () => {
  const upstream = await startUpstream((_req, res) => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("bad gateway");
  });
  try {
    const plugin = await RetryPlugin({}, { baseURL: upstream.url });
    await assert.rejects(
      plugin.provider.models({ models: {} }, { auth: { key: "test-key" } }),
      /Upstream model list HTTP 502: bad gateway/,
    );
  } finally {
    await upstream.close();
  }
});

test("login asks for a Base URL before the API Key and keeps it in metadata", async () => {
  const plugin = await RetryPlugin({}, {});
  const method = plugin.auth.methods[0];

  assert.deepEqual(
    method.prompts.map((prompt) => ({ key: prompt.key, type: prompt.type })),
    [
      { key: "baseURL", type: "text" },
      { key: "key", type: "password" },
    ],
  );
  assert.equal(method.prompts[0].validate(""), "Base URL required");
  assert.match(method.prompts[0].validate("relay.example.com/v1"), /absolute http\(s\) URL/);
  assert.equal(method.prompts[0].validate("https://relay.example.com/v1"), undefined);

  const result = await method.authorize({
    baseURL: "https://relay.example.com/v1",
    key: "sk-test",
  });
  assert.equal(result.type, "success");
  assert.equal(result.key, "sk-test");
  assert.deepEqual(result.metadata, { baseURL: "https://relay.example.com/v1" });
});

test("loader uses the Base URL entered at login when no option is configured", async () => {
  const upstream = await startUpstream((_req, res) => {
    sendSse(res, TARGET, "from-login");
  });
  try {
    const plugin = await RetryPlugin(
      {},
      {
        models: {
          [MODEL]: { target: TARGET, name: "DeepSeek V4 Flash (V4.1-1017)" },
        },
      },
    );
    const auth = await plugin.auth.loader(async () => ({
      type: "api",
      key: "login-key",
      metadata: { baseURL: upstream.url },
    }));
    assert.equal(auth.baseURL, upstream.url);

    const response = await auth.fetch(
      new Request(`${upstream.url}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: MODEL,
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );

    assert.equal(response.status, 200);
    const message = await response.json();
    assert.equal(message.model, TARGET);
    assert.equal(upstream.requests[0].headers["x-api-key"], "login-key");
  } finally {
    await upstream.close();
  }
});
