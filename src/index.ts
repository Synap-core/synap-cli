#!/usr/bin/env node
/**
 * @synap-core/cli — Connect AI agents to your Synap data pod
 *
 * Usage:
 *   npx @synap-core/cli init              Full setup: detect, harden, connect, install
 *   npx @synap-core/cli connect           Connect an AI surface to a Synap pod
 *   npx @synap-core/cli status            Show pod health and API status
 *   synap update                          Install the newest synap, restart the waker
 *
 * Or install globally:
 *   npm i -g @synap-core/cli
 *   synap init
 */

import { Command, Option } from "commander";
import { bootstrapPodOverride } from "./lib/pod.js";
import { INIT_EXIT_HELP } from "./lib/init-exit.js";
import { cliBuild, formatCliBuild } from "./lib/cli-build.js";
import { CATALOG_KINDS } from "./commands/catalog.js";
import { DEFAULT_CLAUDE_RUN_TIMEOUT_MS, DEFAULT_RUN_TIMEOUT_MS } from "./commands/worker-timeouts.js";

// The version AND the commit this build came from — a stale build is visible.
const version = formatCliBuild(cliBuild());

const program = new Command();

program
  .name("synap")
  .description(
    "Synap CLI — connect AI agents to your data pod"
  )
  .version(version)
  .showSuggestionAfterError(true)
  // Global, position-independent: target a saved pod profile for THIS command
  // only (see `synap pods`). Consumed pre-parse by bootstrapPodOverride so it
  // works in any position and overrides the default/env pod for one invocation.
  .option("--pod <name>", "Run this command against a saved pod profile (overrides the default pod for this invocation only)");

program
  .command("init")
  .description(
    "Full setup: connect to a Synap pod and install the skill"
  )
  .option("--pod-url <url>", "Synap pod URL (skip pod choice prompt)")
  .option("--api-key <key>", "Hub Protocol API key (skip key generation)")
  // Deprecated no-op, kept so old scripts do not fail on an unknown option.
  .addOption(new Option("--skip-is", "deprecated, ignored").hideHelp())
  .option("-y, --yes", "Accept the defaults, no prompts (connects the agents found on this machine)")
  .option("--agents <list>", "Agents to connect, comma-separated: claude-code,codex,cursor")
  .option("--as <duty>", "Give the agent this computer adds a duty of the pod's catalog, by slug or name (e.g. --as reviewer); one engine. List them: synap agents duties")
  .option("--duty <duty>", "The same as --as")
  .option("--json", "Print a JSON summary on stdout: {podUrl, connected, notApproved, failed, pairLink, exitCode}")
  .option("--events", "For a program that runs this with no terminal: each step is one JSON line on stdout, and the person approves in a browser")
  .option("--no-waker", "Do not install the waker service (it wakes this computer's agents and adds the agents you add in pod admin)")
  .addHelpText("after", INIT_EXIT_HELP)
  .action(async (opts) => {
    const { init } = await import("./commands/init.js");
    await init(opts);
  });

// ── launch — nothing → a working company (project + domain workspaces) ────────
// Not a template browser: `--list` shows what's launchable (local, no pod),
// bare `synap launch` runs the guided one-per-company setup.
program
  .command("launch")
  .description("Stand up a NEW company/OS on a pod — creates a project + its core workspaces (interactive)")
  .option("--list", "List what can be launched (local templates, no pod needed) and exit")
  .option("--search <query>", "Filter --list by name/description/slug")
  .option("--type <type>", "Filter --list by package type (workspace|capability|skill|workflow|view|cell)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { launch } = await import("./commands/launch.js");
    await launch(opts);
  });

// Hidden: one-shot Discord↔Synap bridge provisioning (dogfood/dev convenience).
program
  .command("bridge-setup", { hidden: true })
  .description("(hidden) One-shot Discord↔Synap bridge provisioning")
  .option("--client-id <id>", "Discord application (client) id — prints the invite URL")
  .option("--bot-token <token>", "Discord bot token — provisioned into the pod vault")
  .option("--guild-id <id>", "Discord server (guild) id — written to the bridge .env")
  .option("--bridge-dir <path>", "Path to the telegram-discord-bridge repo")
  .option("--workspace-id <uuid>", "Advanced/legacy: pin the bridge to one workspace (default: pod-wide, never prompted)")
  .option("--project-id <uuid>", "Scope the bridge to one project (default: prompt, pod-wide if declined)")
  .option("--proactive-channel <id>", "Discord channel id for the agent's proactive posts")
  .option("--enable-react", "Turn on ✅-react capture")
  // Re-running bridge-setup on an already-provisioned pod now DETECTS what is
  // configured and skips it (the bot token is already in the vault — re-asking
  // for a secret the pod already holds was the sharpest instance). This flag
  // restores the old behaviour for a genuine rotation or repoint.
  .option(
    "--reconfigure",
    "Re-ask every question and re-provision from scratch (ignore what a previous run configured)"
  )
  .option("--pod <name>", "Pod profile to connect the bridge to (default: prompt)")
  .option("--governance <mode>", "Agent approval preset: safe | creates | normal | crazy (default: prompt; \"follow the pod default\" writes nothing)")
  .option("--pod-url <url>", "Synap pod URL (override)")
  .option("--api-key <key>", "Hub Protocol API key (override)")
  .action(async (opts) => {
    const { bridgeSetup } = await import("./commands/bridge-setup.js");
    await bridgeSetup(opts);
  });

// Hidden: one-shot Proton Mail↔Synap bridge provisioning (dogfood/dev convenience).
// Fork of bridge-setup for the sovereign self-host Proton Bridge path — see
// the catalog capability synap-app/packages/workspace-templates/capabilities/proton.capability.json.
program
  .command("proton-setup", { hidden: true })
  .description("(hidden) One-shot Proton Mail↔Synap bridge provisioning")
  .option("--proton-email <email>", "Proton account email — provisioned into the pod vault")
  .option("--proton-password <password>", "Proton account password (not a bridge-generated value) — provisioned into the pod vault")
  .option("--proton-totp-seed <seed>", "Proton account 2FA/TOTP seed, base32 (optional) — provisioned into the pod vault")
  .option("--proton-mailbox-password <password>", "Proton mailbox password — ONLY for two-password-mode accounts (optional) — provisioned into the pod vault")
  .option("--bridge-dir <path>", "Path to the synap-proton-bridge repo")
  .option("--workspace-id <uuid>", "Advanced/legacy: pin the bridge to one workspace (default: pod-wide, never prompted)")
  .option("--project-id <uuid>", "Scope the bridge to one project (default: prompt, pod-wide if declined)")
  .option("--pod <name>", "Pod profile to connect the bridge to (default: prompt)")
  .option("--governance <mode>", "Agent approval preset: safe | creates | normal | crazy (default: prompt; \"follow the pod default\" writes nothing)")
  .option("--pod-url <url>", "Synap pod URL (override)")
  .option("--api-key <key>", "Hub Protocol API key (override)")
  .action(async (opts) => {
    const { protonSetup } = await import("./commands/proton-setup.js");
    await protonSetup(opts);
  });

program
  .command("connect [thing]")
  .description(
    "Plug something into your pod: an AI agent (claude-code, cursor, codex, …), or with --tool a tool/account (gmail, github, …)"
  )
  .option("--tool", "Connect a tool or account (gmail, github, …), not an AI client (no <thing>: list connectable services)")
  .option("--workspace <id>", "Focus on one workspace (default: pod-wide)")
  .option("--project <id>", "Focus on one project (agents only; composable with --workspace)")
  .option("--pod-url <url>", "Synap pod URL")
  .option("--api-key <key>", "Hub Protocol API key")
  .option("--name <name>", "Pod profile to use (default: active pod)")
  .option("--list", "List what can be connected and exit")
  .addOption(new Option("--with-mcp", "deprecated, ignored: Raycast always gets the pod's MCP server").hideHelp())
  .option("--target <name>", "Legacy spelling of <thing>")
  .option("--pin-workspace <id>", "Legacy spelling of --workspace")
  .option("--pin-project <id>", "Legacy spelling of --project")
  .action(async (thing: string | undefined, opts) => {
    const { connect } = await import("./commands/connect.js");
    await connect(thing, opts);
  });

// ─── pods ─────────────────────────────────────────────────────────────────────

const pods = program
  .command("pods")
  .description("Manage multiple Synap pod profiles and switch between them");

pods
  .command("list", { isDefault: true })
  .description("List all configured pod profiles")
  .action(async () => {
    const { podsList } = await import("./commands/pods.js");
    await podsList();
  });

pods
  .command("add [name] [url]")
  .description("Connect a new pod and save as a named profile")
  .action(async (name?: string, url?: string) => {
    const { podsAdd } = await import("./commands/pods.js");
    await podsAdd(name, url);
  });

pods
  .command("use <name>")
  .description("Switch active pod and propagate credentials to all agent surfaces")
  .option("--surface <surface>", "Only switch this surface (raycast, claude-code, claude-desktop, cursor)")
  .option("--json", "Output as JSON (incl. nextSteps for agents; full-switch only)")
  .action(async (name: string, opts: { surface?: string; json?: boolean }) => {
    const { podsUse } = await import("./commands/pods.js");
    await podsUse(name, { surface: opts.surface as import("./commands/pods.js").SurfaceName | undefined, json: opts.json });
  });

pods
  .command("update <name> [url]")
  .description("Change a saved pod's URL in place (verifies health + whether the key must be recreated)")
  .option("--url <url>", "New pod URL (alternative to the positional arg)")
  .option("--yes", "Non-interactive: skip prompts (won't recreate a rejected key)")
  .action(async (name: string, url: string | undefined, opts: { url?: string; yes?: boolean }) => {
    const { podsUpdate } = await import("./commands/pods.js");
    if (!(await podsUpdate(name, url, { url: opts.url, yes: opts.yes }))) process.exitCode = 1;
  });

pods
  .command("remove <name>")
  .alias("rm")
  .description("Remove a pod profile")
  .action(async (name: string) => {
    const { podsRemove } = await import("./commands/pods.js");
    await podsRemove(name);
  });

pods
  .command("reconnect [name]")
  .description("Re-authenticate a saved pod (refresh API key without re-entering the URL)")
  .action(async (name?: string) => {
    const { podsReconnect } = await import("./commands/pods.js");
    await podsReconnect(name);
  });

program
  .command("status")
  .description("Show Synap pod health and API status")
  .option("--json", "Dump raw status (incl. release/migration detail) as JSON")
  .action(async (opts: { json?: boolean }) => {
    const { status } = await import("./commands/status.js");
    await status({ json: opts.json });
  });

program
  .command("doctor")
  .description("Coherence preflight: pod host resolves, key authenticates, workspace/project exist on THIS pod, and why each configured key does or does not work — catches config drift in one call")
  .option("--json", "Output as JSON")
  .option("--fix", "Fix key problems: finish a pending approval, give this computer its own key, or rewrite stale copies — then verify over MCP")
  .option("-v, --verbose", "Every check with its details, ids and addresses")
  .option("--pod-url <url>", "Probe this pod URL (works with no pod configured)")
  .action(async (opts: { json?: boolean; fix?: boolean; verbose?: boolean; podUrl?: string }) => {
    const { doctor } = await import("./commands/doctor.js");
    await doctor(opts);
  });

program
  .command("versions")
  .description("Show LOCAL vs NPM vs CONTROL-PLANE vs POD version drift for workspace-templates, api-types, and capabilities")
  .option("--json", "Output structured {artifacts:[...]} JSON")
  .action(async (opts: { json?: boolean }) => {
    const { versions } = await import("./commands/versions.js");
    await versions({ json: opts.json });
  });

program
  .command("whoami")
  .description("Show key owner vs EFFECTIVE user (+ isAgent), scopes/workspace, and flag env-vs-surface key divergence")
  .option("--json", "Output as JSON")
  .action(async (opts: { json?: boolean }) => {
    const { whoami } = await import("./commands/whoami.js");
    await whoami(opts);
  });

// Hidden: compact ANSI line for the Claude Code statusLine (reads stdin JSON).
program
  .command("statusline", { hidden: true })
  .description("(internal) Compact ANSI status line for Claude Code")
  .option("--refresh", "Refresh the pod cache (run detached in the background)")
  .action(async (opts: { refresh?: boolean }) => {
    const { statusline } = await import("./commands/statusline.js");
    await statusline({ refresh: opts.refresh });
  });

program
  .command("ship")
  .description("Ship this branch: refuse a wrong tree, follow a merged base, run pnpm preflight, push once, gate the sha on the devbox, open the PR, mark it ready on green, record it and hold the session")
  .option("--session <id>", "The pod session (default: HEAD's Pod-Session trailer, else the bound session)")
  .option("--dry-run", "Read everything, write nothing: print each step it would take")
  .option("--base <branch>", "The branch this one is stacked on (default: the open PR's base)")
  .option("--neg-ref <ref>", "Negative control (a negctl/<branch> ref): rides the gate as NEG_REF and must go red")
  .option("--test <path>", "Also gate this test file (repeatable): the tests that reference a changed symbol", collect, [])
  .option("--name <job>", "Devbox job name (default: from the branch)")
  .option("--title <text>", "PR title (default: the first commit's subject)")
  .option("--body-file <file>", "PR summary (default: the commit list); the gate lines and Pod session are added")
  .option("--depends-on <ref>", "Depends-On: line, e.g. backend#1697 (repeatable)", collect, [])
  .option("--companion <ref>", "Companion: line, e.g. app-bases@<branch> (repeatable)", collect, [])
  .option("--split <kind>", "Split: deploy-first | contract-first | revert-unit (a second PR of the session)")
  .option("--draft", "Keep the PR a draft (a lane waiting for its lead's review)")
  .option("--no-wait", "Queue the gate and exit 4; run ship again to read it (it joins the job)")
  .option("--no-fetch", "Do not fetch origin first")
  .option("--gate-timeout <minutes>", "Stop waiting for the gate after this many minutes: exit 4 (default 90)")
  .option("--host <host>", "The devbox ssh host (default devbox)")
  .addOption(new Option("--force", "refused: ship never force-pushes").hideHelp())
  .addOption(new Option("--merge", "refused: ship never merges").hideHelp())
  .addOption(new Option("--admin", "refused: ship never merges").hideHelp())
  .addOption(new Option("--enqueue", "refused: the merge bot enqueues").hideHelp())
  .addOption(new Option("--no-verify", "refused: the pre-push hook runs").hideHelp())
  .addHelpText(
    "after",
    `
Exit: 0 shipped (or the dry-run plan) · 1 a problem or a red gate · 2 refused · 3 INFRA (not a verdict) · 4 still waiting (run it again: it joins the job).
Never: a merge, an enqueue, --force, a push to main, HUSKY=0. A private repo (no PR) ends at the gate and prints the land line.`
  )
  .action(async (opts) => {
    const { shipCommand } = await import("./commands/ship.js");
    await shipCommand(opts);
  });

program
  .command("update")
  .description("Install the newest synap (npm install -g) and restart this computer's waker on it; never an older version than the one installed")
  .option("--channel <channel>", "Install npm's latest (stable) or next (prerelease) version of synap. Default: latest, or the newer of latest and next when this synap is a prerelease")
  .option("--allow-downgrade", "With --channel: install that version even when it is older than the one installed")
  .action(async (opts: { channel?: string; allowDowngrade?: boolean }) => {
    const { update } = await import("./commands/update.js");
    await update(opts);
  });

program
  .command("switch [name]")
  .description("Switch active pod (interactive picker if no name given)")
  .action(async (name?: string) => {
    const { podsSwitch } = await import("./commands/pods.js");
    await podsSwitch(name);
  });

program
  .command("connections")
  .alias("conn")
  .description("Show everything connected: which pod each agent points at, and which tools the pod has connected")
  .action(async () => {
    const { connections } = await import("./commands/connections.js");
    await connections();
  });

// ─── app ────────────────────────────────────────────────────────────────────
// The App Connect flow: a `synap.app.json` in your app repo → one command wires
// the app's key into its deploy target. See APP-CONNECT-SPEC §5.
const app = program
  .command("app")
  .description("Connect an app in this repo to your pod (synap.app.json)");

app
  .command("init")
  .description("Write synap.app.json (asks name, pod, permissions) and register the app")
  .action(async () => {
    const { appInitCommand } = await import("./commands/app.js");
    await appInitCommand();
  });

app
  .command("connect")
  .description("Request the app's access, await approval, then write its key into the deploy target")
  .action(async () => {
    const { appConnectCommand } = await import("./commands/app.js");
    await appConnectCommand();
  });

// ─── mcp ────────────────────────────────────────────────────────────────────
// The MCP front door: point any AI client at the pod's /mcp server.
const mcp = program
  .command("mcp")
  .description("Connect any AI client to your pod's MCP server (the ambient tool layer)");

mcp
  .command("url")
  .description("Print a ready-to-paste MCP connection (URL + key + snippets) for UI clients like ChatGPT")
  .option("--client <name>", "The client this key is for: one of synap connect --list gets its own key, any other name a generic one (default: generic)")
  .option("--workspace <id>", "Scope to a specific workspace (omit for pod-wide)")
  .option("--project <id>", "Focus the agent on a project (narrows every tool call; orthogonal to --workspace)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { mcpUrl } = await import("./commands/mcp.js");
    await mcpUrl(opts);
  });

mcp
  .command("verify")
  .description("Health-check: is the pod's /mcp endpoint reachable and the key valid?")
  .option("--workspace <id>", "Scope to a specific workspace")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { mcpVerify } = await import("./commands/mcp.js");
    await mcpVerify(opts);
  });

mcp
  .command("bridge")
  .description("Stdio MCP server for Claude Code: forwards to the pod and names the conversation (spawned by Claude Code, not run by hand)")
  .option("--url <url>", "The pod MCP URL to forward to")
  .action(async (opts: { url?: string }) => {
    const { mcpBridge } = await import("./commands/mcp.js");
    await mcpBridge(opts);
    // The bridge has stopped (stdin closed, or its parent is gone): nothing else (an open stdin handle,
    // a keep-alive socket) may hold an orphaned bridge alive.
    process.stdout.write("", () => process.exit(0));
    setTimeout(() => process.exit(0), 1_000).unref();
  });

mcp
  .command("use-bridge")
  .description("Connect Claude Code through the stdio bridge, so work can be traced to and reopened in its conversation")
  .option("--off", "Switch back to the direct http connection")
  .action(async (opts: { off?: boolean }) => {
    const { mcpUseBridge } = await import("./commands/mcp.js");
    await mcpUseBridge(opts);
  });

mcp
  .command("connect [client]")
  .description("Write the MCP config for a file-configurable client (Claude Code, Cursor, Desktop, ChatGPT, …) — alias of `synap agents add <client>`")
  .option("--name <name>", "Pod profile to connect")
  .action(async (client: string | undefined, opts: { name?: string }) => {
    const { connect } = await import("./commands/connect.js");
    await connect(client, { name: opts.name });
  });

mcp
  .command("connect-chatgpt")
  .description("Connect ChatGPT (web) to Synap — API-key connector to your pod")
  .option("--name <name>", "Pod profile to connect")
  .action(async (opts: { name?: string }) => {
    const { connect } = await import("./commands/connect.js");
    await connect("chatgpt", { name: opts.name });
  });

mcp
  .command("connect-chatgpt-oauth")
  .description("Connect ChatGPT (web) via Control Plane OAuth — multi-pod, no key to paste")
  .option("--name <name>", "Pod profile to connect")
  .action(async (opts: { name?: string }) => {
    const { connect } = await import("./commands/connect.js");
    await connect("chatgpt-oauth", { name: opts.name });
  });

mcp
  .command("connect-claude")
  .description("Print the claude.ai (web) OAuth connection steps — paste a URL, approve in the browser, done")
  .option("--cp-url <url>", "Control-plane origin override (default: derived from the pod host)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { mcpConnectClaudeWeb } = await import("./commands/mcp.js");
    await mcpConnectClaudeWeb(opts);
  });

mcp
  .command("ui-setup <client>")
  .description("Print the exact form fields to fill in the client's MCP/Connector UI (ChatGPT, Codex, Cursor, etc.)")
  .option("--name <name>", "Pod profile to use (default: active)")
  .option("--workspace <id>", "Scope to a specific workspace")
  .option("--project <id>", "Focus the agent on a project")
  .option("--json", "Output as JSON")
  .action(async (client: string, opts: { name?: string; workspace?: string; project?: string; json?: boolean }) => {
    const { mcpUiSetup } = await import("./commands/mcp.js");
    await mcpUiSetup(client, opts);
  });

program
  .command("login")
  .description("Connect your Synap account (private templates) + your pods")
  .option("--reconnect [name]", "Re-authenticate a saved pod without re-entering its URL")
  .option("--events", "For a program that runs this with no terminal: sign in, then say the account's state and pods, one JSON line per step on stdout")
  .action(async (opts: { reconnect?: string | boolean; events?: boolean }) => {
    if (opts.events) {
      const { loginEvents } = await import("./commands/login-events.js");
      process.exitCode = await loginEvents();
      return;
    }
    const chalk = (await import("chalk")).default;
    const { listPodProfiles } = await import("./lib/pod.js");

    // --reconnect: delegate to reconnect flow
    if (opts.reconnect !== undefined) {
      const name = typeof opts.reconnect === "string" ? opts.reconnect : undefined;
      const { podsReconnect } = await import("./commands/pods.js");
      await podsReconnect(name);
      return;
    }

    const profiles = listPodProfiles();

    if (profiles.length === 0) {
      // No pod saved: sign in to the account first, it finds the pods.
      const { podsFirstLogin } = await import("./commands/pods.js");
      await podsFirstLogin();
      return;
    }

    // Already have pods — show status and offer reconnect if any are unreachable
    const { checkPodHealth } = await import("./lib/pod.js");
    const { probeAuthStatus, KEY_PROBE_LABEL } = await import("./lib/credential-class.js");
    type KeyProbe = import("./lib/credential-class.js").KeyProbe;
    const ora = (await import("ora")).default;
    const spinner = ora("Checking pods + credentials...").start();
    const checks = await Promise.all(
      profiles.map(async (p) => {
        const h = await checkPodHealth(p.config.podUrl).catch(() => ({ healthy: false }));
        // A pod can be HEALTHY (public /health) while the saved key is REVOKED.
        // Validate the actual credential too — otherwise a dead key looks "ok"
        // and the user gets cryptic 401s downstream (the connect trap).
        let keyProbe: KeyProbe | null = null;
        if (h.healthy && p.config.hubApiKey) {
          keyProbe = await probeAuthStatus({
            podUrl: p.config.podUrl,
            apiKey: p.config.hubApiKey,
          });
        }
        const keyValid = keyProbe === "valid";
        return { ...p, healthy: h.healthy, keyValid, keyProbe };
      })
    );
    spinner.stop();

    console.log("\n  Configured pods:\n");
    for (const p of checks) {
      const active = p.active ? chalk.green(" ● ") : "   ";
      const status = !p.healthy
        ? chalk.red("unreachable")
        : p.keyProbe === "unreachable"
          ? chalk.yellow(KEY_PROBE_LABEL.unreachable)
          : p.keyValid
            ? chalk.green("ok")
            : chalk.yellow("key expired");
      console.log(`  ${active}${chalk.bold(p.name.padEnd(14))} ${status}  ${chalk.dim(p.config.podUrl)}`);
    }
    console.log();

    // A computer key (device flow) that expires within 7 days, or has: connect
    // this computer again now — the pod offers the same computer, so its
    // agents, history and rules are kept. Never without a person to approve.
    const { computerKeyNeedsRenewal, connectThisComputer } = await import("./lib/device-connect.js");
    const renewed = new Set<string>();
    for (const p of checks.filter((c) => c.healthy && computerKeyNeedsRenewal(c.config))) {
      const when = `this computer's key ${p.keyValid ? "expires" : "expired"} ${p.config.keyExpiresAt}`;
      if (!process.stdin.isTTY) {
        console.log(chalk.yellow(`  ${p.name}: ${when}. Run synap login in a terminal to renew it.`));
        continue;
      }
      console.log(chalk.yellow(`  ${p.name}: ${when}. Renewing it.`));
      if (await connectThisComputer(p.config.podUrl, { name: p.name })) renewed.add(p.name);
    }

    // Anything that won't authenticate — unreachable OR a revoked/expired key.
    const needsReconnect = checks.filter((p) => !renewed.has(p.name) && (!p.healthy || (!p.keyValid && p.keyProbe !== "unreachable")));
    if (needsReconnect.length > 0) {
      console.log(chalk.yellow(`  ${needsReconnect.length} pod(s) need re-authentication. Refresh credentials:`));
      for (const p of needsReconnect) {
        console.log(chalk.dim(`    synap login --reconnect ${p.name}`));
      }
      console.log();
    } else {
      console.log(chalk.green("  All pods healthy."));
      const active = checks.find((p) => p.active);
      if (active) console.log(chalk.dim(`  Active: ${active.name} (${active.config.podUrl})`));
    }

    // ── Synap ACCOUNT (control plane) — a FIRST-CLASS half of "login" ──────
    // Pods authenticate DATA access; the ACCOUNT authenticates the control plane
    // (private templates like The Arch, hosted pods, marketplace publishing).
    // They are different credentials, and pods alone never unlock private
    // templates — so this gets its own headed section, not a footnote. `synap
    // launch`'s "private templates after 'synap login'" hint lands HERE.
    const { isLoggedIn: cpLoggedIn, login: cpLogin } = await import("./lib/auth.js");
    console.log("\n  Synap account:\n");
    const account = await cpLoggedIn();
    let accountEmail: string | undefined;
    if (account.valid) {
      accountEmail = account.email;
      console.log(
        `  ${chalk.green("●")} ${chalk.bold(account.email ?? "logged in")}  ${chalk.dim("— private templates available")}`
      );
    } else {
      console.log(
        `  ${chalk.yellow("○")} ${chalk.bold("not logged in")}  ${chalk.dim("— your private templates (e.g. The Arch) are hidden until you log in")}`
      );
      const prompts = (await import("prompts")).default;
      const { doLogin } = await prompts({
        type: "confirm",
        name: "doLogin",
        message: "Log in to your Synap account now?",
        initial: true,
      });
      if (doLogin) {
        const creds = await cpLogin();
        if (creds?.email) {
          accountEmail = creds.email;
          console.log(chalk.green(`  ✓ Logged in as ${creds.email} — private templates unlocked.`));
        }
      } else {
        console.log(chalk.dim("  Later: synap login  (prints a link you can open on any device)"));
      }
    }

    const { renderNextSteps, FLOW } = await import("./lib/next-steps.js");
    renderNextSteps(FLOW.afterLogin(accountEmail));
  });


// ─── orient ───────────────────────────────────────────────────────────────────

program
  .command("orient")
  .description("Show a lightweight lens map: who you are, your projects, and workspaces (spaces)")
  .option("--json", "Output as JSON")
  .option("--details", "Include per-workspace profiles + entity counts (heavier)")
  .option(
    "--workspace <space>",
    "Orient ONE space by name or id, for this call only — shows its brief (purpose, kinds, rules, skills) without changing your pinned lens",
  )
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { orient } = await import("./commands/data.js");
    await orient(opts);
  });

// ─── digest ─────────────────────────────────────────────────────────────────
// A quick read of what's already in a workspace or project (counts + key
// entities + summary). Default = the active workspace lens.

program
  .command("digest")
  .description("Summarize what's in a workspace or project (counts + key entities)")
  .option("--workspace <id|name>", "Workspace to digest (defaults to active workspace lens)")
  .option("--project <id|name>", "Project to digest (cross-cutting lens)")
  .option("--json", "Output raw JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { digest } = await import("./commands/digest.js");
    await digest(opts);
  });

// ─── diagnose ────────────────────────────────────────────────────────────────
// See what an AI did across flows: the unified run feed, or one run's activity
// timeline (for a capture: WHY a facet/entity dropped, with a fixHint).

program
  .command("diagnose [run]")
  .description("See what an AI did — the run feed, or one run's nodes (by id or flow name)")
  .option("--flow <automation|playbook|capture|capability|session|chat>", "Restrict the feed, or narrow the run lookup to one flow")
  .option("--flow-id <id>", "Restrict the feed to one flow's runs (automationId / playbookId)")
  .option("--limit <n>", "Max runs in the feed")
  .option("--json", "Output raw JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (runId: string | undefined, opts) => {
    const { diagnose } = await import("./commands/diagnose.js");
    await diagnose(runId, opts);
  });

// ─── use ──────────────────────────────────────────────────────────────────────

program
  .command("use <workspace>")
  .description("Set the active workspace (by ID or name) — short form of `synap workspace use`. Default scope: this directory")
  .option("--session", "Ephemeral: scope only this Claude Code session, don't persist")
  .option("--global", "Durable machine-wide default (~/.synap/config.json) instead of this directory's .synap/lens.json")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (workspace: string, opts) => {
    const { useWorkspace } = await import("./commands/data.js");
    await useWorkspace(workspace, opts);
  });

// ─── project / lens (per-Claude-session scoping) ──────────────────────────────
const project = program
  .command("project")
  .description("Manage + focus the project lens (the home of all the work on a big thing): list, new, use, clear");
project
  .command("list", { isDefault: true })
  .description("List projects on the active pod, with the pinned one marked (bare `synap project` runs this)")
  .option("--json", "Output as JSON (incl. nextSteps for agents)")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { projectList } = await import("./commands/lens.js");
    await projectList(opts);
  });
project
  .command("new <name>")
  .description("Create a project (the home of all the work on a big thing) on the active pod, then guide you to pin + add to it")
  .option("--description <text>", "Optional one-line description")
  .option("--json", "Output as JSON (incl. nextSteps for agents)")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (name: string, opts) => {
    const { projectNew } = await import("./commands/lens.js");
    await projectNew(name, opts);
  });
project
  .command("use <ref>")
  .description("Pin the active project (durable, like `synap use <workspace>`). Ref = uuid, slug, or <pod>/<slug> — cross-pod refs switch the active pod too")
  .option("--session", "Ephemeral: scope only this Claude Code session, don't persist (cross-pod refs refused)")
  .option("--global", "Durable machine-wide default (~/.synap/config.json) instead of this directory's .synap/lens.json")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (ref: string, opts) => {
    const { useProject } = await import("./commands/lens.js");
    await useProject(ref, opts);
  });
project
  .command("clear")
  .description("Clear the active project focus (durable by default)")
  .option("--session", "Ephemeral: clear only this Claude Code session's project")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { clearProject } = await import("./commands/lens.js");
    await clearProject(opts);
  });
project
  .command("purge <target>")
  .description("HARD teardown: delete a project + its pod-wide-exclusive entities (owner-only, irreversible)")
  .option("--confirm <name>", "Confirm non-interactively by passing the exact project name")
  .option("--yes", "Skip the interactive name prompt (uses the resolved name)")
  .option("--json", "Output raw JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (target: string, opts) => {
    const { projectPurge } = await import("./commands/purge.js");
    await projectPurge(target, opts);
  });

program
  .command("lens")
  .description("Show the effective lens (workspace + project + focus session) and WHICH rung set each one")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { showLens } = await import("./commands/lens.js");
    await showLens(opts);
  });

// ─── ask (unified knowledge access) ─────────────────────────────────────────────
// The ONE read verb. Routes to the right substrate(s) — semantic (entities),
// procedural (how-to docs), episodic (captures) — and returns a glass-box answer.

program
  .command("ask <query>")
  .description("Ask your pod anything — returns a synthesized answer with its sources")
  .option("--workspace <id>", "Scope to a specific workspace (omit for pod-wide)")
  .option("--limit <n>", "Max results per substrate", "10")
  .option("--json", "Output as JSON")
  .option("--session", "Scope retrieval to the active session context")
  .option("--raw", "Skip synthesis: show the raw per-substrate matches instead")
  .option("--compare", "A/B diagnostic: show baseline vs Horizon rankers side-by-side (read-only, does not change the answer)")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (query: string, opts) => {
    const { askKnowledge } = await import("./commands/data.js");
    await askKnowledge(query, opts);
  });

// ─── capture ──────────────────────────────────────────────────────────────────
// Uses the active pod from config. Work-lane knowledge does NOT default-pin
// the active workspace (omit workspaceId → server-derived / pod-wide preferred);
// pin only with --workspace or --team.

program
  .command("capture [text]")
  .description("Capture knowledge: smart `capture \"<free text>\"` (AI structures it). For canonical typed Knowledge, use `create entity --profile=knowledge --props='{\"knowledgeForm\":\"fact|caution|convention\"}'`.")
  .option("--type <type>", "Legacy compatibility typed mode (gotcha|lesson|decision|reference); new automation should use knowledgeForm")
  .option("--claim <text>", "Typed mode: one-line assertion (required with --type)")
  .option("--title <text>", "Typed mode: short name, 80 characters or less (default: the claim's first sentence, never cut)")
  .option("--content <markdown>", "Typed mode: full Markdown explanation, stored as the linked Knowledge note")
  .option("--why <text>", "Reasoning or context")
  .option("--evidence <text>", "Supporting file path, URL, or code snippet")
  .option("--tags <csv>", "Comma-separated tags e.g. repo:synap-backend,layer:migrations")
  .option("--session", "Link captured knowledge to the active session")
  .option("--pod-wide", "GLOBAL lane: pod-wide cross-cutting runbook (→ knowledge_keys), visible in every workspace")
  .option("--global", "Alias for --pod-wide")
  .option("--key <ns:slug>", "Stable key for a --pod-wide runbook (derived from --type + --claim if omitted)")
  .option("--team", "Pin to the first product workspace (default: omit workspaceId — server-derived / pod-wide preferred for knowledge)")
  .option("--workspace <id>", "Explicit workspace pin (otherwise workspaceId is omitted for knowledge)")
  .option("--project <id|name>", "Pin the capture to a project (id or name) — overrides SYNAP_PROJECT_ID / the session lens")
  .option("--yes", "Skip the y/N confirmation prompt (smart mode)")
  .option("--json", "Output as JSON")
  .action(async (text, opts) => {
    const { captureKnowledge } = await import("./commands/knowledge.js");
    await captureKnowledge({ ...opts, text });
  });

// ─── import ─────────────────────────────────────────────────────────────────
// "capture, but for files and URLs." Each input (file/folder/URL) routes through
// the SAME AI capture pipeline (/capture/structure → /capture/execute), so it
// inherits entity extraction, the relation graph, and workspace/project routing.

program
  .command("import [inputs...]")
  .description(
    "Import files, folders, or URLs into the pod (AI capture pipeline, or Superwhisper store-first)"
  )
  .option(
    "--workspace <id|name>",
    "Import into this space (a folder or batch import never falls back to the saved default space; a single file or URL still does)"
  )
  .option("--project <id|name>", "Override AI project routing")
  .option(
    "--home-map <pairs>",
    "Multi-home map: folder=workspaceNameOrId pairs " +
      '(e.g. "Projects=Builder,Posts=Content OS"). A file under that folder (whole folder names, ' +
      'case-insensitive; "5. Projects" matches "Projects", "Reposts" does not match "Posts") ' +
      "is sent with that space as its own workspace (checked against your key's grant). No product defaults."
  )
  .option(
    "--source-id <id>",
    "Identity of the imported folder (1-200 of A-Za-z0-9._:-), so importing it again updates the same entries. " +
      "Default: kept in .synap/import-source.json inside the folder (written once your pod accepts an import), " +
      "so moving or copying the folder keeps it. An id given here is not written."
  )
  .option("--dry-run", "Preview only — do not write")
  .option("--yes", "Skip confirmation (also imports a folder's attachments without asking)")
  .option("--session", "Link created entities to the active session")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .option(
    "--source <name>",
    "Adapter: superwhisper (paired meta.json+output.wav store-first)"
  )
  .option(
    "--store-first",
    "Skip AI structure; store units as pod-wide notes (+ optional audio)"
  )
  .option(
    "--keep-raw",
    "Keep the original file and link it to the created entity (default: extract, then discard the bytes)"
  )
  .option("--with-audio", "Upload WAV provenance (default on for --source superwhisper --store-first)")
  .option("--no-with-audio", "Transcript-only (no WAV upload)")
  .option("--limit <n>", "Max Superwhisper units to process", (v) => parseInt(v, 10))
  .option("--concurrency <n>", "Parallel unit uploads (1–4)", (v) => parseInt(v, 10))
  .option("--no-resume", "Ignore local import ledger (re-import all)")
  .option(
    "--no-ai",
    "Read each file as one note, nothing drawn out of it (default: the AI structures the notes into records, documents and links)"
  )
  .option(
    "--engine <draw|units>",
    "How the AI draws records out of the notes: draw (the pod's default) or units (each note is cut into passages first, then the AI labels each one)"
  )
  .option(
    "--remove",
    "Take back what an earlier import stored, listed by this computer's import ledger (only with --source superwhisper). Needs your own key and a typed confirmation; the notes are hidden, not erased. Add --dry-run to count first"
  )
  .option(
    "--job-status <jobId>",
    "Re-poll a background import started by an earlier run (no waiting). Works for a Superwhisper job too: the job id is looked up on this computer"
  )
  .action(async (inputs: string[], opts) => {
    if (opts.remove) {
      if (opts.source !== "superwhisper") {
        console.error("Say what to remove: synap import --remove --source superwhisper");
        process.exitCode = 1;
        return;
      }
      const { removeSuperwhisperImport } = await import("./lib/superwhisper-remove.js");
      await removeSuperwhisperImport(opts);
      return;
    }
    const mod = await import("./commands/import.js");
    if (opts.jobStatus) {
      await mod.importJobStatusAnySource(opts.jobStatus, opts);
      return;
    }
    await mod.importData(inputs ?? [], opts);
  });

// ─── upload ───────────────────────────────────────────────────────────────────
// Store a real file (arbitrary bytes) on the pod — the door an AI/CLI needs to
// persist an actual file, not just text. POSTs multipart to /api/hub/files,
// which mints a `file` entity for the bytes.

program
  .command("upload <path>")
  .description("Upload a file to the pod as an entity (>10MB goes direct to storage: video ≤500MB, audio ≤100MB, zip ≤200MB)")
  .option("--workspace <id>", "Pin the entity to this workspace (explicit placement)")
  .option("--profile <slug>", "Entity kind to create (default: file), e.g. brand-asset")
  .option("--prop <key=value>", "Entity property (repeatable)", (v: string, acc: string[] = []) => [...acc, v])
  .option("--attach <entityId>", "After upload, link the document to this entity (references relation)")
  .option("--title <title>", "Title for the created document")
  .option("--open", "Open in the Synap desktop app after upload")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Examples:
  synap upload ./report.pdf
  synap upload ./logo.png --title "Brand logo" --workspace <id>
  synap upload ./spec.pdf --attach <entityId>
  synap upload ./logo.svg --profile brand-asset --prop variant=dark --workspace <id>
  synap upload ./launch.mp4 --workspace <id>
  synap upload ./report.pdf --open
  `)
  .action(async (path: string, opts) => {
    const { uploadFile } = await import("./commands/upload.js");
    await uploadFile(path, opts);
  });

// ─── synap record — Synap Recorder (menu-bar app + sender) ────────────────────
const record = program
  .command("record")
  .description("Record the windows of the apps you chose while one is in front (Synap Recorder, macOS), and send the clips to your screen library. It installs from Synap (capability screen-recorder); these commands ask the pod")
  .addHelpText("after", `
Examples:
  synap record install --storage "~/Synap/Recordings" --library <library id> --default-apps
  synap record apps add Mail
  synap record apps add default-browser --window Gmail
  synap record config set keepFreeGB 10
  synap record config set storage /Volumes/T7/Recordings
  synap record status
  synap record stop | start            # turn it off / on at login (Login Items)
  `);

record
  .command("install")
  .description("Ask the pod to install Synap Recorder on this Mac (capability screen-recorder) with these settings, run the install here, and retire an earlier install's LaunchAgents")
  .option("--storage <folder>", "Where clips wait on this Mac (an external disk works; default ~/Synap/Recordings)")
  .option("--library <id>", "The library the clips are sent to (e.g. your Screen library's id)")
  .option("--mode <all|buffer>", "all: send every clip; buffer: keep the last minutes, send what `keep` saves")
  .option("--default-apps", "Kept for scripts: the suggested apps (Claude, the Synap browser, Mail, Gmail windows of the default browser) are already the recorder's default")
  .action(async (opts) => {
    const { recordInstall } = await import("./commands/record.js");
    await recordInstall(opts);
  });

record
  .command("start")
  .description("Turn Synap Recorder back on (its login item, written by Synap); the worker sends its clips every minute")
  .action(async () => {
    const { recordStart } = await import("./commands/record.js");
    await recordStart();
  });

record
  .command("stop")
  .description("Turn Synap Recorder off until `start` (as Login Items does; its open clip is finished); clips already recorded are still sent")
  .action(async () => {
    const { recordStop } = await import("./commands/record.js");
    await recordStop();
  });

record
  .command("status")
  .description("What records now, what waits to be sent and why")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { recordStatus } = await import("./commands/record.js");
    await recordStatus(opts);
  });

const recordApps = record.command("apps").description("The apps recorded while in front");

recordApps
  .command("list")
  .description("List the recorded apps")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { recordAppsList } = await import("./commands/record.js");
    recordAppsList(opts);
  });

recordApps
  .command("add <app>")
  .description("Record an app, by bundle id, by name (Mail), or default-browser")
  .option("--window <title>", "Only its windows whose title contains this text (e.g. Gmail)")
  .option("--name <name>", "The name shown for it")
  .action(async (app: string, opts) => {
    const { recordAppsAdd } = await import("./commands/record.js");
    await recordAppsAdd(app, opts);
  });

recordApps
  .command("defaults")
  .description("Record the suggested apps: Claude, the Synap browser, Mail, and Gmail windows of the default browser")
  .action(async () => {
    const { recordAppsDefaults } = await import("./commands/record.js");
    await recordAppsDefaults();
  });

recordApps
  .command("remove <app>")
  .description("Stop recording an app (bundle id or name)")
  .option("--window <title>", "Only the rule with this window title")
  .action(async (app: string, opts) => {
    const { recordAppsRemove } = await import("./commands/record.js");
    await recordAppsRemove(app, opts);
  });

const recordConfigCmd = record
  .command("config")
  .description("Print the recorder's settings (the ones Synap wrote for this Mac)")
  .option("--json", "Output as JSON only")
  .option("--path", "Print the settings file's path")
  .action(async (opts) => {
    const { recordConfig } = await import("./commands/record.js");
    recordConfig(opts);
  });

recordConfigCmd
  .command("set <key> <value>")
  .description("Change one setting through the pod (storage, library, apps, windowTitles, mode, bufferMinutes, keepFreeGB, fps, maxHeight); --local: one of the sender's own (podUrl, key.source, keepLocalDays, expireUnsentDays, promoteWorkspaceId)")
  .option("--local", "Set the sender's own setting in ~/.synap/recorder.json")
  .action(async (key: string, value: string, opts) => {
    const { recordConfigSet } = await import("./commands/record.js");
    await recordConfigSet(key, value, opts);
  });

record
  .command("keep <minutes>")
  .description("Buffer mode: keep and send the clips of the last N minutes")
  .option("--json", "Output as JSON")
  .action(async (minutes: string, opts) => {
    const { recordKeep } = await import("./commands/record.js");
    await recordKeep(minutes, opts);
  });

record
  .command("send")
  .description("One pass over the outbox: copy each clip to the library and index it; the Mac's copy is deleted only once the pod confirms")
  .option("--retry", "Try again the clips the library refused")
  .option("--quiet", "Only what changed, timestamped (the worker's sender)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { recordSend } = await import("./commands/record.js");
    await recordSend(opts);
  });

record
  .command("promote <clip>")
  .description("Upload a library clip to the pod as a recording (content-asset, kind recording) and mark it promoted")
  .option("--workspace <id>", "The space to file it in (default: the promoteWorkspaceId setting)")
  .option("--path <remotePath>", "The clip's path in the library, for a clip not sent from this Mac")
  .option("--sha <sha256>", "The clip's sha256, with --path")
  .option("--json", "Output as JSON")
  .action(async (clip: string, opts) => {
    const { recordPromote } = await import("./commands/record.js");
    await recordPromote(clip, opts);
  });

program
  .command("subscribe")
  .description("Stream pod events as NDJSON (long-poll)")
  .option("--event <pattern>", "Filter by event type pattern (e.g. proposal.*)")
  .option("--limit <n>", "Events per poll", "20")
  .option("--json", "NDJSON output")
  .option("--pod-url <url>")
  .option("--api-key <key>")
  .action(async (opts) => {
    const { subscribeEvents } = await import("./commands/subscribe.js");
    await subscribeEvents(opts);
  });

program
  .command("home")
  .description("Show the active workspace's home bento layout (what cells are on screen)")
  .option("--workspace <id>", "Workspace to read (defaults to active workspace)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { showHome } = await import("./commands/home.js");
    await showHome(opts);
  });

program
  .command("context")
  .description("Session-start context: knowledge, proposals, tasks, active sessions")
  .option("--repo <name>", "Filter knowledge by repo tag")
  .option("--limit <n>", "Entries per section", "5")
  .option("--json", "NDJSON output")
  .option("--workspace <id>", "Override workspace")
  .option("--pod-url <url>")
  .option("--api-key <key>")
  .action(async (opts) => {
    const { contextSummary } = await import("./commands/context.js");
    await contextSummary(opts);
  });

program
  .command("discover")
  .description("Runtime discovery: entity profiles with property schemas + CLI command tree")
  .option("--json", "Output as JSON (default: human-readable)")
  .option("--profiles", "Show only profiles (use with --json for machine-readable schema)")
  .option("--commands", "Show only the command tree")
  .option("--summary", "List profile kinds without property schemas")
  .option("--profile-slugs <slugs>", "Comma-separated profile slugs to load in full")
  .option("--workspace <id>", "Workspace to query (defaults to active workspace)")
  .action(async (opts) => {
    const { discover } = await import("./commands/discover.js");
    await discover(opts);
  });

// ─── workspace ────────────────────────────────────────────────────────────────
// Context setup commands. Run once to configure the session — all subsequent
// commands (capture, recall, search, …) inherit the active pod + workspace.

const workspace = program
  .command("workspace")
  .description("Manage + focus the workspace lens (an operational domain): list, use, clear");

// `workspace use|list|clear` mirror `project use|list|clear` so the two
// composable lenses read as siblings. ADDITIVE: the original short form
// `synap use <workspace>` and `synap list workspaces` are untouched and keep
// working exactly as before — these are aliases, not replacements.
workspace
  .command("use <workspace>")
  .description("Pin the active workspace by ID or name (durable, like `synap use <workspace>`). Default scope: this directory")
  .option("--session", "Ephemeral: scope only this Claude Code session, don't persist")
  .option("--global", "Durable machine-wide default (~/.synap/config.json) instead of this directory's .synap/lens.json")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (ws: string, opts) => {
    const { useWorkspace } = await import("./commands/data.js");
    await useWorkspace(ws, opts);
  });

workspace
  .command("list", { isDefault: true })
  .description("List workspaces you belong to (bare `synap workspace` runs this)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listWorkspaces } = await import("./commands/data.js");
    await listWorkspaces(opts);
  });

workspace
  .command("clear")
  .description("Clear the active workspace focus (durable by default)")
  .option("--session", "Ephemeral: clear only this Claude Code session's workspace")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { clearWorkspace } = await import("./commands/data.js");
    await clearWorkspace(opts);
  });

workspace
  .command("provision-agent")
  .description("Provision an agent-owned workspace and set it as active (idempotent)")
  .option("--agent-user-id <uuid>", "Agent user ID (defaults to caller)")
  .option("--name <name>", "Workspace display name override")
  .option("--no-use", "Do not set as active workspace after provisioning")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { provisionAgentWorkspace } = await import("./commands/knowledge.js");
    await provisionAgentWorkspace({ ...opts, agentUserId: opts.agentUserId });
  });

workspace
  .command("purge <target>")
  .description("HARD teardown: delete a workspace + all its entities and blobs (owner-only, irreversible)")
  .option("--confirm <name>", "Confirm non-interactively by passing the exact workspace name")
  .option("--yes", "Skip the interactive name prompt (uses the resolved name)")
  .option("--json", "Output raw JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (target: string, opts) => {
    const { workspacePurge } = await import("./commands/purge.js");
    await workspacePurge(target, opts);
  });

// R8a — governed lifecycle: an agent key gets a proposal, an owner key applies.
workspace
  .command("archive <workspace>")
  .description("Archive a workspace (hides it, pauses its workspace automations). Governed: agents propose")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (target: string, opts) => {
    const { workspaceArchive } = await import("./commands/workspace-ops.js");
    await workspaceArchive(target, opts);
  });

workspace
  .command("restore <workspace>")
  .description("Restore an archived workspace (by id). Re-enables nothing; lists automations still paused")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (target: string, opts) => {
    const { workspaceRestore } = await import("./commands/workspace-ops.js");
    await workspaceRestore(target, opts);
  });

workspace
  .command("rename <workspace> <newName>")
  .description("Rename a workspace. Governed: agents propose")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (target: string, newName: string, opts) => {
    const { workspaceRename } = await import("./commands/workspace-ops.js");
    await workspaceRename(target, newName, opts);
  });

// R8a — `synap entity move`. (`get/create/set entity` stay under their verbs.)
program
  .command("entity")
  .description("Entity operations: move")
  .command("move <entityIds...>")
  .description("Move entities into another workspace. Governed per entity: moved / proposed / errors")
  .requiredOption("--to <workspace>", "Destination workspace id or name")
  .option("--reason <text>", "Why they belong there — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (entityIds: string[], opts) => {
    const { entityMove } = await import("./commands/workspace-ops.js");
    await entityMove(entityIds, opts);
  });

// ─── list ─────────────────────────────────────────────────────────────────────

const list = program
  .command("list")
  .description("List pod resources");

list
  .command("workspaces")
  .description("List workspaces you belong to")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listWorkspaces } = await import("./commands/data.js");
    await listWorkspaces(opts);
  });

list
  .command("profiles")
  .description("List entity profile types available in a workspace")
  .option("--workspace <id>", "Workspace (defaults to active)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { listProfiles } = await import("./commands/data.js");
    await listProfiles(opts);
  });

list
  .command("views")
  .description("List views in a workspace (whiteboard, kanban, bento, …)")
  .option("--type <type>", "Filter by view type (e.g. whiteboard, kanban, calendar)")
  .option("--workspace <id>", "Workspace (defaults to active)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { viewList } = await import("./commands/view.js");
    await viewList(opts);
  });

list
  .command("entities")
  .description("List entities on the pod")
  .option("--workspace <id>", "Scope to a workspace (omit for pod-wide)")
  .option("--profile <slug>", "Filter by profile slug (e.g. person, task, note)")
  .option("--role <slug>", "Filter to entities carrying this role (e.g. client, partner)")
  .option("--limit <n>", "Max results", "50")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listEntities } = await import("./commands/data.js");
    await listEntities(opts);
  });

// ─── show ─────────────────────────────────────────────────────────────────────
// Entity detail + its relations — one command to understand any node in the graph.

program
  .command("show <id>")
  .description("Show an entity with its properties and all linked relations")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { showEntity } = await import("./commands/data-extra.js");
    await showEntity(id, opts);
  });

// ─── facet ────────────────────────────────────────────────────────────────────
// Roles — one identity, many roles. A role-profile (client, partner, contact…)
// attached to an existing entity, never a second entity. Governed writes: an
// attach/detach may come back "proposed for review" instead of applying live.

const facet = program
  .command("facet")
  .description("Manage roles attached to an entity (client, partner, contact, …)");

facet
  .command("attach <entityId> <roleSlug>")
  .description("Attach a role to an entity")
  .option("--property <kv>", "Role property as key=value (repeatable)", collect, [] as string[])
  .option("--workspace <id>", "Role's lens (defaults to the active workspace)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (entityId: string, roleSlug: string, opts) => {
    const { attachFacet } = await import("./commands/facet.js");
    await attachFacet(entityId, roleSlug, opts);
  });

facet
  .command("list <entityId>")
  .description("List the roles attached to an entity")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (entityId: string, opts) => {
    const { listFacets } = await import("./commands/facet.js");
    await listFacets(entityId, opts);
  });

facet
  .command("detach [facetId]")
  .description("Detach a role — pass the facet id, or --entity <id> --role <slug>")
  .option("--entity <id>", "Entity id (with --role, resolves the facet to detach)")
  .option("--role <slug>", "Role slug (with --entity)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (facetId: string | undefined, opts) => {
    if (!facetId && !(opts.entity && opts.role)) {
      console.error("Provide a facet id, or both --entity <id> and --role <slug>.");
      process.exit(1);
    }
    const { detachFacet } = await import("./commands/facet.js");
    await detachFacet(facetId ?? "", opts);
  });

// ─── proposals ────────────────────────────────────────────────────────────────
// Governance inbox — pending proposals attributed to this agent.

const proposals = program
  .command("proposals")
  .description("Review and act on governance proposals");

proposals
  .command("list", { isDefault: true })
  .description("List governance proposals (default: the pending queue)")
  .option(
    "--status <status>",
    "pending (default) | approved | auto_approved (what the agent already did) | rejected | expired (never decided) | all",
    "pending"
  )
  .option("--workspace <id>", "Scope to a specific workspace")
  .option("--session <id>", "Scope to one focus session (the agent run that filed them)")
  .option("--limit <n>", "Max results", "20")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listProposals } = await import("./commands/data-extra.js");
    await listProposals(opts);
  });

proposals
  .command("approve <id>")
  .description("Approve a pending proposal (interactive only — requires a TTY and a typed confirmation)")
  .option("--reason <text>", "Optional approval note")
  .option(
    "--verb <verb>",
    "Same-name choice: fill_empty | keep_existing | use_capture | separate"
  )
  .option(
    "--existing <uuid>",
    "Existing record id — required for fill_empty, keep_existing, and use_capture"
  )
  .option(
    "--yes",
    "Accepted for symmetry with other commands, but does NOT skip the typed confirmation — approval is always deliberate"
  )
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { approveProposal } = await import("./commands/proposals-actions.js");
    await approveProposal(id, opts);
  });

proposals
  .command("reject <id>")
  .description("Reject a pending proposal")
  .option("--reason <text>", "Rejection reason")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { rejectProposal } = await import("./commands/proposals-actions.js");
    await rejectProposal(id, opts);
  });

proposals
  .command("await <id>")
  .description(
    "Block until a proposal is decided. Exit 0 approved · 1 rejected/expired/withdrawn · 2 timeout"
  )
  .option("--timeout <duration>", "Give up after this long (e.g. 30m, 2h)", "30m")
  .option("--interval <duration>", "Delay between checks (e.g. 10s)", "10s")
  .option("--json", "Output the final status as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { awaitProposalCommand } = await import("./commands/proposals-await.js");
    await awaitProposalCommand(id, opts);
  });

// ─── worker ───────────────────────────────────────────────────────────────────
// Run Claude Code unattended on THIS machine for the sessions handed to an agent
// (the session roster → orient handedToYou). See src/commands/worker.ts.

const worker = program
  .command("worker")
  .description("Run this computer's work: the sessions handed to an agent, and the installs the person approved on the pod (host jobs)")
  // Not requiredOption: commander checks a parent's required options for its
  // subcommands too, and `worker status|start|stop` act on every agent without it.
  .option("--agent <name>", "The named agent this machine works as (its key comes from ~/.synap); required")
  .option("--runtime <engine>", "First run of an agent with a job: the engine that runs it (e.g. claude-code); asks for the agent on this computer when no key is saved")
  .option("--no-create", "Never ask for the agent on first run, even with --runtime")
  .option("--interval <dur>", "How often to check for handed sessions (e.g. 30s, 2m)", "30s")
  .option("--once", "Check once, run what is handed, wait for it, exit")
  .option("--cwd <dir>", "Where code sessions' Claude Code works (default ~/Documents/Code/synap)")
  .option("--work-root <dir>", "Where playbook runs over pod data (no repo) get a folder each, <dir>/<session id> (default ~/synap-work)")
  .option("--max-parallel <n>", "Runs at the same time", "1")
  .option("--claude-bin <path>", "The claude binary", "claude")
  .option("--claude-config-dir <dir>", "CLAUDE_CONFIG_DIR for launched runs — picks which Claude subscription they use")
  .option(
    "--accounts <file>",
    "Claude accounts to rotate across ({version:1, reserve, accounts:[{id,label,token,design?}]}, mode 600); default ~/.config/synap-worker/accounts.json when it exists, else the environment's login"
  )
  .addOption(new Option("--github-app <file>", "deprecated, ignored: each code run's GitHub pass comes from the pod").hideHelp())
  .option("--allowed-tools <list>", "Comma-separated Claude tools allowed without asking (the pod MCP server is always added)")
  .option("--skip-permissions", "Launch with --dangerously-skip-permissions instead of an allow-list")
  .option("--dry-run", "Claim and log what would launch, without launching Claude")
  .option(
    "--run-timeout <dur>",
    `How long a run may take before it is stopped (e.g. 30m, 2h); default ${DEFAULT_CLAUDE_RUN_TIMEOUT_MS / 60_000}m for a Claude Code run, ${DEFAULT_RUN_TIMEOUT_MS / 60_000}m for the program an agent's template wakes`
  )
  .option(
    "--protocols <list>",
    "Which runs this computer takes: code, work-folder (comma-separated; default both). A computer that runs no code, like the person's Mac, takes work-folder only; a design run counts as code"
  )
  .option("--host-only", "Run only this computer's host jobs (installs, updates, removals, checks), no agent: a server's synap-host user")
  .option("--host-config <file>", "Host runner config (default /etc/synap-host/config.json when present)")
  .action(async (opts: import("./commands/worker.js").WorkerOptions, cmd: Command) => {
    if (opts.hostOnly) {
      if (opts.agent) cmd.error("error: --host-only runs no agent: drop --agent, or drop --host-only");
      const { hostOnlyCommand } = await import("./commands/worker.js");
      await hostOnlyCommand(opts);
      return;
    }
    if (!opts.agent) cmd.error("error: required option '--agent <name>' not specified");
    const { workerCommand } = await import("./commands/worker.js");
    await workerCommand(opts);
  });

// The agent as a macOS login service (launchd), so it runs without a terminal.
// The worker flags above (given before or after the subcommand) are what the
// service runs with. See src/commands/worker-service.ts.

worker
  .command("install")
  .description("Run this agent as a login service on this Mac: starts at login, restarts if it stops (takes the worker flags)")
  .option("--replace", "Take out a service made another way for the same agent (its file is kept)")
  .option("--env <NAME=value...>", "Extra environment for the service (never a secret: the service file is readable)")
  .action(async (opts: { replace?: boolean; env?: string[] }, cmd: Command) => {
    const all = cmd.optsWithGlobals() as import("./commands/worker-service.js").ServiceOptions & { replace?: boolean };
    if (!all.agent) cmd.error("error: required option '--agent <name>' not specified");
    // A default the person did not type stays out of the service file, so it follows the worker's own default.
    const parent = cmd.parent!;
    for (const key of ["interval", "maxParallel", "claudeBin"] as const) {
      if (parent.getOptionValueSource(key) === "default") delete all[key];
    }
    const { workerInstallCommand } = await import("./commands/worker-service.js");
    await workerInstallCommand(all);
  });

worker
  .command("accept")
  .description("Accept the command a refused start left waiting for this agent: this computer runs it from now on")
  .option("--expect <hash>", "Accept only the command with this fingerprint (the one the refusal line named)")
  .option("-y, --yes", "Accept without asking (for a script; needs --expect)")
  .action(async (opts: { expect?: string; yes?: boolean }, cmd: Command) => {
    const { workerAcceptCommand } = await import("./commands/worker.js");
    await workerAcceptCommand({ agent: cmd.optsWithGlobals().agent, expect: opts.expect, yes: opts.yes });
  });

worker
  .command("start")
  .description("Start the agent's login service (every agent's when no --agent)")
  .action(async (_opts: unknown, cmd: Command) => {
    const { workerStartCommand } = await import("./commands/worker-service.js");
    await workerStartCommand({ agent: cmd.optsWithGlobals().agent });
  });

worker
  .command("stop")
  .description("Stop the agent's login service; it stays stopped after a restart until `synap worker start`")
  .action(async (_opts: unknown, cmd: Command) => {
    const { workerStopCommand } = await import("./commands/worker-service.js");
    await workerStopCommand({ agent: cmd.optsWithGlobals().agent });
  });

worker
  .command("status")
  .description("Show each agent login service on this Mac: running, pid, last exit, log")
  .option("--json", "Output as JSON")
  .action(async (opts: { json?: boolean }, cmd: Command) => {
    const { workerStatusCommand } = await import("./commands/worker-service.js");
    await workerStatusCommand({ agent: cmd.optsWithGlobals().agent, json: opts.json });
  });

worker
  .command("uninstall")
  .description("Remove the agent's login service from this Mac (needs --agent)")
  .action(async (_opts: unknown, cmd: Command) => {
    const { workerUninstallCommand } = await import("./commands/worker-service.js");
    await workerUninstallCommand({ agent: cmd.optsWithGlobals().agent });
  });

// ─── waker ────────────────────────────────────────────────────────────────────
// This computer's WAKER (plan v2 slice 4): starts its agents when work is handed
// to them, so the pod can count on them. See src/commands/waker.ts.

const waker = program
  .command("waker")
  .description("Start this computer's agents when work is handed to them (the pod's \"Wakes agents\")")
  .option("--interval <dur>", "How often to ask a pod without the long-poll, 5s to 60s (e.g. 30s, 1m)", "30s")
  .option("--once", "Ask once, start what is due, wait for those workers, exit")
  .option("--protocols <list>", "Passed to every worker it starts: code, work-folder (comma-separated)")
  .action(async (opts: { interval?: string; once?: boolean; protocols?: string }) => {
    const { wakerCommand } = await import("./commands/waker.js");
    await wakerCommand(opts);
  });

waker
  .command("install")
  .description("Run the waker as a service (launchd on a Mac, systemd on Linux); opens pod admin when \"Wakes agents\" is off")
  .action(async (_opts: unknown, cmd: Command) => {
    const { wakerInstallCommand } = await import("./commands/waker.js");
    await wakerInstallCommand({ protocols: cmd.optsWithGlobals().protocols });
  });

waker
  .command("status")
  .description("Show the waker service, what the pod says for this computer, and whether each agent's program is found")
  .option("--json", "Output as JSON")
  .action(async (opts: { json?: boolean }) => {
    const { wakerStatusCommand } = await import("./commands/waker.js");
    await wakerStatusCommand(opts);
  });

waker
  .command("restart")
  .description("Restart the waker's service on the synap installed now (waits for work it started; --now restarts anyway)")
  .option("--now", "Restart even while work the waker started is running")
  .action(async (opts: { now?: boolean }) => {
    const { wakerRestartCommand } = await import("./commands/waker.js");
    await wakerRestartCommand(opts);
  });

waker
  .command("uninstall")
  .description("Remove the waker's service from this computer")
  .action(async () => {
    const { wakerUninstallCommand } = await import("./commands/waker.js");
    await wakerUninstallCommand();
  });

// ─── box ──────────────────────────────────────────────────────────────────────
// Run THIS computer as a run box provisioner: lease the box runs queued on the
// pod, run each in a fresh isolated LXC, hand back the evidence. See src/commands/box.ts.

const box = program.command("box").description("Run scripts in fresh isolated boxes on this computer (run box provisioner)");

box
  .command("serve")
  .description("Lease queued box runs from the pod and run each in a fresh box")
  .option("--config <file>", "Provisioner config", "/etc/synap-box/config.json")
  .option("--once", "Lease at most one run, work it, exit")
  .action(async (opts: import("./commands/box.js").BoxOptions) => {
    const { boxServeCommand } = await import("./commands/box.js");
    await boxServeCommand(opts);
  });

box
  .command("reap")
  .description("Destroy every box no run holds (after a crash)")
  .option("--config <file>", "Provisioner config", "/etc/synap-box/config.json")
  .action(async (opts: import("./commands/box.js").BoxOptions) => {
    const { boxReapCommand } = await import("./commands/box.js");
    await boxReapCommand(opts);
  });

// ─── session ──────────────────────────────────────────────────────────────────
// Focus sessions — goal-bound work rooms tracked on the pod.
// AI agents: use start_session to begin, update_session to report progress,
// update_session({status:"closed"}) to finish. Sessions link goals, context,
// plans, execution logs, and verification reports together.

const session = program
  .command("session")
  .description("Manage focus sessions (goal-bound AI work rooms)");

session
  .command("start")
  .description("Start a new focus session and return its ID")
  .requiredOption("--goal <text>", "What this session is working toward")
  .option("--workspace <id>", "Workspace that owns the session")
  .option("--project <id>", "Project that owns the session (defaults to the active project lens; the pod accepts a workspace OR a project)")
  .option("--task-id <id>", "Link session to an existing task entity")
  .option("--track <id>", "Born inside a track (a project's goal) — implies its project")
  .option("--template <id>", "Start from a playbook (seeds currentStage from its stages)")
  .option("--no-template", "Skip the ranked playbook suggestions (facts may still bind)")
  .option("--parent <id>", "Push from another session — records session --spawned_from--> session (the parent stays open)")
  .option("--suspended-intent <text>", "With --parent: this session BLOCKS the parent. One line naming what the parent was about to do; the parent waits until this session closes")
  .option("--criteria <file.json>", "Path to a JSON file of binary acceptance criteria (SessionCriterion[])")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { startSession } = await import("./commands/sessions.js");
    await startSession(opts);
  });

session
  .command("list", { isDefault: true })
  .description("List focus sessions in the active workspace")
  .option("--workspace <id>", "Scope to a specific workspace")
  .option("--project <id>", "Scope to a project (its sessions across spaces)")
  .option("--status <status>", "Filter by status: active | paused | closed")
  .option("--kind <kind>", "Filter by population: work | run | receipt | all", "all")
  .option("--limit <n>", "Max results", "20")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listSessions } = await import("./commands/sessions.js");
    await listSessions(opts);
  });

session
  .command("get <id>")
  .description("Show details for a specific focus session (works for project-scoped sessions)")
  .option("--workspace <id>", "Workspace hint if the pod still requires it for GET")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { getSession } = await import("./commands/sessions.js");
    await getSession(id, opts);
  });

session
  .command("update <id>")
  .description(
    "Update a focus session's progress, status, stage or goal"
  )
  // NOT required: `workspaceId` is `.optional()` on the pod's UpdateBodySchema
  // and the session is addressed by <id>. Demanding it made an already-attached
  // or project-scoped session un-updatable without restating a known lens.
  .option("--workspace <id>", "Workspace that owns the session (optional; inferred from the active lens)")
  .option("--progress <0-100>", "Progress percentage — a whole number 0-100, not prose")
  .option("--status <status>", "New status: active | paused")
  .option("--stage <key>", "Advance the session's current stage (playbook stage key)")
  .option("--goal <text>", "Revised goal")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { updateSession } = await import("./commands/sessions.js");
    await updateSession(id, opts);
  });

session
  .command("close <id>")
  .description("End a focus session (proposal pack) and optionally attach a recap")
  .option("--workspace <id>", "Workspace hint (optional; not required for complete)")
  .option("--recap <text>", "Short summary of what was accomplished (maps to summary)")
  // Deliberately NOT validated here, unlike --progress. A bad --progress
  // serialized to NaN and came back as an unreadable zod echo; a bad --as comes
  // back naming the three legal values, because the pod's enum derives from
  // TERMINAL_SESSION_STATUSES. Re-listing them here would be a second copy of
  // an enum this CLI cannot import — the hand-mirrored-vocabulary defect.
  .option(
    "--as <status>",
    "How it ended: closed (default, finished) | cancelled (abandoned) | failed (could not complete)"
  )
  .option(
    "--withdraw <messageId=note>",
    "An open question you asked that your work overtook, with why (repeatable)",
    collect,
    [] as string[]
  )
  .option(
    "--keep-owed <messageId>",
    "An open question the person still owes you an answer to after this session (repeatable)",
    collect,
    [] as string[]
  )
  .option("--json", "Output full pack (or close result) as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { closeSession } = await import("./commands/sessions.js");
    await closeSession(id, opts);
  });

session
  .command("reopen")
  .description("Reopen an AI conversation in this terminal, the way its agent template on the pod says; a new command is run only once you accept it")
  .requiredOption("--harness <type>", "The AI program's type on the pod (claude-code, codex, ...)")
  .requiredOption("--conversation <id>", "The conversation's id in that program")
  .requiredOption("--folder <path>", "The folder it ran in, on this computer")
  .option("--json", "Only say what would run: {ok, command, argv, folder, fingerprint, accepted} or {ok: false, refusal, line}. Runs and records nothing")
  .option("--expect <fingerprint>", "Accept and run only the command with this fingerprint")
  .action(async (opts) => {
    const { reopenCommand } = await import("./commands/session-reopen.js");
    process.exitCode = await reopenCommand(opts);
  });

session
  .command("attach <id>")
  .description("Attach a session to this terminal — all hub calls tag X-Session-Id until detached")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { attachSession } = await import("./commands/sessions.js");
    await attachSession(id, opts);
  });

session
  .command("detach")
  .description("Remove the active session from this terminal")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { detachSession } = await import("./commands/sessions.js");
    detachSession(opts);
  });

session
  .command("current")
  .description("Show the active session for this terminal (SYNAP_SESSION_ID, Claude-session lens, or .synap/lens.json)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { sessionStatus } = await import("./commands/sessions.js");
    sessionStatus(opts);
  });

session
  .command("evidence <key>")
  .description("Post your own pass/fail report for one evidence-checked acceptance criterion")
  .option("--session <id>", "Focus session ID (defaults to this terminal's active session)")
  .option("--passed", "The criterion is satisfied")
  .option("--failed", "The criterion is not satisfied")
  .option("--detail <text>", "Optional note explaining the verdict")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (key: string, opts) => {
    const { evidenceSession } = await import("./commands/sessions.js");
    await evidenceSession(key, opts);
  });

session
  .command("evaluate")
  .description("Run every pending acceptance-criterion check (evidence, capability, judge) and print the verdicts")
  .option("--session <id>", "Focus session ID (defaults to this terminal's active session)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { evaluateSession } = await import("./commands/sessions.js");
    await evaluateSession(opts);
  });

session
  .command("wait [sessionId]")
  .description(
    "Block until the human replies in the session room (or, with --events, until the session changes), then print it. Session: the argument, else the one attached to this terminal. Exit 0 replied · 1 timeout · 2 failure (auth/network/broken read); with --hook: 2 nudge · 0 anything else"
  )
  .option(
    "--since <iso>",
    "Only events strictly after this ISO timestamp (default: now — skips anything that predates this wait; with --events: the unread ones)"
  )
  .option(
    "--events <kinds>",
    "Wait on the session change feed: comma list of answer, proposal_decided, stage_moved, owner_message, session_message (a message from another session's agent), pr_merged, pr_closed, checks_finished, status_moved, hold_set, blocker_ended, signal_raised, or all"
  )
  .option("--wake-only", "Stop only on what the pod marks `wake` (answers, owner messages, agent messages sent to wake you, decided proposals, merged or closed PRs, finished checks, ended blockers, signals, a pause it resumed); the rest is read and skipped. The default when --events is not given")
  .option("--once", "One read, no waiting loop")
  .option("--peek", "Mark nothing picked up or read (a watcher that is not the agent doing the work)")
  .option("--hook", "Run as the nudge, a Claude Code asyncRewake Stop hook: wait for an event worth a nudge, print it on stderr, exit 2 (see: synap hooks install-wake)")
  .option("--timeout <duration>", "Give up after this long (e.g. 30m, 2h)", "30m")
  .option("--interval <duration>", "Delay between checks of the answer-only wait (e.g. 10s)", "10s")
  .option("--limit <n>", "Max answers / events per page, 1-100", "20")
  .option("--json", "Output the reply(ies) or events — or the timeout — as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (sessionId: string | undefined, opts) => {
    const { waitSessionCommand } = await import("./commands/session-wait.js");
    await waitSessionCommand(sessionId, opts);
  });

session
  .command("wait-on <ref> [sessionId]")
  .description(
    "Pause a session until a PR, a repo's main or a devbox job moves, and have the pod wake it then (ref: pr:<owner/name>#<n> | main:<owner/name> | job:<devbox job name>). Session: the argument, else the one attached to this terminal. End your turn after it: the pod wakes the session, nothing waits in a process"
  )
  .option("--to <state>", "Only this move: pr merged | closed | checks_failed | checks_green | settles; job passed | failed")
  .option("--reason <text>", "Why it waits (default: \"waits for <ref>\")")
  .option("--json", "Output the pod's reply as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (ref: string, sessionId: string | undefined, opts) => {
    const { sessionWaitOn } = await import("./commands/sessions.js");
    await sessionWaitOn(ref, sessionId, opts);
  });

session
  .command("post <toSessionId> <text...>")
  .description(
    "Message ANOTHER of your sessions' agent: blocked_on_you / handoff may wake it, done / fyi never do. Replying to a message that woke you? Pass its id as --cause: a reply wakes the session that asked. Exit 0 delivered · 1 pod does not deliver agent messages · 2 failure"
  )
  .option("--intent <intent>", "blocked_on_you | handoff | done | fyi | reply (default: none with --cause, the pod makes it a reply; else fyi)")
  .option("--cause <messageId>", "The message that woke you (the id `synap session wait` printed), when this replies to it")
  .option("--from <sessionId>", "Your session, when this terminal is not bound to it")
  .option("--ref <kind:id[:label]>", "The state behind the message: session:<id>, blocked_by:<id>, proposal:<id>, slot:<sessionId>:<label> (repeatable)", collect, [])
  .option("--json", "Output the pod's reply as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (toSessionId: string, text: string[], opts) => {
    const { sessionPostCommand } = await import("./commands/session-post.js");
    await sessionPostCommand(toSessionId, text, opts);
  });

// ─── hooks ────────────────────────────────────────────────────────────────────
// Claude Code hooks the CLI owns. install-wake: the asyncRewake Stop hook that
// lets another session's agent (or the person) wake an idle terminal.

const hooksCmd = program
  .command("hooks")
  .description("Claude Code hooks that connect a terminal to its Synap session");

hooksCmd
  .command("install-wake")
  .description("Add the nudge hook (a Stop hook running `synap session wait --hook`) to this project's .claude/settings.json — idempotent, other hooks kept")
  .option("--uninstall", "Remove the nudge hook instead")
  .option("--user", "Use ~/.claude/settings.json (every project) instead of the project's")
  .option("--dir <path>", "The project directory (default: the current one)")
  .option("--json", "Output the result as JSON")
  .action(async (opts) => {
    const { installWakeCommand } = await import("./commands/hooks.js");
    installWakeCommand(opts);
  });

// ─── playbook ─────────────────────────────────────────────────────────────────
// Start a governed process in one step — the Hub door MCP synap_run_playbook
// shares. A proposal ("queued for your review") is success.

const playbookCmd = program
  .command("playbook")
  .description("Run playbooks — governed, reusable processes");

playbookCmd
  .command("run <name-or-id>")
  .description("Run a playbook by name or id, optionally on a subject entity")
  .option("--subject <entityId>", "The entity the playbook runs on")
  .option("--param <key=value>", "Answer a declared param (repeatable; typed by the playbook)", collect, [])
  .option("--workspace <id>", "Write home for the run (defaults to the playbook's own workspace)")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (ref: string, opts) => {
    const { runPlaybook } = await import("./commands/playbook.js");
    await runPlaybook(ref, opts);
  });

// ─── track ────────────────────────────────────────────────────────────────────
// A goal inside a project, worked in sessions (`session start --track`); a
// person closes it with a verdict. Legacy tracks also run a method with steps. Writes are governed —
// "queued for your review" is success.

const track = program
  .command("track")
  .description("Manage tracks — the goals a project pursues");

track
  .command("list")
  .description(
    "List a project's goals (the active project lens); with no project in scope, every goal on the pod"
  )
  .option("--project <id>", "Project id (defaults to the active project lens)")
  .option("--everywhere", "List every goal on the pod, ignoring the project lens")
  .option("--limit <n>", "Pod-wide: page size (default 50)")
  .option("--cursor <cursor>", "Pod-wide: the next page (printed under the last one)")
  .option("--all", "Include dropped (archived) tracks")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listTracks } = await import("./commands/tracks.js");
    await listTracks(opts);
  });

track
  .command("show <id>")
  .description("Show one track: its steps and where it stands")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { showTrack } = await import("./commands/tracks.js");
    await showTrack(id, opts);
  });

track
  .command("start")
  .description("Start a track — a goal — on a project")
  .option("--name <name>", "The track's name (required without --playbook)")
  .option("--direction <text>", "Where it is heading, one line")
  .option("--playbook <id>", "Legacy: a track template (project-scoped playbook with steps)")
  .option("--project <id>", "Project id (defaults to the active project lens)")
  .option("--param <key=value>", "Answer a declared param (repeatable)", collect, [])
  .option("--end-state <text>", "What done looks like, in your words")
  .option(
    "--criterion <text>",
    "How it is judged done — '[measured|judged|handed_over|learning|decided_outside|certified:] statement'; give 0 or 2-5 (repeatable)",
    collect,
    []
  )
  .option("--drop-condition <text>", "When to stop pursuing it (repeatable, at most 5)", collect, [])
  .option(
    "--kind <kind>",
    "Kind of work: project (Build)|flow|operation|investigation|incident|commission|pathway (a proposal until you confirm)"
  )
  .option("--uncertainty <level>", "How well the way is known: clear|complicated|complex|chaotic|unknown")
  .option("--loop <on|off|n>", "Let the goal propose its next session: on, off, or n sessions a week")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { startTrack } = await import("./commands/tracks.js");
    await startTrack(opts);
  });

track
  .command("update <id>")
  .description("Set a goal's direction, KPI and what it holds (each field is written whole; kpi is merged)")
  .option("--direction <text>", "Where it is heading, one line")
  .option("--kpi-current <n>", "The KPI's latest value (stated, never measured)")
  .option("--kpi-target <n>", "Move the KPI's target")
  .option("--end-state <text>", "What done looks like, in your words")
  .option(
    "--criterion <text>",
    "How it is judged done — '[measured|judged|handed_over|learning|decided_outside|certified:] statement'; give 0 or 2-5 (repeatable)",
    collect,
    []
  )
  .option("--drop-condition <text>", "When to stop pursuing it (repeatable, at most 5)", collect, [])
  .option(
    "--kind <kind>",
    "Kind of work: project (Build)|flow|operation|investigation|incident|commission|pathway (a proposal until you confirm)"
  )
  .option("--uncertainty <level>", "How well the way is known: clear|complicated|complex|chaotic|unknown")
  .option("--loop <on|off|n>", "Let the goal propose its next session: on, off, or n sessions a week")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { updateTrack } = await import("./commands/tracks.js");
    await updateTrack(id, opts);
  });

track
  .command("accept <id> <criterion> <decision>")
  .description(
    "The goal's judge decides a claimed criterion: accepted | changes_asked | rejected (a person's act)"
  )
  .option("--note <text>", "What to change, or why it was rejected")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, criterion: string, decision: string, opts) => {
    const { acceptCriterion } = await import("./commands/tracks.js");
    await acceptCriterion(id, criterion, decision, opts);
  });

track
  .command("advance <id> <stage>")
  .description("Legacy (tracks with steps): move a track to a step; prints the session that step offers")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, stage: string, opts) => {
    const { advanceTrack } = await import("./commands/tracks.js");
    await advanceTrack(id, stage, opts);
  });

track
  .command("status <id> <status>")
  .description(
    "Move a track: proposed (Draft)|agreed|ready|active|paused|completed (Closed)|archived (Dropped). " +
      "Closing needs --verdict met|partly_met|not_met (an operation closes retired, and only one does); dropping should carry " +
      "no_longer_needed|impossible|replaced|mistake (impossible and replaced need --verdict-reason). " +
      "Both are final — reopen makes a new version."
  )
  .option("--verdict <verdict>", "How the goal ended (required to close; advised to drop)")
  .option("--verdict-reason <text>", "Why — required for impossible and replaced")
  .option(
    "--expected <status>",
    "The status you read the goal in (synap track show) — refused, nothing written, if it moved meanwhile. Agents: always pass it"
  )
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, status: string, opts) => {
    const { setTrackStatus } = await import("./commands/tracks.js");
    await setTrackStatus(id, status, opts);
  });

track
  .command("reopen <id>")
  .description("Reopen a closed or dropped goal as a NEW version (the old one keeps its verdict)")
  .option("--name <name>", "A new name (default: the old one's)")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { reopenTrack } = await import("./commands/tracks.js");
    await reopenTrack(id, opts);
  });

const goal = program
  .command("goal")
  .description("Goals — what people call a track");

goal
  .command("convert <entityId>")
  .description("Make a goal, objective or OKR entity a goal (once; the entity is kept and linked)")
  .option("--project <id>", "The goal's project — only when the entity is filed in none or several")
  .option("--name <name>", "A name other than the entity's title")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (entityId: string, opts) => {
    const { convertToGoal } = await import("./commands/tracks.js");
    await convertToGoal(entityId, opts);
  });

track
  .command("params <id> <pairs...>")
  .description("Answer the method's params as key=value (merged; key=null clears one)")
  .option("--reason <text>", "Why — shown to the reviewer")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, pairs: string[], opts) => {
    const { setTrackParams } = await import("./commands/tracks.js");
    await setTrackParams(id, pairs, opts);
  });

track
  .command("start-step <id>")
  .description("Legacy (tracks with steps): start one step's session — on a track with no steps, use 'session start --track'")
  .option("--stage <key>", "Step key (defaults to the current step)")
  .option("--title <text>", "Session name (defaults to the step's name)")
  .option("--goal <text>", "Outcome (defaults to the step's goal)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { startStep } = await import("./commands/tracks.js");
    await startStep(id, opts);
  });

// ─── skill ────────────────────────────────────────────────────────────────────
// Autonomous workspace session skills — context gathering, task planning, etc.

const skillCmd = program
  .command("skill")
  .description("Execute a skill in an autonomous workspace session")
  .action(() => {
    skillCmd.help();
  });

skillCmd
  .command("gather-context")
  .description("Gather pod KG + local context (CLAUDE.md, .claude/kg-verify) for a session")
  .option("--session <id>", "Focus session ID (required)")
  .option("--workspace <id>", "Workspace ID (defaults to active workspace)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .allowUnknownOption()
  .action(async (opts) => {
    const { gatherContext } = await import("./commands/skills.js");
    await gatherContext(opts);
  });

skillCmd
  .command("suggest <topic>")
  .description("Search the skill knowledge base by topic or keyword")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (topic: string, opts) => {
    const { suggestSkills } = await import("./commands/skills-commands.js");
    await suggestSkills(topic, opts);
  });

skillCmd
  .command("get <slug>")
  .description("Fetch a skill from the knowledge base by slug and print its body")
  .option("--raw", "Print only the stored body, exactly (for scripts)")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (slug: string, opts) => {
    const { getSkill } = await import("./commands/skills-commands.js");
    await getSkill(slug, opts);
  });

skillCmd
  .command("add <source>")
  .description(
    "Add skill(s) to your pod from: bundled · a local path · ~/.claude/skills/ · owner/repo · a git URL"
  )
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (source: string, opts) => {
    const { addSkill } = await import("./commands/skill-manage.js");
    await addSkill(source, opts);
  });

skillCmd
  .command("list")
  .alias("ls")
  .description("List the instruction skills installed on your pod")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .option("--debug", "Show resolved credentials")
  .action(async (opts) => {
    const { listSkills } = await import("./commands/skill-manage.js");
    await listSkills(opts);
  });

skillCmd
  .command("approve <slug-or-id>")
  .description(
    "Approve a skill so it loads (agent-authored skills are born unapproved)"
  )
  .option("--revoke", "Revoke approval instead of granting it")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (ref: string, opts) => {
    const { approveSkill } = await import("./commands/skill-manage.js");
    await approveSkill(ref, opts);
  });

skillCmd
  .command("remove <slug>")
  .alias("rm")
  .description("Remove a skill from your pod by slug")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (slug: string, opts) => {
    const { removeSkill } = await import("./commands/skill-manage.js");
    await removeSkill(slug, opts);
  });

skillCmd
  .command("sync")
  .description("Bulk-import local skills from ~/.claude/skills/ into the pod")
  .option("--from <path>", "Skills directory path (default: ~/.claude/skills)")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { syncSkills } = await import("./commands/skills-commands.js");
    await syncSkills(opts);
  });

skillCmd
  .command("verify-code")
  .description("Run the project's type-check/test gate and store the result on the session")
  .requiredOption("--session <id>", "Focus session ID")
  .requiredOption("--workspace <id>", "Workspace that owns the session")
  .requiredOption("--cmd <command>", "Gate command to run (e.g. 'pnpm type-check')")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { verifyCode } = await import("./commands/skills.js");
    await verifyCode(opts);
  });

// ─── browse ───────────────────────────────────────────────────────────────────
// Paginated entity list — cleaner than `list entities`.

program
  .command("browse [profile]")
  .description("Browse entities in the active workspace, optionally filtered by profile type or role")
  .option("--workspace <id>", "Scope to a specific workspace")
  .option("--role <slug>", "Filter to entities carrying this role (e.g. client, partner)")
  .option("--limit <n>", "Max results", "20")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (profile: string | undefined, opts) => {
    const { browseEntities } = await import("./commands/data-extra.js");
    await browseEntities({ ...opts, profile });
  });

// ─── observe ──────────────────────────────────────────────────────────────────
// AI-maintained user model — write and query pod-scoped user observations.

const observe = program
  .command("observe")
  .description("Write and recall pod-wide user observations (AI-maintained user model)");

observe
  .command("write <text>", { isDefault: true })
  .description("Record an observation about the user (pod-scoped, AI-maintained)")
  .option("--category <cat>", "working_style | communication | focus | preferences | habits | technical", "preferences")
  .option("--confidence <n>", "Confidence score 0-1", "0.5")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (text: string, opts) => {
    // `write` is the DEFAULT subcommand, so an unrecognized token lands here as
    // `text` instead of erroring — and this default WRITES. `synap observe recal`
    // therefore recorded an observation literally reading "recal" into the
    // AI-maintained user model, silently. Every other `isDefault` group in this
    // file has a zero-arg default, which commander rejects on its own; this is
    // the only one that can absorb a typo, and the only one where absorbing it
    // is a mutation.
    //
    // The guard keys off whether `write` was named EXPLICITLY, not off the text:
    // a mistyped subcommand is always a single bare token, and a real
    // observation is a sentence. Going through `observe write <text>` skips the
    // check entirely, so the escape hatch is real rather than circular.
    const argv = process.argv;
    const observeAt = argv.indexOf("observe");
    const explicitWrite = observeAt !== -1 && argv[observeAt + 1] === "write";
    if (!explicitWrite && !/\s/.test(text.trim())) {
      const siblings = observe.commands.map((c) => c.name()).filter((n) => n !== "write");
      console.error(
        `error: '${text}' looks like a subcommand, not observation text — nothing was recorded.\n` +
          `  Available: ${siblings.map((n) => `synap observe ${n}`).join(", ")}\n` +
          `  To record it as an observation anyway: synap observe write ${JSON.stringify(text)}`
      );
      process.exit(1);
    }
    const { observeWrite } = await import("./commands/observe.js");
    await observeWrite(text, opts);
  });

observe
  .command("recall <query>")
  .description("Search recorded user observations")
  .option("--category <cat>", "Filter by category")
  .option("--limit <n>", "Max results", "10")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (query: string, opts) => {
    const { observeRecall } = await import("./commands/observe.js");
    await observeRecall(query, opts);
  });

// ─── get ──────────────────────────────────────────────────────────────────────

const get = program
  .command("get")
  .description("Get a single pod resource");

get
  .command("entity <id>")
  .description("Get an entity by ID")
  .option("--workspace <id>", "Workspace context")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { getEntity } = await import("./commands/data.js");
    await getEntity(id, opts);
  });

// ─── create ───────────────────────────────────────────────────────────────────

const create = program
  .command("create")
  .description("Create pod resources");

create
  .command("entity")
  .description("Create a new entity")
  .requiredOption("--profile <slug>", "Profile slug (e.g. person, note, task)")
  .requiredOption("--name <name>", "Entity name")
  .option("--content <markdown>", "Long-form Markdown body, stored as the entity's linked document")
  .option("--workspace <id>", "Create in this workspace")
  .option("--props <json>", "Properties as JSON string", "{}")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { createEntity } = await import("./commands/data.js");
    await createEntity(opts);
  });

create
  .command("relation")
  .description("Create a typed relation between two entities")
  .requiredOption("--source <id>", "Source entity ID")
  .requiredOption("--target <id>", "Target entity ID")
  .requiredOption("--type <type>", "Relation type (e.g. extends, part_of, implements, governs, related_to)")
  .option("--workspace <id>", "Workspace context")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { createRelation } = await import("./commands/data.js");
    await createRelation(opts);
  });

// ─── set ──────────────────────────────────────────────────────────────────────

const set = program
  .command("set")
  .description("Update pod resources");

set
  .command("entity <id>")
  .description("Update entity properties")
  .requiredOption("--props <json>", "Properties as JSON string")
  .option("--workspace <id>", "Workspace ID (sent in PATCH body so workspace-scoped automations fire)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (id: string, opts) => {
    const { updateEntity } = await import("./commands/data.js");
    await updateEntity(id, opts);
  });

// ─── agents ───────────────────────────────────────────────────────────────────

const agents = program
  .command("agents")
  .description("Manage agent principals on your pod (one per program per computer; local keys are a cache)");

agents
  .command("list", { isDefault: true })
  .description(
    "List your agents on this pod (one per program per computer). Use --local for ~/.synap cache only."
  )
  .option("--json", "Output as JSON")
  .option("--local", "List only the local ~/.synap agent cache")
  .action(async (opts: { json?: boolean; local?: boolean }) => {
    const { agentsList } = await import("./commands/agents.js");
    await agentsList(opts);
  });

agents
  .command("add [kind]")
  .description(
    "Bring an agent into the pod: a program on this computer (claude-code, codex, hermes, … : one agent per computer), your own (--name → URL + key), or pick from this machine (no kind)"
  )
  .option("--name <name>", "Name your own agent (e.g. researcher) — prints a URL + key to paste; with an agent template's --type it only labels that program on this computer")
  .option("--template <tmpl>", "Your own agent's template: twin | assistant | custom (default: custom)")
  .option("--type <type>", "Explicit agent type (default: a slug of --name); an agent template's type (hermes, …) is that program on this computer, never a custom agent")
  .option("--workspace <id>", "Focus on one workspace (default: pod-wide)")
  .option("--project <id>", "Focus on one project (composable with --workspace)")
  .addOption(new Option("--with-mcp", "deprecated, ignored: Raycast always gets the pod's MCP server").hideHelp())
  .option("--api-key <key>", "Register a key you already hold, on this machine only (mints nothing)")
  .option("--label <label>", "Human-readable description")
  .option("--as <duty>", "Give the agent a duty of the pod's catalog, by slug or name (e.g. --as reviewer, --as \"CRM keeper\"): another agent than the engine's plain one, on this computer. List them: synap agents duties")
  .option("--duty <duty>", "The same as --as")
  .action(async (kind: string | undefined, opts) => {
    const { agentsAdd } = await import("./commands/agents.js");
    await agentsAdd(kind, opts);
  });

const duties = agents
  .command("duties")
  .description("What an agent can be for on this pod: its duties (official and its own), each with one sentence")
  .action(async () => {
    const { agentsDuties } = await import("./commands/agents.js");
    await agentsDuties();
  });

duties
  .command("add <name>")
  .description("Ask to add a duty to this pod: filed for your review with this computer's key, listed once approved")
  .requiredOption("--sentence <text>", "What it does, in one sentence")
  .option("--skills <list>", "Skills its agent loads, comma-separated slugs")
  .option("--write-mode <mode>", "The write mode it suggests at approval: ask-first | create-with-undo")
  .option("--worker", "Meant to run headless (synap worker --agent <slug>)")
  .action(async (name: string, opts: { sentence?: string; skills?: string; writeMode?: string; worker?: boolean }) => {
    const { agentsDutiesAdd } = await import("./commands/agents.js");
    await agentsDutiesAdd(name, opts);
  });

agents
  .command("adopt <job>")
  .description("Save the key this OS user already holds for an engine as the agent <job> (mints and revokes nothing)")
  .option("--from <engine>", "The engine whose key is adopted (default: claude-code)")
  .action(async (job: string, opts: { from?: string }) => {
    const { agentsAdopt } = await import("./commands/agents.js");
    await agentsAdopt(job, opts);
  });

agents
  .command("create")
  .description("Deprecated — use `synap agents add` (same flags)")
  .option("--template <tmpl>", "Agent template: twin | assistant | custom (default: custom)")
  .option("--name <name>", "Agent name (not needed for twin — auto-generated)")
  .option("--type <type>", "Agent type string for custom agents (default: matches template)")
  .option("--workspace <id>", "Focus on one workspace (default: pod-wide)")
  .option("--project <id>", "Focus on one project")
  .action(async (opts) => {
    const { agentsCreate } = await import("./commands/agents.js");
    await agentsCreate(opts);
  });

agents
  .command("rotate-key <name-or-id>")
  .description("Rotate the Hub Protocol API key for an agent (local cache only)")
  .action(async (nameOrId: string) => {
    const { agentsRotateKey } = await import("./commands/agents.js");
    await agentsRotateKey(nameOrId);
  });

agents
  .command("remove <name>")
  .alias("rm")
  .description("Remove a named agent identity (local cache only)")
  .action(async (name: string) => {
    const { agentsRemove } = await import("./commands/agents.js");
    agentsRemove(name);
  });

agents
  .command("info <name>")
  .description("Show details for a named agent identity (local cache only)")
  .option("--show-key", "Print the MCP URL and the full API key")
  .option("--snippets", "Print paste-ready configs (Claude Code, Cursor, stdio clients)")
  .action(async (name: string, opts: { showKey?: boolean; snippets?: boolean }) => {
    const { agentsInfo } = await import("./commands/agents.js");
    await agentsInfo(name, opts);
  });

// ─── agent (autonomous runner) ───────────────────────────────────────────────

const agent = program
  .command("agent")
  .description("Run autonomous agent loops against the IS, or schedule recurring goals");

agent
  .command("ask <message>")
  .description("Send one message to the workspace's deployed agent and print its reply (multi-turn: reuses one thread)")
  .option("--workspace <id|name>", "Workspace to talk to (uses active workspace/lens if omitted)")
  .option("--thread <id>", "Target an existing thread/channel id instead of the default CLI chat thread")
  .option("--new", "Start a fresh thread instead of continuing the persistent CLI chat thread")
  .option("--agent-type <type>", "Requested agent type hint (backend currently routes to the orchestrator)")
  .option("--timeout <seconds>", "How long to wait for the agent's reply (default: 90)")
  .option("--json", "Machine-readable output { ok, reply, threadId, workspaceId }")
  .option("--pod-url <url>", "Override pod URL")
  .option("--api-key <key>", "Override API key")
  .action(async (message: string, opts: Record<string, unknown>) => {
    const { agentAsk } = await import("./commands/agent-chat.js");
    await agentAsk({ ...opts, message } as Parameters<typeof agentAsk>[0]);
  });

agent
  .command("chat")
  .description("Interactive REPL conversation with the workspace's deployed agent")
  .option("--workspace <id|name>", "Workspace to talk to (uses active workspace/lens if omitted)")
  .option("--thread <id>", "Target an existing thread/channel id instead of the default CLI chat thread")
  .option("--new", "Start a fresh thread instead of continuing the persistent CLI chat thread")
  .option("--agent-type <type>", "Requested agent type hint (backend currently routes to the orchestrator)")
  .option("--timeout <seconds>", "How long to wait for each reply (default: 90)")
  .option("--pod-url <url>", "Override pod URL")
  .option("--api-key <key>", "Override API key")
  .action(async (opts: Record<string, unknown>) => {
    const { agentChat } = await import("./commands/agent-chat.js");
    await agentChat(opts as Parameters<typeof agentChat>[0]);
  });

agent
  .command("run")
  .description("Run an autonomous agent toward a goal using the Intelligence Service")
  .requiredOption("--goal <text>", "What the agent should accomplish")
  .option("--persona <type>", "researcher | assistant | developer (default: researcher)")
  .option("--model <model>", "IS model alias, e.g. synap/advanced (default: synap/advanced)")
  .option("--workspace <id>", "Workspace to store results in (uses active workspace if omitted)")
  .option("--max-steps <n>", "Max reasoning steps before auto-saving (default: 12)", parseInt)
  .option("--dry-run", "Print config without running")
  .option("--pod-url <url>", "Override pod URL")
  .option("--api-key <key>", "Override API key")
  .action(async (opts: { goal: string; persona?: string; model?: string; workspace?: string; maxSteps?: number; dryRun?: boolean; podUrl?: string; apiKey?: string }) => {
    const { agentRun } = await import("./commands/agent-run.js");
    await agentRun(opts as Parameters<typeof agentRun>[0]);
  });

agent
  .command("schedule")
  .description("Add, list, or remove recurring agent schedules")
  .option("--goal <text>", "Goal for the scheduled agent")
  .option("--name <label>", "Name for this schedule (required when adding)")
  .option("--every <interval>", "hourly | daily | weekly")
  .option("--persona <type>", "researcher | assistant | developer (default: researcher)")
  .option("--model <model>", "IS model alias (default: synap/advanced)")
  .option("--workspace <id>", "Workspace to store results in")
  .option("--run-now", "Also run immediately after creating the schedule")
  .option("--list", "List all configured schedules")
  .option("--remove <name>", "Remove a schedule by name")
  .option("--pod-url <url>", "Override pod URL")
  .option("--api-key <key>", "Override API key")
  .action(async (opts: { goal?: string; name?: string; every?: string; persona?: string; model?: string; workspace?: string; runNow?: boolean; list?: boolean; remove?: string; podUrl?: string; apiKey?: string }) => {
    const { agentSchedule } = await import("./commands/agent-run.js");
    await agentSchedule(opts as Parameters<typeof agentSchedule>[0]);
  });

agent
  .command("tick")
  .description("Check due schedules and run them — wire this to crontab: `0 * * * * synap agent tick`")
  .option("--dry-run", "Show what would run without executing")
  .option("--pod-url <url>", "Override pod URL")
  .option("--api-key <key>", "Override API key")
  .action(async (opts: { dryRun?: boolean; podUrl?: string; apiKey?: string }) => {
    const { agentTick } = await import("./commands/agent-run.js");
    await agentTick(opts);
  });

// ─── automate ───────────────────────────────────────────────────────────────
// The natural-language automation door. It stays deliberately separate from
// `automation create`, which remains the expert, explicit-DSL path.

program
  .command("automate <instruction>")
  .description("Ask the workspace agent to prepare a governed automation proposal")
  .option("--workspace <id|name>", "Workspace to use (uses active workspace/lens if omitted)")
  .option("--thread <id>", "Continue an existing agent thread/channel")
  .option("--new", "Start a fresh agent thread")
  .option("--timeout <seconds>", "How long to wait for the agent's reply (default: 90)")
  .option("--json", "Machine-readable output { ok, reply, threadId, workspaceId }")
  .option("--pod-url <url>", "Override pod URL")
  .option("--api-key <key>", "Override API key")
  .action(async (instruction: string, opts: Record<string, unknown>) => {
    const { automate } = await import("./commands/automate.js");
    await automate(instruction, opts as Parameters<typeof automate>[1]);
  });

// ─── rule ────────────────────────────────────────────────────────────────────
// The fourth door, beside `ask` (recall), `capture` (write) and `diagnose`
// (inspect): a STANDING instruction. It classifies the sentence and shows the
// reading before writing anything — and it records the rule only. Building the
// behaviour half is still `synap automate`.

const ruleCmd = program
  .command("rule [text]")
  .description("State a standing rule in plain language — classified, shown, then governed-created")
  .option("--workspace <id>", "Workspace to scope the rule to (uses active workspace if omitted)")
  .option("--pod-wide", "Scope the rule to the whole pod, ignoring the active workspace")
  .option("--yes", "Skip the one-off confirmation (never skips a clarification)")
  .option("--json", "Output raw JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (text: string | undefined, opts) => {
    const { rule } = await import("./commands/rule.js");
    await rule(text ?? "", opts);
  });

ruleCmd
  .command("list")
  .description("List rules with their intent, scope, and whether a behaviour is attached")
  .option("--workspace <id>", "Filter by workspace")
  .option("--json", "Output raw JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { ruleList } = await import("./commands/rule.js");
    await ruleList(opts);
  });

// ─── automation ──────────────────────────────────────────────────────────────

function collect(val: string, prev: string[]) { return [...prev, val]; }

const automation = program
  .command("automation")
  .description("Create, manage, and inspect pod automations");

automation
  .command("list")
  .description("List automations on the pod")
  .option("--workspace <id>", "Filter by workspace")
  .option("--status <status>", "Filter by status (active|draft|paused|error)")
  .option("--json", "Output raw JSON")
  .action(async (opts) => {
    const { automationList } = await import("./commands/automation.js");
    await automationList(opts);
  });

automation
  .command("describe <id>")
  .description("Show full details of an automation")
  .option("--workspace <id>")
  .option("--json")
  .action(async (id: string, opts) => {
    const { automationDescribe } = await import("./commands/automation.js");
    await automationDescribe(id, opts);
  });

automation
  .command("create")
  .description("Create an automation (quick flags or --from file.yaml)")
  .option("--name <name>", "Automation name (required in quick mode)")
  .option("--trigger <spec>", "event:<pattern> | cron:<expr> | webhook | manual")
  .option("--filter <kv>", "key=value filter (event triggers, repeatable)", collect, [])
  .option("--action <type>", "notify | channel-message | none (default: none)")
  .option("--message <text>", "Message content for notify/channel-message")
  .option("--channel <id>", "Channel ID for channel-message action")
  .option("--status <status>", "draft (default) | active")
  .option("--description <text>", "Description")
  .option("--workspace <id>", "Workspace ID")
  .option("--from <file>", "Create from YAML/JSON file instead of flags")
  .action(async (opts) => {
    const { automationCreate } = await import("./commands/automation.js");
    await automationCreate(opts);
  });

automation
  .command("update <id>")
  .description("Edit an automation: its steps, trigger, name, description or status (an agent key's edit is proposed)")
  .option("--from <file>", "YAML/JSON with what changes (create --from's shape; flowDefinition replaces the steps whole)")
  .option("--name <name>", "New name")
  .option("--description <text>", "New description")
  .option("--status <status>", "draft | paused | active (active asks to turn it on)")
  .option("--reason <text>", "Why: shown to the person who reviews the change")
  .option("--workspace <id>", "The automation's workspace")
  .option("--json", "Output raw JSON")
  .action(async (id: string, opts) => {
    const { automationUpdate } = await import("./commands/automation.js");
    await automationUpdate(id, opts);
  });

automation
  .command("enable <id>")
  .description("Activate an automation")
  .option("--workspace <id>")
  .action(async (id: string, opts) => {
    const { automationEnable } = await import("./commands/automation.js");
    await automationEnable(id, opts);
  });

automation
  .command("disable <id>")
  .description("Pause an automation")
  .option("--workspace <id>")
  .action(async (id: string, opts) => {
    const { automationDisable } = await import("./commands/automation.js");
    await automationDisable(id, opts);
  });

automation
  .command("delete <id>")
  .description("Delete an automation")
  .option("--workspace <id>")
  .option("--force", "Skip confirmation prompt")
  .action(async (id: string, opts) => {
    const { automationDelete } = await import("./commands/automation.js");
    await automationDelete(id, opts);
  });

automation
  .command("schema")
  .description("Fetch the automation DSL schema from the pod (AI context)")
  .option("--write-context [path]", "Write markdown context file for Claude Code")
  .option("--json", "Output raw JSON instead of formatted markdown")
  .action(async (opts) => {
    const { automationSchema } = await import("./commands/automation.js");
    await automationSchema(opts);
  });

// ─── graph ────────────────────────────────────────────────────────────────────

program
  .command("graph")
  .description("Low-level BFS graph traversal from an entity (prefer `synap ask` — graph is one of its signals)")
  .requiredOption("--entity <id>", "Start entity ID")
  .option("--depth <n>", "Traversal depth (max 3)", "2")
  .option("--json", "Raw JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { graphTraverse } = await import("./commands/graph.js");
    await graphTraverse(opts);
  });

// ─── centrality ────────────────────────────────────────────────────────────────
// Window onto the Phase-3 PageRank centrality signal (entity_centrality):
// see if it has populated, and trigger a recompute on demand.

const centrality = program
  .command("centrality")
  .description("Inspect PageRank centrality (entity_centrality) and trigger a recompute");

centrality
  .command("status", { isDefault: true })
  .description("Show whether PageRank centrality has populated + the top central entities")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { centralityStatus } = await import("./commands/centrality.js");
    await centralityStatus(opts);
  });

centrality
  .command("recompute")
  .description("Enqueue a PageRank centrality recompute (runs in the background)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { centralityRecompute } = await import("./commands/centrality.js");
    await centralityRecompute(opts);
  });

// ─── events ───────────────────────────────────────────────────────────────────

program
  .command("events")
  .description("Show event chain for an entity or recent pod events")
  .option("--entity <id>", "Filter by entity ID (subjectId)")
  .option("--limit <n>", "Number of events", "20")
  .option("--json", "Raw JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { listEvents } = await import("./commands/events.js");
    await listEvents(opts);
  });

// ─── view ─────────────────────────────────────────────────────────────────────

const view = program
  .command("view")
  .description("Manage views");

view
  .command("create")
  .description("Create a view (table, kanban, bento, …)")
  .requiredOption("--type <type>", "View type: table|kanban|bento|list|grid|gallery|calendar|masonry|flow|matrix|branch_tree|whiteboard")
  .option("--profile <slug>", "Entity profile to display (passed as profileId)")
  .option("--name <name>", "View name")
  .option("--workspace <id>", "Workspace ID")
  .option("--for <kind:id>", "Make the view for one object, e.g. entity:<id>: the view and its link land in one act (a surface on it; see synap surfaces)")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { viewCreate } = await import("./commands/view.js");
    await viewCreate(opts);
  });

view
  .command("list", { isDefault: true })
  .description("List views in the active workspace")
  .option("--type <type>", "Filter by view type (e.g. whiteboard, kanban, calendar)")
  .option("--workspace <id>", "Workspace ID")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { viewList } = await import("./commands/view.js");
    await viewList(opts);
  });

view
  .command("arrange <viewId>")
  .description("Replace the cell arrangement of a bento view")
  .option("--file <path>", "JSON file containing the cell layout (array or { widgets: [...] })")
  .option("--workspace <id>", "Workspace ID")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Examples:
  synap view arrange <viewId> --file layout.json
  echo '[{"id":"w1","kind":"widget","x":0,"y":0,"w":6,"h":4}]' | synap view arrange <viewId>

Layout format (array of bento cells; "widget" is the wire name of a plain cell):
  [{ "id": "<cellId>", "kind": "widget|view|entity", "x": 0, "y": 0, "w": 6, "h": 4, "config": {} }]
  `)
  .action(async (viewId: string, opts) => {
    const { viewArrange } = await import("./commands/view.js");
    await viewArrange(viewId, opts);
  });

// ─── explain ──────────────────────────────────────────────────────────────────

program
  .command("explain [topic]")
  .description("Full capability map — what Synap can do and how (no network required)")
  .action(async (topic?: string) => {
    const { explain } = await import("./commands/explain.js");
    await explain({ topic });
  });

// ─── open ─────────────────────────────────────────────────────────────────────

program
  .command("open <kind-or-id> [id]")
  .description("Open in the Synap desktop app. Use: open <kind> <id> or open <id> (auto-resolves type)")
  .option("--surface <surfaceId>", "Open the object on one surface attached to it (needs <kind> <id>; list them with synap surfaces)")
  .action(async (kindOrId: string, id: string | undefined, opts: { surface?: string }) => {
    const { openCommand } = await import("./commands/open.js");
    await openCommand(kindOrId, id, opts);
  });

// ─── surfaces ─────────────────────────────────────────────────────────────────

program
  .command("surfaces <kind> <id>")
  .description("Every surface one object carries: views, documents, bentos, cells and pages anchored to it")
  .option("--workspace <id>", "Read in this workspace")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
<kind>: entity | profile | workspace | project | track | playbook | session (a profile also by its slug).
A store the pod could not read is listed as "unavailable": that is not "nothing there".

Examples:
  synap surfaces entity <id>
  synap surfaces profile task --json
  synap open entity <id> --surface <surfaceId>
  `)
  .action(async (kind: string, id: string, opts) => {
    const { surfacesList } = await import("./commands/surfaces.js");
    await surfacesList(kind, id, opts);
  });

// ─── doc ──────────────────────────────────────────────────────────────────────

const doc = program
  .command("doc")
  .description("Create and update documents on the pod (markdown, or an html page)");

doc
  .command("create")
  .description("Create a new document: markdown, or an html page pod admin runs")
  .requiredOption("--title <title>", "Document title")
  .option("--content <text>", "Content (inline)")
  .option("--file <path>", "Read content from a file (.html / .htm means --type html)")
  .option(
    "--type <type>",
    "markdown (default) or html: a page pod admin runs at /open/<id> in an isolated frame (inline only, no CDN, at most 2 MB)"
  )
  .option("--workspace <id>", "Workspace to create the document in")
  .option("--for <kind:id>", "Make the document for one object, e.g. entity:<id>: the document and its link land in one act (a surface on it; see synap surfaces)")
  .option("--open", "Open in the Synap desktop app after creation")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Examples:
  synap doc create --title "My Notes" --content "# Hello"
  synap doc create --title "My Notes" --file ./notes.md --open
  echo "# Draft" | synap doc create --title "Draft"
  synap doc create --title "Weekly report" --file ./report.html
  synap doc create --title "Brief" --file ./brief.md --for entity:<id>
  `)
  .action(async (opts) => {
    const { docCreate } = await import("./commands/doc.js");
    await docCreate(opts);
  });

doc
  .command("update <documentId>")
  .description("Update a document: one passage (--replace), one section (--section), one block of an HTML page (--block), or the whole body. Passage, section and block edits apply at once when your rules allow; an agent rewriting more than half of the text is reviewed.")
  .option("--content <text>", "New content (inline): the whole body, or the section or block")
  .option("--file <path>", "Read the new content from a file. Without --section or --block it rewrites the whole document")
  .option("--replace <old>", "Replace this exact passage (must occur once); repeat with --with for more", (v: string, all: string[] = []) => [...all, v])
  .option("--with <new>", "The text that replaces the --replace passage", (v: string, all: string[] = []) => [...all, v])
  .option("--block <id>", "Write ONE block of an HTML page by its data-block-id (content = the element's outer HTML)")
  .option("--section <id>", "Write ONE section by id (content = the section body) instead of the whole document")
  .option("--section-title <title>", "The section heading (required with --section)")
  .option("--base-revision <n>", "The revision you read; refused if the document changed since")
  .option("--open", "Open in the Synap desktop app after update")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Examples:
  synap doc update <id> --replace "ships Friday" --with "ships Monday"
  synap doc update <id> --section risks --section-title "Risks" --file ./risks.md
  synap doc update <id> --block summary --file ./summary.html
  synap doc update <id> --file ./notes.md        # whole rewrite
  cat notes.md | synap doc update <id>           # whole rewrite
  `)
  .action(async (documentId: string, opts) => {
    const { docUpdate } = await import("./commands/doc.js");
    await docUpdate(documentId, opts);
  });

doc
  .command("reference <url>")
  .description("Create an external reference document (points at a URL — no bytes stored)")
  .requiredOption("--title <title>", "Document title")
  .option("--workspace <id>", "Workspace to create the reference in")
  .option("--open", "Open in the Synap desktop app after creation")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Examples:
  synap doc reference https://example.com/spec --title "Vendor spec"
  `)
  .action(async (url: string, opts) => {
    const { docReference } = await import("./commands/doc.js");
    await docReference(url, opts);
  });

// ─── cell ─────────────────────────────────────────────────────────────────────

const cell = program
  .command("cell")
  .description("Define and bundle frame cells for the Synap runtime");

cell
  .command("define")
  .description("Create or update a frame cell on the pod from ESM source")
  .requiredOption("--name <name>", "Cell display name")
  .option("--file <path>", "ESM source file (or pipe stdin)")
  .option("--type-key <key>", "Explicit typeKey (default: generated:<slug>)")
  .option(
    "--deps <json>",
    'Dependency map JSON. Leave it out: the frame refuses runtime deps, so bundle libraries with `synap cell build` instead'
  )
  .option(
    "--view-types <list>",
    'Comma-separated view types this cell can render as a VIEW RENDERER, e.g. "list,table,kanban". Omit to leave an existing affinity untouched; pass "" to clear it'
  )
  .option(
    "--content-kind <kind>",
    "What this cell renders — entity-detail | entity-card | entity-profile | collection | widget (default: widget, the wire value of a plain cell: placeable, but never offered as a profile renderer)"
  )
  // NOT "omit for pod-wide": `cell.ts` resolves `opts.workspace ?? cfg.workspaceId`,
  // and `cfg.workspaceId` is the resolved lens (session › directory › env ›
  // profile default). Omitting therefore scopes the cell to whatever workspace
  // your lens currently points at — which is pod-wide ONLY when nothing resolves.
  // Verified 2026-09-05: run from a directory with no `.synap/lens.json` and the
  // cell silently lands in the pod profile's default workspace.
  .option(
    "--workspace <id>",
    "Workspace to scope the cell to (default: your active workspace lens — run `synap lens` to see it)"
  )
  .option("--description <text>", "Short description")
  .option("--open", "Open in the Synap desktop app after define")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Without --view-types / --content-kind a cell installs cleanly but can never be
PICKED as a view or profile renderer — it is only placeable on a bento.

Examples:
  synap cell define --name "Revenue Chart" --file ./chart.js
  synap cell define --name "Deal Board" --file ./board.js --view-types kanban,table --content-kind collection
  synap cell define --name "Contact Page" --file ./contact.js --content-kind entity-detail
  cat chart.js | synap cell define --name "Revenue Chart"
  `)
  .action(async (opts) => {
    const { cellDefine } = await import("./commands/cell.js");
    await cellDefine(opts);
  });

cell
  .command("build <entry>")
  .description("Bundle a multi-file cell/app into a single ESM module the runtime expects")
  .option("--out <file>", "Output file path (default: <entry>.bundle.js)")
  .option(
    "--bundle-deps",
    "Inline every third-party library into the cell (the default; kept for older scripts). react, react-dom, the JSX runtimes, @synap/kit and @synap/view-sdk stay external: the host provides them"
  )
  .option(
    "--no-bundle-deps",
    "Keep third-party imports external and emit them as a deps map. The web and desktop frames refuse such a cell"
  )
  .option("--self-contained", 'Build ONE complete HTML document (React, CSS, brand fonts inlined; nothing external) — the code of a rendererType "mcp-app" cell')
  .option("--fonts", "With --self-contained: require the inlined brand fonts (default: include when @synap-core/design-tokens resolves)")
  .option("--no-fonts", "With --self-contained: skip the inlined brand fonts")
  .option("--define", "Chain into cell define after bundling (requires --name)")
  .option("--name <name>", "Cell name (required with --define)")
  .option("--type-key <key>", "Explicit typeKey (used with --define)")
  .option(
    "--deps <json>",
    "Override the emitted deps map (JSON). The frame refuses runtime deps; leave it out"
  )
  .option("--view-types <list>", 'Comma-separated view-renderer affinity (used with --define), e.g. "list,table"')
  .option("--content-kind <kind>", "entity-detail | entity-card | entity-profile | collection | widget (= a plain cell; used with --define)")
  .option("--workspace <id>", "Workspace (used with --define)")
  .option("--description <text>", "Description (used with --define)")
  .option("--open", "Open in browser after define (used with --define)")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .addHelpText("after", `
Output: a single ESM file.

The frame loads no code from the network (no CDN, no esm.sh). It provides only
react, react-dom, the JSX runtimes, @synap/kit and @synap/view-sdk, resolved by the host; those
stay external. Every other library (recharts, d3, three, …) is bundled into the
cell, so the deps map is empty. That is the default, and it is the only shape
the web and desktop frames accept. Leave \`deps\` empty; --no-bundle-deps
exists only for a host that resolves imports itself and the frame refuses it.

Examples:
  synap cell build ./src/chart.tsx --out ./dist/chart.js
  synap cell build ./src/chart.tsx --out ./dist/chart.js --define --name "Revenue Chart"
  `)
  .action(async (entry: string, opts) => {
    const { cellBuild } = await import("./commands/cell.js");
    await cellBuild(entry, opts);
  });

// ─── artifact ─────────────────────────────────────────────────────────────────

const artifact = program
  .command("artifact")
  .description("Retired: an HTML artifact is an html document now (synap doc create --type html)");

artifact
  .command("create")
  .description("Retired alias of `synap doc create --type html --file <file>`: makes an html document (to define a cell from source: synap cell define)")
  .requiredOption("--html <file>", "HTML file to upload")
  .option("--name <name>", "Document title (default: filename)")
  .option("--workspace <id>", "Workspace context")
  .option("--open", "Open in the Synap desktop app after creation")
  .option("--json", "JSON output")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { artifactCreate } = await import("./commands/artifact.js");
    await artifactCreate(opts);
  });

// ─── connect (top-level shorthand) ───────────────────────────────────────────

program
  .command("connect-service [service]")
  .description("Connect an external service (Google, GitHub, Notion, Linear, Slack, …)")
  .option("--workspace <id>", "Workspace context")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (service: string | undefined, opts) => {
    const { toolsConnect } = await import("./commands/tools.js");
    await toolsConnect(service, opts);
  });

// ─── tools ──────────────────────────────────────────────────────────────────

const tools = program
  .command("tools")
  .description("Install, check and remove a capability's tool on this computer (connect/sync/disconnect/schema: deprecated, use `synap cap`)");

// Computer tools (plan b647769e, decision 168f34db): run ON the computer, the
// steps the capability declares for this OS, recorded on the pod. See
// src/commands/computer-tools.ts.
tools
  .command("list")
  .description("List the tools the pod records on this computer, with their state and last check")
  .option("--json", "Output as JSON")
  .action(async (opts: { json?: boolean }) => {
    const { toolsListCommand } = await import("./commands/computer-tools.js");
    await toolsListCommand(opts);
  });

const toolStepOptions = (c: Command) =>
  c
    .option("--dry-run", "Print the steps and the check for this computer; run and record nothing")
    .option("--manifest <file>", "Read the capability from this manifest file instead of the catalog")
    .option("--computer <name>", "This computer's name (or `this`); another computer is refused: run it there")
    .option("--session <id>", "The pod session this install belongs to (recorded with the result)")
    .option("--json", "Output as JSON");

toolStepOptions(
  tools
    .command("install <capability>")
    .description("Install a capability's tool on this computer with its declared steps, check it works, record it on the pod")
    .option("--skip-models", "Skip model downloads (the tool fetches its model on first use)")
).action(async (slug: string, opts: import("./commands/computer-tools.js").ToolsCommandOpts) => {
  const { toolsInstallCommand } = await import("./commands/computer-tools.js");
  await toolsInstallCommand(slug, opts);
});

toolStepOptions(
  tools.command("verify <capability>").description("Check a capability's tool works on this computer and record the version it reports")
).action(async (slug: string, opts: import("./commands/computer-tools.js").ToolsCommandOpts) => {
  const { toolsVerifyCommand } = await import("./commands/computer-tools.js");
  await toolsVerifyCommand(slug, opts);
});

toolStepOptions(
  tools.command("remove <capability>").description("Remove a capability's tool from this computer (downloaded models are kept) and record it")
).action(async (slug: string, opts: import("./commands/computer-tools.js").ToolsCommandOpts) => {
  const { toolsRemoveCommand } = await import("./commands/computer-tools.js");
  await toolsRemoveCommand(slug, opts);
});

tools
  .command("connect <service>")
  .description("Connect a credential to a tool (OAuth via the connection broker, or vault)")
  .option("--workspace <id>", "Workspace context")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (service: string | undefined, opts) => {
    const { toolsConnect } = await import("./commands/tools.js");
    await toolsConnect(service, opts);
  });

tools
  .command("sync <provider>")
  .description("Trigger a manual sync for a connected tool")
  .option("--workspace <id>", "Workspace context")
  .action(async (provider: string, opts) => {
    const { toolsSync } = await import("./commands/tools.js");
    await toolsSync(provider, opts);
  });

tools
  .command("disconnect <provider>")
  .description("Revoke a tool's connection")
  .option("--workspace <id>", "Workspace context")
  .option("--force", "Skip confirmation")
  .action(async (provider: string, opts) => {
    const { toolsDisconnect } = await import("./commands/tools.js");
    await toolsDisconnect(provider, opts);
  });

tools
  .command("schema")
  .description("Fetch tool schema and supported providers (AI context)")
  .option("--write-context [path]", "Write to .claude/TOOLS_CONTEXT.md")
  .option("--json", "Output raw JSON instead of formatted markdown")
  .action(async (opts) => {
    const { toolsSchema } = await import("./commands/tools.js");
    await toolsSchema(opts);
  });

// ─── pod — unified pod-configuration view ─────────────────────────────────────
// `market installed` shows what packages are installed; `pod` answers the
// bigger question: what does the WHOLE pod look like — every workspace with
// its provenance (marketplace/composed/ad-hoc/orphan), pod-wide vs
// per-workspace capabilities/automations/playbooks, and the give/need feed
// links between workspaces. Read surface for GET /api/hub/pod/config.
const podCmd = program
  .command("pod")
  .description("Show the whole configured pod — workspaces (with provenance), capabilities/automations/playbooks, and feed links")
  .option("--json", "Output the full structured graph as JSON")
  .option("--orphans", "Only show orphan/ad-hoc workspaces and their template-match suggestions")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts) => {
    const { pod } = await import("./commands/pod.js");
    await pod(opts);
  });

podCmd
  .command("adopt <workspaceNameOrId>")
  .description("Link an orphan/ad-hoc workspace (by name or id) to a matching template — makes it version-tracked")
  .requiredOption("--template <slug>", "The template slug to adopt this workspace into")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (workspaceNameOrId: string, _opts, cmd) => {
    // `--json` collides with the parent `pod` command's own `--json` — same
    // gap `market install` has (see its comment). Merge across the chain.
    const opts = cmd.optsWithGlobals();
    const { podAdopt } = await import("./commands/pod.js");
    await podAdopt(workspaceNameOrId, opts);
  });

// ─── vendor — the author's publisher profile ─────────────────────────────────
// Attribution is write-time-only at the CP: a package published before a vendor
// exists is orphaned from its author forever. See src/commands/vendor.ts.
const vendor = program
  .command("vendor")
  .description("Your marketplace publisher profile (what packages are attributed to)");

vendor
  .command("create <slug>")
  .description("Create your publisher profile — do this BEFORE your first publish")
  .option("--name <name>", "Display name (defaults to a title-cased slug)")
  .option("--description <text>", "Short description of you or your studio")
  .option("--website <url>", "Website URL (must be a full URL)")
  .option("--json", "Output as JSON")
  .action(async (slug: string, _opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { vendorCreate } = await import("./commands/vendor.js");
    await vendorCreate(slug, opts);
  });

vendor
  .command("show")
  .description("Show whether you have a publisher profile")
  .option("--json", "Output as JSON")
  .action(async (_opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { vendorShow } = await import("./commands/vendor.js");
    await vendorShow(opts);
  });

// ─── market — discover + install ANY package type ────────────────────────────
// launch is workspace-first (bundled, offline); market reaches every CP package
// type (capability/skill/workflow/view/cell/workspace), public or private.
const market = program
  .command("market")
  .description("Browse + install packages (workspaces, capabilities, skills, workflows, views, cells) into a project")
  .option("--list", "List and exit (the default action)")
  .option("--search <query>", "Filter by name/description/slug")
  .option("--type <type>", "Filter by package type (workspace|capability|skill|workflow|view|cell)")
  .option("--json", "Output as JSON")
  .action(async (opts) => {
    const { market: marketBrowse } = await import("./commands/market.js");
    await marketBrowse(opts);
  });

market
  .command("install <slug>")
  .description("Install a package by slug into a project — workspaces install now; other types route you to the right surface")
  .option("--project <id>", "Optionally tag the seeded entities to a project (installs are pod-wide by default)")
  .option("--workspace <id>", "Acting workspace (UUID) a workflow/automation package is added to (required for that kind; defaults to your active lens). Ignored for pod-wide kinds")
  .option("--onto <workspaceId>", "Reconcile this template ONTO an existing workspace (additive) instead of creating a new one")
  .option("--dry-run", "Preview the create path write-free — report would-create / reuse / conflicts, install nothing")
  .option("--timeout <seconds>", "How long to wait for the apply to finish (default: 120)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (slug: string, _opts, cmd) => {
    // `--json` collides with the parent `market` command's own `--json` —
    // commander then attributes the flag's VALUE to the parent's
    // `_optionValues`, leaving this action's own `opts` argument `{}` for it
    // (a real, pre-existing gap: `market install <slug> --json` silently fell
    // back to human output). `optsWithGlobals()` walks the whole command
    // chain and merges regardless of which level actually captured the flag.
    const opts = cmd.optsWithGlobals();
    const { marketInstall } = await import("./commands/market.js");
    await marketInstall(slug, opts);
  });

market
  .command("update [slugs...]")
  .description(
    "Check installed packages for drift against the catalog, and re-apply the ones that are stale (all with --yes, specific ones with explicit slugs)"
  )
  .option("--yes", "Apply every available update without prompting (no slugs required), agreeing to every data change it lists")
  .option("--accept-data-changes <opKeys>", "Agree to exactly these data changes (comma-separated opKeys from the preview)")
  .option("--dry-run", "Force the preview path — never apply, even with --yes")
  .option("--timeout <seconds>", "How long to wait for each package's apply to finish (default: 120)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (slugs: string[] | undefined, _opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketUpdate } = await import("./commands/market.js");
    await marketUpdate(slugs && slugs.length > 0 ? slugs : undefined, opts);
  });

market
  .command("installed")
  .description("List packages installed on this pod — a pure read, no writes (pairs with 'market update' to check drift)")
  .option("--outdated", "Only show packages with an update available")
  .option("--tree", "Show the composition graph — package → templates → resulting workspaces, marking shared nodes")
  .option("--layers", "Show the composition graph as a flat DAG — one row per slug, bedrock-first, with true fan-in counts")
  .option("--json", "Output as JSON")
  .action(async (_opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketInstalled } = await import("./commands/market.js");
    await marketInstalled(opts);
  });

market
  .command("workspaces")
  .description("List your workspaces with their template-attachment status — find the one that isn't attached yet (pure read)")
  .option("--unattached", "Only show workspaces that need attention (unattached or missing a version stamp)")
  .option("--json", "Output as JSON")
  .action(async (_opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketWorkspaces } = await import("./commands/market.js");
    await marketWorkspaces(opts);
  });

market
  .command("attach <workspaceId>")
  .description("Reconcile a marketplace template onto an existing workspace + version-stamp it — how you relink a workspace installed before the marketplace")
  .option("--slug <slug>", "Template to attach (inferred from the workspace's existing attachment or domain when omitted)")
  .option("--project <id>", "Optionally tag the reconciled entities to a project")
  .option("--timeout <seconds>", "How long to wait for the apply to finish (default: 120)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (workspaceId: string, _opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketAttach } = await import("./commands/market.js");
    await marketAttach(workspaceId, opts);
  });

// ── `synap templates` — the ONE home for workspace ↔ template health ─────────
// Consolidates `market update`/`workspaces`/`installed`: one grouped, action-
// ranked view where an UNATTACHED workspace is visible (it wasn't in `update`),
// with a suggested template and a one-word attach. The `market *` subcommands
// still work — this is the front door, not a breaking rename.
const templates = program
  .command("templates")
  .description("See every workspace's template status (attached, drifted, or unattached) and connect them — the one home for template health")
  .option("--needs-attention", "Show only workspaces that need action (drifted / unstamped / unattached-with-suggestion)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (_opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { marketTemplates } = await import("./commands/market.js");
    await marketTemplates(opts);
  });

templates
  .command("attach <workspace>")
  .description("Connect a workspace (by NAME or id) to a template — suggests the right one so you don't guess a slug")
  .option("--slug <slug>", "Force a specific template instead of the suggestion")
  .option("--yes", "Accept a confident (domain-match) suggestion without prompting — for scripts")
  .option("--project <id>", "Optionally tag the reconciled entities to a project")
  .option("--timeout <seconds>", "How long to wait for the apply to finish (default: 120)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (workspace: string, _opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { templatesAttach } = await import("./commands/market.js");
    await templatesAttach(workspace, opts);
  });

templates
  .command("update [slugs...]")
  .alias("updates")
  .description("Apply template updates — 'update all' (or --yes) for every drifted workspace, or name specific slugs. Bare 'update' previews what's available.")
  .option("--yes", "Apply every available update without prompting, agreeing to every data change it lists")
  .option("--accept-data-changes <opKeys>", "Agree to exactly these data changes (comma-separated opKeys from the preview)")
  .option("--dry-run", "Preview only — never apply")
  .option("--timeout <seconds>", "How long to wait for each apply (default: 120)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (slugs: string[] | undefined, _opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    // `update all` reads more naturally than `--yes` and is what people type —
    // treat the literal word "all" as "apply every available update". It is NOT
    // `--yes`: data changes still need the person's agreement (asked, or flagged).
    const wantsAll = !!slugs?.some((s) => s.toLowerCase() === "all");
    const explicit = (slugs ?? []).filter((s) => s.toLowerCase() !== "all");
    const { marketUpdate } = await import("./commands/market.js");
    await marketUpdate(
      explicit.length > 0 ? explicit : undefined,
      wantsAll ? { ...opts, all: true } : opts
    );
  });

templates
  .command("retire <target>")
  .description("Move a retired template's space into its replacement (by template slug, workspace name or id). Shows the plan, asks, then moves through the pod — never deletes.")
  .option("--dry-run", "Show the plan only — move nothing")
  .option("--yes", "Move without asking (for scripts)")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (target: string, _opts, cmd) => {
    const opts = cmd.optsWithGlobals();
    const { templatesRetire } = await import("./commands/templates-retire.js");
    await templatesRetire(target, opts);
  });

// ── Authoring loop: scaffold → validate → publish → unpublish ────────────────

market
  .command("scaffold <slug>")
  .description("Write a minimal valid <slug>.template.yaml to edit in place (refuses to overwrite)")
  // This list MUST equal `SCAFFOLDABLE_KINDS` (src/lib/kind-package.ts). It is
  // written out rather than imported because index.ts keeps its eager module
  // graph to commander + one lib — importing kind-package.ts here would pull
  // `yaml` into the startup path of every `synap` invocation. What keeps the two
  // honest is `test/scaffold-kind-help-parity.test.ts`, which source-scans both.
  //
  // It advertised `skill` — which `marketScaffold` refuses, since the CP package
  // schema has no standalone slot for one — and omitted `workflow`, which
  // `market validate` has always accepted. A help string that offers a refused
  // option and hides a working one is the documented-loop defect class.
  .option(
    "--kind <kind>",
    "Scaffold a standalone package instead of a workspace template: cell, view, workflow, capability, skill, renderer-bundle",
  )
  .option("--json", "Output as JSON")
  .action(async (slug: string, _opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketScaffold } = await import("./commands/market-authoring.js");
    await marketScaffold(slug, opts);
  });

market
  .command("validate <file>")
  .description("Validate a local template file against the shared template validator — fast author feedback")
  .option("--json", "Output the validator result as JSON")
  .action(async (file: string, _opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketValidate } = await import("./commands/market-authoring.js");
    await marketValidate(file, opts);
  });

market
  .command("publish [targets...]")
  .description("Validate then publish a template (or a standalone cell/view package) to the marketplace (private by default) — pass a file, --from-workspace <id>, or --from-project <id>. Non-official publish never uses the synap-official vendor. --official [slug...] republishes the official catalog from the monorepo checkout: owner only, for an emergency republish; CI normally publishes on every push to app-bases main (alias of `synap catalog publish --official --kind workspace`)")
  .option("--official", "Emergency republish of the OFFICIAL Synap catalog (all templates, or the named slugs) from the monorepo checkout — owner only (a `synap login` session that owns the synap-official vendor); CI normally publishes on every push to app-bases main; previews and asks first")
  .option("--templates-dir <dir>", "With --official: path to the catalog package — synap-app/packages/catalog or workspace-templates (default: found by walking up from cwd)")
  .option("--dry-run", "With --official: preview what would change against the live catalog, publish nothing")
  .option("--yes", "With --official: skip the confirmation prompt")
  .option("--public", "Publish as PUBLIC (default is private)")
  .option("--private", "Publish as private (the default — stated explicitly)")
  .option("--from-workspace <id>", "Serialize a live workspace into a template and publish it (instead of a file)")
  .option("--from-project <id>", "Serialize a live project's used workspaces into a suite package (tags: suite, require deps) and publish it")
  .option("--price <usd>", "Stamp pricingModel=one_time + priceUsd (dollars→cents). Settlement/Stripe is not this wave — columns only.")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override (for --from-workspace / --from-project)")
  .option("--api-key <key>", "API key override (for --from-workspace / --from-project)")
  // Default ON for a cell package's `codeFile` resolution — see `cell build
  // --bundle-deps`'s doc comment for why: a published cell's `deps` map is
  // otherwise resolved over the network at RUNTIME, so the artifact reviewed at
  // publish time isn't what actually executes. `synap cell build` bundles by
  // default too (the frame accepts nothing else).
  .option("--no-bundle-deps", "Publish a cell's codeFile with external third-party imports instead of bundling them in (default: bundled). The web and desktop frames refuse an unbundled cell")
  .action(async (targets: string[] | undefined, _opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const args = targets ?? [];
    if (opts.official) {
      const { marketPublishOfficial } = await import("./commands/market-official.js");
      process.exitCode = await marketPublishOfficial(args, opts);
      return;
    }
    const { nonOfficialUsageError } = await import("./commands/market-official.js");
    const usage = nonOfficialUsageError(args, opts);
    if (usage) {
      console.error(`  ✗ ${usage}`);
      process.exitCode = 2;
      return;
    }
    const { marketPublish } = await import("./commands/market-authoring.js");
    await marketPublish(args[0], opts);
  });

market
  .command("unpublish <slug>")
  .description("Flip a published package back to private (owner only)")
  .option("--json", "Output as JSON")
  .action(async (slug: string, _opts, cmd) => {
    // Same parent/child `--json` collision as `market install` — see its comment.
    const opts = cmd.optsWithGlobals();
    const { marketUnpublish } = await import("./commands/market-authoring.js");
    await marketUnpublish(slug, opts);
  });

// ─── catalog ──────────────────────────────────────────────────────────────────
// The team's ONE door to the official catalog (every installable kind). Thin
// wiring: `runCatalog` (commands/catalog.ts) calls the ONE catalog lib in the
// monorepo checkout. `market publish --official` is its alias (kind workspace).

const catalog = program
  .command("catalog")
  .description("Validate, diff and publish the OFFICIAL template catalog (workspaces, capabilities, skills, packs, automations, views) from the monorepo checkout; CI publishes it on every push to app-bases main");

for (const verb of ["validate", "diff", "publish"] as const) {
  const sub = catalog
    .command(`${verb} [slugs...]`)
    .description(
      verb === "validate"
        ? "Validate the catalog (per-kind schema, cross-kind refs, goal grammar, duplicates) — offline"
        : verb === "diff"
          ? "Show what would change against the live control-plane catalog (new / changed / unchanged)"
          : "Validate, preview the diff, confirm, then publish to the control plane — owner only, for an emergency republish; CI normally publishes on every push to app-bases main (--official + a `synap login` session that owns synap-official)",
    )
    .option("--kind <kind>", `Only this kind: ${CATALOG_KINDS.join(" | ")}`)
    .option("--catalog-dir <dir>", "Path to the catalog package (default: found by walking up from cwd)")
    .option("--json", "Output as JSON");
  if (verb === "publish") {
    sub
      .option("--official", "Publish as the synap-official vendor (required)")
      .option("--dry-run", "Preview the diff only — publish nothing")
      .option("--yes", "Skip the confirmation prompt");
  }
  sub.action(async (slugs: string[] | undefined, opts) => {
    const { runCatalog } = await import("./commands/catalog.js");
    process.exitCode = await runCatalog(verb, slugs ?? [], opts);
  });
}

// ─── capability ───────────────────────────────────────────────────────────────

const capability = program
  .command("capability")
  .alias("cap")
  .description("The one capability-first root: list, add, enable, connect, show, run a capability pack");

capability
  .command("list")
  .description("List capabilities — one row per pack, with status, connection, and verbs")
  .option("--json", "Output as JSON")
  .option("--workspace <id>", "Workspace context")
  .action(async (opts) => {
    const { capabilityList } = await import("./commands/capability.js");
    await capabilityList(opts);
  });

capability
  .command("add [name]")
  .description("Install a capability from the catalog — omit the name to pick from a list")
  .option("--workspace <id>", "Workspace context")
  .action(async (name: string | undefined, opts) => {
    const { capabilityAdd } = await import("./commands/capability.js");
    await capabilityAdd(name, opts);
  });

capability
  .command("create [file]")
  .description("Create a capability from a JSON definition (file path, or pipe JSON via stdin)")
  .option("--workspace <id>", "Workspace context")
  .action(async (file: string | undefined, opts) => {
    const { capabilityCreate } = await import("./commands/capability.js");
    await capabilityCreate(file, opts);
  });

capability
  .command("rm <ids...>")
  .alias("remove")
  .description("Remove capability container(s) by id or name — member tools/skills untouched")
  .option("--workspace <id>", "Workspace context")
  .option("--force", "Skip the confirmation prompt")
  .action(async (ids: string[], opts) => {
    const { capabilityRemove } = await import("./commands/capability.js");
    await capabilityRemove(ids, opts);
  });

capability
  .command("enable [name]")
  .description("Turn on a capability — omit the name to pick from a list; ensures its connection, then pick which verbs it can do")
  .option("--workspace <id>", "Workspace context")
  .action(async (name: string | undefined, opts) => {
    const { capabilityEnable } = await import("./commands/capability.js");
    await capabilityEnable(name, opts);
  });

capability
  .command("connect [name]")
  .description("Connect a service — omit the name to pick from connectable services")
  .option("--workspace <id>", "Workspace context")
  .option(
    "--reconnect",
    "Force a fresh sign-in even if a connection already exists — fixes an expired or revoked token"
  )
  .action(async (name: string | undefined, opts) => {
    const { capabilityConnect } = await import("./commands/capability.js");
    await capabilityConnect(name, opts);
  });

capability
  .command("disconnect <name>")
  .description("Disconnect a capability's service — accepts a capability name or a provider id")
  .option("--workspace <id>", "Workspace context")
  .option("--force", "Skip confirmation")
  .action(async (name: string, opts) => {
    const { capabilityDisconnect } = await import("./commands/capability.js");
    await capabilityDisconnect(name, opts);
  });

capability
  .command("show <name>")
  .description("Show one capability's full detail: status, connection, verbs, next action")
  .option("--json", "Output as JSON")
  .option("--workspace <id>", "Workspace context")
  .action(async (name: string, opts) => {
    const { capabilityShow } = await import("./commands/capability.js");
    await capabilityShow(name, opts);
  });

capability
  .command("run <verb> [params...]")
  .description("Launch a verb — pass inputs as `--key value` flags")
  .option("--workspace <id>", "Workspace context")
  .option("--connection <id>", "Run against a specific stored connection id")
  .option("--for <objId>", "Run against the connection bound to this context object id")
  .allowUnknownOption()
  .allowExcessArguments()
  .action(async (verb: string, params: string[], opts) => {
    const { capabilityRun } = await import("./commands/capability.js");
    await capabilityRun(verb, params, opts);
  });

capability
  .command("test <verb>")
  .description("Dry-run a verb (preview side effects without executing)")
  .option("--workspace <id>", "Workspace context")
  .action(async (verb: string, opts) => {
    const { capabilityTest } = await import("./commands/capability.js");
    await capabilityTest(verb, opts);
  });

// ─── cap connections ──────────────────────────────────────────────────────────
// Manage a capability's stored connections (credentials / OAuth accounts /
// context bindings). Nested under `cap` — distinct from the top-level
// `synap connections`, which shows agent-surface → pod wiring.

const capConnections = capability
  .command("connections")
  .alias("conn")
  .description("Manage a capability's connections: list, add, update, rm");

capConnections
  .command("list <capability>")
  .description("List a capability's connections (label, kind, default, context, id)")
  .option("--workspace <id>", "Workspace context")
  .action(async (capability: string, opts) => {
    const { capabilityConnectionsList } = await import("./commands/cap-connections.js");
    await capabilityConnectionsList(capability, opts);
  });

capConnections
  .command("add <capability>")
  .description("Add a connection — prompts for label + masked value unless provided as flags")
  .option("--label <label>", "Connection label")
  .option("--value <value>", "Secret / credential value (else prompted, masked)")
  .option("--context-type <type>", "Context type this connection binds to")
  .option("--context-id <id>", "Context object id this connection binds to")
  .option("--account-hint <hint>", "Human-readable account hint (e.g. an email)")
  .option("--default", "Mark this connection as the capability's default")
  .option("--workspace <id>", "Workspace context")
  .action(async (capability: string, opts) => {
    const { capabilityConnectionsAdd } = await import("./commands/cap-connections.js");
    await capabilityConnectionsAdd(capability, opts);
  });

capConnections
  .command("update <capability> <connectionId>")
  .description("Update a connection's fields; --rotate (or --value) rotates its secret")
  .option("--label <label>", "New connection label")
  .option("--value <value>", "New secret / credential value")
  .option("--rotate", "Prompt (masked) for a new secret value")
  .option("--context-type <type>", "New context type")
  .option("--context-id <id>", "New context object id")
  .option("--account-hint <hint>", "New account hint")
  .option("--default", "Mark this connection as the capability's default")
  .option("--workspace <id>", "Workspace context")
  .action(async (capability: string, connectionId: string, opts) => {
    const { capabilityConnectionsUpdate } = await import("./commands/cap-connections.js");
    await capabilityConnectionsUpdate(capability, connectionId, opts);
  });

capConnections
  .command("rm <capability> <connectionId>")
  .alias("remove")
  .description("Remove a connection by id (confirms first)")
  .option("--workspace <id>", "Workspace context")
  .action(async (capability: string, connectionId: string, opts) => {
    const { capabilityConnectionsRemove } = await import("./commands/cap-connections.js");
    await capabilityConnectionsRemove(capability, connectionId, opts);
  });

capability
  .command("sync-status [provider]")
  .description(
    "Show sync status per provider × kind × connection (phase, counts, errors) — omit provider to see all"
  )
  .option("--workspace <id>", "Workspace context")
  .option("--json", "Output as JSON")
  .action(async (provider: string | undefined, opts) => {
    const { capabilitySyncStatus } = await import("./commands/sync-status.js");
    await capabilitySyncStatus(provider, opts);
  });

// ─── sync (thin alias root for `cap sync-status`) ──────────────────────────────

const sync = program
  .command("sync")
  .description("Sync status for connected providers — see `cap sync-status`");

sync
  .command("status [provider]")
  .description(
    "Show sync status per provider × kind × connection (phase, counts, errors) — omit provider to see all. Alias of `synap cap sync-status`."
  )
  .option("--workspace <id>", "Workspace context")
  .option("--json", "Output as JSON")
  .action(async (provider: string | undefined, opts) => {
    const { capabilitySyncStatus } = await import("./commands/sync-status.js");
    await capabilitySyncStatus(provider, opts);
  });

// ─── raycast (hidden power-user escape) ───────────────────────────────────────
// Prefer Raycast AI on the pod's MCP server (`synap connect raycast`), where
// capability verbs run through synap_run_capability. Script Commands are a
// per-verb escape hatch.

const raycast = program
  .command("raycast", { hidden: true })
  .description(
    "(hidden) Power-user escape: generate Raycast Script Commands per capability verb"
  );

raycast
  .command("generate")
  .description(
    "Power-user escape: emit a Script Command per enabled verb (Raycast AI uses the pod's MCP server)"
  )
  .option("--out <dir>", "Output directory (default: ~/.synap/raycast-commands)")
  .option("--workspace <id>", "Workspace context")
  .action(async (opts) => {
    const { raycastGenerate } = await import("./commands/raycast.js");
    await raycastGenerate(opts);
  });

// ─── providers ───────────────────────────────────────────────────────────────

const providers = program
  .command("providers")
  .description("LLM providers on the pod (OpenAI/Anthropic/…) for local coding tools — not capability packs");

providers
  .command("list", { isDefault: true })
  .description("Show enabled AI providers and their models")
  .option("--json", "Output as JSON")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .action(async (opts: { json?: boolean; podUrl?: string; apiKey?: string }) => {
    const { providersList } = await import("./commands/providers.js");
    await providersList(opts);
  });

providers
  .command("pull")
  .description("Write pod LLM credentials into opencode or aider, or print the OpenAI-compatible {pod}/v1 endpoint")
  .option("--target <name>", "Target tool: opencode | aider")
  .option("--pod-url <url>", "Pod URL override")
  .option("--api-key <key>", "API key override")
  .option("--show-key", "With --target show: print the full API key (default: redacted)")
  .action(async (opts: { target?: string; podUrl?: string; apiKey?: string; showKey?: boolean }) => {
    const { providersPull } = await import("./commands/providers.js");
    await providersPull(opts);
  });

providers
  .command("set-key <providerId>")
  .description("Store your own API key override for a provider (BYOI)")
  .option("--workspace <id>", "Workspace ID for workspace-scoped override")
  .option("--api-key <key>", "API key (prompted if omitted)")
  .option("--pod-url <url>", "Pod URL override")
  .option("--hub-api-key <key>", "Hub API key override")
  .action(async (opts: { providerId: string; workspaceId?: string; apiKey?: string; podUrl?: string; hubApiKey?: string }) => {
    const { providersSetKey } = await import("./commands/providers.js");
    await providersSetKey({ ...opts, providerId: opts.providerId });
  });

providers
  .command("list-keys")
  .description("List user/workspace-level provider key overrides")
  .option("--workspace <id>", "Workspace ID to check")
  .option("--pod-url <url>", "Pod URL override")
  .option("--hub-api-key <key>", "Hub API key override")
  .action(async (opts: { workspaceId?: string; podUrl?: string; hubApiKey?: string }) => {
    const { providersListKeys } = await import("./commands/providers.js");
    await providersListKeys(opts);
  });

// ─── keys ────────────────────────────────────────────────────────────────────

const keys = program
  .command("keys")
  .description("Manage pod API keys");

keys
  .command("rotate")
  .description("Rotate your CLI key to pick up the latest scope set")
  .option("--show-key", "Print the new key in full if it could not be saved to the config")
  .action(async (opts: { showKey?: boolean }) => {
    const { keysRotate } = await import("./commands/keys.js");
    await keysRotate({ showKey: opts.showKey });
  });

keys
  .command("request [template]")
  .description("Ask the person for a scoped key, from a template or with exactly the permissions it needs; they approve it on one page, the key never goes through chat")
  .option(
    "--permission <pattern>",
    "A permission the key needs, instead of a template (repeatable): entity.company.update, facet.create. The person may narrow it, never widen it",
    (v: string, acc: string[]) => [...acc, v],
    [] as string[]
  )
  .option("--out <file>", "Write the key as env lines to this file (mode 0600)")
  .option("--force", "Overwrite --out if it exists")
  .option("--print", "Print the key on stdout (the only way to see it)")
  .option("--name <name>", "Name of the key")
  .option("--expires-days <n>", "Key lifetime in days (default: the template's; with --permission 90, at most 365)", (v) => parseInt(v, 10))
  .option("--workspace <id>", "Limit the key to one workspace")
  .option("--env-name <NAME>", "Variable name in --out (default SYNAP_HUB_API_KEY)")
  .option("--wait <duration>", "How long to keep asking, e.g. 90s, 30m, 24h (default 24h)")
  .option("--no-wait", "File the request, save it beside --out (<out>.request), print the link and exit; run the same command later to collect the key")
  .option("--list-templates", "List the templates a key can be requested from")
  .action(async (template: string | undefined, opts: Record<string, unknown>) => {
    const mod = await import("./commands/keys-request.js");
    if (opts.listTemplates) return mod.keysListTemplates();
    const permissions = (opts.permission as string[] | undefined) ?? [];
    if (template && permissions.length > 0) {
      console.error("Ask for a template or --permission, not both.");
      process.exit(1);
    }
    if (!template && permissions.length === 0) {
      console.error(
        "Name a template (synap keys request --list-templates) or the permissions the key needs (--permission <pattern>, repeatable)."
      );
      process.exit(1);
    }
    await mod.keysRequest({
      ...(permissions.length > 0 ? { permissions } : { template }),
      out: opts.out as string | undefined,
      force: opts.force as boolean | undefined,
      print: opts.print as boolean | undefined,
      name: opts.name as string | undefined,
      expiresDays: opts.expiresDays as number | undefined,
      workspace: opts.workspace as string | undefined,
      envName: opts.envName as string | undefined,
      wait: typeof opts.wait === "string" ? opts.wait : undefined,
      noWait: opts.wait === false,
    });
  });

// Resolve a global `--pod <name>` before commander parses (it isn't registered
// per-command). Fails fast with a clear message on an unknown profile name.
try {
  bootstrapPodOverride(process.argv);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// Last-resort net. Commander does not await async .action() handlers, so a
// command that throws without its own catch becomes an unhandled rejection and
// Node dumps a raw stack trace with dist/ paths at the user — e.g.
// `synap digest --workspace <inaccessible>` printed the HubError constructor
// frame. Render it through the one door instead. Commands that already catch
// and render are unaffected: this only fires when nothing else handled it.
process.on("unhandledRejection", (err: unknown) => {
  void (async () => {
    try {
      const { renderHubError } = await import("./lib/hub-client.js");
      renderHubError(err);
    } catch {
      console.error(err instanceof Error ? err.message : String(err));
    }
    process.exit(1);
  })();
});

program.parse();
