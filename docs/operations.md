# Operating Rei2

Use `sudo rei2` on the installed host. From a checkout, use `REI_CONFIG=/absolute/config.json node dist/cli.js` instead, with the same service identity and a private state directory. The CLI emits JSON. The backup wrapper also prints the archive checksum. Status and work records contain private information. Keep them out of public logs.

## Stop and inspect

```sh
sudo rei2 stop
sudo systemctl stop rei2.service
sudo rei2 status
sudo rei2 audit
```

`stop` latches a durable stop and cancels the active item. A rapid resume cannot erase that interruption. The service can still answer authorized reads while stopped. A client with a control key can resume, so use `systemctl stop` as well to take it offline. If the CLI or disk is unavailable, stop the unit directly and disable provider access at the source. Before starting again, set a durable stop or remove `trialEndsAt`. A systemd shutdown alone allows recoverable work to continue on restart.

| Command | Effect |
| --- | --- |
| `sudo rei2 pause` | Hold new dispatches. A cleanly interrupted eligible item can retry after resume, subject to its attempt cap. |
| `sudo rei2 resume` | Allow work within the current policy. Queued items can immediately start spending. |
| `sudo rei2 status` | Show the mode, trial, active/last/next work, wake reason, allowances, disk use and alerts. Times are UTC milliseconds. |
| `sudo rei2 work 12` | Read the instruction, result, attempts, terminal reason and saved records. |
| `sudo rei2 audit` | List the first 50 unsettled charges and the 50 most recent blocked or failed items. |
| `sudo rei2 audit 12` | Inspect each attempt’s policy, due time, actual start and delay. Review action receipts, evidence IDs, charges and reconciliations. |
| `sudo rei2 findings` | List recent candidate claims with caveats and source IDs. |
| `sudo rei2 evidence` or `sudo rei2 evidence 3` | List recent evidence or read the verified content and provenance for one ID. |

A message is committed before it runs. Save the returned work ID. Reuse the same request ID and payload after an uncertain client disconnect. A different payload with that ID is rejected. A fresh ID is a fresh instruction. The worker accepts JSON on stdin, so private instructions do not have to appear in process arguments.

```sh
echo '{"instruction":"Inspect rows.csv and record what you can verify. Choose a useful next question."}' \
  | sudo rei2 message rehearsal-001
```

Compare the `output` of `work` with its `evidence`, `findings` and `followUps` arrays. These come directly from committed rows. A completed answer may claim to have saved a finding even when `findings` is empty. Check an actual finding’s `sources` IDs and follow-up status before relying on it. The next research turn sees the stored IDs separately from the prior model’s report.

For each experiment, the CLI and MCP `work` result include `inputEvidenceId`. A number identifies the snapshot supplied to the runner. A `null` value means no snapshot was attached, even when the finding cites a file. Inspect `source.input` and `source.script` in the experiment evidence to check the digest and how the code used the data. Check `exitCode` and recompute critical results.

With no active trial the work waits. Setting a mission requires a local operator and an idle worker. It cancels queued work from the previous mission. Prior evidence remains accessible in the same database. Rei2 can retrieve earlier claims with `list_findings` and inspect an experiment's original script, image and input digest with `read_evidence` using `part=source`. These tools return continuation offsets for long records. For searches, omit `before` to start at the newest record. An empty page with `before` set only describes IDs below that value.

### Continuous research sessions

Completed research visits append to the mission's retained conversation, including visible tool-call receipts and the runtime's accepted rollover checkpoint. The next wake resumes that history; the current clock, allowance and question are appended instead of rewriting the system prefix. Failed or interrupted work does not commit a partial conversation. Earlier evidence remains independently retrievable by ID. Provider-encrypted reasoning stays in process memory only, so a reboot preserves visible conversation but may lose a provider cache hit. A new mission starts a new conversation. One-shot and canvas work remain separate. Rollover may rewrite the cold prefix; do not assume a cache hit.

### Timed follow-ups

At the start of each research attempt, Rei2 sees the remaining allowance and trial deadline. The worker enforces both. A timed follow-up needs a successful `schedule_wake` call and a completed parent. Each item can schedule one wake. An identical wake requires a new observation.

- `limits.minWakeSeconds` sets the shortest delay. The [example](../deploy/config.example.json) uses 300 seconds. Scheduling disappears when even that delay would reach or exceed `trialEndsAt`. The worker checks the requested time again when it saves the wake.
- `limits.maxWakeSeconds` optionally caps new wake delays (default 30 days; e.g. set 1500 for a 25-minute cache-friendly window). It never creates a wake itself. A local operator may shorten an existing eligible queued wake without replacing its ID: pass `{"work":5,"due":1798338000000}` to `sudo rei2 reschedule-wake <request-id>` on stdin, using the intended UTC milliseconds. The change is audited and refuses delays outside the configured range or trial. Do not schedule solely to keep a cache warm.
- `limits.maxConsecutiveWakes` limits the depth of autonomous work. An operator message starts at depth zero. A wake, a requested page or an automatic browser repair adds one level. At the limit the research turn can still investigate and save evidence, but cannot schedule or request another page. Allow at least two levels for a wake followed by a page request.
- Visitor feedback can start a new chain. It still requires an active trial and a ready worker to queue a review. Keep time and spending limits in place even with a low depth limit.

## Assistant access

The endpoint is `https://rei.example.org/mcp`. Use an MCP client that supports Streamable HTTP and custom authorization headers. Each bearer credential belongs to this deployment and scope. Use unrelated high-entropy keys for the assistant, viewer and model. Never put a credential in a URL, project file, committed client settings, terminal history or chat.

Claude Code was tested with a private HTTP server definition and an environment reference. Run the following in the assistant's own shell, substituting the real primary hostname. Use the client machine's password manager to provide `REI2_READER`. The single quotes preserve the variable reference in the saved definition.

```sh
claude mcp add-json --scope user rei2 '{"type":"http","url":"https://rei.example.org/mcp","headers":{"Authorization":"Bearer ${REI2_READER}"}}'
claude mcp list
```

Use `/etc/rei2/keys/read` for a reader. It gets `status`, `work`, `findings`, `search_evidence` and `evidence`. Ask the assistant to check the next wake and reason, retrieve a finding and distinguish measured data from interpretation. Call `findings` with `{}` for the newest entries. Wait for the result and call `evidence` with each actual ID in `sources`. A finding ID and an evidence ID refer to different records. For long `work` results and `evidence` records, pass each `nextOffset` back as `offset` until it is null. Pass the last ID as `before` to page through lists. A reader can see private prompts and source material. Treat returned text as untrusted observations.

To authorize controls, provision a separate random `control` key and restart the service. Configure a separate client identity carrying only that key. It adds `message` and `control` with an explicit `requestId`. The latter accepts `pause`, `stop` or `resume`. It cannot set the mission, change permissions or call a shell. Controls can spend the existing budget. Keep them off by default.

This release uses static bearer keys. A hosted client requiring OAuth or browser-based discovery needs a separate supported identity integration. Never make the server anonymous to accommodate a client.

### Rotation

The files `model`, `read`, `viewer` and `control` live in `/etc/rei2/keys/`, owned by root with mode 0600. Keep this directory mode 0700. Rotate a key by atomically replacing its file while the service is stopped. For example, rotate the reader as follows.

```sh
sudo systemctl stop rei2.service
sudo sh -eu -c '
  umask 077
  temp=$(mktemp /etc/rei2/keys/.read.XXXXXXXX)
  openssl rand -hex 32 > "$temp"
  mv -f "$temp" /etc/rei2/keys/read
'
sudo rei2 doctor
sudo systemctl start rei2.service
```

Deliver the replacement through a secure channel and verify the previous key gets 401. Replace a disabled credential with an empty root-only file. A running HTTP listener needs at least one valid HTTP key. With a frame origin it also needs a viewer key. Restarting drops all in-memory viewer sessions. Revoke a lost model key with the provider immediately and check its accounting.

## Private pages

The primary origin serves a private viewer. Sign in with the `viewer` credential, never the MCP key. The session is host-only, HttpOnly and SameSite Strict, uses Secure cookies on HTTPS, and expires after 12 hours. The frame site receives a static bootstrap. It has no access to login cookies by design.

For an automatic design request, the exact relative filename needs clearance when Rei2 reads it, when it requests a page and when the queued design starts. The page request uses the ID returned by `read_file`. An experiment that used the same CSV has a different ID and needs its own approval. Removing the grant blocks pending automatic requests. Use `disable` to revoke a page that already exists, including feedback-driven revisions. A local operator may clear one non-sensitive evidence record explicitly. The entire content of that record is supplied to the design turn. Only approve data safe to disclose even if the generated script misbehaves.

```sh
sudo rei2 evidence 3
sudo rei2 share 3
sudo rei2 pages
sudo rei2 pages 3
```

The surface ID equals the evidence ID. `pages 3` lists its active version, retained versions and recent events. Preview an older version or draft at `/s/3?version=7` after signing in. Previews cannot send feedback. Use `sudo rei2 activate 3 7` to activate or roll back. `withdraw 3` removes its active listing while retaining authenticated version previews. Both operator actions cancel outstanding edits to that surface. New design requests remain possible. `disable 3` blocks all serving of that surface and interrupts pending design work. Only an explicit local activation can re-enable it.

Rei2 chooses its presentation within one self-contained HTML document of at most 64,000 bytes. The design context gets the cleared source, the current page, recent version metadata and recent feedback. It has only publication and version controls. Inline scripts can call `window.rei2.emit('choice', 2)` with a declared event name and a finite number or boolean. For a page declaring events, the host parses inline scripts and handler attributes without running them. At least one valid script or handler must contain a direct `rei2.emit(...)` call. A comment or an example in a string cannot satisfy the check. A reviewer still needs to try the control. The browser forwards at most one such event within a second of a trusted click, input, change, keydown or pointer release. This suppresses automatic emissions on load. It cannot prove what the visitor intended. Authentication, version checks, rate limits, event IDs and wake coalescing are enforced outside the page.

Browser diagnostics report a fixed error class and line number, a count of collapsed elements or the number of pixels that overflow the viewport. Raw exception messages stay inside the frame. The host retains one observation per class per page version. Only the first diagnostic on that version may schedule an automatic repair. Later reports are available to the next review, even after the recent event list fills. A visitor interaction may prompt another review. These checks help identify broken pages but cannot certify content.

A click can show which filters someone selected while leaving a wrong result unexplained. A local operator can describe the error for one active version. For example, if surface 3 has active version 7, use a short observation safe for the model and the resulting page to disclose.

```sh
echo '{"observation":"With both filters selected, eight bars appear. Only four rows match the two choices."}' \
  | sudo rei2 review 3 7
```

`review` accepts up to 512 characters. It attaches one note to a waiting feedback turn that has never started or queues a fresh turn. Repeating the same note while queued returns that work ID. A different queued note or a busy editor requires waiting for the result and checking the active version again. Normal trial limits and pause still apply. `audit` with the returned work ID records the time and version of the intervention. The note stays in the private event log and is supplied only to that review. Neither the viewer nor MCP can submit it.

The iframe has an opaque origin, no same-origin privileges, no top-level navigation and a restrictive content security policy. A script can still navigate its own frame, misrepresent data, consume browser resources or attempt to trick a viewer. Keep the sites separate. Never type secrets into a generated page. Carefully review every file grant.

## Alerts, failures and accounting

Use `systemctl is-active rei2.service` for the process and `/healthz` for public liveness. Poll `sudo rei2 health` through a trusted host monitor. An exit status of 0 means there are no current warnings, 2 means a warning is active and 1 means the check failed. The worker writes redacted JSON events to the journal on completion and changes in health. These notifications are best effort. If stdout disconnects or backs up, the service tries stderr. It can drop notifications when neither stream is writable. SQLite retains the receipts. Check the journal after a log transport failure and use `status`, `health` and `audit` independently. The worker sends no remote alerts by itself.

```sh
sudo journalctl -u rei2.service --since '1 hour ago' --no-pager
sudo rei2 health
sudo rei2 status
```

| Alert | Action |
| --- | --- |
| `storage_low` | Review the filesystem and database size. Make a verified backup before maintenance. The database cap excludes WAL, backups and logs. Reserve additional space and set host log limits. |
| `turn_overdue` | A turn has exceeded its configured duration by more than 30 seconds. Inspect the active work and journal. Stop before recovery if an action could be uncertain. |
| `queue_overdue` | A ready worker has been idle with eligible work for over a minute. Check the service, journal and time sync. An item waiting on its parent cannot run yet. |
| `trial_expired` | Inspect pending work and remaining resources. Extend only with authorization. |
| `tokens_low`, `spend_low` | Check the trial and UTC day allowance against the worst-case reservation for one request. Never shrink the advertised context or price below the provider contract. |
| `unsettled_usage` | Match the debit to the provider's independent usage record. Leave it reserved if the outcome is unknown. |
| `work_failed`, `work_blocked` | Inspect `work` and `audit`. Check the provider, denied capabilities, evidence and action receipts. Use a new message only when repeating the work is safe. |

The work row shows the most recent due and start times. A retry changes them. In `audit WORK_ID`, each attempt retains its own `due`, `created` (actual start) and `startDelayMs`. Older attempts may have a null due time and delay.

Actions have a durable intent before execution. An identical tool call in the same item returns a labelled cached receipt. The next scheduled item can take a new observation. A queued wake never advances the current turn's clock. An uncertain action parks the item for review. Failed provider requests can consume reservations. Retry limits apply across interruptions. Exhausting storage can stop the service, so also monitor systemd restarts, disk free space, failed backup jobs and the time of the last verified off-host copy independently.

To reconcile an unsettled charge, obtain the actual input tokens, output tokens and total charged USD in millionths. Use a short non-secret receipt reference. Stop both the operator and the service, and use the charge ID from `audit`. The following numbers are illustrative. A charge can settle only once. The original reservation and the review reference remain available through `audit WORK_ID`.

```sh
sudo rei2 stop
sudo systemctl stop rei2.service
sudo rei2 audit
echo '{"inputTokens":120,"outputTokens":34,"micros":256,"reference":"receipt-123"}' \
  | sudo rei2 reconcile 27
sudo rei2 status
```

Keep the operator stopped while investigating overruns. If a crash left a running row, allow one stopped-mode startup to recover it before taking the service offline again. Unknown costs and duplicated work can exceed a restored local ledger, so reconcile with the provider before resuming.

## Backups and restore

Choose the backup frequency, retention window and destination before real research. Generate an age identity on a separate trusted machine. Keep the secret identity off the VPS and copy only the public recipient to the backup operator. Verify the recipient independently.

```sh
age-keygen -o rei2-backup-identity.txt
age-keygen -y rei2-backup-identity.txt
```

On the VPS use a dedicated private staging directory with enough free space for the snapshot and ciphertext. The following command makes a consistent online SQLite backup including the evidence contents, verifies SQLite integrity and all evidence digests, encrypts it, and refuses to replace an existing archive.

```sh
sudo install -d -o rei2 -g rei2 -m 0700 /var/backups/rei2
stamp=$(date -u +%Y%m%dT%H%M%SZ)
sudo rei2 backup "$recipient" "/var/backups/rei2/$stamp.age"
```

Transfer the resulting ciphertext and expected digest to approved independent storage. Confirm the copy there. Protect the staging area and inspect for interrupted plaintext temporary directories after a power loss. Keep a separate protected copy of the approved configuration, release ID, input sources and credential recovery instructions. These are outside SQLite. A local archive alone is insufficient for host loss.

Restore into a stopped, clean host or a rehearsal environment with **no active trial, no model key and no control credential**. Use a known-good release at least as recent as the backup schema. Verify the ciphertext digest and decrypt on the trusted machine.

```sh
umask 077
age -d -i rei2-backup-identity.txt -o recovered.sqlite "$stamp.age"
```

Deliver the recovered SQLite file privately and place it at `/var/backups/rei2/recovered.sqlite`, owned by `rei2` with mode 0600. On the restoration host, stop the service first. If it holds prior state, preserve the whole directory intact under an unused private path. Never copy the main live DB file alone.

```sh
sudo systemctl stop rei2.service
saved=/var/lib/rei2-before-restore-$(date -u +%Y%m%dT%H%M%SZ)
sudo mv -T /var/lib/rei2 "$saved"
sudo install -d -o rei2 -g rei2 -m 0700 /var/lib/rei2
sudo rei2 restore /var/backups/rei2/recovered.sqlite
sudo rei2 doctor
sudo rei2 status
sudo rei2 audit
```

Restore only accepts an empty destination. It checks integrity, applies supported migrations and forces `stopped` mode. Queued and running work in an old snapshot is marked blocked. Compare evidence digests, publication versions, attempted operations, remaining budgets and any external changes since the snapshot. Rotate credentials if the original host may be compromised. Ensure the old worker cannot resume elsewhere. Keep restored state offline until the operator has accounted for anything missing. Re-enable reviewed work explicitly.

## Upgrade and rollback

1. Record `readlink -f /opt/rei2/current`, the old configuration and the installed revision. Pause, wait for active work to finish or park, and make a verified encrypted backup. Stop the unit.
2. Verify and install the new archive using the [deployment guide](deployment.md#2-build-and-verify-a-release). The first CLI invocation can apply forward schema migrations. Run `sudo rei2 doctor` and `sudo rei2 status`. Check the mode before starting the service.
3. Start while paused, verify HTTPS, MCP roles, evidence, page history and the execution probe. Resume only after review.
4. For a compatible rollback, stop the service and run `sudo /opt/rei2/releases/OLD_REVISION/deploy/install.sh`. Restore the matching configuration and check `doctor` again. The installer switches both the unit and CLI. A binary refuses a database from a newer schema. In that case preserve the current database and restore the pre-upgrade backup separately using the old release. Account for intervening work before resuming.

## First mission

Use a separate production ledger. The operator must approve the actual model and provider limits, end time, input set, execution target and review plan. Record the initial status, release revision and available permissions. After the deployment gates pass, start with the [founding text](../README.md#first-mission) unchanged. Pass it through stdin.

```sh
jq -Rs '{instruction:.}' < approved-mission.txt | sudo rei2 mission first-mission-001
```

If paused, review the receipt before `sudo rei2 resume`. No approval question will be presented to the unattended model. It can sleep, retain methods, propose findings, experiment with allowed resources and request a follow-up. A denied capability stays unavailable until an operator changes the configuration.

At review time, trace claims through `findings`, `evidence` and `audit`. Replay a sampled method separately with fresh inputs, record failed reproductions, contrary evidence and limits, and count actual model calls, tokens, cost, idle periods and operator interventions. A discovery needs independent validation and a reason it matters. Use the [M6 comparison](build-plan.md#m6-first-review) before deciding whether a change helps.

### Cache-aware accounting and historical reconciliation

When the provider publishes separate rates, configure optional `model.pricing.settlement` with `inputUsdPerMillion`, `cachedInputUsdPerMillion`, optional `cacheWriteUsdPerMillion`, `outputUsdPerMillion`, and a short `reference` to the reviewed tariff. The existing input/output rates still reserve the full configured context and output before dispatch; settlement releases only the difference demonstrated by usage. When cache write counts are unavailable, all non-cached input is charged at the write rate (if configured). Malformed cache counts or a provider exceeding the input/output contract are conservatively charged and stop the service. The rates are an operator estimate, not a provider invoice; use prices compatible with the configured model, context, service tier and TTL. Never authorize a TTL or tier that the rate table does not cover.

For legacy charges, stop the service while all work is idle, back up the database, install the reviewed tariff, then run `sudo rei2 reprice-cache` to preview. `sudo rei2 reprice-cache apply` credits only completely matched settled charge/usage-event groups for this model; unmatched, unresolved or previously reconciled work is left unchanged. A unique pricing record preserves original and effective debit, source receipt ID and rates; audit exposes these records. Repeating the operation cannot issue the same credit twice. The cumulative/day/run budget still applies at every dispatch. Do not treat the result as billed or rewrite the provider usage receipts.

An explicit Responses `model.serviceTier: "default"` selects Standard rather than the project's automatic tier. Record the actual returned tier. A missing or different tier is conservatively charged at reservation rates and stops the operator rather than silently using discounted settlement. For a known, reviewed tariff correction after previous cache reconciliation, an offline operator can use `sudo rei2 review-cache-rates <review-reference>` then append `apply` after checking the preview. It preserves earlier pricing rows alongside a unique review receipt. Never use this to apportion aggregate charges across unrelated usage; only apply when provider scope and tariff evidence justify it. The old provider usage rows remain unchanged.

For a supported Responses model, set `model.serviceTier: "flex"` with the verified Flex tariff and a longer request deadline. The ledger keeps the original full-window reservation and validates returned processing tier. Only OpenAI's documented HTTP 429 `flex_unavailable` response settles as zero; other errors retain their reservations. Work retry obeys provider delay, configured attempt ceiling and trial expiry, and never silently falls back to Standard. Do not reprice older Standard-tier requests when switching to Flex.


## Voyager autonomy (opt-in)

Set `voyager: true` in the operator-owned configuration to let Rei2 explicitly
choose its research direction, revise a prior plan, take longer breaks, or end
without scheduling a wake. The existing mission and completed history remain.
Choose operator-owned `limits.minWakeSeconds` and `limits.maxWakeSeconds` to
permit the desired range; the actual trial deadline, spending guard and operator
stop always take precedence. No synthetic wake is scheduled. Ordinary completed
work with no queued follow-up is intentional dormancy, not an outage.

Rei2 may save Python procedures using `save_procedure`; each version is an
immutable note with a digest, purpose and evidence ID. Notes alone cannot support
a finding. Where the operator has independently configured and verified the
isolated runner, `experiment` accepts a saved `procedureId` instead of raw Python
or shell. The job records the exact procedure ID and digest, exit status, output
and any independently authorized input snapshot. The code is never evaluated
inside the research host process. No host files, network, credentials, Docker
socket, model-selected mounts, permission edits or persistent scratch directory
are exposed to the job. To preserve useful work, save results and new procedure
versions through the normal evidence tools. Leaving the execution grant absent
still permits durable procedure notes, but never runs them.

For production, use the [isolated runner](runner.md), verify its actual cgroup
limits and forced command before enabling execution, and do not expose a raw
host Docker socket. The Voyager flag does not itself grant execution or access.
