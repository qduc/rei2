#!/usr/bin/env bash
# Use only on a disposable GitHub-hosted VM with the release already installed.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ -d /opt/rei2/current ]]
if ! command -v newuidmap || ! command -v dockerd-rootless-setuptool.sh || ! command -v slirp4netns; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends uidmap dbus-user-session slirp4netns docker-ce-rootless-extras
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
as_runner dockerd-rootless-setuptool.sh install
socket="$runtime/docker.sock"
engine() {
  as_runner docker --host="unix://$socket" "$@"
}
engine info --format '{{json .SecurityOptions}}' | grep rootless
[[ $(engine info --format '{{.CgroupVersion}}') == 2 ]]
engine pull python@sha256:2dafa4c95926379dcc636436837cce19e084c7c42cf65f141e011529febca06e
echo '{"script":"python3 -c \"print(6 * 7)\""}' |
  as_runner env SSH_ORIGINAL_COMMAND=rei2-experiment REI_DOCKER_SOCKET="$socket" node dist/runner.js |
  jq -e '.exitCode == 0 and .stdout == "42\n" and .stderr == ""'
