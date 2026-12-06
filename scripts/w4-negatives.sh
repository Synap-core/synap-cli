#!/bin/bash
# W4 review-round negative controls: each mutation applied (checked), must turn its tests red.
set -u
mut() { # file old new -> applies or prints NOT APPLIED
  python3 - "$1" "$2" "$3" <<'PY'
import sys
p, old, new = sys.argv[1:4]
s = open(p).read()
if s.count(old) != 1: sys.exit(f"MUTATION-DID-NOT-APPLY {old!r} x{s.count(old)}")
open(p, "w").write(s.replace(old, new))
PY
}
neg() { # name file old new testfile
  mut "$2" "$3" "$4" || { echo "neg '$1': NOT APPLIED"; git checkout -q -- "$2"; return; }
  if npx vitest run "$5" > /tmp/w4.neg.log 2>&1; then echo "neg '$1': GREEN (BAD)"; else echo "neg '$1': red (good): $(sed "s/\x1b\[[0-9;]*m//g" /tmp/w4.neg.log | grep -E "^ +×" | head -2 | tr '\n' ' ')"; fi
  git checkout -q -- "$2"
}
pneg() { # name old new  (screenlib)
  mut native/screenlib/screenlib "$2" "$3" || { echo "pneg '$1': NOT APPLIED"; git checkout -q -- native/screenlib/screenlib; return; }
  if python3 -m unittest discover -s native/screenlib > /tmp/w4.pneg.log 2>&1; then echo "pneg '$1': GREEN (BAD)"; else echo "pneg '$1': red (good): $(grep -E "^(FAIL|ERROR):" /tmp/w4.pneg.log | head -2 | tr '\n' ' ')"; fi
  git checkout -q -- native/screenlib/screenlib
}
C=test/record-capability.test.ts
neg "a titled app records every window" src/lib/recorder/tool.ts 'else for (const t of narrowed) rules.push({ bundleId: id, windowTitle: t.title });' 'else rules.push({ bundleId: id });' $C
neg "settings not forwarded to the door" src/commands/computer-tools.ts '...(opts.settings && (action === "install" || action === "update") ? { settings: opts.settings } : {}),' '' $C
neg "the sender agent left behind" src/commands/record.ts 'for (const label of [APP_LABEL, SENDER_LABEL]) {' 'for (const label of [APP_LABEL]) {' $C
neg "two passes at once" src/lib/recorder/sender-loop.ts 'if (running) return "busy";' '' $C
neg "a pod-kept library taken as a location" src/lib/recorder/tool.ts 'if (props.storage !== "computer")' 'if (false)' $C
neg "the earlier file's apps win" src/lib/recorder/tool.ts 'apps: rulesFromTool(v),' 'apps: legacy.apps,' $C
neg "developer-id checked as ad-hoc" scripts/recorder-catalog-bump.mjs 'if (signing === "adhoc") return' 'if (true) return' $C
neg "a moved library followed" src/commands/record.ts 'if (pinned.host === now.host && pinned.path === now.path) return;' 'return;' $C
neg "a failed pass drops the last good one" src/commands/record.ts '...(before.lastOkAt ? { lastOkAt: before.lastOkAt } : {}), problem' 'problem' $C
neg "the same failure logged every minute" src/lib/recorder/sender-loop.ts 'if (said !== lastSaid) for' 'for' $C
neg "the timeout kills only the child" src/lib/recorder/sender-loop.ts 'if (child.pid) process.kill(-child.pid, sig);' 'if (child.pid) process.kill(child.pid, sig);' $C
neg "argv[1] before the CLI's own entry" src/lib/recorder/sender-loop.ts 'if (fs.existsSync(sibling)) return sibling;' '' $C
neg "a personal name in native/ unseen" native/recorder/Tests/RecorderCoreTests/CoreTests.swift 'device: "MacBook Pro d’Équipe", nonce: "9f3a"' 'device: "MacBook Pro d’Antoine", nonce: "9f3a"' test/recorder-public-scrub.test.ts
neg "a plan id in native/ unseen" native/screenlib/screenlib '"""screenlib: the index of a screen library' '"""screenlib (plan e9fd2134): the index of a screen library' test/recorder-public-scrub.test.ts
neg "the shared app cases unread" native/recorder/Tests/RecorderCoreTests/app-rules.cases.json '"rules": [
        {
          "bundleId": "com.google.Chrome"
        },' '"rules": [' $C
pneg "a default library root" 'set_root(os.environ.get("SCREENLIB_ROOT") or None)' 'set_root(os.environ.get("SCREENLIB_ROOT") or "/srv/screens")'
pneg "a missing library folder used" '        if not ROOT.is_dir():' '        if False:'
pneg "@file meta in the recipe form" '        if literal and (s == "-" or s.startswith("@")):' '        if False:'
pneg "delete outside the clips folder" '    if base not in full.parents:
        raise Refusal(f"{p} is not inside {CLIPS}: not deleted")' '    pass'
pneg "the host ignored" 'set_root(ROOT, loc.split(":", 1)[0])' 'pass'

echo "W4 negatives done"
