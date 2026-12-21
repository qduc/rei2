#!/usr/bin/env bash
# Use only on a disposable GitHub-hosted VM with the release already installed.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ -d /opt/rei2/current ]]
if ! command -v newuidmap || ! command -v slirp4netns; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends uidmap dbus-user-session slirp4netns
fi
if ! command -v dockerd-rootless-setuptool.sh; then
  # Docker's extras aren't in Ubuntu's default apt index. Pin the amd64
  # archive from Docker's signed Noble release manifest.
  url=https://download.docker.com/linux/ubuntu/dists/noble/pool/stable/amd64
  deb=docker-ce-rootless-extras_29.9.3-1~ubuntu.24.04~noble_amd64.deb
  curl -fsS --retry 3 -o "$RUNNER_TEMP/$deb" "$url/$deb"
  echo "68f9c68f966b7741515c7c727bd3e4bb4d507039c6117669c44b242444963471  $RUNNER_TEMP/$deb" | sha256sum -c -
  sudo apt-get install -y --no-install-recommends "$RUNNER_TEMP/$deb"
fi
user=rei2job
sudo useradd --create-home --shell /bin/bash "$user"
uid=$(id -u "$user")
runtime="/run/user/$uid"
home="/home/$user"
# Delegate controllers to this test user only.
override="/etc/systemd/system/user@$uid.service.d"
sudo install -d -m 0755 "$override"
printf '[Service]\nDelegate=cpu cpuset io memory pids\n' | sudo tee "$override/limits.conf" >/dev/null
sudo systemctl daemon-reload
sudo loginctl enable-linger "$user"
sudo systemctl start "user@$uid.service"
as_runner() {
  sudo -u "$user" -- env -i HOME="$home" USER="$user" PATH=/usr/local/bin:/usr/bin:/bin \
    XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" "$@"
}
cd /opt/rei2/current
# Hosted images can export the CI account's XDG paths to new user managers.
# Pin this daemon to the service user's own private runtime and bus.
as_runner test -w "$runtime"
dropin="$home/.config/systemd/user/docker.service.d"
as_runner mkdir -p "$dropin"
printf '[Service]\nEnvironment=HOME=%s XDG_RUNTIME_DIR=%s DBUS_SESSION_BUS_ADDRESS=unix:path=%s/bus\nUnsetEnvironment=XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME DOCKER_CONFIG DOCKER_HOST DOCKER_CONTEXT\n' \
  "$home" "$runtime" "$runtime" | as_runner tee "$dropin/identity.conf" >/dev/null
# This engine runs only --network=none jobs. It has no bridge to forward
# through and no reason to configure netfilter inside the user namespace.
as_runner mkdir -p "$home/.config/docker"
printf '%s\n' '{"bridge":"none","iptables":false,"ip6tables":false,"ip-forward":false,"ip-masq":false}' |
  as_runner tee "$home/.config/docker/daemon.json" >/dev/null
if ! as_runner dockerd-rootless-setuptool.sh install; then
  sudo journalctl --no-pager -n 60 "_UID=$uid"
  exit 1
fi
socket="$runtime/docker.sock"
engine() {
  as_runner docker --host="unix://$socket" "$@"
}
engine info --format '{{json .SecurityOptions}}' | grep rootless
[[ $(engine info --format '{{.CgroupVersion}}') == 2 ]]
engine pull python@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e
engine info --format '{{.CgroupDriver}} {{.CgroupVersion}} {{.ServerVersion}}'
# Reveal engine setup errors here. The forced SSH command deliberately hides
# host diagnostics from remote callers.
as_runner node --input-type=module - "$socket" <<'JS'
import { spawnSync } from 'node:child_process';
import { dockerArgs } from './dist/tools/jobs.js';
const { status, stdout } = spawnSync('docker', dockerArgs(process.argv[2], 'rei2-job-preflight'), {
  input: 'printf ready', stdio: ['pipe', 'pipe', 'inherit'], timeout: 80000,
});
if (status !== 0 || stdout?.toString() !== 'ready') throw Error('Runner preflight exit ' + status);
JS
echo '{"script":"python3 -c \"print(6 * 7)\""}' |
  as_runner env SSH_ORIGINAL_COMMAND=rei2-experiment REI_DOCKER_SOCKET="$socket" node dist/runner.js |
  jq -e '.exitCode == 0 and .stdout == "42\n" and .stderr == ""'
