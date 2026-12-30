/**
 * `~/.synap/config.json`: every pod profile and every agent key on this
 * computer, written by many programs at once. {@link updateCliConfig} is the
 * ONE way to change it (test/cli-config-one-door.tripwire.test.ts).
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readJsonStrict, writeFileAtomic } from "./atomic-file.js";
import { withFileLock } from "./file-lock.js";

export function cliConfigFile(home: string = os.homedir()): string {
  return path.join(home, ".synap", "config.json");
}

/**
 * Lock, read what is there NOW, apply `change`, write (0600), release.
 * A `change` that throws writes nothing; so does a file that does not parse.
 * `change` is synchronous: no pod call and no question to the person inside.
 */
export function updateCliConfig<T extends object>(change: (config: T) => void, file: string = cliConfigFile()): T {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withFileLock(file, () => {
    const config = (readJsonStrict<T>(file) ?? {}) as T;
    change(config);
    writeFileAtomic(file, JSON.stringify(config, null, 2), { mode: 0o600 });
    return config;
  });
}
