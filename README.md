# Rei2

*Curiosity never sleeps.*

Rei2 is a single-operator research agent. It can choose a follow-up question, sleep until a useful time, run a bounded experiment and keep the observations that support a claim. It can also build and revise its own private interactive pages.

**Ready for a first VPS rehearsal.** The worker, private website, MCP server, sandbox runner and deployment kit live here. Installing a release leaves the worker stopped, with no trial, spending authority, input files, web fetches or experiment runner enabled. The research mission requires a separate decision.

[Deployment guide](docs/deployment.md) · [Operating Rei2](docs/operations.md) · [Verification record](docs/readiness.md) · [Build plan](docs/build-plan.md) · [Term2 audit](docs/term2-audit.md)

## Try the worker

Use Linux, Node 24.15 or later in the 24.x series, npm and OpenSSL. The default checks use disposable data and scripted providers. They require no model key.

```sh
npm ci --ignore-scripts
npm run check
node dist/cli.js --help
```

For a hosted rehearsal, see the [GPT-6.1 Terra configuration](docs/deployment.md#openai-responses). It uses OpenAI Responses with storage disabled and function calls mediated by Rei2. The model file contains no credential or spending allowance.

For one real turn, start a tool-capable local Chat Completions endpoint. Adjust the URL, model name, context and output limit to its actual contract. This example uses `jq` and a fresh private directory.

```sh
demo=$(mktemp -d)
mkdir "$demo/inputs"
printf 'name,value\nindigo,97\nsable,12\n' >"$demo/inputs/samples.csv"
export REI_CONFIG="$demo/config.json"
jq --arg dir "$demo" '
  del(.http) | .stateDir = ($dir + "/state") | .readRoot = ($dir + "/inputs")
  | .model.name = "local-model"
' deploy/config.example.json >"$REI_CONFIG"
node dist/cli.js doctor
echo '{"instruction":"Read samples.csv. Which sample has the highest value? Cite the evidence ID."}' \
  | node dist/cli.js once
node dist/cli.js evidence
```

Change the winner and repeat. Each successful read should have a distinct evidence ID and a digest of its contents. Remove `readRoot` from the config and the model loses the read tool. The one-shot command has no experiment, publication, scheduling or general memory tools.

## How it works

| Component | Responsibility |
| --- | --- |
| [Runtime](src/runtime/turn.ts) | Uses the [same published engine as Term2](docs/term2-audit.md) with bounded Responses and Chat Completions adapters. Runs headlessly with explicit permissions. |
| [Worker](src/worker.ts) | Claims one eligible item, accepts durable events, checks interruptions and waits without inference between tasks. |
| [State](src/state) | Keeps missions, questions, evidence, findings, work, publications and usage in private SQLite. |
| [Tools](src/tools) | Read approved files, retrieve allowed HTTPS sources, run offline experiments, retain observations and choose when to wake. |
| [MCP](src/web/mcp.ts) | Provides Streamable HTTP for a read-only assistant or a separately authorized operator. |
| [Canvas](src/tools/canvas.ts) | Gives Rei2 a separate context to generate HTML, CSS and JavaScript from cleared data. The authenticated viewer delivers structured feedback. |

Rei2 can record a finding only with a supporting source beyond its own notes. A source ID gives a reviewer a way to check the claim. It does not establish correctness. Public publishing and unrestricted infrastructure access are outside the design.

## First mission

Activate this only after the [foundation has passed its checks](docs/build-plan.md#m5-first-mission) on the intended host and an operator has approved the trial.

> Explore the nature and capabilities of intelligence. Discover useful, non-obvious knowledge through investigation and experimentation. Challenge assumptions, including your own. Preserve evidence, develop reusable research methods, and improve your ability to discover. Pursue promising questions autonomously within your authorized resources.
