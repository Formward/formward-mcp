#!/usr/bin/env node
import readline from "node:readline";
import { apiUrl, credentialsPath, loadCredential, MCP_PACKAGE, pairingCommand, removeCredential, resolveApiKey, shellApiArgument, WORKSPACE_UUID } from "./config";
import { defaultAgentName, pair } from "./pair";
import { handleLine, type ProxyDeps } from "./proxy";

const HELP = `formward-mcp: Formward as an MCP server for your coding agent.

Usage:
  formward-mcp pair <CODE> [--name "Agent name"] [--api https://formward.eu] [--profile NAME] [--workspace-id ID]
      Claim a pairing code from Formward's dashboard (Connected agents), wait for
      the workspace owner to approve, store the resulting key for this user.
      Generated setup commands pin the verified workspace and API origin.
  formward-mcp                 Serve MCP over stdio (default; what your agent runs).
  formward-mcp status          Show which workspace is paired and when the key expires.
  formward-mcp logout          Forget the stored key for this API.
  --profile NAME              Select the same profile for pairing, serving, status and logout.
  --workspace-id ID           Pin pairing, serving and status to this workspace.

Environment:
  FORMWARD_API_KEY        Override the default credential (CI, classic keys).
  FORMWARD_API_URL        API origin, default https://formward.eu.
  FORMWARD_AGENT_NAME     Name shown to the workspace owner when pairing.
  FORMWARD_PROFILE        Credential profile to use when --profile is omitted.
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  return args[i + 1];
}

function selectedProfile(args: string[]): string | undefined {
  const explicit = flag(args, "--profile");
  const profile = args.includes("--profile") ? explicit ?? "" : process.env.FORMWARD_PROFILE || undefined;
  if (profile !== undefined && (profile.startsWith("--") || !/^[a-zA-Z0-9_-]+$/.test(profile))) {
    throw new Error("A profile name must contain only letters, numbers, hyphens or underscores.");
  }
  return profile;
}

function selectedWorkspaceId(args: string[]): string | undefined {
  if (!args.includes("--workspace-id")) return undefined;
  const workspaceId = flag(args, "--workspace-id");
  if (!workspaceId || !WORKSPACE_UUID.test(workspaceId)) {
    throw new Error("--workspace-id requires a workspace UUID. Copy the command from the dashboard.");
  }
  return workspaceId.toLowerCase();
}

function printSetupHints(api: string, workspaceId: string, profile?: string): void {
  const serverName = profile ? `formward-${profile}` : "formward";
  const extraArgs = [...(profile ? ["--profile", profile] : []), "--workspace-id", workspaceId];
  const args = ["--api", shellApiArgument(api), ...extraArgs].join(" ");
  const jsonArgs = ["-y", MCP_PACKAGE, "--api", api, ...extraArgs];
  process.stdout.write(`
Add Formward to your agent (any one of these):

  Claude Code:   claude mcp add ${serverName} -- npx -y ${MCP_PACKAGE} ${args}
  Codex CLI:     codex mcp add ${serverName} -- npx -y ${MCP_PACKAGE} ${args}
  Cursor / generic mcp.json:
    { "mcpServers": { "${serverName}": { "command": "npx", "args": ${JSON.stringify(jsonArgs)} } } }

Then ask the agent to create a form, paste the snippet and send a test submission.
`);
}

async function cmdPair(args: string[]): Promise<number> {
  const profile = selectedProfile(args);
  const expectedWorkspaceId = selectedWorkspaceId(args);
  const code = args.find((arg, i) => !arg.startsWith("--") && !["--name", "--api", "--profile", "--workspace-id"].includes(args[i - 1]));
  if (!code) {
    process.stderr.write("Missing pairing code. Create one under Dashboard > Connected agents.\n");
    return 2;
  }
  const api = apiUrl(flag(args, "--api"));
  const agentName = flag(args, "--name") ?? defaultAgentName();
  process.stderr.write(`Claiming pairing code at ${api} as "${agentName}"...\n`);
  let last = "";
  const result = await pair({
    api,
    code,
    agentName,
    profile,
    expectedWorkspaceId,
    onStatus: (status) => {
      if (status !== last) {
        last = status;
        if (status === "claimed") process.stderr.write("Waiting for the workspace owner to approve in the dashboard...\n");
      }
    },
  });
  if (!result.ok) {
    process.stderr.write(`Pairing failed: ${result.reason}\n`);
    return 1;
  }
  process.stderr.write(`Paired with workspace "${result.workspace}". Key stored in ${result.file} (expires ${new Date(result.expiresAt).toLocaleDateString()}).\n`);
  printSetupHints(api, result.workspaceId, profile);
  return 0;
}

async function cmdStatus(args: string[]): Promise<number> {
  const api = apiUrl(flag(args, "--api"));
  const profile = selectedProfile(args);
  const expectedWorkspaceId = selectedWorkspaceId(args);
  const stored = await resolveApiKey(api, profile, expectedWorkspaceId);
  if (stored?.source === "env") {
    process.stdout.write(`Using FORMWARD_API_KEY from the environment against ${api}.\n`);
    return 0;
  }
  if (!stored) {
    process.stdout.write(`Not paired with ${api}. Run: ${pairingCommand("<CODE>", api, profile, expectedWorkspaceId)}\n`);
    return 1;
  }
  const expired = new Date(stored.expiresAt).getTime() < Date.now();
  process.stdout.write(
    `Workspace: ${stored.workspace}\nProfile: ${profile ?? "(default)"}\nAPI: ${api}\nPaired: ${stored.pairedAt}\nKey expires: ${stored.expiresAt}${expired ? " (expired: pair again)" : ""}\nFile: ${credentialsPath()}\n`,
  );
  if (!stored.workspaceId) process.stdout.write("Pair again and restart this MCP server to enable automatic renewal.\n");
  return expired ? 1 : 0;
}

async function cmdLogout(args: string[]): Promise<number> {
  const api = apiUrl(flag(args, "--api"));
  const removed = await removeCredential(api, selectedProfile(args));
  process.stdout.write(removed ? `Forgot the key for ${api}. Revoke it in the dashboard too if the machine is shared.\n` : `Nothing stored for ${api}.\n`);
  return 0;
}

async function cmdServe(args: string[]): Promise<number> {
  const api = apiUrl(flag(args, "--api"));
  const profile = selectedProfile(args);
  const expectedWorkspaceId = selectedWorkspaceId(args);
  // Unpaired or expired: keep serving. The MCP client still gets the tool list
  // and every call answers with the pairing instructions (see handleUnpaired).
  const key = await resolveApiKey(api, profile, expectedWorkspaceId);
  const expired = key?.source === "file" && new Date(key.expiresAt).getTime() < Date.now();
  if (!key) {
    process.stderr.write(
      `formward-mcp: not paired with ${api}. Ask the workspace owner for a pairing code (Dashboard > Connected agents) and run:\n  ${pairingCommand("<CODE>", api, profile, expectedWorkspaceId)}\n`,
    );
  } else if (expired && key.source === "file") {
    process.stderr.write(`formward-mcp: the paired key expired on ${key.expiresAt}. Pair again with a fresh code.\n`);
  }
  const reloadKey =
    key?.source === "env"
      ? undefined
      : async () => {
          const stored = await loadCredential(api, profile);
          if (!stored?.workspaceId || new Date(stored.expiresAt).getTime() < Date.now()) return null;
          return { apiKey: stored.apiKey, workspaceId: stored.workspaceId };
        };
  const deps: ProxyDeps = {
    api,
    apiKey: expired ? null : key?.apiKey ?? null,
    workspaceId: expectedWorkspaceId ?? (key?.source === "file" ? key.workspaceId ?? null : undefined),
    agentName: flag(args, "--name") ?? defaultAgentName(),
    profile,
    reloadKey,
  };

  // MCP stdio transport: newline-delimited JSON, one message per line, stdout
  // carries nothing but protocol messages. Replies are written in order.
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue: Promise<void> = Promise.resolve();
  rl.on("line", (line) => {
    queue = queue.then(async () => {
      try {
        const reply = await handleLine(line, deps);
        if (reply !== null) process.stdout.write(JSON.stringify(reply) + "\n");
      } catch (e) {
        // Last line of defence: a bug in one request must not end the session.
        process.stderr.write(`formward-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => rl.on("close", resolve));
  await queue;
  return 0;
}

async function main(): Promise<number> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case undefined:
    case "serve":
      return cmdServe(cmd === undefined ? [] : rest);
    case "pair":
      return cmdPair(rest);
    case "status":
      return cmdStatus(rest);
    case "logout":
      return cmdLogout(rest);
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(HELP);
      return 0;
    default:
      if (cmd.startsWith("--")) return cmdServe([cmd, ...rest]);
      process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
      return 2;
  }
}

// Set the exit code and let the event loop drain: a process.exit() right after
// the last stdout.write() can truncate a reply larger than the pipe buffer.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`formward-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
