# What to extract from Term2

**Recommendation** — Depend on `@qduc/agent-core@0.3.0-alpha.6`, the exact release Term2 uses. Adapt one model path, one bounded read tool and the relevant behavior tests in Rei2. Write a small host that owns permissions, event acceptance and lifecycle. This leaves both upstream repositories untouched.

## Evidence

Inspected [Term2 at `77d2c0c`](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/package.json#L86-L93) and [agent-runtime at `b0de90a`](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/package.json). The core package is ESM, requires Node 24+, exports its root and has no runtime dependencies. The [Term2 lockfile](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/pnpm-lock.yaml#L1464-L1466) integrity value matched the package installed from npm for this check.

The [core consumer from the upstream smoke test](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/scripts/agent-package-smoke.mjs#L109-L180) passed against that installed release in a disposable directory on Node 24.22.3. Two concurrent turns each made two scripted model calls and executed a local tool once. Each second request saw the correct tool result. In a separate run, changing approval to `{ kind: 'deny', reason: 'fixture denied' }` produced an error result in both continuations and zero tool executions. These probes verify the package boundary. For the subsequent provider, host, sandbox and recovery checks, see the [readiness record](readiness.md).

### How much does each entry point bring in?

For the in-process headless path, [the launcher](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/app/launch/launch-headless.ts#L150-L250) probes the terminal, considers a daemon and assembles a direct application. [The session harness](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/session/harness.ts#L140-L153) eventually calls the same core available from npm. Starting at the launcher would import most of the host along with it.

| Entry under `src/` | Reachable local files | Implication |
| --- | ---: | --- |
| `app/cli.ts` | 1,013 | Includes all launch modes. |
| `app/launch/launch-headless.ts` | 631 | Still reaches 46 delegation and 10 client files. |
| `app/application.ts` | 591 | Carries product wiring and session policy. |
| `app/source-tools.ts` | 310 | Couples tools to nested execution and approvals. |
| `session/conversation.ts` | 118 | Owns conversation history and interactive behavior. |
| `model/provider.ts` | 112 | Configures many providers and account settings. |
| `session/harness.ts` | 32 | Adds host choices around the published core. |
| Chat Completions adapter, item conversion and event projection together | 28 | A smaller reference for one provider integration. |
| `tools/file/read-file.ts` | 14 | Includes Term2-specific access and output conventions. |

**Method.** Using TypeScript 6.0.3, reuse the resolver and `imports(file)` walk in [Term2's reachability check](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/scripts/check-reachability.mjs#L27-L98). Seed its [queue](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/scripts/check-reachability.mjs#L120-L127) with each entry separately and count distinct files under `src/`, including the entry. For the 28-file row seed it with all three linked model files below. The walk follows local imports, re-exports and literal dynamic imports or `require`, excluding explicitly type-only edges. Sets overlap. Counts describe static reachability, exclude npm dependencies and say nothing about bundle size or which paths run on a specific call.

The deployment build also uses [Term2's Responses mapping](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/model/providers/openai-responses-model.ts#L117-L166) for GPT-6.1 Terra. The [Rei2 adapter](../src/runtime/responses.ts) supports buffered text and function calls. It requests [encrypted reasoning](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/model/providers/openai-responses-model.ts#L327-L333) for stateless tool follow-ups and keeps those bytes in memory for one attempt. It never requests provider-hosted tools, persists a response ID or depends on a provider session.

## What crosses the boundary

| Area | Take forward | Leave with Term2 |
| --- | --- | --- |
| Turns | [Public core API](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/README.md), tool dispatch, cancellation, recovery and compaction | CLI, daemon, TUI, web client, coding prompts, delegation and conversation browser |
| Models | Start with [Chat Completions](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/model/providers/openai-chat-completions-model.ts), [item conversion](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/model/provider-items.ts) and [event projection](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/model/providers/runtime/model-events.ts) if the chosen endpoint supports tools on that API. Adapt the needed mappings to a core `Model`. | Whole registry, account discovery, subscription login, UI metrics and other providers' branches |
| Tools | [Bounded output helpers](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/shared/utils/output/bound-tool-result.ts) and [read behavior](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/tools/file/read-file.ts) behind a root granted by Rei2 | [Skill roots and session grants](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/tools/file/read-access.ts), ambient home access and tool presentation |
| Permissions | [Headless refusal behavior](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/session/approval/non-interactive-approval-policy.ts) and the rule that a check-in cannot extend its own budget | Auto-approve flags, interactive reviewer, terminal questions and inherited grants |
| State | [Commit before acceptance](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/session/conversation-turn.ts#L282-L307), recovery tests and core history replacement | Conversation JSONL format, personal memory, UI notices and session rollover |
| Experiments | [Process cleanup](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/tools/shell/execute-shell.ts), [ambiguous SSH outcomes](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/tools/ssh-service.ts#L19-L56) and [fetch integration](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/tools/web/web-fetch.ts#L62-L107) for M2 | Background terminals, developer credentials, implicit network access and host shell fallback |
| Communication | The [MCP server test fixture](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/mcp-oauth.e2e.test.ts#L114-L147) is a useful interoperability example. | Term2's [outbound MCP client](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/tools/mcp/mcp-connection-manager.ts) and `@qduc/agent-wire` client protocol. Rei2 needs an inbound MCP server. |

When adapting source or tests, retain the applicable [Term2 MIT notice](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/LICENSE) and record the upstream revision. Pin the core and run the adapter and recovery cases below on every upgrade. Its prerelease API can change.

## Host contract for M0 and M1

1. **Start from the input.** Call `startTurn(spec, deps)` with mission instructions, accepted history, the new user item, model reference, offered tools and finite call limits. The core [seeds history directly](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/src/engine/turn.ts#L164). Record the incoming instruction separately before starting a durable turn.
2. **Bind the capabilities.** Provide a model registry, tool registry and a defined, scoped `toolContext`. The [tool planner](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/src/engine/turn-tools.ts#L183-L245) checks offered and registered names. Parse arguments, grant only explicitly allowed operations and deny the rest. A tool schema alone does not validate its inputs.
3. **Consume every receipt in order.** Use one reader of `handle.events`. Apply each event to the in-memory result in M0. In M1, commit durable changes before `handle.accept(token)`. Cancel on persistence failure. Honor withdrawals, history replacements and cleanup outcomes. Keep live progress out of the evidence record. The [receipt channel](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/src/engine/turn-events.ts) and token numbers belong to one turn.
4. **Resolve waits.** After accepting an unexpected `interaction_required`, deny the matching request or cancel. An [early answer is ignored](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/src/engine/turn-tool-interactions.ts#L40-L81). A separate `budget_required` calls for `answerBudget` with a stop decision. The process must never wait for keyboard input.
5. **Return a grounded result.** Convert complete model output to finalized items and a stop event. Build the answer from accepted assistant messages. [The terminal result](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/src/engine/types.ts#L101-L110) describes the outcome. A completed turn can contain a refused tool, so verify the actual observation. Discard truncated calls before any tool body runs.
6. **Enforce limits outside accounting.** Term2's [accounting descriptor](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/src/session/harness.ts#L18-L38) disables escalation. The core emits [request costs for budgeted runs](https://github.com/qduc/agent-runtime/blob/b0de90a70a7c597afc81d19f20c7b454de30779a/packages/core/src/engine/turn-budget.ts#L69-L114). Install accounting, enforce a hard input cap and reserve spend at the physical dispatch boundary. Include recovery and summaries. Disable hidden SDK retries. An estimate or an after-the-fact cost event cannot prevent overspend.

## Behavior to carry into the tests

| Stage | Upstream examples | Rei2 assertion |
| --- | --- | --- |
| M0 | [Unknown tool](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/parity/scenarios/unknown-tool-call.json), [unattended approval](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/unattended-approval.e2e.test.ts) | Denied and malformed requests produce useful errors without side effects or waiting. |
| M0 | [Length stops](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/session/conversation/length-stop-recovery.integration.test.ts), [stream recovery](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/network-recovery.integration.test.ts) | No partial call executes. A retried stream cannot duplicate the tool or final answer. |
| M1 | [Automatic compaction](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/automatic-compaction.integration.test.ts), [resume](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/parity/scenarios/resume-follow-up.json) | Resume from accepted history with evidence IDs intact, including after history replacement. |
| M2 | [Credential reads](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/sandbox-credential-read.integration.test.ts), [network limits](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/sandbox-network.integration.test.ts), [output caps](https://github.com/qduc/term2/blob/77d2c0cc800e7ec69c0092eb0465f92568fcb466/tests/cli/tool-output-limit.integration.test.ts) | A disposable job cannot read host credentials, contact an unapproved destination or flood context. |

Return to the [build plan](build-plan.md#m0-bootstrap).
