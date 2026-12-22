/**
 * Semver precedence for synap's own versions (semver.org §11), prerelease
 * included: 1.13.2-next.4 > 1.13.1, 1.13.2 > 1.13.2-next.4, next.10 > next.9.
 * `synap update` compares the version it updates with npm's dist-tags with
 * this, so it never installs an older synap (finding b26a6b7a).
 */

interface Parsed {
  core: [number, number, number];
  pre: Array<string | number>;
}

function parse(v: string): Parsed | null {
  // Build metadata (+…) never counts for precedence.
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v.trim());
  if (!m) return null;
  const pre = m[4] ? m[4].split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : [];
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

/** <0 when `a` is older than `b`, 0 when equal, >0 when newer; null when either is not a version. */
export function compareVersions(a: string, b: string): number | null {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  // A prerelease is older than its release.
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    // Numeric identifiers are older than alphanumeric ones.
    if (typeof p === "number" && typeof q === "number") return p - q;
    if (typeof p === "number") return -1;
    if (typeof q === "number") return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/** A prerelease version (1.13.2-next.4): a computer on npm's `next` channel. */
export function isPrerelease(v: string): boolean {
  return (parse(v)?.pre.length ?? 0) > 0;
}
