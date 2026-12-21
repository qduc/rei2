#!/usr/bin/env bash
# Run after test-install.sh and test-rootless.sh on this disposable VM only.
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ -x /usr/local/sbin/rei2 && -d /opt/rei2-ci-docker ]]
user=rei2job
socket=/run/user/$(id -u "$user")/docker.sock
sudo -u "$user" test -S "$socket"
if sudo -u rei2 test -r "$socket"; then
  echo 'The supervisor must not have direct access to the job engine.' >&2
  exit 1
fi
sshdir=/run/rei2-ci-sshd
keydir=/etc/rei2/runner
sudo install -d -m 0755 /run/sshd "$sshdir"
sudo install -d -m 0750 -o root -g rei2 "$keydir"
sudo ssh-keygen -q -t ed25519 -N '' -f "$sshdir/host"
sudo ssh-keygen -q -t ed25519 -N '' -f "$keydir/job"
sudo chown rei2:rei2 "$keydir/job"
sudo chmod 0400 "$keydir/job"
job_path=/opt/rei2-ci-docker/usr/bin:/usr/local/bin:/usr/bin:/bin
command="/usr/bin/env PATH=$job_path REI_DOCKER_SOCKET=$socket /usr/local/bin/node /opt/rei2/current/dist/runner.js"
printf 'restrict,command="%s" %s\n' "$command" "$(sudo cat "$keydir/job.pub")" |
  sudo tee "$sshdir/authorized_keys" >/dev/null
# Pin the generated host key directly. Only this disposable sshd uses this port.
port=24272
printf '[127.0.0.1]:%s %s\n' "$port" "$(sudo cat "$sshdir/host.pub")" |
  sudo tee "$keydir/known_hosts" >/dev/null
sudo chmod 0644 "$keydir/known_hosts" "$sshdir/authorized_keys"
sudo tee "$sshdir/sshd_config" >/dev/null <<CONF
ListenAddress 127.0.0.1
Port $port
PidFile $sshdir/sshd.pid
HostKey $sshdir/host
AuthorizedKeysFile $sshdir/authorized_keys
AllowUsers $user
StrictModes yes
PubkeyAuthentication yes
AuthenticationMethods publickey
UsePAM yes
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
PermitTTY no
CONF
sudo /usr/sbin/sshd -t -f "$sshdir/sshd_config"
sudo systemd-run --quiet --unit=rei2-ci-sshd --property=Type=exec \
  /usr/sbin/sshd -D -e -f "$sshdir/sshd_config"
trap 'sudo systemctl stop rei2-ci-sshd.service' EXIT
trap 'sudo journalctl --no-pager -n 30 -u rei2-ci-sshd -u rei2.service' ERR
config="$RUNNER_TEMP/rei2-ssh.json"
sudo cat /etc/rei2/config.json | jq --argjson port "$port" --arg user "$user" --arg dir "$keydir" \
  '.execution={ kind:"ssh", allowEvidence:true, host:"127.0.0.1", port:$port, user:$user, identity:($dir+"/job"), knownHosts:($dir+"/known_hosts") }' > "$config"
sudo install -m 0640 -o root -g rei2 "$config" /etc/rei2/config.json
sudo rei2 doctor | jq -e '.execution=="ssh" and .inferenceTested==false'
# A configured runner may be slower to start than the research service.
sudo install -D -m 0644 /opt/rei2/current/deploy/preflight.conf /etc/systemd/system/rei2.service.d/preflight.conf
sudo systemctl daemon-reload
sudo systemctl show -p ExecStartPre rei2.service | grep -F 'dist/cli.js doctor'
# An unavailable host pin must stop startup before the queued item is taken.
bad="$RUNNER_TEMP/rei2-no-pin.json"
jq '.execution.knownHosts += ".missing"' "$config" >"$bad"
sudo install -m 0640 -o root -g rei2 "$bad" /etc/rei2/config.json
if sudo systemctl start rei2.service; then
  echo 'Preflight admitted work without a trusted runner.' >&2
  exit 1
fi
sudo systemctl stop rei2.service
sudo rei2 status | jq -e '.pending==1 and .spending.calls==0 and .mode=="paused"'
sudo systemctl reset-failed rei2.service
sudo install -m 0640 -o root -g rei2 "$config" /etc/rei2/config.json
REI2_TEST_INSTALL=1 node --test --test-timeout=120000 tests/installed.integration.ts
if sudo journalctl -u rei2.service | grep -q private-ci-fixture; then
  echo 'Private prompt leaked to the journal.' >&2
  exit 1
fi
