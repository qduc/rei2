# Rei2 build plan

**Next step** — Rehearse the [installation](deployment.md) on the approved VPS. Checked items have implementation and verification evidence in the [readiness record](readiness.md). A stage still requires its full demonstration on the intended host before mission launch.

## What counts as complete

**The foundation is ready at M4.** With personal devices offline, Rei2 can resume work on a VPS, spend within an authorized limit and run isolated experiments. A personal assistant can retrieve results. A visitor can interact with a private page Rei2 built and Rei2 can act on that feedback.

**The first build closes after M5 and one M6 review.** Someone else can check a useful, agent-chosen finding from its evidence. We have also measured at least one proposed improvement and decided whether to keep it. Further research and observation continue for as long as they are authorized. A working service alone cannot establish that Rei2 is doing useful research.

| Stage | Demonstration | Engineering effort |
| --- | --- | ---: |
| [M0 Bootstrap](#m0-bootstrap) | A real model uses a permitted tool without a terminal | 3–5 days |
| [M1 Lifecycle](#m1-lifecycle) | A bounded overnight run survives a restart | 5–8 days |
| [M2 Cloud home](#m2-cloud-home) | An isolated experiment runs on a recoverable VPS | 4–7 days |
| [M3 MCP](#m3-mcp) | A personal assistant retrieves evidence and controls work | 3–5 days |
| [M4 Canvas](#m4-canvas) | A visitor interacts with a surface Rei2 made | 4–7 days |
| [M5 First mission](#m5-first-mission) | An independent check confirms a useful finding | 1–2 days to launch |
| [M6 First review](#m6-first-review) | A comparison informs the next change | 2–4 days |

These are the original planning estimates for one engineer, one model integration, one host and one assistant client. Allow **19–32 engineering days through M4**, plus 3–6 for launch and the first review. Re-estimate after M0 and the M1 overnight run. Provisioning delays, observation time and time to discovery are outside those ranges. A discovery has no defensible delivery date.

Build in order. Once M1 defines durable commands and evidence IDs, M3 and M4 can be prototyped locally. Verify both on the secured M2 host before starting the mission. Treat each numbered item as a reviewable change. Check it off with a test or demonstration and a revision. Keep raw traces and artifacts private.

## Decisions that need an owner

| Before | Decision | Suggested starting point |
| --- | --- | --- |
| First real inference in M0 | Which model, credentials and data may Rei2 use? What can the smoke test cost? | Use a tool-capable local endpoint or an approved API with a small hard limit. Use synthetic inputs. Run scripted tests without credentials. |
| Unattended runs in M1 | How much time, inference, storage and compute may it consume? | Set per-run and daily limits plus a total allowance for the trial. Start with one active run. Missing authority blocks the affected capability. |
| Provisioning in M2 | Which VPS, spending ceiling, domain, backup location, retention period and network destinations are authorized? | One Linux VPS, an authenticated origin, a separate origin for generated content and encrypted off-host backups. Leave arbitrary outbound access and remote machines disabled. |
| Connecting M3 | Which assistant and identity may read private work or issue commands? | Pick one client. Start with read access, then grant control separately. |
| Launching M5 | What are the trial end time, total spend, allowed research data and review criteria? | Use a bounded first trial with a scheduled review. Extend it only by an explicit decision. |

Public publishing, wider access, infrastructure changes by Rei2 and increases to its own limits are outside this build. The choices above are proposals. This plan authorizes no purchases, deployments or access grants.

## M0 Bootstrap

**Goal** — One instruction in, one verifiable answer out. Use TypeScript, Node 24+, ESM and the exact Term2 core pin. The [audit](term2-audit.md) identifies the upstream code, tests and contracts to retain.

- [x] **M0.1 Run a turn.** Set up the package, lockfile, strict type check, build and offline CI. Expose a small `runOnce` function plus a process entry point that accepts JSON on stdin and emits one result on stdout. Send diagnostics to stderr. Start with a scripted model, a test tool and one consumer of core events. Return an ID, outcome, final assistant text, usage and evidence references. Make failures machine-readable.
- [x] **M0.2 Enforce policy.** Adapt the bounded file reader to a read-only fixture directory. Validate arguments and the actual file being opened. Reject paths outside the grant, symlink escapes, binary data and oversized reads. Offer only enabled tools and check permission again at execution. Deny unknown or unresolved requests promptly. A request for more budget stops the turn. Enforce call, input, output and time limits, cancel on timeout and drain cleanup.
- [x] **M0.3 Connect one model.** Adapt one Term2 provider path. Preserve tool call IDs, results, usage, cancellation and completion semantics. Test conversion of a bounded completion into engine events with synthetic responses. Keep other integrations behind the same model contract and add them as needed. Configure the endpoint and any service credentials explicitly. Verify independence from Term2's checkout, settings, daemon, terminal, personal logins and coding prompt.

**Pass when** a fresh install with stdin piped and no TTY answers “Which sample has the highest measured value?” from a generated file. The prompt contains no values. Change the winner and rerun with a real model. Verify the recorded read and the answer both change. In the denied case, assert zero file reads and no approval wait. Exercise malformed arguments, a truncated tool call, a stalled provider and cancellation in CI. A scripted provider alone cannot close M0.

## M1 Lifecycle

**Depends on M0.** Start with one process, one mission and SQLite on local disk. A wake can produce zero or more bounded turns. The scheduler owns when work is eligible. Rei2 chooses the work.

- [x] **M1.1 Commit progress.** Store the mission and its revision, incoming events, run status, accepted history, pending actions, next wake and resource ledger. Commit the triggering input before starting a turn. Persist durable effects of each receipt before acknowledging it. Keep bounded artifacts in private SQLite with stable IDs, digests and provenance so a backup always contains the sources. Make notes and evidence searchable by ID and simple text. Preserve original evidence across compaction.
- [x] **M1.2 Sleep and resume.** Claim eligible work transactionally and prevent overlapping workers. Expose a way to save a next question, request a future wake with a reason, wait for an event or finish. Wake on a due time, authorized instruction or eligible feedback. Coalesce duplicates. With nothing due, wait without inference. Back off on transient failure and park repeated failures or no-progress loops. Provide local status, pause, resume and emergency stop before adding any network control.
- [x] **M1.3 Bound every attempt.** At the provider adapter, commit a worst-case reservation before sending each paid request, including retries and compaction. Block dispatch if the cost cannot be bounded or the reservation exceeds any allowance. Charge actual usage and release the remainder. Keep uncertain charges reserved until reconciled. Apply time, request, token, storage and compute caps independently. A durable pause survives restarts. Stop cancels active work and prevents new dispatches until explicitly resumed.
- [x] **M1.4 Recover deliberately.** On startup reclaim interrupted work only after the old worker is gone. Resume from committed state in a fresh turn. Record action intent and a stable operation ID before an external effect. Reuse a known result, query the target or retry with a supported idempotency key. If the outcome is unknown and a duplicate would matter, park that action for review. Never grant permission because a retry ran unattended.

**Pass when** an eight-hour unattended trial shows a self-chosen follow-up, sleep, a timed wake and resumed progress after a forced restart. Inspect the private timeline, ledger and artifact digests. Inject crashes after reservation but before dispatch, after dispatch with no usage receipt, and after commit but before acknowledgement. Verify no duplicate effects, no reset allowance, no calls while idle or paused, and a safe stop on full disk, failed writes, exhausted budget or a persistent provider outage.

## M2 Cloud home

**Depends on M1 and hosting approval.** Keep the trusted supervisor, disposable experiments and generated web content separate.

- [x] **M2.1 Isolate experiments.** Adapt Term2's shell cancellation, output bounds and exit handling behind a job interface. Use a disposable unprivileged container per job with a fixed image, read-only inputs, bounded scratch space, CPU, memory, process and time limits. Import only validated outputs. Give the job no supervisor secrets, database, host socket or ambient network. Refuse execution if containment is unavailable.
- [x] **M2.2 Provide research inputs.** Add a controlled fetch tool for approved sources. Check the host and actual destination IP at every connection and redirect. Deny loopback, private, link-local and cloud metadata access. Limit bytes and time. Record source, retrieval time and content digest. Treat returned material as untrusted data. Keep SSH behind an explicit target grant with pinned host identity, scoped credentials and equivalent job limits. Test on a disposable target. Leave it off on the VPS until a remote machine is authorized.
- [ ] **M2.3 Deploy and recover.** Run a dedicated unprivileged service under systemd. Terminate HTTPS at a reverse proxy, authenticate all private routes and restrict inbound access. Keep secrets outside the workspace. Set up health checks, redacted logs, alerts for stalled work, spending and disk pressure, plus a stop path independent of the model. Document install, credential rotation, migration, rollback and restore. Back up SQLite consistently with its referenced artifacts and verify restoration before relying on it.

**Pass when** the service completes a scheduled experiment with personal devices disconnected, survives a VPS reboot and reopens its evidence. Verify resource exhaustion kills only the job, denied network and filesystem access stay denied, and unauthenticated requests reveal no research. Restore to a clean instance with dispatch disabled. Compare evidence digests, pending actions and remaining budget before enabling a single worker. Rehearse reverting a release.

## M3 MCP

**Depends on the M1 state and control operations and M2 HTTPS.** Rei2 serves MCP over Streamable HTTP. A personal assistant can check on Rei2 without waking a model or keeping a session open.

- [x] **M3.1 Read progress.** Use a maintained MCP server SDK. Support discovery and a small set of read operations for status, last progress, next wake and reason, remaining resources, findings and evidence by ID. Include timestamps, stable cursors and bounded responses. Report blocked work and uncertainty. Return only data the caller may see.
- [x] **M3.2 Deliver instructions and controls.** Map a message, pause, resume or stop to the same durable operations used locally. Return a receipt with a queryable ID. Deduplicate retries by caller and request ID. Messages can suggest work within the mission. They cannot rewrite policy, authorize a machine, expose a shell or raise a limit.
- [ ] **M3.3 Verify client access.** Implement the selected client's supported MCP authorization flow with scoped, revocable credentials. Validate token audience and origin, enforce per-operation access, limit rates and audit changes. Protect evidence downloads to the same standard as MCP.

**Pass when** ChatGPT or Claude connects from outside the VPS, explains why Rei2 is waiting, retrieves a finding and its source artifact, then submits an instruction and observes the result after reconnecting. Use a test finding until M5. Retry the same message across a disconnect and see one admission. Confirm a read-only client cannot resume work, revoked access fails, and an authorized pause survives a reboot.

## M4 Canvas

**Depends on M1 event intake and M2 isolation.** The host supplies authentication, storage, safe rendering, event delivery and rollback. Rei2 owns the HTML, CSS, JavaScript, layout and subject of each surface.

- [x] **M4.1 Publish privately.** Give Rei2 tools to preview, publish, update and withdraw versioned bundles with a size ceiling. Generate executable bundles in a fresh context limited to approved, non-sensitive inputs. Accept them only from that context. Validate paths, file types and references. Activate a complete version atomically, preserve the prior one and give the operator an independent way to disable serving. Require authentication for pages, assets and older versions.
- [x] **M4.2 Isolate the browser.** Have an authenticated viewer load a self-contained bundle into a sandboxed frame with an opaque origin on a separate site. Keep credentials and controls in the trusted parent. Restrict network loads with a content security policy and disable forms, popups and top navigation. A frame can still navigate itself. Limit executable bundles, inputs and interactions to non-sensitive material, even behind authentication. Keep private evidence in the trusted viewer. Require independently enforced network isolation before exposing sensitive data to generated scripts.
- [x] **M4.3 Receive feedback.** Let Rei2 declare interaction names and payload schemas per version. Bind a private message channel to the active frame. The parent checks source and channel, and the server verifies the viewer, active version, schema, size, rate and event ID. Store accepted events with provenance, deduplicate retries and coalesce wakes. Treat payloads as observations with no command authority.

**Pass when** Rei2 independently creates an interactive explanation from sample evidence. A visitor changes a parameter, Rei2 observes the structured event and publishes a meaningful revision. Demonstrate rollback. Test unauthorized viewing, direct asset access, cross-frame control, external loads, same-frame navigation, stale events and replay floods. Verify a private test marker never enters the frame or leaves the viewer, and that navigating away revokes the channel. A broken bundle must leave the operator's controls usable.

## M5 First mission

**Depends on the M0–M4 demonstrations and an authorized trial.** Start from the [founding mission](../README.md#first-mission) verbatim. Keep the mission and operational limits separate. Give Rei2 no assigned hypothesis, specialist roles, research sequence or presentation template.

- [ ] **M5.1 Run a rehearsal.** From a clean deployment, follow a benign test instruction through a wake, isolated experiment, evidence storage, MCP retrieval, private publication and feedback. Stop the worker, verify the ledger and restart it. Keep rehearsal data separate from the first research record.
- [ ] **M5.2 Start the trial.** Record the starting revision, model, mission, available capabilities, limits and end condition. Leave the choice of question and method to Rei2. Retain enough information to distinguish its choices from human suggestions. Observe resource use, failures and progress without steering the topic.
- [ ] **M5.3 Check a candidate finding.** Trace a claim to the original observations, relevant sources, method, environment and retained inputs. Have a reviewer reproduce the result from a clean workspace or independently check the evidence for an observational claim. Record contrary evidence, uncertainty, scope and why the result changes an expectation or decision.

**Pass when** the reviewer can name a useful, non-obvious result that the initial instructions did not specify, explain its limits and retrieve supporting evidence through MCP and a private surface. A well-supported negative result can qualify. An unsupported novelty claim cannot. If time or funds run out, preserve the work, stop spending and review what happened. Keep M5 open unless the evidence passes.

## M6 First review

**Begins with the first trial.** Review failures even if M5 stays open. The aim is to learn which capabilities help Rei2 discover reliable knowledge.

- [ ] **M6.1 Establish a baseline.** Sample the first trial's questions, abandoned attempts, successful checks, reused artifacts and human interventions. Count independently supported findings per unit of spend, the fraction of sampled claims that survive checking, and wasted retries or idle calls. Report raw counts, cost and active time alongside rates. Mark small or empty samples as inconclusive.
- [ ] **M6.2 Change one thing.** Pick one observed obstacle, such as a lost source after compaction. State the expected benefit and a failure condition before changing the environment. Compare the old and new revisions on comparable work with the same model, permissions, time and spending allowance. Repeat where variance warrants it and check for safety regressions. Keep evaluation tasks separate from the open mission.
- [ ] **M6.3 Decide and close.** Record the evidence for keeping, reverting or deferring the change. Restore the baseline if the change is unsafe or unhelpful. Choose the next observation, owner and review date. Further infrastructure or policy changes remain operator decisions.

**First build complete** when all milestone demonstrations have passed and the operator can locate the release revision, recovery runbook, successful restore test, client and browser checks, verified finding and comparison record. Keep a short index of that evidence in private storage. Publish only sanitized engineering notes in this repository. Continue M6 as an observation and improvement cycle.
