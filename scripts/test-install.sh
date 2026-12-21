#!/usr/bin/env bash
# This test owns its entire throwaway GitHub-hosted Ubuntu VM.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ "$(ps -p 1 -o comm=)" == systemd ]]
revision=$(git rev-parse HEAD)
name=rei2-${revision:0:12}
cd release
sha256sum -c "$name.tar.gz.sha256"
root=$(sudo mktemp -d)
sudo tar --no-same-owner -xzf "$name.tar.gz" -C "$root"
release="$root/$name"
# systemd uses the system PATH, independent of the setup-node action.
sudo install -m 0755 "$(command -v node)" /usr/local/bin/node
sudo "$release/deploy/install.sh"
if systemctl is-active --quiet rei2.service; then
  echo 'Fresh install started the service without operator approval.' >&2
  exit 1
fi
sudo test -f "/opt/rei2/releases/$revision/REVISION"
sudo test ! -s /etc/rei2/keys/model
sudo test ! -s /etc/rei2/keys/control
sudo test -s /etc/rei2/keys/read
sudo test -s /etc/rei2/keys/viewer
sudo -u rei2 test ! -r /etc/rei2/keys/viewer
sudo -u rei2 test ! -w /opt/rei2/current/dist/cli.js
sudo -u rei2 test ! -w /etc/rei2/config.json
sudo rei2 doctor | jq -e --arg revision "$revision" \
  '.revision == $revision and .inferenceTested == false and .execution == "disabled"'
ready() {
  curl --retry-connrefused --retry 5 --retry-delay 1 --fail --silent --show-error \
    http://127.0.0.1:3021/healthz | jq -e '.ok'
}
assert_installer_refuses() {
  local state=$1 output unit_before
  [[ $(systemctl show -p ActiveState --value rei2.service) == "$state" ]]
  unit_before=$(sudo sha256sum /etc/systemd/system/rei2.service)
  if output=$(sudo "$release/deploy/install.sh" 2>&1); then
    echo "Installer unexpectedly accepted rei2.service in $state state." >&2
    return 1
  fi
  grep -q 'Stop rei2.service' <<<"$output"
  sudo test -f /etc/systemd/system/rei2.service
  [[ $unit_before == "$(sudo sha256sum /etc/systemd/system/rei2.service)" ]]
}
diagnose() {
  sudo journalctl --no-pager -u rei2.service --lines=25
}
trap diagnose ERR
sudo systemctl start rei2.service
ready
[[ $(systemctl show -p User --value rei2.service) == rei2 ]]
[[ $(curl -so /dev/null -w '%{http_code}' http://127.0.0.1:3021/mcp) == 401 ]]
# Re-running the installer must refuse an active service without replacing its unit.
assert_installer_refuses active
sudo rei2 pause ci-hold
echo '{"instruction":"private-ci-fixture"}' | sudo rei2 message ci-command
sudo systemctl restart rei2.service
ready
sudo rei2 status | jq -e '.mode == "paused" and .pending == 1 and .spending.calls == 0 and .trialActive == false'
sudo systemctl stop rei2.service
( # Keep the temporary sleep drop-in scoped to this check, including failures.
  dropin=/run/systemd/system/rei2.service.d/ci-activating.conf
  cleanup_activating() {
    sudo systemctl stop rei2.service || true
    sudo rm -f "$dropin"
    sudo systemctl daemon-reload
  }
  trap cleanup_activating EXIT
  sudo install -d /run/systemd/system/rei2.service.d
  printf '[Service]\nExecStartPre=/usr/bin/sleep 90\n' | sudo tee "$dropin" >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl start --no-block rei2.service
  activating=false
  for _ in {1..100}; do
    if [[ $(systemctl show -p ActiveState --value rei2.service) == activating ]]; then
      activating=true
      break
    fi
    sleep 0.1
  done
  [[ $activating == true ]]
  assert_installer_refuses activating
)
# Re-running a release install must preserve both secrets and the queue.
before=$(sudo sha256sum /etc/rei2/config.json /etc/rei2/keys/viewer)
sudo "$release/deploy/install.sh"
[[ $before == "$(sudo sha256sum /etc/rei2/config.json /etc/rei2/keys/viewer)" ]]
sudo rei2 status | jq -e '.mode == "paused" and .pending == 1'
if sudo journalctl -u rei2.service | grep -q private-ci-fixture; then
  echo 'Private prompt leaked to the journal.' >&2
  exit 1
fi
