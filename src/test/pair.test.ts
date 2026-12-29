import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_API_URL, loadCredential, MCP_PACKAGE, removeCredential } from "../config";
import { pair } from "../pair";

type Call = { url: string; init?: RequestInit };

function fakeFetch(routes: Record<string, (init: RequestInit | undefined, n: number) => Response>, calls: Call[]): typeof fetch {
  const counts: Record<string, number> = {};
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    const match = Object.keys(routes).find((prefix) => url.startsWith(prefix));
    if (!match) return new Response("not found", { status: 404 });
    counts[match] = (counts[match] ?? 0) + 1;
    return routes[match](init, counts[match]);
  }) as typeof fetch;
}

const CLAIM = { pairingId: "11111111-2222-4333-8444-555555555555", pollToken: "tok", workspace: "Acme", expiresAt: new Date(Date.now() + 60_000).toISOString(), pollEveryMs: 1000 };
const WORKSPACE_A = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const WORKSPACE_B = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const agentIdentity = (workspaceId = WORKSPACE_A) => Response.json({ data: { source: "agent", workspaceId } });
const noSleep = async () => {};

test("setup hints pin the verified workspace even with a manually named profile", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-pair-hints-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    switch (req.url) {
      case "/api/agent-pairing/claim":
        res.statusCode = 201;
        res.end(JSON.stringify(CLAIM));
        break;
      case "/api/agent-pairing/status":
        res.end(JSON.stringify({ status: "approved", apiKey: "fwk_test" }));
        break;
      case "/api/v1/me":
        res.end(JSON.stringify({ data: { source: "agent", workspaceId: WORKSPACE_A } }));
        break;
      default:
        res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const api = `http://127.0.0.1:${address.port}`;
  const cli = path.join(__dirname, "..", "cli.js");
  const options = { env: { ...process.env, FORMWARD_API_KEY: "fwk_inherited", FORMWARD_API_URL: api, FORMWARD_PROFILE: "", FORMWARD_CREDENTIALS_FILE: path.join(dir, "credentials.json") }, timeout: 8000, windowsHide: true };
  const exec = promisify(execFile);
  const { stdout } = await exec(process.execPath, [
    cli, "pair", "ABCD-EFGH", "--api", api, "--profile", "client-a",
  ], options);
  const quotedApi = process.platform === "win32" ? `"${api}"` : `'${api}'`;
  const args = `--api ${quotedApi} --profile client-a --workspace-id ${WORKSPACE_A}`;
  assert.ok(stdout.includes(`claude mcp add formward-client-a -- npx -y ${MCP_PACKAGE} ${args}`));
  assert.ok(stdout.includes(`codex mcp add formward-client-a -- npx -y ${MCP_PACKAGE} ${args}`));
  const config = JSON.parse(stdout.split("\n").find((line) => line.trimStart().startsWith('{ "mcpServers"'))!);
  assert.deepEqual(config.mcpServers["formward-client-a"].args, ["-y", MCP_PACKAGE, "--api", api, "--profile", "client-a", "--workspace-id", WORKSPACE_A]);
  const named = await exec(process.execPath, [cli, "status", "--api", api, "--profile", "client-a", "--workspace-id", WORKSPACE_A], options);
  assert.match(named.stdout, /Workspace: Acme\nProfile: client-a\b/);
  await assert.rejects(exec(process.execPath, [cli, "status", "--api", api, "--profile", "client-a", "--workspace-id", WORKSPACE_B], options), {
    code: 1,
    stdout: new RegExp(`Not paired.+--profile client-a --workspace-id ${WORKSPACE_B}`),
  });
  const defaultStatus = await exec(process.execPath, [cli, "status", "--api", api], options);
  assert.match(defaultStatus.stdout, /Using FORMWARD_API_KEY from the environment/);
  const quotedDefault = process.platform === "win32" ? `"${DEFAULT_API_URL}"` : `'${DEFAULT_API_URL}'`;
  await assert.rejects(exec(process.execPath, [cli, "status", "--api", DEFAULT_API_URL, "--profile", "client-a", "--workspace-id", WORKSPACE_A], options), {
    code: 1,
    stdout: new RegExp(`pair <CODE> --api ${quotedDefault} --profile client-a --workspace-id ${WORKSPACE_A}`),
  });
});

test("a code for another workspace cannot bind an empty profile", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-pair-workspace-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = "https://app.test";
  const f = fakeFetch({
    [`${api}/api/agent-pairing/claim`]: () => Response.json(CLAIM, { status: 201 }),
    [`${api}/api/agent-pairing/status`]: () => Response.json({ status: "approved", apiKey: "fwk_test" }),
    [`${api}/api/v1/me`]: () => agentIdentity(WORKSPACE_B),
  }, []);
  const result = await pair({ api, code: "ABCD-EFGH", agentName: "t", profile: WORKSPACE_A, expectedWorkspaceId: WORKSPACE_A, fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /belongs to a different workspace/);
  assert.equal(await loadCredential(api, WORKSPACE_A), null);
});

test("a permanent status failure stops the poll loop at once", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json(CLAIM, { status: 201 }),
      "https://app.test/api/agent-pairing/status": () => Response.json({ error: "bad_request", message: "pairingId must be the id returned by the claim call." }, { status: 400 }),
    },
    calls,
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /pairingId must be/);
  assert.equal(calls.filter((c) => c.url.includes("/status")).length, 1);
});

test("a transient 5xx keeps polling and a later approval still succeeds", async () => {
  const calls: Call[] = [];
  process.env.FORMWARD_CREDENTIALS_FILE = `${process.env.TEMP || process.env.TMPDIR || "/tmp"}/formward-pair-test-${process.pid}.json`;
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json(CLAIM, { status: 201 }),
      "https://app.test/api/agent-pairing/status": (_init, n) =>
        n === 1 ? new Response("bad gateway", { status: 502 }) : Response.json({ status: "approved", apiKey: "fwk_live_test", keyExpiresAt: new Date(Date.now() + 86_400_000).toISOString() }),
      "https://app.test/api/v1/me": () => agentIdentity(),
    },
    calls,
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.workspace, "Acme");
  assert.equal(result.workspaceId, WORKSPACE_A);
  assert.equal(calls.filter((c) => c.url.includes("/status")).length, 2);
  const identityCall = calls.find((c) => c.url.endsWith("/api/v1/me"));
  assert.ok(identityCall);
  assert.equal(new Headers(identityCall.init?.headers).get("authorization"), "Bearer fwk_live_test");
  assert.equal((await loadCredential("https://app.test"))?.workspaceId, WORKSPACE_A);
});

test("a 200 whose body is not a status object is transient, not a crash", async () => {
  const calls: Call[] = [];
  process.env.FORMWARD_CREDENTIALS_FILE = `${process.env.TEMP || process.env.TMPDIR || "/tmp"}/formward-pair-test-null-${process.pid}.json`;
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json(CLAIM, { status: 201 }),
      "https://app.test/api/agent-pairing/status": (_init, n) =>
        n === 1 ? Response.json(null) : n === 2 ? Response.json("approved") : Response.json({ status: "approved", apiKey: "fwk_live_test" }),
      "https://app.test/api/v1/me": () => agentIdentity(),
    },
    calls,
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, true);
  assert.equal(calls.filter((c) => c.url.includes("/status")).length, 3);
});

test("the credential store is replaced whole, keeps other origins and leaves no temporary file", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, removeCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  const cred = (apiKey: string) => ({ apiKey, workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" });
  await saveCredential("https://a.test", cred("fwk_a"));
  await saveCredential("https://b.test", cred("fwk_b"));
  assert.equal((await loadCredential("https://a.test"))?.apiKey, "fwk_a");
  assert.equal((await loadCredential("https://b.test"))?.apiKey, "fwk_b");
  assert.equal(await removeCredential("https://a.test"), true);
  assert.equal(await loadCredential("https://a.test"), null);
  assert.equal((await loadCredential("https://b.test"))?.apiKey, "fwk_b");
  assert.deepEqual(fs.readdirSync(dir), ["credentials.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("concurrent saves for different origins both survive", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-race-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  const cred = (apiKey: string) => ({ apiKey, workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" });
  await Promise.all(["a", "b", "c", "d"].map((n) => saveCredential(`https://${n}.test`, cred(`fwk_${n}`))));
  for (const n of ["a", "b", "c", "d"]) assert.equal((await loadCredential(`https://${n}.test`))?.apiKey, `fwk_${n}`);
  assert.deepEqual(fs.readdirSync(dir), ["credentials.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a lock left by a dead process is taken over, and concurrent takers still serialize", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-stale-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  // A pid no live process has (near the platform maximum), written seconds ago: age is irrelevant, liveness decides.
  fs.writeFileSync(`${file}.lock`, "2147483646:deadbeef");
  const cred = (apiKey: string) => ({ apiKey, workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" });
  await Promise.all(["a", "b", "c"].map((n) => saveCredential(`https://${n}.test`, cred(`fwk_${n}`))));
  for (const n of ["a", "b", "c"]) assert.equal((await loadCredential(`https://${n}.test`))?.apiKey, `fwk_${n}`);
  assert.deepEqual(fs.readdirSync(dir), ["credentials.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a fresh lock held by a live process is respected; one older than 60 s is taken over even from a live pid", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-live-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  const cred = { apiKey: "fwk_a", workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" };
  // Held by another live process (the parent shell), written just now: alive and recent, so it must be respected until the timeout.
  const foreign = `${process.ppid}:someone-else`;
  fs.writeFileSync(`${file}.lock`, foreign);
  // Only the expected timeout needs a short deadline. Let the stale lock recovery use the normal one.
  const timeout = process.env.FORMWARD_LOCK_TIMEOUT_MS;
  process.env.FORMWARD_LOCK_TIMEOUT_MS = "300";
  try {
    await assert.rejects(saveCredential("https://a.test", cred), /locked by another formward-mcp process/);
  } finally {
    if (timeout === undefined) delete process.env.FORMWARD_LOCK_TIMEOUT_MS;
    else process.env.FORMWARD_LOCK_TIMEOUT_MS = timeout;
  }
  assert.equal(fs.readFileSync(`${file}.lock`, "utf8"), foreign);
  assert.equal(fs.existsSync(file), false);
  // The same lock a minute old: a crashed holder whose pid was reused, or a wedged one. Taken over.
  const old = new Date(Date.now() - 61_000);
  fs.utimesSync(`${file}.lock`, old, old);
  await saveCredential("https://a.test", cred);
  assert.equal((await loadCredential("https://a.test"))?.apiKey, "fwk_a");
  assert.deepEqual(fs.readdirSync(dir), ["credentials.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unreadable credential store is moved aside, never overwritten", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-corrupt-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  fs.writeFileSync(file, "{ not json");
  assert.equal(await loadCredential("https://a.test"), null);
  await saveCredential("https://a.test", { apiKey: "fwk_a", workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal((await loadCredential("https://a.test"))?.apiKey, "fwk_a");
  const names = fs.readdirSync(dir).sort();
  assert.equal(names.length, 2);
  assert.equal(names[0], "credentials.json");
  assert.match(names[1], /^credentials\.json\.corrupt-\d+$/);
  assert.equal(fs.readFileSync(path.join(dir, names[1]), "utf8"), "{ not json");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an empty lock left by a crash during creation is taken over once it is old", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-empty-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  fs.writeFileSync(`${file}.lock`, "");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  await saveCredential("https://a.test", { apiKey: "fwk_a", workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" });
  assert.equal((await loadCredential("https://a.test"))?.apiKey, "fwk_a");
  assert.deepEqual(fs.readdirSync(dir), ["credentials.json"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an approved payload with a malformed key is transient and nothing is stored from it", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const calls: Call[] = [];
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-pair-shape-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json(CLAIM, { status: 201 }),
      "https://app.test/api/agent-pairing/status": (_init, n) =>
        n === 1 ? Response.json({ status: "approved", apiKey: {} }) : n === 2 ? Response.json({ status: "surprise" }) : Response.json({ status: "approved", apiKey: "fwk_live_ok" }),
      "https://app.test/api/v1/me": () => agentIdentity(),
    },
    calls,
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, true);
  assert.equal(calls.filter((c) => c.url.includes("/status")).length, 3);
  const stored = JSON.parse(fs.readFileSync(process.env.FORMWARD_CREDENTIALS_FILE, "utf8")) as Record<string, { apiKey: unknown }>;
  assert.equal(stored["https://app.test"].apiKey, "fwk_live_ok");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a malformed claim payload fails cleanly instead of entering the poll loop", async () => {
  for (const bad of [
    { ...CLAIM, pollEveryMs: "bad" },
    { ...CLAIM, expiresAt: "not a date" },
    { ...CLAIM, workspace: 42 },
    { pairingId: CLAIM.pairingId },
  ]) {
    const calls: Call[] = [];
    const f = fakeFetch({ "https://app.test/api/agent-pairing/claim": () => Response.json(bad, { status: 201 }) }, calls);
    const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /unexpected response/);
    assert.equal(calls.filter((c) => c.url.includes("/status")).length, 0);
  }
});

test("a permanent status failure with a null body still stops the poll loop at once", async () => {
  const calls: Call[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json(CLAIM, { status: 201 }),
      "https://app.test/api/agent-pairing/status": () => new Response("null", { status: 400, headers: { "content-type": "application/json" } }),
    },
    calls,
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /Pairing status failed \(400\)/);
  assert.equal(calls.filter((c) => c.url.includes("/status")).length, 1);
});

test("the poll interval is clamped: an oversized pollEveryMs cannot become a 1 ms loop", async () => {
  const sleeps: number[] = [];
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json({ ...CLAIM, pollEveryMs: 2147483648 }, { status: 201 }),
      "https://app.test/api/agent-pairing/status": (_init, n) =>
        n === 1 ? Response.json({ status: "pending", pollEveryMs: 5 }) : Response.json({ status: "denied" }),
    },
    [],
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(result.ok, false);
  assert.deepEqual(sleeps, [15_000, 1000]);
});

test("a malformed record in the store is ignored and not carried over", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { loadCredential, saveCredential } = await import("../config");
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-store-record-"));
  const file = path.join(dir, "credentials.json");
  process.env.FORMWARD_CREDENTIALS_FILE = file;
  const good = { apiKey: "fwk_b", workspace: "Acme", expiresAt: "2030-01-01T00:00:00.000Z", pairedAt: "2026-01-01T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify({ "https://a.test": {}, "https://b.test": good, "https://c.test": { apiKey: 7 } }));
  assert.equal(await loadCredential("https://a.test"), null);
  assert.equal(await loadCredential("https://c.test"), null);
  assert.equal((await loadCredential("https://b.test"))?.apiKey, "fwk_b");
  await saveCredential("https://d.test", { ...good, apiKey: "fwk_d" });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))).sort(), ["https://b.test", "https://d.test"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an approved payload with an unparseable key expiry is transient; a valid one is stored", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const calls: Call[] = [];
  const dir = fs.mkdtempSync(path.join(process.env.TEMP || process.env.TMPDIR || "/tmp", "formward-pair-expiry-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  const f = fakeFetch(
    {
      "https://app.test/api/agent-pairing/claim": () => Response.json(CLAIM, { status: 201 }),
      "https://app.test/api/agent-pairing/status": (_init, n) =>
        n === 1 ? Response.json({ status: "approved", apiKey: "fwk_bad", keyExpiresAt: "invalid" }) : Response.json({ status: "approved", apiKey: "fwk_ok", keyExpiresAt: "2030-01-01T00:00:00.000Z" }),
      "https://app.test/api/v1/me": () => agentIdentity(),
    },
    calls,
  );
  const result = await pair({ api: "https://app.test", code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.expiresAt, "2030-01-01T00:00:00.000Z");
  assert.equal(calls.filter((c) => c.url.includes("/status")).length, 2);
  const stored = JSON.parse(fs.readFileSync(process.env.FORMWARD_CREDENTIALS_FILE, "utf8")) as Record<string, { apiKey: string }>;
  assert.equal(stored["https://app.test"].apiKey, "fwk_ok");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pairing stores authenticated workspace ids independently by profile on one origin", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-pair-profiles-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = "https://app.test";
  for (const [profile, workspaceId] of [["client-a", WORKSPACE_A], ["client-b", WORKSPACE_B]]) {
    const apiKey = `fwk_${profile}`;
    const f = fakeFetch({
      [`${api}/api/agent-pairing/claim`]: () => Response.json(CLAIM, { status: 201 }),
      [`${api}/api/agent-pairing/status`]: () => Response.json({ status: "approved", apiKey }),
      [`${api}/api/v1/me`]: (init) => new Headers(init?.headers).get("authorization") === `Bearer ${apiKey}`
        ? agentIdentity(workspaceId)
        : new Response(null, { status: 401 }),
    }, []);
    assert.equal((await pair({ api, code: "ABCD-EFGH", agentName: "t", profile, fetchImpl: f, sleep: noSleep })).ok, true);
  }
  assert.equal(await loadCredential(api), null);
  assert.equal((await loadCredential(api, "client-a"))?.workspaceId, WORKSPACE_A);
  assert.equal((await loadCredential(api, "client-b"))?.workspaceId, WORKSPACE_B);
  assert.equal(await removeCredential(api, "client-b"), true);
  assert.equal(await loadCredential(api, "client-b"), null);
  assert.equal((await loadCredential(api, "client-a"))?.apiKey, "fwk_client-a");
});

test("pairing requires an authenticated workspace id and leaves the store empty otherwise", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-pair-no-binding-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = "https://app.test";
  for (const data of [{ source: "agent", workspaceId: null }, { source: "agent", workspaceId: "not-a-uuid" }, { source: "user", workspaceId: WORKSPACE_A }]) {
    const f = fakeFetch({
      [`${api}/api/agent-pairing/claim`]: () => Response.json(CLAIM, { status: 201 }),
      [`${api}/api/agent-pairing/status`]: () => Response.json({ status: "approved", apiKey: "fwk_test" }),
      [`${api}/api/v1/me`]: () => Response.json({ data }),
    }, []);
    assert.equal((await pair({ api, code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep })).ok, false);
    assert.equal(await loadCredential(api), null);
  }
});

test("pairing verifies the issued key again after temporary identity failures", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-pair-identity-retry-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = "https://app.test";
  const calls: Call[] = [];
  const f = fakeFetch({
    [`${api}/api/agent-pairing/claim`]: () => Response.json(CLAIM, { status: 201 }),
    [`${api}/api/agent-pairing/status`]: (_init, n) => Response.json({ status: "approved", ...(n === 1 ? { apiKey: "fwk_test" } : {}) }),
    [`${api}/api/v1/me`]: (_init, n) => {
      if (n === 1) return new Response(null, { status: 503 });
      if (n === 2) throw new DOMException("timed out", "TimeoutError");
      return agentIdentity();
    },
  }, calls);
  assert.equal((await pair({ api, code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep })).ok, true);
  assert.equal(calls.filter((c) => c.url.endsWith("/status")).length, 1);
  assert.deepEqual(calls.filter((c) => c.url.endsWith("/me")).map((c) => new Headers(c.init?.headers).get("authorization")),
    ["Bearer fwk_test", "Bearer fwk_test", "Bearer fwk_test"]);
  assert.equal((await loadCredential(api))?.workspaceId, WORKSPACE_A);
});

test("pairing stops at permanent identity errors or after exhausting retries", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "formward-pair-identity-failure-"));
  process.env.FORMWARD_CREDENTIALS_FILE = path.join(dir, "credentials.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = "https://app.test";
  for (const [status, expectedAttempts] of [[401, 1], [503, 3]]) {
    const calls: Call[] = [];
    const f = fakeFetch({
      [`${api}/api/agent-pairing/claim`]: () => Response.json(CLAIM, { status: 201 }),
      [`${api}/api/agent-pairing/status`]: () => Response.json({ status: "approved", apiKey: "fwk_test" }),
      [`${api}/api/v1/me`]: () => new Response(null, { status }),
    }, calls);
    assert.equal((await pair({ api, code: "ABCD-EFGH", agentName: "t", fetchImpl: f, sleep: noSleep })).ok, false);
    assert.equal(calls.filter((c) => c.url.endsWith("/me")).length, expectedAttempts);
    assert.equal(await loadCredential(api), null);
  }
});
