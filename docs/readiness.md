# Deployment readiness

**Release scope** · One Linux host, one operator, one active item at a time. The repo contains a deployable service and a reproducible rehearsal. It does not provision infrastructure, authorize spending or activate the research mission. See the [installation steps](deployment.md) and [operator runbook](operations.md).

## Evidence from development

The demonstrations used synthetic records and disposable infrastructure. We used local Qwen3 models through llama.cpp, then ran separately authorized OpenAI tests on synthetic data. Scripted providers gave deterministic coverage of failure cases. The default checks and CI require no model key. Each entry below distinguishes the tested boundary from remaining acceptance work.

| Gate | What was exercised | Remaining check |
| --- | --- | --- |
| M0 · Headless | [Core and CLI](https://github.com/qduc/rei2/commit/e2091d5) using the pinned Term2 dependency. In a later [packaged build](https://github.com/qduc/rei2/actions/runs/50883513698), Qwen3-1.7B identified `indigo 97`, then `sable 123` when the file changed. Both digests matched the input bytes. Removing the grant produced zero reads. All five requests settled at 1,424 tokens total. | Recheck the authorized model's tool IDs, output limit and usage reporting with synthetic input. |
| M1 · Lifecycle | [Crash test](../tests/crash.test.ts), [work recovery](../tests/work.test.ts), [limits](../tests/ledger.test.ts), [capacity](../tests/capacity.test.ts), [accounting](../tests/audit.test.ts), [replay](../tests/replay.test.ts) and [compaction](../tests/compaction.test.ts). A killed worker retained the uncertain debit and reused the committed read. A delayed-response check settled once after 310 seconds. | Repeat the [unattended test](#eight-hour-wake-trials) through a reboot on the target VPS. |
| M2 · Execution | [Ubuntu CI](https://github.com/qduc/rei2/actions/runs/50860604688) executed Python under cgroup v2, verified isolation, memory and time limits, tested a forced SSH command and wrong host key, and matched a retrieved public README to its expected digest. [The installed service](https://github.com/qduc/rei2/actions/runs/50865380581) executed a Python calculation through forced SSH to a separate rootless Docker account and retained the result. A host without enforced cgroups refused the experiment. | Preload the pinned image on the authorized engine and run the same probes with the deployed identity. |
| M2 · Installation | [Service rehearsal](https://github.com/qduc/rei2/actions/runs/50856298520) installed the archive on a disposable Ubuntu VM, ran doctor, restarted the unit with a paused queue and verified reinstall preserved credentials. Local Caddy used a private test CA on two hosts. | Real DNS, public TLS, SSH/firewall rules, service boot order, external alerting and off-host backup access. |
| M2 · Recovery | [Snapshot/restore](../tests/backup.test.ts) checked live WAL, digests, corruption refusal and clean stopped restore. An age-encrypted archive was decrypted and restored. A schema 3 → 4 upgrade preserved the queue. The old binary rejected schema 4, then accepted the schema 3 backup with work blocked. | Repeat with the operator-held identity and independently stored archive. |
| M3 · MCP | [Official SDK](../tests/http.test.ts) and [scope/reconnect tests](../tests/mcp.test.ts). Claude Code 2.1.353 connected over local HTTPS and used a read-only credential to retrieve a synthetic finding and its source. The inference backend for that client test was local Qwen3. [Pagination](https://github.com/qduc/rei2/actions/runs/50873595600) reconstructed a 56,003-byte observation, including a four-byte character across a page boundary, without inference. | Verify the intended assistant, its account, keys and reconnect behavior on the real domain. OAuth-only clients are outside this release. |
| M4 · Canvas | [Chrome](../tests/browser.integration.ts) checked login, sandbox boundaries, network restrictions, navigation, feedback and browser diagnostics. [Canvas tests](../tests/canvas.test.ts) checked initial clearance, editing, stale versions, withdrawal and rollback. A local model authored its own HTML and a browser returned real interaction events over HTTPS. | Review generated pages for correctness on the chosen model and devices. No confidential inputs to executable frames. |
| Rehearsal | [A joined test](../tests/rehearsal.integration.ts) passed from scripted mission through restart, isolated calculation, finding, private publication, feedback, revision and rollback. | Perform [the real host rehearsal](deployment.md#5-rehearse-before-authorizing-research) before a mission. M5 and M6 remain open. |

### Hosted model checks

We ran the file test twice through OpenAI. GPT-6 Luna used Chat Completions with reasoning disabled. GPT-6.1 Terra used [Responses](../tests/responses.test.ts) with medium reasoning effort, `store: false` and no hosted tools. Each identified `indigo 97` with evidence 1 and `sable 123` with evidence 2 after the change. With the read grant removed, neither produced an action or captured the third file. We checked the two digests, original tool results, answer citations and absence of the withheld value from the journal.

Luna used 1,129 input and 110 output tokens. Terra used 1,119 input and 122 output tokens. Each settled all five requests. The [Terra profile](../deploy/terra.model.json) charged the local allowance 3,409 microdollars at conservative rates. Only the provider can establish the invoiced amount. The profile supplies no credentials or financial ceilings.

### Terra after a reboot

We installed [4ffbcf1](https://github.com/qduc/rei2/commit/4ffbcf150fb46c95f9c1bd5258cdeb24c7e387b9) on a disposable Ubuntu 24.04 VM. The isolated guest used a local TLS relay. A separate process held the OpenAI connection and matched each request's token counts to the ledger. The guest never received the API key.

Terra chose to compare only correct runs in the next batch. It scheduled a five-minute wake, recovered that same queued item after an Ubuntu reboot and started once, 782 ms after its due time. It read the changed file and ran Python under rootless Docker through forced SSH with the new snapshot attached. It saved finding 1 citing file 2 and experiment 3.

A separate MCP reader fetched the cited data and verified both digests. On rows 7–10, the two correct Iris runs were 44 and 45 ms, averaging 44.5 ms. The only correct Elm run was 94 ms. The model excluded incorrect sample 10 and stated the limits of the small sample. Its counts and means matched the independent calculation. Seven requests settled for 11,209 tokens and 30,343 microdollars at the test rates. None occurred during the idle interval. All twelve tables matched after decrypting and restoring the backup. This short trial tests a specific workflow. It does not establish reliability on a long research mission.

### Terra's private page

We restored the short trial and asked Terra to give a visitor an interactive way to explore the observations. It read the approved file again, requested a page and wrote the HTML, CSS and JavaScript. Its first version let a visitor filter ten samples by method and correctness. An authenticated Chromium session sent a keyboard selection through the private viewer. Rei2 received one `method_filter` event and reviewed the page without changing it.

A local reviewer then asked to isolate samples 7–10 and flag methods with just one qualifying run. Terra revised the page, added a sample range filter and showed the correct-run comparison with a warning about Elm. It explained why sample 10 was excluded. We checked the original nine filter combinations at 360 and 1,100 pixels and all eighteen revised combinations at 360, 820 and 1,100 pixels. The rows, counts, means, correctness rates and scaled bars matched a separate calculation from the CSV. The empty subset showed no result. Authenticated previews generated no feedback. The revision followed an explicit observation from the reviewer.

### What survived restarts

- A [metered HTTPS fixture](../tests/metered.test.ts) checked the CLI against a loopback provider with a temporary trusted certificate. The provider saw a committed reservation of 10,240 microdollars before returning usage worth 30. A second process could not fit another full reservation and made no request. These prices are synthetic.
- The [pre-dispatch crash](../tests/predispatch.test.ts) killed the worker after it reserved a metered request. On restart that same item retained the full reservation and could not spend its one-call allowance again.
- In the [acknowledgement test](../tests/ack-crash.test.ts), a child process received SIGKILL immediately after storing the terminal event. The work row still said `running`. Recovery returned the exact final answer and one untouched wake. A second recovery added no charges or actions.
- The [write tests](../tests/write-fault.test.ts) forced SQLite to return `SQLITE_FULL` at reservation and rejected writes at four transaction boundaries. A failed reservation sent no request. A failed receipt left the action blocked for inspection.
- In a [persistent 503 outage](../tests/outage.test.ts), the worker scheduled a delayed retry and parked the item after the second failure. Both attempts remained charged at the upper bound across restarts.
- A disposable Ubuntu 24.04.5 VM installed [release 3ecf231](https://github.com/qduc/rei2/commit/3ecf231e049ddf66b09b024eaacfd61558a42ef9). A scripted provider requested a four-minute wake. The host rebooted with a changed input. The queue survived and work started once, 771 ms after its due time. Five calls settled and both observations verified. The installed backup command encrypted the state with age. Restoring into an empty directory preserved the observations and charges and left dispatch stopped. Timing will depend on the host and load.

### Eight-hour wake trials

The workers used local inference and synthetic CSV files. Each model was asked to revisit the file when a second batch became available. The host replaced the file while the worker slept. We compared the wake receipt, attempt timestamp, file bytes and provider ledger after recovery. An unattended wake and a correct answer are separate checks.

| Build | Restart | Wake due in UTC on Dec 22 | Start delay | Requests before / after wake | Total tokens | Observed result |
| --- | --- | --- | ---: | ---: | ---: | --- |
| [e2091d5](https://github.com/qduc/rei2/commit/e2091d5) | Worker process | 00:47:41.159 | 134 ms | 5 / 3 | 11,500 | Qwen3-1.7B captured the updated file. Its answer promised a calculation and omitted both means. |
| [ffc685b](https://github.com/qduc/rei2/commit/ffc685b42d9be0a33c44a0f152e1da2a8436d4c7) | Worker process, MCP intake | 01:56:08.875 | 32 ms | 4 / 1 | 9,218 | Qwen3-8B claimed the file was unchanged. It ran no tools on the wake. |
| [d9744c8](https://github.com/qduc/rei2/commit/d9744c89fd743ab70180685363f6c52da6521b5f) | Ubuntu reboot | 02:51:09.581 | 88 ms | 4 / 3 | 16,334 | Qwen3-8B read the changed file and saved a finding citing both batches. Only one of the two timing ranges widened. |
| [4471a7c](https://github.com/qduc/rei2/commit/4471a7c451ec07a4f9984420c27f777f777f1723) | Ubuntu reboot | 04:48:09.592 | 47 ms | 3 / 2 | 12,454 | The model tried to schedule again at the limit. The second file, accuracy experiment and finding were missing. |
| [26c18a7](https://github.com/qduc/rei2/commit/26c18a76946be07065a0677763aa89a8d82bb894) | Ubuntu reboot | 06:09:35.434 | 80 ms | 4 / 2 | 14,944 | The model planned a comparison, then attempted another wake at the limit. It did not collect the new file or run the calculation. |

The first worker needed a reminder to actually schedule its chosen comparison. The two group means on the updated file were independently checked at 231 ms and 431 ms. Crossing UTC midnight reset the daily counter to 4,866 tokens. All 11,500 remained charged to the trial. After the result was saved, the process was found stopped. The original error was unavailable.

The second worker accepted one MCP message while paused. Replaying the request across a restart created no extra work. The first visit scheduled a wake but mistook a cached read for the next batch. The wake repeated the earlier claim. A reconnected MCP reader verified that the cited ID belonged to an earlier note and that the wake had no observations. No further inference was needed for this check. The updated file had ten rows, up from six.

The first Ubuntu worker correctly identified samples 3 and 10 as incorrect, but its saved finding said that both timing ranges had widened. We restored the stopped database under [e917271](https://github.com/qduc/rei2/commit/e917271fa2c379e8f5de8b3256f734f0a524e9bb). An independent read-only MCP client retrieved finding 1 and both cited files. It verified their digests and recomputed the ranges. Iris stayed at 40–51 ms. Elm widened from 85–91 ms to 85–94 ms. The ledger stayed at seven requests.

The 04:48 and 06:09 workers received identical instructions, files and limits. Both tried to schedule again after reaching their one-wake limit. The runtime refused both requests. Each worker passed 13 of 16 checks, missing a second file, a successful experiment and a linked finding. Both encrypted backups reproduced all twelve data tables. [Later builds](https://github.com/qduc/rei2/commit/9311e384f83714fa256ffe6f868e2f383cc2be6d) omit scheduling when the depth limit is reached or there is too little time left for the minimum delay.

We repeated the MCP test on [e917271](https://github.com/qduc/rei2/commit/e917271fa2c379e8f5de8b3256f734f0a524e9bb) with the same Qwen3-8B model, input bytes and call limits. We shortened the requested delay and minimum wake interval to five minutes. The worker survived two process kills. The scheduled visit began 890 ms after its due time, read the new file, located rows 7–10 and identified samples 3 and 10 as incorrect. An independent MCP reader retrieved both files byte for byte. All eight requests settled for 17,608 tokens with no calls during the idle interval. The changed timing and model-selected question prevent attributing that difference to one code change.

In a separate [log disconnection test](../tests/log-pipe.test.ts), closing the reader of stdout caused the earlier CLI to exit with `EPIPE`. This could interrupt the next dispatch. The fixed service handles a failed log write independently of database writes. With stdout disconnected it sent completion events to stderr. With both pipes disconnected it kept processing. In an additional three-message check, each item finished once and all three requests settled in both cases.

### Five-minute restart tests

We repeated the process restart with a five-minute delay and local Qwen3-1.7B. The test killed the worker after a successful visit, changed the file, restarted the worker and disconnected both log readers before the wake. Every run used the same data, a six-request limit per visit and at most one autonomous follow-up.

- The first visit used its six calls without finishing. Rei2 blocked it and cancelled the dependent wake before the restart.
- With a shorter instruction, the wake started 762 ms after its due time. A request timed out under memory pressure. The retry read the new file once. Rei2 retained the full 17,152-token reservation for the uncertain request. Local inference cost no money.
- With less model-server memory in use, the next wake started 17 ms late. The model attempted another wake at the chain limit. Rei2 denied it and the model skipped the new file.
- [The revised worker](https://github.com/qduc/rei2/commit/9311e384f83714fa256ffe6f868e2f383cc2be6d) omitted follow-up tools at the limit. It also omits scheduling when the minimum delay would reach the trial deadline or fall later. The next wake started 765 ms late and read the changed file. All six requests settled for 8,489 tokens. The live worker refused a second worker and shut down cleanly.

The model in the fourth run searched only IDs below 1. That excluded both observations. Its summary treated the empty page as an empty collection. [The next change](https://github.com/qduc/rei2/commit/e917271fa2c379e8f5de8b3256f734f0a524e9bb) makes an empty, filtered page state the ID range and explain how to include newer records.

A fifth run used that change. The worker started 739 ms after the scheduled time, captured the changed file and settled six requests for 8,769 tokens. The model repeated the same filter, received the hint and speculated about an indexing problem. Removing `before` returned both files for each search. The worker captured the observations correctly. The model’s summary remained unreliable.

### Applying changes safely

- [Ubuntu CI](https://github.com/qduc/rei2/actions/runs/50991201038) and the separate local build of [4ffbcf1](https://github.com/qduc/rei2/commit/4ffbcf150fb46c95f9c1bd5258cdeb24c7e387b9) produced the same archive, SHA-256 `5599e8e0563c4cf6aa90aa271c88fb003a48061cf47a1ef06f980b2d9c09efb2`. CI passed 128 default and 12 integration tests. Local builds on Node 24.15.0 and 24.22.3 produced byte-identical runtime files. Both passed the default tests, the Chromium check and the packaged CLI startup check. Always use the checksum for the exact revision selected for deployment.
- A [metered test](../tests/metered.test.ts) checked TLS, authentication, reservation before dispatch, output limits and an explicit reasoning effort against a local provider. The [adapter test](../tests/model.test.ts) checked that the option also reaches a request with tools and is absent by default. Check the actual model with synthetic data before authorizing research.
- An [earlier installation rehearsal](https://github.com/qduc/rei2/actions/runs/50890308503) also checked installer refusal during startup and active service, preservation of a UTF-8 byte order mark and exact reconstruction of a 98,310-byte work result through MCP.
- A cold boot showed that the rootless Docker socket could appear before the engine accepted jobs. The optional [startup probe](../deploy/preflight.conf) tests a real job. CI removed the SSH host pin, confirmed startup failed with one paused item and zero model calls, then restored the pin and completed a calculation under systemd.
- Revoking a canvas file clearance while work is queued now [blocks that design](../tests/canvas.test.ts) on restart before any new model call. Explicit local approval of the retained snapshot still works.

### Upgrade and recovery rehearsal

A separate Ubuntu 24.04.5 VM used a scripted provider to put failures at known points.

1. [Release 27c4aa0](https://github.com/qduc/rei2/commit/27c4aa032eaa05706690fb4693cb00f1282ab4e6) read `41` and committed one wake eight minutes ahead. With the operator paused and the service stopped, the installer upgraded to [802fb78](https://github.com/qduc/rei2/commit/802fb78bb1883d0f880effdd118af02a2ae400c0). Configuration, credentials and SSH pins were unchanged.
2. The VM rebooted with the startup probe enabled. The same wake ID and due time survived. It started 293 ms after its deadline, captured `83` and computed `166` from the sealed second observation using forced SSH and rootless Docker.
3. The worker received SIGKILL while the next provider request was outstanding. Systemd restarted the service once. A repeat of the calculation reused its receipt. The database contained one experiment, three observations and one candidate finding. Health reported `unsettled_usage` until the operator stopped the unit and reconciled the synthetic receipt. Nine requests accounted for 980 tokens.
4. The guest received only an age public recipient. Its encrypted backup was copied out, checked against the guest checksum and decrypted outside the guest. A clean restore kept dispatch stopped. Twelve tables matched the original, including all 27 events, nine charges, the reconciliation, five action receipts and all evidence. A read-only MCP connection retrieved the finding and verified each source digest. This exercised the transfer and restore procedure. The target's independent backup storage still needs a live check.

### Compatible release rollback

In a separate Ubuntu VM, [716e534](https://github.com/qduc/rei2/commit/716e534e66005fd6c48029aef9812bb830ef6dd3) captured a three-row UTF-8 CSV with a byte order mark, non-ASCII names and CRLF line endings. A scripted provider requested a Python sum over the sealed file. The result was `165`. While paused, a second instruction was queued and a verified snapshot was taken.

The operator stopped the unit, reinstalled 27c4aa0 from the retained release directory and started it while paused. The same procedure returned the service to 716e534. Both versions passed their SSH probe, matched the stored file and experiment digests, returned the same two source IDs and preserved all four settled requests. The pending item still had zero attempts. The configuration and key checksums matched and the CLI and systemd unit matched the selected release each time. These two versions use the same SQLite schema. An incompatible downgrade still needs its matching backup.

### Private gateway through a reboot

An isolated Ubuntu 24.04.5 VM installed [26c18a7](https://github.com/qduc/rei2/commit/26c18a76946be07065a0677763aa89a8d82bb894) over a prepared service and runner. Caddy 2.11.9 used the [two site blocks](../deploy/Caddyfile) with loopback bindings and an internal CA. The client verified both names against that CA. A scripted provider supplied known tool calls. A separate one-shot database handled the initial CLI check.

1. The service started as `rei2`. The official MCP client paused the worker and submitted a request twice. A conflicting retry was rejected. One item waited with zero service calls.
2. After rotation of the read key and a full guest reboot, the old key returned 401. The previous viewer session also failed. Reconnecting and resending the same request returned the original receipt with no additional item.
3. The control client resumed work. Python ran under rootless Docker through forced SSH. The read-only client retrieved the finding and both source records, verified their SHA-256 digests and checked the sealed CSV sum of `83`.
4. The authenticated HTTP test submitted two diagnostic classes and one interaction. One review produced a second version. Duplicates were ignored, a stale event failed, and logout invalidated the session. The service ledger contained seven settled requests and 770 simulated tokens. The separate [Chromium test](../tests/browser.integration.ts) exercises real browser behavior.
5. After shutdown, the test compared the encrypted export's checksum, decrypted it outside the guest and restored a fresh database. Rows in all twelve data tables matched the independent snapshot. The restored operator was stopped and no trial was active.

### Assistant control rehearsal

Claude Code with a local Qwen3 backend submitted an instruction over HTTPS while the gateway was paused. The returned ID was 1. After a gateway restart the official MCP client replayed the same request and received the original receipt. A conflicting payload was rejected. The queue held one item with zero model calls. Resuming made one call. A fresh read-only Claude Code connection retrieved the completed answer, `37 plus 18 is 55.` The old read key returned 401 after rotation and the new key could read the result.

The same client also inspected the restored experiment with the service stopped. On the first attempt it guessed an evidence ID before the finding returned. After [clarifying how to follow citations](https://github.com/qduc/rei2/commit/55694a6), the same prompt produced a request for `findings` with no cursor, followed by `evidence` with the actual source ID `3`. The assistant returned the stored reason for stopping, the claim, the two-measurement limitation and the exact output `166\n`. This was one successful retry on a local model. The [client tests](../tests/mcp.test.ts) also checked separate handling of missing and damaged records.

### Direct Python experiment

A local Qwen3-8B model received the same instruction and ten synthetic rows on two Ubuntu VMs. It chose what to compare. Both runs used the same model settings, limits, sealed file digest and SSH target configuration. Each job used the same pinned Python image under rootless Docker.

| Tool interface | Model requests | Tokens | Observed result |
| --- | ---: | ---: | --- |
| [Shell entry only](https://github.com/qduc/rei2/commit/27c4aa032eaa05706690fb4693cb00f1282ab4e6) | 8 | 27,405 | Five failed jobs. The answer claimed 47 ms and 92 ms and perfect accuracy for one method. No finding was saved. |
| [Direct Python and shell](https://github.com/qduc/rei2/commit/b612739d71cca9eb7117f2830a15f00abdcba018) | 5 | 13,749 | The first Python job omitted an import. The model fixed it, read the sealed CSV and reported 45 ms and 90 ms. The saved finding cited the file and the successful experiment. |

The ten rows have five observations per method. Their timing sums were 225 ms and 450 ms. Each method was correct four times. The second finding explicitly limited its comparison to timing. The first answer shows why a completed turn is insufficient proof. The direct interface and its clearer tool description are worth keeping. One pair of runs cannot predict reliability or typical savings on other questions.

### Experiment input after a reboot

The worker on [e917271](https://github.com/qduc/rei2/commit/e917271fa2c379e8f5de8b3256f734f0a524e9bb) chose to compare times for correct responses. It scheduled a 30-minute follow-up and woke once after an Ubuntu reboot, 694 ms late. It retrieved the new file. Its first Python job failed when it tried to open the host filename. The second ran under rootless Docker through forced SSH and computed 43.5 ms and 90 ms for the four correct rows in each group. The final answer misstated the group counts and the finding called the difference significant without a statistical test.

The stricter input check failed. The model had copied rows into the second script. It cited the file and the experiment together, but the runner received no sealed snapshot in either job. Independent inspection confirmed the copied rows matched this file. All nine calls settled for 24,899 tokens. No call occurred while the worker waited. A stopped off-host restore of the encrypted backup matched all twelve data tables.

The [experiment receipt](../tests/rehearsal.integration.ts) now reports whether a snapshot was attached. A failed job without an input explains how to supply one when permitted. The [operator record](operations.md) and later research visits expose the attachment separately from the finding's citations. An attachment proves which bytes were supplied. Checking that the calculation actually read them still requires reviewing the script.

We checked three earlier databases using [the new receipt format](https://github.com/qduc/rei2/commit/3562939fd7e47927039a9a102e0b41f5d49cbd61). CLI and MCP agreed with the original records for all five jobs, including the two without snapshots. In a separate live run the model attached the correct source but tried to open a host filename or treat the file as a directory. Three jobs failed. An identical call reused an existing receipt. The worker stopped at the trial deadline without saving a finding. A [failed lookup](https://github.com/qduc/rei2/commit/b226426a253a6336fb9deccc43b1741dcdcbb28f) now explains how to open the file directly.

The model server reported the sixth request's usage 37.6 seconds after cutoff. Until then the worker retained the full reservation and raised `unsettled_usage`. We matched the six requests to the independent transport log and reconciled the last one on a stopped copy. The ledger changed from 33,847 tokens including the upper bound to 20,095 measured tokens. A second settlement failed. The original snapshot remained intact.

We repeated the task on [b226426](https://github.com/qduc/rei2/commit/b226426a253a6336fb9deccc43b1741dcdcbb28f) with the same Qwen3-8B model, instruction, CSV and limits. The first job tried to open `/REI_INPUT`. After the hint, the second opened the attached file through `os.environ`. Recomputing from all ten rows confirmed 45 ms for Iris, 90 ms for Elm and 80% accuracy for each. The answer cited file 1 and result 3. It omitted the requested saved finding. Four requests settled for 10,335 tokens. The CLI and MCP both showed the input ID on each job without triggering inference.

### Interactive page trial

A local Qwen3-8B model chose the layout, colors, controls and HTML for five synthetic timings. Chromium visited the private page through Caddy over HTTPS. The model used browser feedback to repair a collapsed chart and an out-of-scope JavaScript variable. The toggle initially replaced observations with random heights. The corrected version restored all five measured proportions.

A narrow screen exposed another four pixels of overflow. The model wrote a corrected draft. The operator previewed and activated it after the turn was interrupted, rolled back to an earlier version and restored the draft. At widths of 360, 390 and 1,080 pixels the bars hid and returned to their original heights. Each click delivered one accepted event. The preview delivered none. These checks used browser-driven input and synthetic data. A human review of the actual presentation is still useful.

### From a saved finding to a page

We restored the ten-row Python run into separate copies with fresh viewer and MCP credentials. This part ran as the workspace user, outside the Ubuntu guest. The researcher could request a private page from the cleared CSV. It could not publish experiment output automatically. Each run began with the same prompt, model, limits and stored finding.

- On [e1d90d2](https://github.com/qduc/rei2/commit/e1d90d2b351dc44be9c88271434e79600ae2e72d), the model twice selected the experiment. The host denied it and blocked the repeated request. No page appeared.
- With [source types shown alongside IDs](https://github.com/qduc/rei2/commit/c9af92a63b261b3f9e2ac0b0b7eebfd11aeb8a8d), it chose the permitted file. The resulting page assumed a missing chart library. A script error masked a 248-pixel overflow on a 360-pixel screen. The repair still produced an empty chart. The authenticated reader could independently retrieve both original sources and confirm the two timing means.
- The [viewer and feedback tests](https://github.com/qduc/rei2/actions/runs/50904092620) now cover separate script and layout diagnostics on the same version. Chromium reported three problems in one page load. A reload added no duplicates. A burst of 25 interactions did not displace the diagnostics. Only the first diagnostic on a version may trigger an automatic review.

### Checking the result of an interaction

On [0f5232e](https://github.com/qduc/rei2/commit/0f5232ef9f930ea9b30e6a497a59ffc5aa6fda72), the same model published ten bars from the cleared CSV and declared two controls. Chromium checked the rendered bars against individual source rows. At widths of 360 and 1,080 pixels, all ten heights matched the measurements proportionally. One bar extended outside the plot. Choosing Iris showed five rows. Adding Yes showed eight rows across both methods. Only samples 1, 6, 7 and 9 matched both filters.

The model tried the same nonexistent source edit twice and the worker stopped that turn. A [revised editor](https://github.com/qduc/rei2/commit/61e0df01e6e4c1e3928988ae7f92dca834da44fb) could return a bounded excerpt near a failed match. We restored the snapshot from just before review, verified that the source, page and two events matched, and requested a fresh review locally. The editor still required an exact match. The second attempt fixed the bar placement at both widths. The filter error remained.

Two fresh selections triggered an automatic review. The model inserted a `//` comment into a single-line script, hiding the drawing code and both event handlers. Chromium showed no bars and reported no script error. Selecting Iris sent no event. The operator rolled back. The new [publication check](../tests/hook.test.ts) parsed 14 retained pages without executing their scripts. It detected inline calls in 13 and rejected the revision that hid the handlers. A syntactically valid call still cannot prove that a chart works.

### A version-specific operator report

A numeric click records the choice but leaves the observed problem unstated. The [local review command](https://github.com/qduc/rei2/commit/7f840756bee257eabd163ab9a4a6709f9870d87d) lets the operator report a problem with one active version. It cannot send arbitrary text from a visitor or grant a new capability. The [tests](../tests/review-cli.test.ts) also cover a report submitted while paused.

We restored the snapshot taken after the two interactions with version 2. The previous queued review was blocked during restore. An operator reported that Iris and Yes together displayed eight bars instead of four and that the menus had no labels. A repeated submission while stopped returned the same work ID. The model then tried to combine the conditions but supplied eight extra leading spaces. It repeated a rejected edit. The worker blocked the turn after three model requests, keeping version 2 active. The error hint for whitespace used to disappear for snippets longer than 140 characters.

The [next build](https://github.com/qduc/rei2/commit/4715c62755fd1675e39ba72bc041076e18d2a602) identified the exact number of extra spaces for all three recorded calls. We repeated the report from the same snapshot with a fresh trial deadline. The model ignored the hint. An additional report described the accidental indentation and an undeclared variable in the proposed edit. The model repeated it again. The two turns stopped after two calls each with all usage settled. Chromium confirmed that the filter error remained. An MCP reader independently verified the original evidence and calculation.

**Operator takeaway** · Check a generated explanation against its sources. Reproduce wrong results in a preview, then use [withdrawal, rollback or disable](operations.md#private-pages) when a page is misleading. A report can help the model diagnose a problem. It cannot ensure a correction.

## What the checks exposed

- The smallest test model sometimes announced a plan without calling the scheduler. Another model scheduled a real follow-up but incorrectly claimed to have recorded a finding. The [next visit](../tests/research.test.ts), local `work` command and [assistant lookup](../tests/mcp.test.ts) now distinguish stored IDs from the earlier answer.
- A model mistook a cached read after scheduling for a future observation. The tool now labels cached results. Wake instructions distinguish a fresh visit and the prior work carries a timestamp.
- One test client retrieved the right CSV and misread the winning row. A larger model using the same client and inputs returned the correct result. Another report described disjoint timing ranges as overlapping. Retaining the source makes these errors checkable. These examples cannot establish a model ranking.
- One generated page declared events without wiring a control. Another rendered labels with zero-height bars. The host checks for event wiring and rejects exact duplicate publications. It reports script error classes or a count of collapsed elements. [Browser checks](https://github.com/qduc/rei2/actions/runs/50871159934) verified that automatic emissions on load and synthetic clicks were suppressed while user actions and diagnostics could arrive together. A working event and a valid HTML bundle alone do not validate a chart.
- A page request waited 89 seconds for the research turn to finish. The worker reported a stall even though it started the page immediately afterward. The [queue alert](../tests/health.test.ts) now measures idle time with eligible work. A child waiting for a parent's retry neither triggers an alert nor hides a different overdue item.
- Copying a test CSV into a script could hide a transcription error. [The updated rehearsal](https://github.com/qduc/rei2/actions/runs/50866330814) changed the original CSV after capture and computed on the sealed, digest-verified snapshot. Both the Docker and SSH paths were exercised.
- A five-minute implicit HTTP timeout interrupted slow local generation. A single bounded native request now uses the configured deadline. Uncertain usage stays reserved until independently reconciled.
- An opaque iframe can navigate itself. Only explicitly non-sensitive material belongs in an executable document, even behind authentication.

## Reproduce the checks

```sh
npm ci --ignore-scripts
npm run check
npm audit
CHROME_PATH="$(command -v chromium)" npm run test:browser
npm run package
bash scripts/test-package.sh
```

`npm run check` includes strict type checking, the build and the default tests. Set `CHROME_PATH` to a local Chromium or Chrome binary. The [workflow](../.github/workflows/ci.yml) also exercises Docker, the combined rehearsal, SSH and a clean install. The system installation scripts in `scripts/` are restricted to disposable GitHub-hosted VMs.

With a dedicated, preloaded [runner](runner.md) and an SSH daemon available, set `REI_DOCKER_SOCKET` to the approved test socket and run `npm run test:docker`, `npm run test:rehearsal` and `npm run test:ssh`. The memory and time tests intentionally exhaust one isolated job. `npm run test:fetch` uses direct HTTPS to an immutable, public repository file. The normal test suite requires none of those services.

## Release decisions

The [original plan](build-plan.md) supplies the acceptance criteria. This first implementation supports OpenAI Responses and a Chat Completions dialect, bounded text artifacts stored transactionally in SQLite, and self-contained pages. It has no unrestricted shell, login automation, public publishing or self-modification. A separate VPS, provider contract, backup destination, assistant authorization and mission approval remain operator decisions.
