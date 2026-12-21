#!/usr/bin/env bash
# Build from committed, explicitly selected files in a fresh directory.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
git diff --quiet && git diff --cached --quiet || {
  echo "Commit tracked changes before packaging." >&2
  exit 1
}
revision=$(git rev-parse HEAD)
epoch=$(git show -s --format=%ct HEAD)
name=rei2-${revision:0:12}
out="$PWD/release"
build=$(mktemp -d)
trap 'rm -rf -- "$build"' EXIT
mkdir -p "$out" "$build/src" "$build/$name"
git archive HEAD -- package.json package-lock.json tsconfig.json tsconfig.build.json src \
  README.md THIRD_PARTY_NOTICES.md docs deploy | tar -xf - -C "$build/src"
(
  cd "$build/src"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  cp -R dist package.json package-lock.json README.md THIRD_PARTY_NOTICES.md docs deploy "$build/$name"
)
# Source and test files stay in Git. Point their links at the exact revision
# while keeping the operational guides and deployment files usable offline.
node --input-type=module - "$build/$name" "$revision" <<'JS'
import { execFileSync } from 'node:child_process';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, revision] = process.argv.slice(2);
const link = /\]\((?:\.\.\/)?((?:src|scripts|tests|\.github)\/[^)#\s]+)(#[^)]+)?\)/g;
for (const path of globSync(['*.md', 'docs/*.md'], { cwd: dir })) {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8').replace(link, (_, target, anchor) => {
    const type = execFileSync('git', ['cat-file', '-t', revision + ':' + target], { encoding: 'utf8' }).trim();
    return '](https://github.com/qduc/rei2/' + type + '/' + revision + '/' + target + (anchor ?? '') + ')';
  });
  writeFileSync(file, text);
}
JS
(
  cd "$build/$name"
  printf '%s\n' "$revision" >REVISION
  npm ci --ignore-scripts --omit=dev --no-audit --no-fund --no-bin-links
  node dist/cli.js --help >/dev/null
  test -z "$(find . -type l -print -quit)"
)
archive="$name.tar.gz"
tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner --mode='a=rX,u+w' \
  -C "$build" -cf - "$name" | gzip -n >"$out/$archive.part"
mv -f "$out/$archive.part" "$out/$archive"
(cd "$out" && sha256sum "$archive" | tee "$archive.sha256")
