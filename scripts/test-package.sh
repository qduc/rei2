#!/usr/bin/env bash
# Validate and smoke-test one locally built release archive without installing it.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

usage() { echo 'Usage: bash scripts/test-package.sh [full-40-char-revision]' >&2; exit 2; }
[[ $# -le 1 ]] || usage
revision=${1:-$(git rev-parse HEAD)}
[[ $revision =~ ^[0-9a-f]{40}$ ]] || usage
name="rei2-${revision:0:12}"
archive="release/$name.tar.gz"
checksum="$archive.sha256"
[[ -f $archive && -f $checksum ]] || { echo "Missing package output for $revision" >&2; exit 1; }
(cd release && sha256sum -c "$name.tar.gz.sha256")

tmp=$(mktemp -d "${TMPDIR:-/tmp}/rei2-package-test.XXXXXXXX")
chmod 700 "$tmp"
trap 'rm -rf -- "$tmp"' EXIT

# Inspect every header before extraction. Reject links and anything that could
# escape the one expected release root or introduce special files.
python3 - "$archive" "$name" <<'PY'
import sys, tarfile
archive, expected = sys.argv[1:]
allowed = {"REVISION", "dist", "node_modules", "package.json", "package-lock.json",
           "README.md", "THIRD_PARTY_NOTICES.md", "docs", "deploy"}
with tarfile.open(archive, "r:gz") as tf:
    members = tf.getmembers()
    if not members:
        raise SystemExit("empty release archive")
    seen = set()
    for m in members:
        p = m.name
        parts = p.split("/")
        if p.startswith("/") or "\\" in p or any(x in ("", ".", "..") for x in parts):
            raise SystemExit(f"unsafe archive path: {p!r}")
        if parts[0] != expected:
            raise SystemExit(f"archive entry outside {expected}: {p!r}")
        if len(parts) == 1:
            if not m.isdir(): raise SystemExit("release root is not a directory")
        elif parts[1] not in allowed:
            raise SystemExit(f"unapproved top-level release name: {parts[1]!r}")
        if not (m.isdir() or m.isfile()):
            raise SystemExit(f"link or special archive entry: {p!r}")
        if p in seen: raise SystemExit(f"duplicate archive entry: {p!r}")
        seen.add(p)
    required = [f"{expected}/{p}" for p in
        ("REVISION", "package.json", "package-lock.json", "dist/cli.js", "dist/runner.js",
         "deploy/install.sh", "deploy/admin.sh", "deploy/backup.sh", "deploy/config.example.json", "deploy/terra.model.json",
         "deploy/Caddyfile", "docs/deployment.md", "docs/operations.md", "docs/runner.md",
         "deploy/rei2.service", "deploy/preflight.conf", "README.md", "THIRD_PARTY_NOTICES.md")]
    missing = sorted(set(required) - seen)
    if missing: raise SystemExit("missing release assets: " + ", ".join(missing))
    for p in ("deploy/install.sh", "deploy/admin.sh", "deploy/backup.sh"):
        m = tf.getmember(f"{expected}/{p}")
        if not m.mode & 0o111: raise SystemExit(f"not executable: {p}")
PY

tar -xzf "$archive" -C "$tmp"
release="$tmp/$name"
[[ $(<"$release/REVISION") == "$revision" ]] || { echo 'REVISION mismatch' >&2; exit 1; }
# Validate user-facing Markdown links against the extracted archive. Remote
# links are left alone; relative links must stay inside the release root.
python3 - "$release" "$revision" <<'PY'
import re, sys
from pathlib import Path
from urllib.parse import unquote

root = Path(sys.argv[1]).resolve()
revision = sys.argv[2]
files = [root / "README.md", root / "THIRD_PARTY_NOTICES.md"]
files += sorted((root / "docs").glob("*.md"))
link = re.compile(r"\[[^\]]*\]\(([^)]+)\)")

for md in files:
    if not md.is_file():
        raise SystemExit(f"missing Markdown file: {md.relative_to(root)}")
    for target in link.findall(md.read_text(encoding="utf-8")):
        target = target.strip().split(None, 1)[0] if target.strip() else ""
        if not target or re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", target) or target.startswith("//"):
            continue
        path = unquote(target.split("#", 1)[0])
        resolved = (md.parent / path).resolve()
        if not resolved.is_relative_to(root) or not resolved.exists():
            raise SystemExit(f"broken or escaping link in {md.relative_to(root)}: {target}")

readme = (root / "README.md").read_text(encoding="utf-8")
expected = {
    f"https://github.com/qduc/rei2/blob/{revision}/src/worker.ts",
    f"https://github.com/qduc/rei2/tree/{revision}/src/state",
}
targets = set(link.findall(readme))
missing = expected - targets
if missing:
    raise SystemExit("README missing revision-pinned source links: " + ", ".join(sorted(missing)))
PY
for dep in typescript playwright-core @modelcontextprotocol/client @types/node; do
  if [[ -e "$release/node_modules/$dep" ]]; then
    echo "Unneeded dev dependency shipped: $dep" >&2
    exit 1
  fi
done
node - "$release/package.json" <<'NODE'
const pkg = require(process.argv[2]);
const denied = ['typescript', 'playwright-core', '@modelcontextprotocol/client', '@types/node'];
for (const name of denied) {
  if (Object.hasOwn(pkg.dependencies ?? {}, name)) throw new Error(`unneeded dev dependency is required: ${name}`);
}
NODE
node "$release/dist/cli.js" --help | jq -e '.commands | contains(["serve","doctor","status","restore"])' >/dev/null
node --check "$release/dist/runner.js"

# Run diagnostics against an isolated state directory, with no HTTP surface.
mkdir -m 700 "$tmp/state"
python3 - "$release/deploy/config.example.json" "$tmp/config.json" "$tmp/state" <<'PY'
import json, sys
src, dest, state = sys.argv[1:]
with open(src, encoding="utf-8") as f: config = json.load(f)
config.pop("http", None)
config["stateDir"] = state
if "trialEndsAt" in config or config.get("execution") or config.get("readRoot") or config.get("fetchHosts"):
    raise SystemExit("fresh release grants unattended authority")
with open(dest, "w", encoding="utf-8") as f: json.dump(config, f)
PY
chmod 600 "$tmp/config.json"
export REI_CONFIG="$tmp/config.json"
doctor=$(node "$release/dist/cli.js" doctor)
printf '%s\n' "$doctor" | jq -e --arg revision "$revision" \
  '.revision == $revision and .inferenceTested == false and .execution == "disabled" and .http == false' >/dev/null
status=$(node "$release/dist/cli.js" status)
printf '%s\n' "$status" | jq -e '.mode == "ready" and .trialActive == false and .mission == null and .pending == 0 and .spending.calls == 0' >/dev/null
echo "Package $name passed checksum, archive, dependency, and CLI smoke checks."
