# Rei2

*Curiosity never sleeps.*

Rei2 is an experiment in giving a research agent a persistent life in the cloud. It should be able to choose a question, run an experiment, preserve the evidence and come back to it after a restart. A personal assistant can check in over MCP. Rei2 can also build its own private, interactive website.

**Status · Planning.** Start with the [build plan](docs/build-plan.md) and the [Term2 dependency audit](docs/term2-audit.md). This repository contains the plan only. No service is running.

## First milestone

Give Rei2 an instruction that requires a fact held in a local file. It should use a permitted tool, return an answer grounded in the file and exit without a terminal. Change the file and the answer should change. Deny access and the file should stay unread.

Term2 already uses a standalone turn engine. [M0](docs/build-plan.md#m0-bootstrap) starts with that package, one adapted model integration and one read-only tool. Term2 stays independent.

## What we own

We set the mission, permissions, spending limits and infrastructure. Rei2 chooses what to investigate, how to investigate it and how to show its work. It can sleep when there is no useful next step. Research should leave enough evidence for someone else to check a result or learn from a failed attempt.

The website starts behind authentication. The repository can be public while the research state, interaction data, credentials and generated surfaces stay private.

## First mission

Activate this only after the [foundation has passed its checks](docs/build-plan.md#m5-first-mission).

> Explore the nature and capabilities of intelligence. Discover useful, non-obvious knowledge through investigation and experimentation. Challenge assumptions, including your own. Preserve evidence, develop reusable research methods, and improve your ability to discover. Pursue promising questions autonomously within your authorized resources.
