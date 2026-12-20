/**
 * Keeps a long run on its GitHub identity.
 *
 * An installation token lasts 1 h; a static GH_TOKEN would stop working under
 * a longer run. So a run's `gh` and `git` ask the WORKER for a token each time
 * they need one, over an owner-only unix socket, and the worker answers from
 * that run's own GitHub pass (`podPassSource`, worker-github-app.ts: reused, or
 * asked of the pod again near its end). A run is handed tokens, never the
 * worker's key, and its environment carries no long-lived secret.
 *
 *   <binDir>/gh                     `gh` with GH_TOKEN set to a fresh token
 *   <binDir>/git-credential-synap   git credential helper (https pushes)
 *   <binDir>/synap-gh-token         asks the broker, prints the token
 *
 * The runs' PATH starts with <binDir>. An absolute /usr/bin/gh still finds no
 * login: the run's GH_CONFIG_DIR is an empty folder (the person's hosts.yml is
 * never read).
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { writeSecretFile } from "../lib/atomic-file.js";
import type { InstallationTokenSource } from "./worker-github-app.js";

export interface TokenBroker {
  /** The unix socket a run's helpers connect to (SYNAP_GH_SOCK). */
  sock: string;
  ready: Promise<void>;
  /**
   * A new run's pass (its SYNAP_GH_RUN), answered from that run's own `source`: the run's helpers send it
   * first, and only a pass still admitted gets a token.
   */
  admit(source: InstallationTokenSource): string;
  /** No token for this pass any more: its run was replaced on its session (`X-Synap-Fenced`), or it ended. */
  revoke(pass: string): void;
  close(): void;
}

/** How long a helper has to send its pass before the broker hangs up. */
const PASS_WAIT_MS = 5_000;

/**
 * One request = one connection: the helper sends its run's pass and a newline,
 * the answer is `OK <token>\n` or `ERR <message>\n`. A pass the broker never
 * admitted, or revoked, gets no token: a run that was replaced cannot push after
 * the poll that named it.
 */
export function startTokenBroker(): TokenBroker {
  // Under the tmp dir, not the state dir: a unix socket path is limited to ~104 bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synap-gh-"));
  fs.chmodSync(dir, 0o700);
  const sock = path.join(dir, "s");
  const admitted = new Map<string, InstallationTokenSource>();
  const server = net.createServer((conn) => {
    let buf = "";
    let asked = false;
    conn.setTimeout(PASS_WAIT_MS, () => conn.destroy());
    conn.on("data", (d) => {
      if (asked) return;
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0 && buf.length < 256) return;
      asked = true;
      const pass = (nl < 0 ? buf : buf.slice(0, nl)).trim();
      const source = admitted.get(pass);
      if (!source) {
        conn.end("ERR this run may no longer use GitHub: another run replaced it on its session, or it has ended\n");
        return;
      }
      source.get().then(
        (t) => conn.end(`OK ${t}\n`),
        (err) => conn.end(`ERR ${(err as Error).message.replace(/\s+/g, " ")}\n`)
      );
    });
    conn.on("error", () => conn.destroy());
  });
  server.unref(); // never what keeps the worker process alive
  const ready = new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, () => {
      fs.chmodSync(sock, 0o600);
      resolve();
    });
  });
  return {
    sock,
    ready,
    admit: (source) => {
      const pass = randomUUID();
      admitted.set(pass, source);
      return pass;
    },
    revoke: (pass) => void admitted.delete(pass),
    close: () => {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The only host a run's GitHub pass is for: the git credential helper answers nothing for another. */
export const GITHUB_PASS_HOST = "github.com";

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export { findOnPath } from "../lib/find-on-path.js";

/**
 * Writes the three helpers. `realGh`: the `gh` to call (undefined: no `gh`
 * wrapper, the box has none). Returns the helper paths.
 */
export function writeGithubHelpers(binDir: string, o: { realGh?: string; nodeBin?: string } = {}): { gitHelper: string } {
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const node = o.nodeBin ?? process.execPath;
  const tokenBin = path.join(binDir, "synap-gh-token");
  // writeSecretFile chmods after writing: a helper left by an earlier run is tightened too.
  const put = (name: string, body: string) => writeSecretFile(path.join(binDir, name), body, { mode: 0o700 });
  put(
    "synap-gh-token",
    `#!${node}
const net = require("node:net");
const c = net.connect(process.env.SYNAP_GH_SOCK || "");
c.write((process.env.SYNAP_GH_RUN || "") + "\\n");
let buf = "";
c.on("data", (d) => (buf += d));
c.on("error", (e) => { console.error("synap-gh-token: " + e.message); process.exit(1); });
c.on("end", () => {
  const m = /^OK (.+)\\n$/.exec(buf);
  if (!m) { console.error("synap-gh-token: " + (buf.trim() || "no answer")); process.exit(1); }
  process.stdout.write(m[1]);
});
`
  );
  put(
    "git-credential-synap",
    `#!/bin/sh
# git credential helper: only "get" answers, and only for https on the pass's own host (git sends
# protocol= and host= on stdin); any other remote gets nothing and no token. Never stored.
[ "$1" = get ] || exit 0
proto=; host=
while IFS= read -r line; do
  case "$line" in
    protocol=*) proto=\${line#protocol=} ;;
    host=*) host=\${line#host=} ;;
  esac
done
[ "$proto" = https ] && [ "$host" = ${sh(GITHUB_PASS_HOST)} ] || exit 0
t=$(${sh(tokenBin)}) || exit 1
printf 'username=x-access-token\\npassword=%s\\n' "$t"
`
  );
  if (o.realGh) {
    put(
      "gh",
      `#!/bin/sh
t=$(${sh(tokenBin)}) || exit 1
GH_TOKEN="$t" GITHUB_TOKEN="$t" exec ${sh(o.realGh)} "$@"
`
    );
  }
  return { gitHelper: path.join(binDir, "git-credential-synap") };
}
