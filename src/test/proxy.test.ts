import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { MCP_VERSION, removeCredential, saveCredential } from "../config";
import { handleLine, TEST_TOOL, type JsonRpcMessage } from "../proxy";

type Call = { url: string; init?: RequestInit };

function fakeFetch(routes: Record<string, (init?: RequestInit) => Response>, calls: Call[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    const match = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (!match) return new Response("not found", { status: 404 });
    return routes[match](init);
  }) as typeof fetch;
}

const deps = (fetchImpl: typeof fetch) => ({ api: "https://app.test", apiKey: "fwk_live_x", agentName: "Test agent", fetchImpl });
const WORKSPACE_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const WORKSPACE_B = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const boundKey = (apiKey: string) => ({ apiKey, workspaceId: WORKSPACE_A });

test("forwards a request, carries the key and appends the local tool to tools/list", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/v1/mcp": () =>
        Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "list_forms", description: "", inputSchema: {} }] } }),
    },
    calls,
  );
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), deps(f))) as JsonRpcMessage;
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, "Bearer fwk_live_x");
  const tools = (reply.result as { tools: { name: string }[] }).tools.map((t) => t.name);
  assert.deepEqual(tools, ["list_forms", TEST_TOOL.name]);
});

test("notifications get no reply and blank lines are ignored", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(null, { status: 202 }) }, calls);
  assert.equal(await handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), deps(f)), null);
  assert.equal(await handleLine("   ", deps(f)), null);
  assert.equal(calls.length, 1);
});

test("an API auth failure becomes a JSON-RPC error that tells the agent to pair again", async () => {
  const f = fakeFetch(
    { "https://app.test/api/v1/mcp": () => Response.json({ error: { code: "unauthorized", message: "Invalid or revoked API key." } }, { status: 401 }) },
    [],
  );
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_forms" } }), { ...deps(f), workspaceId: WORKSPACE_A, reloadKey: async () => boundKey("fwk_live_x") })) as JsonRpcMessage;
  assert.equal(reply.id, 7);
  const err = reply.error as { message: string };
  assert.match(err.message, /401/);
  assert.match(err.message, /pair <code>/);
});

test("an empty-bodied failure still gets an RPC error and non-ASCII agent names never reach a header", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(null, { status: 502, statusText: "Bad Gateway" }) }, calls);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }), {
    ...deps(f),
    agentName: "Émilie's agent 🚀\r\nX-Injected: 1",
  })) as JsonRpcMessage;
  assert.equal(reply.id, 11);
  assert.match((reply.error as { message: string }).message, /502/);
  const ua = (calls[0].init?.headers as Record<string, string>)["user-agent"];
  assert.match(ua, /^formward-mcp \([\x20-\x7e]+\)$/);
  assert.ok(!ua.includes("\n"));
  // A successful empty reply (notification accepted) stays silent.
  const quiet = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(null, { status: 200 }) }, []);
  assert.equal(await handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" }), deps(quiet)), null);
});

test("a non-2.0 request never runs the local tool", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://forms.test/f/f1": () => Response.json({ ok: true }) }, calls);
  const reply = (await handleLine(
    JSON.stringify({ jsonrpc: "1.0", id: 12, method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId: "f1" } } }),
    deps(f),
  )) as JsonRpcMessage;
  assert.deepEqual(reply.error, { code: -32600, message: "Invalid Request" });
  assert.equal(calls.length, 0);
  // Missing jsonrpc and id: not a notification, so it is answered with a null id.
  const noId = (await handleLine(JSON.stringify({ method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId: "f1" } } }), deps(f))) as JsonRpcMessage;
  assert.equal(noId.id, null);
  assert.deepEqual(noId.error, { code: -32600, message: "Invalid Request" });
  assert.equal(calls.length, 0);
});

test("a malformed list_forms result becomes a tool error, not an exception", async () => {
  const f = fakeFetch(
    { "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: "lookup", result: { content: { not: "an array" } } }) },
    [],
  );
  const reply = (await handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId: "f1" } } }),
    deps(f),
  )) as JsonRpcMessage;
  const result = reply.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Could not list forms/);
});

test("a plain-text 401 still carries the pair-again hint", async () => {
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response("Unauthorized", { status: 401 }) }, []);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 14, method: "ping" }), { ...deps(f), workspaceId: WORKSPACE_A, reloadKey: async () => boundKey("fwk_live_x") })) as JsonRpcMessage;
  assert.match((reply.error as { message: string }).message, /401.*pair <code>/);
});

test("malformed input is answered with a parse error", async () => {
  const reply = (await handleLine("{not json", deps(fakeFetch({}, [])))) as JsonRpcMessage;
  assert.deepEqual(reply.error, { code: -32700, message: "Parse error" });
});

test("an invalid id type is replaced by null in the error reply", async () => {
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: true, method: "ping" }), deps(fakeFetch({}, [])))) as JsonRpcMessage;
  assert.equal(reply.id, null);
  assert.deepEqual(reply.error, { code: -32600, message: "Invalid Request" });
});

test("a successful empty reply to a request is an error, and every proxied call carries a timeout signal", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(null, { status: 200 }) }, calls);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 15, method: "ping" }), deps(f))) as JsonRpcMessage;
  assert.equal(reply.id, 15);
  assert.match((reply.error as { message: string }).message, /empty response/);
  assert.ok(calls[0].init?.signal instanceof AbortSignal);
});

test("valid JSON that is not a request is an invalid request, not a parse error", async () => {
  for (const line of ["null", "1", '"ping"', "true"]) {
    const reply = (await handleLine(line, deps(fakeFetch({}, [])))) as JsonRpcMessage;
    assert.deepEqual(reply.error, { code: -32600, message: "Invalid Request" }, line);
    assert.equal(reply.id, null);
  }
});

test("positional (array) params are a valid request and are forwarded", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: 16, result: {} }) }, calls);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 16, method: "ping", params: [] }), deps(f))) as JsonRpcMessage;
  assert.equal(calls.length, 1);
  assert.equal(reply.error, undefined);
  assert.deepEqual(reply.result, {});
});

test("the MCP registry manifest points to this npm release", () => {
  const manifest = require("../../server.json");
  const pkg = require("../../package.json");
  assert.equal(manifest.name, pkg.mcpName);
  assert.equal(manifest.version, pkg.version);
  const npm = manifest.packages.find((p: { registryType: string }) => p.registryType === "npm");
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version);
});

test("unpaired: initialize, ping and tools/list are answered locally and nothing is sent", async () => {
  const calls: Call[] = [];
  const d = { ...deps(fakeFetch({}, calls)), apiKey: null };
  const init = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 20, method: "initialize", params: { protocolVersion: "2025-03-26" } }), d)) as JsonRpcMessage;
  const result = init.result as { protocolVersion: string; serverInfo: { name: string; version: string }; instructions: string };
  assert.equal(result.protocolVersion, "2025-03-26");
  assert.equal(result.serverInfo.name, "formward");
  assert.equal(result.serverInfo.version, MCP_VERSION);
  assert.match(result.serverInfo.version, /^\d+\.\d+\.\d+/);
  assert.match(result.instructions, /pair <CODE>/);
  assert.equal(await handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), d), null);
  const ping = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 21, method: "ping" }), d)) as JsonRpcMessage;
  assert.deepEqual(ping.result, {});
  const list = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/list" }), d)) as JsonRpcMessage;
  const names = (list.result as { tools: { name: string; inputSchema: unknown }[] }).tools.map((t) => t.name);
  assert.ok(names.includes("list_forms") && names.includes("create_form"));
  assert.equal(names[names.length - 1], TEST_TOOL.name);
  assert.equal(calls.length, 0);
});

test("unpaired: a tool call returns the pairing instructions as a tool error, unknown methods are not found", async () => {
  const calls: Call[] = [];
  const d = { ...deps(fakeFetch({}, calls)), apiKey: null };
  const line = JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "list_forms", arguments: {} } });
  const reply = (await handleLine(line, d)) as JsonRpcMessage;
  const result = reply.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /npx @formward\/mcp@[\d.]+ pair <CODE>/);
  const other = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 24, method: "resources/list" }), d)) as JsonRpcMessage;
  assert.equal((other.error as { code: number }).code, -32601);
  assert.equal(calls.length, 0);
});

/** The remote MCP endpoint answering list_forms with the given forms (how the real server responds). */
function listFormsRoute(forms: { id: string; name: string; endpoint: string }[]) {
  return (init?: RequestInit) => {
    const msg = JSON.parse(String(init?.body)) as JsonRpcMessage;
    assert.equal(msg.method, "tools/call");
    assert.equal((msg.params as { name: string }).name, "list_forms");
    return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ data: forms }) }], isError: false } });
  };
}

test("send_test_submission resolves the endpoint via list_forms, posts JSON and keeps consent but not honeypot/redirect", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/v1/mcp": listFormsRoute([{ id: "f1", name: "Contact", endpoint: "https://forms.test/f/f1" }]),
      "https://forms.test/f/f1": () => Response.json({ ok: true, id: "sub-1" }),
    },
    calls,
  );
  const reply = (await handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: TEST_TOOL.name,
        arguments: { formId: "f1", values: { email: "a@b.se", message: "hi", _consent: "on", _subject: "Test", _gotcha: "bot", _next: "https://x", _redirect: "https://y" } },
      },
    }),
    deps(f),
  )) as JsonRpcMessage;
  // Only the MCP endpoint was used for the lookup, never the plan-gated REST list.
  assert.ok(calls.every((c) => !c.url.includes("/api/v1/forms")));
  const post = calls.find((c) => c.url === "https://forms.test/f/f1")!;
  const sent = JSON.parse(String(post.init?.body)) as Record<string, unknown>;
  assert.deepEqual(sent, { email: "a@b.se", message: "hi", _consent: "on", _subject: "Test" });
  assert.equal((post.init?.headers as Record<string, string>).accept, "application/json");
  const result = reply.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, false);
  const summary = JSON.parse(result.content[0].text) as { status: number; sent: string[] };
  assert.equal(summary.status, 200);
  assert.deepEqual(summary.sent, ["email", "message", "_consent", "_subject"]);
});

test("send_test_submission surfaces a failed lookup as a tool error", async () => {
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => { throw new TypeError("fetch failed"); } }, []);
  const reply = (await handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId: "f1" } } }),
    deps(f),
  )) as JsonRpcMessage;
  const result = reply.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Could not (list forms|reach)/);
});

test("a JSON-RPC batch gets local tools too and is answered as a batch", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/v1/mcp": (init) => {
        const msg = JSON.parse(String(init?.body)) as JsonRpcMessage;
        assert.ok(!Array.isArray(msg), "elements are forwarded one by one");
        if (msg.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "list_forms", description: "", inputSchema: {} }] } });
        }
        return listFormsRoute([{ id: "f1", name: "Contact", endpoint: "https://forms.test/f/f1" }])(init);
      },
      "https://forms.test/f/f1": () => Response.json({ ok: true, id: "sub-2" }),
    },
    calls,
  );
  const reply = (await handleLine(
    JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId: "f1" } } },
    ]),
    deps(f),
  )) as JsonRpcMessage[];
  assert.ok(Array.isArray(reply));
  assert.deepEqual(reply.map((r) => r.id), [1, 2]);
  const tools = (reply[0].result as { tools: { name: string }[] }).tools.map((t) => t.name);
  assert.deepEqual(tools, ["list_forms", TEST_TOOL.name]);
  const sent = (reply[1].result as { isError: boolean; content: { text: string }[] });
  assert.equal(sent.isError, false);
  assert.ok(calls.some((c) => c.url === "https://forms.test/f/f1"));
});

test("a response body that fails to read becomes a per-request error, not a hung request", async () => {
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("socket hang up"));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  const f = fakeFetch({ "https://app.test/api/v1/mcp": broken }, []);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }), deps(f))) as JsonRpcMessage;
  assert.equal(reply.id, 9);
  assert.match((reply.error as { message: string }).message, /socket hang up/);
});

test("send_test_submission refuses an unknown form without touching any endpoint", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": listFormsRoute([]) }, calls);
  const reply = (await handleLine(
    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId: "nope" } } }),
    deps(f),
  )) as JsonRpcMessage;
  const result = reply.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No form nope/);
  assert.equal(calls.length, 1);
});

test("send_test_submission skips malformed form-list entries instead of throwing", async () => {
  const bad = [null, 7, { id: "f1" }, { id: "f1", name: "Contact", endpoint: "https://forms.test/f/f1" }] as unknown as { id: string; name: string; endpoint: string }[];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": listFormsRoute(bad), "https://forms.test/f/f1": () => Response.json({ ok: true }) }, []);
  const call = (formId: string) => JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: TEST_TOOL.name, arguments: { formId } } });
  const ok = (await handleLine(call("f1"), deps(f))) as JsonRpcMessage;
  assert.equal((ok.result as { isError: boolean }).isError, false);
  const missing = (await handleLine(call("f9"), deps(f))) as JsonRpcMessage;
  const result = missing.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /No form f9/);
});

test("a 401 re-reads the stored key and retries once with it", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/v1/mcp": (init) =>
        (init?.headers as Record<string, string>).authorization === "Bearer fwk_new"
          ? Response.json({ jsonrpc: "2.0", id: 40, result: {} })
          : Response.json({ error: { code: "unauthorized", message: "Invalid or revoked API key." } }, { status: 401 }),
    },
    calls,
  );
  const d = { ...deps(f), workspaceId: WORKSPACE_A, reloadKey: async () => boundKey("fwk_new") };
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 40, method: "ping" }), d)) as JsonRpcMessage;
  assert.deepEqual(reply.result, {});
  assert.equal(calls.length, 2);
  assert.equal(d.apiKey, "fwk_new");
  // The next request goes out with the new key straight away.
  await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "ping" }), d);
  assert.equal((calls[2].init?.headers as Record<string, string>).authorization, "Bearer fwk_new");
});

test("a 401 with an unchanged stored key is reported once, with the matching hint", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response("Unauthorized", { status: 401 }) }, calls);
  const stored = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }), { ...deps(f), workspaceId: WORKSPACE_A, reloadKey: async () => boundKey("fwk_live_x") })) as JsonRpcMessage;
  assert.equal(calls.length, 1);
  assert.match((stored.error as { message: string }).message, /pair <code>.*next request/);
  const env = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 43, method: "ping" }), deps(f))) as JsonRpcMessage;
  assert.match((env.error as { message: string }).message, /FORMWARD_API_KEY is set/);
});

test("an unpaired server picks up a key stored after it started", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: 44, result: {} }) }, calls);
  let stored: ReturnType<typeof boundKey> | null = null;
  const d = { ...deps(f), apiKey: null as string | null, reloadKey: async () => stored };
  const before = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 44, method: "tools/call", params: { name: "list_forms", arguments: {} } }), d)) as JsonRpcMessage;
  assert.equal((before.result as { isError: boolean }).isError, true);
  assert.equal(calls.length, 0);
  stored = boundKey("fwk_live_x");
  const after = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 44, method: "tools/call", params: { name: "list_forms", arguments: {} } }), d)) as JsonRpcMessage;
  assert.deepEqual(after.result, {});
  assert.equal(calls.length, 1);
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, "Bearer fwk_live_x");
});

test("a pinned server without an active key only loads a replacement for its workspace", async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: 45, result: {} }) }, calls);
  let replacement = { apiKey: "fwk_unknown", workspaceId: "" };
  const d = { ...deps(f), apiKey: null as string | null, workspaceId: WORKSPACE_A, reloadKey: async () => replacement };
  const line = JSON.stringify({ jsonrpc: "2.0", id: 45, method: "tools/call", params: { name: "list_forms" } });
  for (const workspaceId of ["", WORKSPACE_B]) {
    replacement = { apiKey: "fwk_other", workspaceId };
    const refused = (await handleLine(line, d)) as JsonRpcMessage;
    assert.equal((refused.result as { isError: boolean }).isError, true);
  }
  assert.equal(calls.length, 0);
  replacement = boundKey("fwk_a");
  assert.deepEqual(((await handleLine(line, d)) as JsonRpcMessage).result, {});
  assert.equal(new Headers(calls[0].init?.headers).get("authorization"), "Bearer fwk_a");
});

test("every element of a batch sent with a stale key is retried with the fresh one", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/v1/mcp": (init) => {
        const msg = JSON.parse(String(init?.body)) as JsonRpcMessage;
        return (init?.headers as Record<string, string>).authorization === "Bearer fwk_new"
          ? Response.json({ jsonrpc: "2.0", id: msg.id, result: {} })
          : new Response("Unauthorized", { status: 401 });
      },
    },
    calls,
  );
  const d = { ...deps(f), workspaceId: WORKSPACE_A, reloadKey: async () => boundKey("fwk_new") };
  const batch = JSON.stringify([
    { jsonrpc: "2.0", id: 50, method: "ping" },
    { jsonrpc: "2.0", id: 51, method: "ping" },
    { jsonrpc: "2.0", id: 52, method: "ping" },
  ]);
  const replies = (await handleLine(batch, d)) as JsonRpcMessage[];
  assert.deepEqual(replies.map((r) => [r.id, r.error === undefined]), [[50, true], [51, true], [52, true]]);
  assert.equal(calls.length, 6);
});

function startProfile(t: TestContext, api: string, file: string, profile: string, workspaceId?: string) {
  const args = ["serve", "--api", api, "--profile", profile, ...(workspaceId ? ["--workspace-id", workspaceId] : [])];
  const cli = spawn(process.execPath, [path.join(__dirname, "..", "cli.js"), ...args], {
    env: { ...process.env, FORMWARD_CREDENTIALS_FILE: file, FORMWARD_API_KEY: "fwk_b" },
  });
  cli.stderr.resume();
  const closed = once(cli, "close");
  const replies = createInterface({ input: cli.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  t.after(async () => {
    cli.kill();
    await closed;
  });
  let id = 0;
  return async (method = "ping", params?: JsonRpcMessage["params"]) => {
    cli.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await replies.next();
    assert.equal(line.done, false);
    return JSON.parse(line.value as string) as JsonRpcMessage;
  };
}

test("a named unpaired server tells the agent to pair the selected profile", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-proxy-unpaired-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const client = startProfile(t, "http://127.0.0.1:1", path.join(dir, "credentials.json"), "client-a", WORKSPACE_A);
  const reply = await client("tools/call", { name: "list_forms", arguments: {} });
  const result = reply.result as { isError: boolean; content: { text: string }[] };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, new RegExp(`npx @formward/mcp@[\\d.]+ pair <CODE>[^\\n]* --profile client-a --workspace-id ${WORKSPACE_A}`));
});

test("running profiles renew only for their bound workspace and legacy requires explicit re-pairing", { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-proxy-profiles-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  t.after(() => rm(dir, { recursive: true, force: true }));
  const accepted = new Map([["fwk_a", WORKSPACE_A], ["fwk_b", WORKSPACE_B], ["fwk_legacy", WORKSPACE_A]]);
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const key = req.headers.authorization?.replace(/^Bearer /, "") ?? "";
    seen.push(key);
    const workspaceId = accepted.get(key);
    if (req.url !== "/api/v1/mcp" || !workspaceId) {
      res.writeHead(401).end("Unauthorized");
      return;
    }
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body) as JsonRpcMessage;
      res.writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { workspaceId } }));
    });
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const store = (profile: string, apiKey: string, workspaceId?: string) => saveCredential(api, {
    apiKey, workspace: "Same display name", workspaceId,
    pairedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }, profile);
  const pinned = startProfile(t, api, file, "client-a", WORKSPACE_A);
  const list = { name: "list_forms", arguments: {} };
  assert.equal(((await pinned("tools/call", list)).result as { isError: boolean }).isError, true);
  await store("client-a", "fwk_b", WORKSPACE_B);
  const pinnedRestart = startProfile(t, api, file, "client-a", WORKSPACE_A);
  for (const client of [pinned, pinnedRestart]) {
    const reply = await client("tools/call", list);
    assert.equal((reply.result as { isError: boolean }).isError, true);
  }
  assert.deepEqual(seen, []);
  await removeCredential(api, "client-a");
  await store("client-a", "fwk_a", WORKSPACE_A);
  for (const client of [pinned, pinnedRestart]) assert.deepEqual((await client()).result, { workspaceId: WORKSPACE_A });
  await store("client-b", "fwk_b", WORKSPACE_B);
  const clientA = startProfile(t, api, file, "client-a");
  const clientB = startProfile(t, api, file, "client-b");
  assert.deepEqual((await clientA()).result, { workspaceId: WORKSPACE_A });
  assert.deepEqual((await clientB()).result, { workspaceId: WORKSPACE_B });

  accepted.delete("fwk_a");
  accepted.set("fwk_a_renewed", WORKSPACE_A);
  await store("client-a", "fwk_a_renewed", WORKSPACE_A);
  assert.deepEqual((await clientA()).result, { workspaceId: WORKSPACE_A });
  assert.deepEqual(seen.slice(-2), ["fwk_a", "fwk_a_renewed"]);
  assert.deepEqual((await clientB()).result, { workspaceId: WORKSPACE_B });

  await assert.rejects(store("client-a", "fwk_b", WORKSPACE_B), /fresh code with a distinct --profile.*logout/);
  const restarted = startProfile(t, api, file, "client-a");
  assert.deepEqual((await restarted()).result, { workspaceId: WORKSPACE_A });

  assert.equal(await removeCredential(api, "client-a"), true);
  await store("client-a", "fwk_b", WORKSPACE_B);
  const reset = startProfile(t, api, file, "client-a");
  assert.deepEqual((await reset()).result, { workspaceId: WORKSPACE_B });
  accepted.delete("fwk_a_renewed");
  seen.length = 0;
  assert.ok((await clientA()).error);
  assert.deepEqual(seen, ["fwk_a_renewed"]);

  await store("legacy", "fwk_legacy");
  const legacy = startProfile(t, api, file, "legacy");
  assert.deepEqual((await legacy()).result, { workspaceId: WORKSPACE_A });
  accepted.delete("fwk_legacy");
  accepted.set("fwk_rebound", WORKSPACE_A);
  await store("legacy", "fwk_rebound", WORKSPACE_A);
  seen.length = 0;
  const refused = await legacy();
  assert.match((refused.error as { message: string }).message, /restart/i);
  assert.deepEqual(seen, ["fwk_legacy"]);
  const rebound = startProfile(t, api, file, "legacy");
  assert.deepEqual((await rebound()).result, { workspaceId: WORKSPACE_A });
});

test("a 200 whose JSON is not a message object is answered with an error, never silence", async () => {
  for (const body of ["null", "[]", '"ok"', "1"]) {
    const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }) }, []);
    const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 60, method: "ping" }), deps(f))) as JsonRpcMessage;
    assert.ok(reply, `reply for body ${body}`);
    assert.equal(reply.id, 60);
    assert.match((reply.error as { message: string }).message, /malformed JSON-RPC response/);
  }
});

test("only a complete JSON-RPC response for this request is passed through", async () => {
  const bad = ["{}", '{"jsonrpc":"2.0","id":999,"result":{}}', '{"id":61,"result":{}}', '{"jsonrpc":"2.0","id":61}', '{"jsonrpc":"2.0","id":61,"result":{},"error":{"code":1,"message":"x"}}'];
  for (const body of bad) {
    const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }) }, []);
    const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 61, method: "ping" }), deps(f))) as JsonRpcMessage;
    assert.equal(reply.id, 61, body);
    assert.match((reply.error as { message: string }).message, /malformed JSON-RPC response/, body);
  }
  const ok = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: 61, result: { pong: true } }) }, []);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 61, method: "ping" }), deps(ok))) as JsonRpcMessage;
  assert.deepEqual(reply.result, { pong: true });
  // A notification is silent even when the server answers it with a body.
  const chatty = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: null, result: {} }) }, []);
  assert.equal(await handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), deps(chatty)), null);
});

test("an upstream error with id null is not accepted for a request that had an id", async () => {
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }) }, []);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 62, method: "ping" }), deps(f))) as JsonRpcMessage;
  assert.equal(reply.id, 62);
  assert.match((reply.error as { message: string }).message, /malformed JSON-RPC response/);
});

test("method names that look like parser sentinels are ordinary methods", async () => {
  for (const method of ["__parse_error__", "__invalid_request__"]) {
    const calls: Call[] = [];
    const f = fakeFetch({ "https://app.test/api/v1/mcp": (init) => Response.json({ jsonrpc: "2.0", id: (JSON.parse(String(init?.body)) as JsonRpcMessage).id, result: { method } }) }, calls);
    const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 70, method }), deps(f))) as JsonRpcMessage;
    assert.deepEqual(reply.result, { method });
    assert.equal(await handleLine(JSON.stringify({ jsonrpc: "2.0", method }), deps(f)), null);
    assert.equal(calls.length, 2);
  }
});

test("an error member must be a real JSON-RPC error object", async () => {
  for (const body of ['{"jsonrpc":"2.0","id":71,"error":null}', '{"jsonrpc":"2.0","id":71,"error":{"message":"x"}}', '{"jsonrpc":"2.0","id":71,"error":{"code":"1","message":"x"}}']) {
    const f = fakeFetch({ "https://app.test/api/v1/mcp": () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }) }, []);
    const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 71, method: "ping" }), deps(f))) as JsonRpcMessage;
    assert.match((reply.error as { message: string }).message, /malformed JSON-RPC response/, body);
  }
  const f = fakeFetch({ "https://app.test/api/v1/mcp": () => Response.json({ jsonrpc: "2.0", id: 71, error: { code: -32601, message: "Method not found" } }) }, []);
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 71, method: "nope" }), deps(f))) as JsonRpcMessage;
  assert.deepEqual(reply.error, { code: -32601, message: "Method not found" });
});

test("unpaired: an id-bearing request under notifications/ is answered, a real notification is not", async () => {
  const d = { ...deps(fakeFetch({}, [])), apiKey: null };
  const reply = (await handleLine(JSON.stringify({ jsonrpc: "2.0", id: 72, method: "notifications/custom" }), d)) as JsonRpcMessage;
  assert.equal((reply.error as { code: number }).code, -32601);
  assert.equal(await handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/custom" }), d), null);
});
