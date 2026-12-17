# Agent broker

Use native agents inside the current harness. Use this broker for work across different harnesses; a conversation migrated from another client does not by itself require a broker. This README owns the lifecycle instructions; project instructions should link here instead of maintaining copies.

Run a persistent Codex, Kimi ACP, OpenCode V2 ACP, Antigravity ACP or Claude stream-json worker:

```sh
node scripts/agents/broker.js --agent kimi --name worker --state DIR --prompt task.md --cwd PROJECT
node scripts/agents/broker.js events --state DIR --next
node scripts/agents/broker.js answer --name worker --state DIR --request ID --text "A"
node scripts/agents/broker.js approve --name worker --state DIR --request ID
node scripts/agents/broker.js deny --name worker --state DIR --request ID
node scripts/agents/broker.js send --name worker --state DIR --text "Next task"
node scripts/agents/broker.js interrupt --name worker --state DIR
node scripts/agents/broker.js send --name worker --state DIR --text /exit
```

Use `--agent codex|kimi|opencode|claude|antigravity`. Executables come from PATH, the global connector's `executable`, or `AGENT_BROKER_CODEX`, `AGENT_BROKER_KIMI`, `AGENT_BROKER_OPENCODE`, `AGENT_BROKER_CLAUDE`, `AGENT_BROKER_ANTIGRAVITY` (environment overrides take precedence). Kimi defaults to `kimi acp`; explicitly use `--kimi-print` for old installations without ACP. Print mode cannot handle questions, approvals or interrupt. OpenCode uses its V2 ACP CLI, not a Codex model provider. Claude uses the permission host protocol without bypassing permissions. Codex inherits its configured approval policy unless `--approval-policy` is set. Use `--approval-policy on-request` to route Codex approval requests to the orchestrator explicitly.

Antigravity uses the native `agy acp` CLI and its existing sign-in. On Windows, the default executable also checks `%LOCALAPPDATA%/agy/bin/agy.exe`. Start a worker with `--agent antigravity --model <model-id>`; omit `--model` to retain the CLI default when no policy requires a model. Model selection uses ACP `session/set_model`. Resume uses `session/load`, cancellation uses `session/cancel`, and `session/close` is sent only when advertised. The worker inherits `SESSION_SYNC_BROKER=1` so its transcript stays out of interactive session sync. This connector is available explicitly; the default connector priority stays Codex → Kimi → OpenCode.
Use `--mode plan` to choose the native planning mode in Codex, Claude or Antigravity. With no `--mode` flag, workers use the client's default mode. Antigravity confirms the selected mode through ACP before the first prompt. A saved mode is reused when the broker resumes. An explicit `--sandbox` sets a native sandbox in Codex and enables broker-side approval filtering for interactive external workers. Planning mode and filesystem sandboxing are separate controls.

[Global and project model policies](../../docs/agent-models.md) select connector priority and allowed models, including umbrella directories above Git repositories. Pass `--model` whenever a model allowlist applies. Concrete model IDs and budget restrictions belong in those policies, not broker source. `--effort` overrides Codex reasoning for the worker without changing the client's global configuration.

Kimi, OpenCode, Antigravity and Claude advertise `steer=false`: messages received during a turn wait for the next turn. `send` waits for completion by default. `send --notify` queues the message and leaves completion to the event receiver. Answers, decisions, interrupt and exit use an independent inbox route. `send/wait` ACK the completion they return. Brokers exit after `--idle-min 15`. Either form of `send` revives them from the saved session without repeating the initial prompt.

Claude orchestrators can use `events --next` in a background tool or the opt-in [mesh hook](../../docs/agent-mesh.md). On Windows, Codex orchestrators launch detached outside the sandbox with `require_escalated`: `Start-Process node -WindowStyle Hidden -ArgumentList '<repo>/scripts/agents/broker.js','--agent','codex','--name','NAME','--state','DIR','--prompt','FILE','--cwd','PROJECT'`, inheriting `CODEX_THREAD_ID` and using the same app-server daemon and CODEX_HOME. End the orchestrator turn to allow asynchronous wake only after verifying the owner route as described below; otherwise use the documented waiter. The observer sends `turn/steer` with `expectedTurnId` while busy, or `turn/start` while idle, and never answers the owner's server requests. Only an owner absent from `thread/loaded/list` gets embedded-TUI advice. See the [AGENTS instruction snippet](../../templates/mesh-orchestrator.md).

Codex owner notifications show a short preview. For questions and approvals, read the matching request in the referenced events file before answering. Completion notifications point to the exact report turn in the worker history.

Kimi terminal wake is unsupported. For a server-owned `kimi web` session, set `KIMI_SESSION_ID`, `AGENT_MESH_KIMI_URL`, and `AGENT_MESH_KIMI_TOKEN` if the server requires a bearer token. The broker POSTs `/api/v1/sessions/ID/prompts`; it never takes over a terminal session or stores the token in state. Configure the orchestrator's model before sending events. A successful POST is transport acceptance, not proof of a model reply.

## Launch, resume and result delivery

Launching with `--prompt` starts a fresh conversation, even when a previous worker used the same name and state directory. A live worker still owns its name. If the previous worker has unread messages, a fresh launch leaves its state and inbox intact. Use `--resume` to process those messages or choose another name for the new task. Use `send` to continue an existing task. Turn numbers continue in the shared `NAME.history.md` file.

The broker writes the latest reply to `NAME.out.md` and appends it to `NAME.history.md` before emitting `turn.completed`. Each completion notification points to the numbered report in the history, so follow-ups can reuse the same worker. The broker can remain idle for 15 minutes after completing a turn. Questions and approvals carry a request ID and use `answer/approve/deny`. Surface errors to the orchestrator. A cursor ACK records delivery by the receiver.

`node install.js --only broker` installs Claude's `asyncRewake` receiver in the selected Claude profile (with a backup). SessionStart, PostToolUse after Bash/PowerShell, and Stop arm one listener per scratchpad; completion, questions and errors wake Claude without waiting for broker exit. It also watches an initially empty scratchpad so process startup cannot race subscription. Use the scratchpad supplied by Claude for `--state`, or one directory below it. Existing readable and current hashed Claude temp directories are supported. Do not also wait for the background launcher to exit. For Codex, use the owner route below, or the attached waiter when the orchestrator uses an embedded server.

1. Before launching or resuming, choose how this orchestrator will receive completion, questions and errors: a supported owner/event route or a host-managed waiter. A detached process, a log file or `status: running` does not establish delivery or prove current progress.
2. After startup, verify the selected receiver. For Codex/Kimi owner delivery, `NAME.state.json.orchestrator` must identify the current orchestrator and supported route; `owner` alone is not a route. Codex owner wake requires that thread to be loaded on the same daemon and CODEX_HOME. Claude uses the event waiter or installed hook in its own session scratchpad; `state.orchestrator` can remain null. Verify the hook configuration and its live PID in `.mesh-events.lock`, rather than treating the broker's running PID as the receiver. Do not assume a hook exists because another harness used one. Local `events.jsonl` output proves event recording, not receipt by the orchestrator.
3. **Resume preserves the old route.** `--resume` retains saved `state.orchestrator`, including `null` or another orchestrator's ID. Setting `CODEX_THREAD_ID` in the new shell does not rebind it. `send` resurrection also uses `--resume`. Check the route again after a pause, harness change or process restart; do not silently edit state to claim another owner. If the saved route does not reach this orchestrator, use native agents or the waiter below.
4. **Without verified automatic delivery, keep a waiter attached to the task.** `send` sends a follow-up and waits for its completion; `wait` waits for a completion after it starts. Use the host's supported background tool with completion notification, or keep its tool session awaited and report meaningful progress. Do not launch a detached waiter and assume its output will wake the orchestrator. The completion waiter does not surface pending questions or approvals; use the supported event receiver for those and route decisions through answer/approve/deny. If using `events --next`, handle questions/errors and continue receiving events until the target completion; do not start a second reader for a directory already watched by a hook.
5. If the target turn already completed, find its `turn.completed` event in `NAME.events.jsonl` and read the corresponding turn in `NAME.history.md`. `wait` uses the current `turns` count as its baseline and waits for the next turn. It reports a dead broker or a timeout as a failure.
6. On completion, read the full report, check its scope and evidence, and report the result or concrete blocker to the user. Remaining authorized work is not complete merely because the agent ended its turn. Handle pending questions/approvals through their commands, and distinguish an interrupted/idle/exited worker from a completed task. Do not leave the user to discover completion by asking for status.

For a running turn or an ordinary follow-up:

```sh
node scripts/agents/broker.js wait --name worker --state DIR --timeout-min 120
node scripts/agents/broker.js send --name worker --state DIR --text "Continue the authorized task" --timeout-min 120
```

Choose one receiver per turn. With a verified event receiver, queue a follow-up with `send --notify`:

```sh
node scripts/agents/broker.js send --notify --name worker --state DIR --text "Continue the authorized task"
```

In Claude, use this form with the active mesh hook. It returns after queuing the message and leaves the completion unacknowledged for the hook. A detached ordinary `send` can acknowledge a result while its output is still sitting in a log file. Use ordinary `send/wait` with an attached tool session to receive the report directly.

Run `node scripts/agents/smoke-mesh.js --live` for opt-in real CLI tests with loopback providers and fresh isolated homes under `.native/mesh-*`. Optional `--only kimi|claude|codex|web|claude-kimi` selects a probe. No account credentials are copied. The temporary daemon is stopped after the test; artifacts and `results.json` remain for inspection. These checks cover protocols, not idle TUI rendering or real-provider behavior. Full status: [agent mesh matrix](../../docs/agent-mesh.md#матрица-оркестратор--агент).
