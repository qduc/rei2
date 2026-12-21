#!/usr/bin/env bash
# The public age recipient is safe to keep on the host. Keep the identity off it.
set -euo pipefail
umask 077
if [[ $# != 2 || $1 != age1* || $2 != /* || $2 != *.age ]]; then
  echo 'Usage: rei2 backup AGE_PUBLIC_RECIPIENT /private/path/backup.age' >&2
  exit 1
fi
cd "$(dirname "$0")/.."
recipient=$1
destination=$2
stage=$(mktemp -d "$(dirname "$destination")/.backup.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
node dist/cli.js snapshot "$stage/state.sqlite"
age -r "$recipient" -o "$stage/state.age" "$stage/state.sqlite"
ln -T "$stage/state.age" "$destination"
sha256sum "$destination"
