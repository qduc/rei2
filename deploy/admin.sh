#!/bin/bash -p
# System operator entry point. Use only with a trusted local administrator.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077
if [[ $EUID != 0 ]]; then
  echo 'Run with sudo.' >&2
  exit 1
fi
cd /opt/rei2/current
config=/etc/rei2/config.json
case "${1:-}" in
  serve)
    echo 'Use systemctl start rei2.service.' >&2
    exit 1 ;;
  once|doctor)
    # systemd supplies the same credentials as the worker, never in argv.
    exec systemd-run --quiet --wait --pipe --collect --uid=rei2 --gid=rei2 \
      --working-directory=/opt/rei2/current --property=UMask=0077 \
      --property=LoadCredential=model:/etc/rei2/keys/model \
      --property=LoadCredential=viewer:/etc/rei2/keys/viewer \
      --property=LoadCredential=read:/etc/rei2/keys/read \
      --property=LoadCredential=control:/etc/rei2/keys/control \
      --setenv="REI_CONFIG=$config" --setenv="PATH=$PATH" \
      /usr/bin/env node dist/cli.js "$@" ;;
  backup)
    shift
    exec runuser -u rei2 -- env -i PATH="$PATH" REI_CONFIG="$config" /bin/bash deploy/backup.sh "$@" ;;
  *)
    exec runuser -u rei2 -- env -i PATH="$PATH" REI_CONFIG="$config" node dist/cli.js "$@" ;;
esac
