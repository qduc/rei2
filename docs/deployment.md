# First VPS deployment

This runbook brings up an idle, authenticated installation, gives it a bounded rehearsal, and checks recovery before a mission. Use a new VPS or a host whose owner has approved these changes. Keep the real mission, credentials, state, generated pages and interaction logs out of the public repository.

## 1. Prepare the host

- Use a 64-bit Linux host with systemd, cgroup v2, working UTC time sync and local persistent storage. Ubuntu 24.04 LTS is the tested service target. SQLite WAL and the worker lock require a local filesystem.
- For a hosted model, start with 2 vCPUs, 4 GiB RAM and 20 GiB disk as a sizing estimate. Model serving needs a separate capacity estimate. A loopback endpoint alone does not install a model.
- Install a supported, patched Node 24.x release (24.15 or later) on the system PATH, accessible to `rei2`. Use the vendor's verified distribution. Install Caddy 2, `curl`, `jq`, `openssl` and `age`. The release itself needs no compiler, Git, npm or model download at runtime.
- Keep SSH key-only and restrict it to the administration network. Keep a second verified login open while changing firewall rules. Allow public TCP 80/443 for Caddy only when the domain is ready. Block inbound access to the worker port, inference server, Docker API and Caddy admin port, including over IPv6. Do not expose a Docker TCP socket.
- Choose a primary hostname and an unrelated site for executable frames. For example, `rei.example.org` and `canvas.example.net`. Point DNS to the VPS. Add AAAA records only for working IPv6. Avoid shared accounts and wildcard cookies on these hosts.
- Choose an off-host backup destination and an operator-held age identity. Establish the model, authorized data, provider hard cap, trial duration and recovery policy before enabling work.

## 2. Build and verify a release

Build on a clean Linux checkout of the chosen, reviewed commit with Node 24.15+ in the 24.x series, npm, Git, OpenSSL, GNU tar and Python 3.9+. The script takes an allowlist of files from Git, compiles in a fresh directory and installs locked production dependencies with lifecycle scripts disabled. The archive includes the unit, installer, CLI, runner and guides. The guides link directly to the matching Git revision for source and tests omitted from the archive. Production data and credentials stay elsewhere.

```sh
npm ci --ignore-scripts
npm run check
npm run package
bash scripts/test-package.sh
name=rei2-$(git rev-parse --short=12 HEAD)
(cd release && sha256sum -c "$name.tar.gz.sha256")
git rev-parse HEAD
```

Transfer the archive and checksum over a verified SSH connection. Compare the SHA-256 and full revision with the values from the trusted build machine. An adjacent checksum alone cannot authenticate a release. On the VPS, in a directory containing the transferred pair, set `name` to the archive stem and `revision` to the full commit ID.

```sh
sha256sum -c "$name.tar.gz.sha256"
stage=$(sudo mktemp -d)
sudo tar --no-same-owner -xzf "$name.tar.gz" -C "$stage"
test "$(sudo cat "$stage/$name/REVISION")" = "$revision" &&
  sudo "$stage/$name/deploy/install.sh"
sudo rei2 doctor
sudo rei2 status
```

The installer manages `/opt/rei2/releases/<revision>` and an atomic `current` symlink. It creates a dedicated `rei2` system user, `/var/lib/rei2` with mode 0700, the root-owned `/etc/rei2/config.json` and root-only keys in `/etc/rei2/keys/`. It refuses to switch releases while the unit is active, starting or stopping. A first install also refuses unmanaged paths. It preserves existing configuration, keys and data on upgrades. Review the [unit](../deploy/rei2.service) and any local overrides before starting.

The example listens only on loopback. The service starts manually. Without `trialEndsAt` autonomous work stays queued. The viewer and MCP reader get separate random keys. The model and MCP control key files start empty. Keep empty files for disabled keys because systemd loads all four paths.

## 3. Start idle, then put HTTPS in front

On first boot, with the example config unchanged, exercise the loopback listener.

```sh
sudo systemctl enable --now rei2.service
curl -fsS --retry-connrefused --retry 5 --retry-delay 1 http://127.0.0.1:3021/healthz
sudo rei2 status | jq '{mode, trialActive, pending, spending}'
sudo systemctl stop rei2.service
```

Use `sudoedit /etc/rei2/config.json` to set `http.origin` and `http.frameOrigin` to the two exact HTTPS origins with no trailing slash. Use `https://rei.example.org` and `https://canvas.example.net` only as placeholders. Keep `http.port` at 3021 unless you also change the upstream in Caddy.

Adapt [deploy/Caddyfile](../deploy/Caddyfile) and import the two site blocks into the host's Caddyfile. Preserve any unrelated routes. The frame host serves only a public, data-free bootstrap. The primary origin requires a session for page data or a scoped bearer key for MCP. Caddy preserves the requested Host header. Direct requests with an unexpected host fail.

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo rei2 doctor
sudo systemctl start rei2.service
sudo systemctl reload caddy
curl -fsS https://rei.example.org/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://rei.example.org/mcp
curl -sS -o /dev/null -w '%{http_code}\n' https://rei.example.org/s/1
curl -sS -o /dev/null -w '%{http_code}\n' https://canvas.example.net/mcp
```

Expect `{"ok":true}`, then 401, 401 and 404. Repeat from outside the VPS with normal TLS verification. The public health response proves the listener is alive. Use `sudo rei2 health` for operational alerts. If the two-site setup is unavailable, remove `http.frameOrigin` and the frame site. MCP can run independently. Never serve generated pages on the control origin.

## 4. Configure inference and grants

See the [example](../deploy/config.example.json) and [validated schema](../src/config.ts). Unknown fields fail validation. The worker reads the file and credentials at startup. Stop the service before editing the authority or switching providers. Run `sudo rei2 doctor`, then start the service. Doctor checks SQLite, evidence integrity, available storage, credentials and any configured execution target. It does not send a model request.

Choose an endpoint with function tools, stable call IDs and reported input and output usage. A local endpoint must be on loopback. A remote endpoint requires HTTPS, a scoped `model` key, explicit pricing and nonzero financial ceilings. Keys belong in the systemd credential files. The JSON must contain no secret tokens.

### OpenAI Responses

For [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra/), replace the entire `model` object with [deploy/terra.model.json](../deploy/terra.model.json). This selects `api` set to `responses` with medium reasoning effort. The worker sends `store: false` and replays tool results in the same attempt. It retains encrypted reasoning in memory only for the attempt. Provider data-handling terms still apply. Only explicitly configured local tools are offered.

The example bounds input at 32,768 tokens and output at 4,096 per call. It reserves $0.1024 before each dispatch using $2.50 per million input tokens to cover standard cache writes and $5 per million output tokens. Check the [current pricing](https://developers.openai.com/api/docs/pricing/) and your project's service tier before using it. The example assumes short-context standard service. Rei2 applies the conservative input rate even to cached tokens. The ledger is an allowance estimate. Compare it to your provider's invoice. The profile alone grants no spending.

### Chat Completions

Omit `api` or set it to `chat-completions`. Set `tokenField` to `max_completion_tokens` for providers that require it. Only set `model.reasoningEffort` when the endpoint supports `reasoning_effort`. For [OpenAI GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna/) function calls, use `https://api.openai.com/v1/chat/completions`, `name` set to `gpt-6-luna`, `tokenField` set to `max_completion_tokens` and `reasoningEffort` set to `none`. The audit record includes the selected protocol and both options.

### Provider access and limits

When a trusted network proxy is required for inference, explicitly set `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY` in the worker environment. Node applies `NO_PROXY`. Without the opt-in the model client connects directly. Local inference and the research fetch tool always use direct connections. Keep TLS verification enabled and use a proxy you trust with provider traffic.

For metered use, the following numbers demonstrate units only. Replace all values with the model's maximum applicable prices and the approved ceilings. Include any cache write premiums in the input rate and any reasoning tokens billed as output. Leave the provider disabled if the charging method cannot be bounded this way.

```json
{
  "model": {
    "url": "https://provider.example/v1/chat/completions",
    "name": "replace-with-authorized-model",
    "contextTokens": 16384,
    "maxOutputTokens": 3072,
    "pricing": {
      "kind": "metered",
      "inputUsdPerMillion": 1,
      "outputUsdPerMillion": 4
    }
  },
  "limits": {
    "runMicros": 100000,
    "dayMicros": 500000,
    "trialMicros": 1000000,
    "dailyTokens": 100000,
    "trialTokens": 200000
  }
}
```

For these illustrative prices the worker reserves 28,672 microdollars and 19,456 tokens before one dispatch. It settles measured usage, rounds up to a microdollar, and retains the reservation when usage is uncertain. All retries count. The day rolls at 00:00 UTC. Trial totals follow the database across restarts, model changes, new missions and deadline extensions. Use a separate provider project with a hard cap to cover pricing mistakes, provider-side fees and in-flight calls.

| Optional grant | How to authorize it |
| --- | --- |
| Local input | Set `readRoot` to an existing dedicated, read-only directory outside credentials, config and state. Use ordinary single-link UTF-8 files no larger than `limits.toolBytes` (16,384 bytes by default). Assume their contents can reach the model. |
| HTTPS research | Set `fetchHosts` to exact approved DNS names. All paths and query strings at a permitted host can be requests. Consider what an untrusted source could persuade the model to send there. The reader connects to verified public IP addresses directly and has no proxy fallback. |
| Execution | Configure a dedicated [isolated runner](runner.md). Consider `allowEvidence` separately. Run doctor after each host, socket or image change. |
| Canvas | List only explicitly non-sensitive relative paths in `http.canvasFiles` before capture, or approve a particular evidence ID with `share`. Read the [browser boundary](operations.md#private-pages) first. |
| MCP | Give a chosen client only its [read credential](operations.md#assistant-access). Issue a distinct control credential after review. |

Revoking a read grant prevents new reads. The database still contains prior evidence and records, which later research and authenticated assistants can retrieve. Use a separate state directory when changing who may see that material. When switching providers, also replace or empty the `model` key file before starting the service.

## 5. Rehearse before authorizing research

1. Keep production credentials and data out of the rehearsal. Use synthetic inputs, an authorized model and a separate state directory or a fresh installation. With the service stopped, run the [one-shot file test](../README.md#try-the-worker) through `sudo rei2 once`. Check that the winner and digest change, then confirm a denied file yields no read.
2. Enable only the approved test capabilities. Set an explicit UTC `trialEndsAt` such as the output of `date -u -d '+2 hours' '+%Y-%m-%dT%H:%M:%SZ'`. The window needs room for a wake and the selected model's runtime. Set limits for the rehearsal. Start the worker and send a benign `message` with a stable request ID. Keep the real mission inactive.
3. Check the queued wake, an isolated experiment, a candidate finding and its original evidence. Disconnect the operator's devices. Reboot the VPS while the worker is idle with a wake due later. Verify systemd startup, one worker, the same work ID and bounded resumed progress. Check for stale reservations.
4. Verify an external assistant can retrieve the source over TLS. Open a private page, interact, confirm feedback and inspect a revision. Test revocation, rollback, stop and a clean [restore](operations.md#backups-and-restore). Send alerts to the chosen operator monitor only after authorizing that destination.
5. Stop and archive the rehearsal separately. For a fresh research database, move the stopped state directory intact to protected storage and recreate a private empty `/var/lib/rei2`. Remove the rehearsal deadline, keys and grants. Recheck the provider's actual remaining allowance. A new database starts a new local ledger.
6. Record the revision, model, budget, authorized capabilities, end time and review criteria. Only after the checks and explicit mission authorization, follow [First mission](operations.md#first-mission).

See [operations](operations.md) for routine controls, credential rotation, recovery and upgrades.
