import fs from "node:fs";
import path from "node:path";

/** The first executable `name` on PATH that is not inside `exclude`. */
export function findOnPath(name: string, searchPath: string | undefined, exclude: string): string | undefined {
  for (const d of (searchPath ?? "").split(path.delimiter)) {
    if (!d || path.resolve(d) === path.resolve(exclude)) continue;
    const f = path.join(d, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
      // empty-ok: no executable file in this folder is the answer "not here"; the next folder is asked
    } catch {
      /* not here */
    }
  }
  return undefined;
}
