#!/bin/bash -p
# Run from the root-owned, verified release. No service or network is started.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077
fail() { echo "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail 'Run the installer as root.'
cd "$(dirname "$0")/.."
revision=$(cat REVISION)
[[ $revision =~ ^[0-9a-f]{40}$ && -f dist/cli.js && -d node_modules ]] || fail 'Expected a built release.'
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major === 24 && minor >= 15 ? 0 : 1)' ||
  fail 'Install Node 24.15+ (24.x) on the system PATH first.'
# is-active also exits nonzero during startup, auto-restart and shutdown.
# Do not switch the release while a probe or worker is starting or stopping.
state=$(systemctl is-active rei2.service || :)
case "$state" in
  inactive|failed) ;;
  *) fail 'Stop rei2.service before switching releases.' ;;
esac
root=/opt/rei2
target="$root/releases/$revision"
if [[ ! -f $root/.managed ]]; then
  for path in "$root" /etc/rei2 /var/lib/rei2 /etc/systemd/system/rei2.service /usr/local/sbin/rei2; do
    [[ ! -e $path && ! -L $path ]] || fail "Refusing to replace unmanaged $path"
  done
  if getent passwd rei2 >/dev/null || getent group rei2 >/dev/null; then
    fail 'A pre-existing rei2 account or group needs manual review.'
  fi
  install -d -m 0755 "$root"
  touch "$root/.managed"
fi
if ! getent passwd rei2 >/dev/null; then
  useradd --system --user-group --no-create-home --home-dir /var/lib/rei2 --shell /usr/sbin/nologin rei2
fi
[[ $(id -u rei2) != 0 && $(id -gn rei2) == rei2 ]] || fail 'Invalid service identity.'
install -d -o root -g root -m 0755 "$root/releases"
install -d -o root -g rei2 -m 0750 /etc/rei2
install -d -o root -g root -m 0700 /etc/rei2/keys
install -d -o rei2 -g rei2 -m 0700 /var/lib/rei2
if [[ ! -e /etc/rei2/config.json ]]; then
  install -o root -g rei2 -m 0640 deploy/config.example.json /etc/rei2/config.json
fi
for name in read viewer model control; do
  file="/etc/rei2/keys/$name"
  if [[ ! -e $file ]]; then
    case "$name" in
      read|viewer) openssl rand -hex 32 >"$file" ;;
      *) : >"$file" ;;
    esac
  fi
done
stage=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ ! -d $target ]]; then
  mkdir "$stage/build"
  cp -R REVISION dist node_modules package.json package-lock.json deploy docs README.md THIRD_PARTY_NOTICES.md "$stage/build"
  [[ -z $(find "$stage/build" -type l -print -quit) ]] || fail 'Unexpected link in release.'
  chown -R root:root "$stage/build"
  chmod -R u=rwX,go=rX "$stage/build"
  mv -T "$stage/build" "$target"
fi
[[ $(cat "$target/REVISION") == "$revision" ]] || fail 'Release directory mismatch.'
systemd-analyze verify "$target/deploy/rei2.service"
install -m 0644 "$target/deploy/rei2.service" /etc/systemd/system/rei2.service
install -m 0755 "$target/deploy/admin.sh" /usr/local/sbin/rei2
ln -s "$target" "$stage/current"
mv -Tf "$stage/current" "$root/current"
systemctl daemon-reload
printf 'Installed %s. Review /etc/rei2/config.json, then run sudo rei2 doctor. Service remains stopped.\n' "$revision"
