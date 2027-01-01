---
title: "State sleeps, compute wakes: inside Cloudflare Computer and its agent runtime stack"
description: "An architectural breakdown of cloudflare/computer, cloudflare-os, and the Agents SDK: what is ready for production, where FUSE sync breaks, and practical recommendations for teams building agent systems."
date: 2027-01-02
toc: true
draft: false
authors:
  - tieubao
tags:
  - commentary
  - ai
  - agents
  - cloudflare
  - architecture
slug: cloudflare-computer-agent-runtime
type: writing
form: analysis
topic: ai-agents
fit: 2
abstract: "Cloudflare shipped a four-part open-source stack for running autonomous agents: @cloudflare/computer, cloudflare-os, the Agents SDK, and Artifacts. Instead of keeping one VM or container alive per agent, it stores an agent's filesystem inside a Durable Object SQLite database and attaches compute lazily across V8 isolates and on-demand Linux containers. This memo audits the codebase, maturity matrix, and FUSE benchmarks, then lays out clear recommendations on what engineering teams can adopt today and what still needs time."
---

![Isometric architectural illustration of a durable state vault feeding lightweight isolates and an on-demand workbench through a capability gatekeeper](assets/cloudflare-computer-agent-runtime-hero.jpg 'Separating durable state from disposable compute: state rests in SQLite while execution wakes for milliseconds in an isolate or on demand inside a container behind a capability gatekeeper.')

Scaling autonomous agents past a handful of developers runs into the same operational bottleneck: every active agent wants its own persistent filesystem, isolated execution environment, and scoped access to external tools. Provisioning a long-lived VM or container per agent solves isolation at the cost of idle RAM, slow cold starts, and heavy fleet orchestration.

In late December 2026, Cloudflare pushed major releases across four open-source repositories that attack this problem from a different direction: [cloudflare/computer](https://github.com/cloudflare/computer) (10.6k stars, MIT), [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os) (12.2k stars), [cloudflare/agents](https://github.com/cloudflare/agents) (6.3k stars), and [cloudflare/artifacts-sdk](https://github.com/cloudflare/artifacts-sdk). Together, they treat an agent workspace the way a modern operating system treats processes and device drivers. ==Keep state cheap and durable in SQLite, wake compute for milliseconds in a V8 isolate, and stage external writes behind an optimistic gatekeeper.==

An audit of the source repositories, status tables, and published benchmarks yields a clear split verdict. The Durable Object filesystem and isolate JavaScript runtime (`CodemodeBackend`) are stable and ready for multi-tenant product and enterprise agent workloads today. The Linux container backend is still experimental, FUSE sync stalls on heavy dependency trees, and the stack is a poor fit for heavy native builds or macOS workloads.

## The architectural shift

![Always-on sandbox versus Cloudflare Computer durable state with lazy compute {#fig-shift}](assets/cloudflare-computer-agent-runtime-fig1-state-vs-compute.svg 'Fig. 1. Keeping an always-on VM per agent couples idle cost to storage and widens blast radius. Cloudflare keeps authoritative files in a Durable Object that sleeps at zero cost and attaches compute only when a call runs.')

Traditional agent sandboxes bind storage and compute to the same running machine. When an agent pauses for ten minutes waiting on an LLM response or a human click, the container continues holding allocated memory and disk. Security follows the same boundary: once generated code runs inside the sandbox, it can read environment variables or reach the open internet unless custom egress proxies sit around it.

Cloudflare separates the two layers. Authoritative workspace files move into a Durable Object's SQLite store (`@cloudflare/dofs`), which hibernates when idle. Compute sits behind a single entry point, `workspace.runtime.exec(source, { backend })`, and connects lazily to whichever execution tier the call requires.

## What shipped and what is stable

Cloudflare's package documentation (`packages/computer/README.md`) draws a sharp line between production-ready primitives and experimental backends. Several features highlighted in demos are still marked unsuitable for production.

| Component                      | Package / Repo                                                          | Status       | What it does                                                                         |
| ------------------------------ | ----------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------ |
| Durable SQLite VFS             | `@cloudflare/computer` (`@cloudflare/dofs`)                             | Stable       | POSIX-like `workspace.fs` backed by Durable Object SQLite                            |
| Isolate JS runtime             | `@cloudflare/computer/backends/codemode`                                | Stable       | Runs ES modules in fresh Dynamic Workers with `codemode:*` host modules              |
| Git, Assets, Artifacts         | `@cloudflare/computer/{git,assets,artifacts}`                           | Stable       | Session-scoped Git repos and asset publishing without exposing raw credentials       |
| Read-only mounts & Vite bundle | `@cloudflare/computer/vite`                                             | Stable       | Injects `R2Bucket` or `WorkerBundle` (such as `.agents/skills`) into every workspace |
| Isolate shell (`just-bash`)    | `@cloudflare/computer/backends/worker-shell`                            | Experimental | Fast text shell (`grep`, `sed`, `jq`, `git`) inside a Dynamic Worker, no container   |
| Linux container (`computerd`)  | `@cloudflare/computer/backends/container`                               | Experimental | FUSE mount synced over `capnweb` WebSocket to a Cloudflare Container (amd64)         |
| Glob push/pull exec            | `@cloudflare/computer/remote-exec`                                      | Experimental | Pushes named globs into any container image before a command and pulls outputs back  |
| Company AI workspace           | [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os) | Early access | Chat UI, per-user sandboxed mini-apps (Gadgets), and capability Gatekeepers          |

Teams building production services in Q1 2027 should rely only on the first four rows. The shell and container backends carry unstable wire protocols and should stay in prototypes until Cloudflare promotes them.

## Inside @cloudflare/computer: storage, runtimes, and the sync tax

![Inside Cloudflare Computer topology {#fig-topology}](assets/cloudflare-computer-agent-runtime-fig2-runtime-topology.svg 'Fig. 2. CodemodeBackend reads SQLite directly over Workers RPC with no copy step. ContainerBackend mirrors the tree into Linux via computerd FUSE and syncs deltas by revision and chunk hash.')

A `Workspace` anchors on one Durable Object holding `vfs_nodes` and `vfs_blobs` in SQLite. Execution then splits along two paths with very different latency, isolation, and cost profiles.

### The fast path: CodemodeBackend (Stable)

When an agent invokes `codemode`, the host instantiates a fresh Dynamic Worker via `env.LOADER` and runs an ES module inside a V8 isolate. Cold start takes milliseconds. The isolate operates under Workers Paid limits (~128 MB memory, up to 5 minutes CPU time) and reads or writes `workspace.fs` over Workers RPC, avoiding any file sync round trip.

Three security and efficiency properties make this layer stand out:

- **Default zero network:** `egress` defaults to `{ mode: "none" }`. Outbound HTTP only works when the host supplies an `http-gateway` Fetcher selected from host-side run metadata that sandboxed code can never inspect or modify.
- **No raw credentials in the sandbox:** Host modules (`codemode:git`, `codemode:artifacts`, `codemode:assets`, `codemode:model`) hold tokens on the host side. Generated code passes plain JSON-compatible values across one validated RPC bridge.
- **Code Mode and RLM:** Instead of loading dozens of MCP tool definitions into context, the model receives a single `code` tool. In `examples/rlm`, generated JavaScript reads a long corpus from `/workspace`, partitions it into bounded batches for `codemode:model`, and aggregates structured JSON deterministically in code. Models extract meaning; plain JavaScript handles counting, filtering, and math.

### The heavy path: ContainerBackend and where FUSE hurts (Experimental)

Tasks requiring native Linux binaries (`pandoc`, compilers, `npm`) route to `ContainerBackend`, which schedules a Cloudflare Container ranging from `lite` (1/16 vCPU, 256 MiB RAM, 2 GB disk) to `standard-4` (4 vCPU, 12 GiB RAM, 20 GB disk). Inside the container, `computerd` mounts `/workspace` through FUSE against an in-memory SQLite mirror and syncs with the Durable Object over a `capnweb` WebSocket.

Before `exec()`, the DO pushes coalesced revision records and missing chunk hashes. After `exec()`, it pulls modified revisions back in 256-entry batches.

Cloudflare's own benchmark report in `docs/19_performance.md` (run on a `standard-2` container: 1 vCPU, 6 GiB RAM, 12 GB disk) shows where FUSE helps and where it degrades:

| Workload                          | computerd FUSE | Container ext4 disk | Ratio (FUSE / disk) |
| --------------------------------- | -------------: | ------------------: | ------------------: |
| `stat` 1,000 files                |     1,971.9 ms |          2,659.3 ms |      0.91x (faster) |
| `rm` 1,000 files                  |       827.7 ms |          1,281.8 ms |      0.66x (faster) |
| `git init` + commit 100 files     |       459.2 ms |            635.4 ms |      0.72x (faster) |
| Write 64 MiB sequential           |       230.6 ms |             16.8 ms |       16.93x slower |
| Read 64 MiB sequential            |       437.5 ms |             25.6 ms |       39.72x slower |
| Full `npm install` (36,675 files) |        124.7 s |              63.9 s |        1.95x slower |

Those numbers stop when `npm install` exits, before the post-exec pull begins. In [cloudflare/computer#179](https://github.com/cloudflare/computer/issues/179), pulling a partial `node_modules` tree of 36,675 files back into SQLite timed out at 120 seconds, stalled for another 3 minutes, and broke the workspace on the next command.

Two operational caveats in the docs reinforce why this layer stays experimental:

1. **Dependency trees must stay off the VFS:** Configuring `MOUNT_IGNORE` keeps `node_modules` on local container disk (and Linux 6.9+ FUSE passthrough brings 64 MiB reads near raw disk), skipping the SQLite transfer altogether.
2. **WebSocket hibernation is incomplete:** `docs/11_lifecycle.md` states that the DO currently uses `server.accept()` instead of `ctx.acceptWebSocket()`, preventing hibernation while a container session is attached. Container memory and disk are billed on provisioned instance size while awake, even during idle minutes before the inactivity timeout shuts the container down.

## Gatekeepers and Gadgets: the operational model in Cloudflare-os

While `@cloudflare/computer` handles workspace storage and compute isolation, [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os) introduces two higher-level patterns aimed at running agents across an entire company.

### Optimistic human-in-the-loop approval

![Synchronous blocking versus Gatekeeper optimistic approval {#fig-gatekeeper}](assets/cloudflare-computer-agent-runtime-fig3-gatekeeper-loop.svg 'Fig. 3. Synchronous approval pauses an agent on the first external write and pushes frustrated users toward auto-approve. Gatekeeper simulates write outcomes locally so the agent finishes the workflow, then queues real side effects for one batch review.')

Every external resource (GitHub, Google Docs, Slack, internal APIs) connects through a dedicated **Gatekeeper Worker**, acting like an OS device driver. It manages OAuth, restricts permissions to the exact file or repository attached by the user, and records an audit trail of every call.

When an agent attempts a side-effecting write that requires approval, the Gatekeeper avoids halting the run. It simulates the write locally and returns synthetic state so the agent completes the remaining steps in the workflow. When the task finishes, the user reviews a single queue and approves or rejects the real external actions in one pass.

This breaks the common failure mode of agent guardrails: synchronous prompts interrupt multi-step runs so frequently that users disable permission checks altogether. Moving dry-run simulation into the connector keeps both throughput and human control intact.

### Gadgets: isolated, editable mini-apps per task

![Cloudflare OS Q3 Planning Workspace screenshot](assets/cloudflare-computer-agent-runtime-os-workspace.png 'Cloudflare OS v2 running a private Q3 Planning slide deck Gadget alongside the agent chat. Each Gadget exposes tabs for the live view, editable source code, and scoped Gatekeeper connections. Source: cloudflare/cloudflare-os.')

In `cloudflare-os`, documents, trackers, and slide decks are **Gadgets**: single-tenant mini-apps backed by their own Durable Object, talking between frontend and backend over [Cap'n Web RPC](https://github.com/cloudflare/capnweb). Because client-server RPC methods already form a clean typed API, the agent can inspect and drive the app directly through Code Mode without a separate MCP server.

Because every Gadget runs in an isolated sandbox with no access to other users' data, non-technical staff can prompt an agent to add features or alter layouts safely. Sharing a tool across teams means sharing its **Blueprint** (source code) so each recipient runs a private copy rather than sharing a centralized multi-tenant app. Because the entire runtime targets open-source `workerd`, organizations with strict data-residency policies also have a technical path to self-host.

## Practical recommendations

Rather than treating Cloudflare's stack as an all-or-nothing platform migration, engineering teams get the best return by separating what is production-ready today from architectural patterns worth adopting on any cloud.

| Workload or goal                                             | Recommendation                                           | Rationale                                                                                                                                                                                                                                 |
| ------------------------------------------------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Multi-tenant web apps with agent workspaces**              | **Adopt the Stable layer now**                           | On Cloudflare Workers Paid ($5/month base), `@cloudflare/computer` (DO SQLite VFS + `CodemodeBackend` + `Artifacts`) gives every user an isolated workspace that sleeps at zero cost, with no Docker fleet to maintain.                   |
| **Tool-heavy or long-context agent pipelines**               | **Adopt the Code Mode + RLM pattern**                    | Replacing large MCP tool catalogs with one sandboxed `code` tool and host-bridged `codemode:*` APIs cuts context bloat and round-trip latency. The pattern works inside `@cloudflare/computer` or inside any isolated JS/Python executor. |
| **Enterprise internal AI workspaces**                        | **Prototype with `cloudflare-os` and adopt Gatekeepers** | Run `pnpm run-local` on `cloudflare-os` to evaluate the Gadget + Gatekeeper model. Even if you never deploy `cloudflare-os` itself, build optimistic simulation and resource-scoped OAuth into any connector layer that handles writes.   |
| **Heavy Linux builds, large repos, or package installs**     | **Wait or keep on dedicated runners**                    | `ContainerBackend` and `remote-exec` remain Experimental, lack WebSocket hibernation, cap out at 4 vCPU / 12 GiB RAM (amd64 only), and require strict `MOUNT_IGNORE` rules to avoid FUSE sync bottlenecks.                                |
| **macOS, native desktop, GPU, or sensitive local workflows** | **Do not migrate**                                       | Cloudflare Containers are Linux-only and ephemeral. Keep native builds, hardware-bound tasks, and regulated private data on dedicated hosts or local VMs.                                                                                 |

## References

- [cloudflare/computer](https://github.com/cloudflare/computer) (MIT, `packages/computer/README.md`, `docs/11_lifecycle.md`, `docs/17_isolate_javascript.md`, `docs/19_performance.md`, `docs/20_remote_exec.md`)
- [cloudflare/computer#179](https://github.com/cloudflare/computer/issues/179) (FUSE sync timeout on 36,675-file `npm install`)
- [cloudflare/cloudflare-os](https://github.com/cloudflare/cloudflare-os) (Gadgets, Blueprints, and Gatekeepers on `workerd`)
- [cloudflare/agents](https://github.com/cloudflare/agents) (Durable Object Agents SDK and `@cloudflare/think`)
- [cloudflare/capnweb](https://github.com/cloudflare/capnweb) (Object-capability RPC for TypeScript/JavaScript)
