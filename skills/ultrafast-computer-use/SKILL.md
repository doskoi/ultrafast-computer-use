---
name: ultrafast-computer-use
description: Use Jev for indexed next-action selection when operating a native app or browser through Agent Desktop (`agent-desktop`) or OpenAI Computer Use (`cua_repl`), falling back to ordinary local reasoning when Jev is unavailable or unsuitable.
---

# Ultrafast Computer Use

This is a machine-wide Computer Use policy, not a preference scoped to one conversation or agent. Agents and
subagents that discover this skill should use it for safe read-only indexed navigation when operating a UI
through `agent-desktop` (default) or `cua_repl` (fallback); the user does not need to name the skill in each
task.

Use **JEV (`jev`) by default** when the data boundary permits remote inference. For local-only tasks, skip this
provider and use ordinary local Computer Use reasoning. Never turn an obsolete or local-only provider request
into a remote Jev request.

Keep `agent-desktop` (or `cua_repl` on fallback) responsible for observation, freshness checks, execution, and
confirmations. Ultrafast only selects from the current indexed candidates.

## Boundaries

- Prefer a purpose-built connector, API, or CLI when it can complete the task without UI automation.
- Default to `agent-desktop` in headless/background mode (never pass `--headed` or raise/focus windows unless
  the user explicitly requests it). Do not interleave drivers on the same window.
- Do not send screenshots, coordinates, selectors, commands, arbitrary input text, or credentials to Ultrafast.
- Do not send an accessibility tree containing private messages, private files, financial, medical, legal, HR,
  precise-location, account, authentication, or other sensitive content to remote Jev. Use ordinary local
  reasoning.
- Any data authorization is limited to the exact tree and recipient and remains subject to all Skill data
  restrictions above. Local-only authorization never permits remote transmission or restores a removed
  integration; it does not create an exception for Jev.
- Ultrafast decisions never authorize an action. Apply normal confirmation policy at action time.
- Ultrafast's first action space is read-only navigation (`CLICK`, four-way `SCROLL`, `WAIT`, `DONE`, `BLOCKED`).
  If it returns `BLOCKED`, or the task needs typing (`set-value`/`type`), shortcuts, or another excluded
  operation, continue with ordinary local `agent-desktop` (or `cua_repl`) reasoning and confirmation rules.

## Agent Desktop (default)

Use `scripts/run-agent-desktop.sh` from this skill directory. It loads `TYPESAFE_API_KEY` from the machine-local
`0600` file `~/.config/ultrafast/jev.env` (or `ULTRAFAST_JEV_ENV_FILE`), preserves caller provider routing
variables, captures a fresh `agent-desktop snapshot`, filters safe read-only elements, calls Jev, and (with
`--execute`) re-snapshots to verify the SHA-256 fingerprint before executing headless `click` or `scroll`.

1. Suggest only (does not execute; returns `decision` and `targetRef` when a target is chosen):

   ```bash
   /Users/sj/projects/ultrafast-computer-use/skills/ultrafast-computer-use/scripts/run-agent-desktop.sh \
     --app "App Name" \
     --goal "the user's complete current goal"
   ```

2. Guarded execution (fresh snapshot check + headless `click`/`scroll`, capped by `--max-steps`):

   ```bash
   /Users/sj/projects/ultrafast-computer-use/skills/ultrafast-computer-use/scripts/run-agent-desktop.sh \
     --app "App Name" \
     --goal "the user's complete current goal" \
     --execute --max-steps 1
   ```

3. Optional `agent-desktop` scoping flags:
   - `--window-id "<id>"` when an app has multiple windows (e.g. `w-4521` from `agent-desktop list-windows`).
   - `--session "<id>"` and `--agent-id "<id>"` when operating inside an `agent-desktop` session so snapshot refs
     and actions share the same scope.
   - `--surface "<kind>"` (e.g. `menu`, `sheet`, `alert`), `--root "<@ref>"`, and `--timeout-ms <N>` when
     targeting an overlay or slow Chromium/Electron tree.

4. Interpreting results:
   - Exit `78` or `ok:false` means Jev is unavailable: continue with ordinary local `agent-desktop` reasoning.
     An obsolete primary or secondary provider setting fails before any remote request; do not override a
     local-only choice.
   - `suggested`: review `decision` and `targetRef`, then execute or continue locally.
   - `executed`: the action passed the `>= 0.55` execution probability gate and the fresh-snapshot fingerprint
     check and ran headlessly.
   - `done`: `DONE` met both `operationProbability >= 0.55` and `completionProbability >= 0.85`.
   - `blocked`, `needs_review`, or `stale`: stop automatic execution and continue with ordinary local
     `agent-desktop` reasoning (or retry on `stale` with a fresh observation).

## Fallback: `cua_repl` (OpenAI Computer Use)

Use this path only when `agent-desktop` is unavailable or the user explicitly asks for `cua_repl`.

1. Select the app or tab with the normal `cua` entry point. Keep its binding in a persistent variable such as
   `target`.
2. For a non-trivial next action, capture a full fresh AX tree with
   `target.getAXState({ disableDiffing: true, emit: false })`.
3. In the same `cua_repl` session, hash the raw tree with SHA-256 and write this JSON to a random `/tmp` file with
   mode `0600`:

   ```json
   {
     "version": "jev-computer-use.request.v1",
     "app": "human-readable app or tab identity",
     "goal": "the user's complete current goal",
     "accessibilityText": "the full AX state",
     "history": []
   }
   ```

   Use `node:crypto`, `node:fs/promises`, and `crypto.randomUUID()` inside `cua_repl`. Keep the hash and target
   binding in persistent variables. Do not print the AX tree or put it in a shell command.

   ```js
   var ultrafastFs = await import("node:fs/promises");
   var ultrafastCrypto = await import("node:crypto");
   var ultrafastPath = await import("node:path");
   var ultrafastOs = await import("node:os");
   var ultrafastAx = await target.getAXState({ disableDiffing: true, emit: false });
   var ultrafastFingerprint = ultrafastCrypto.createHash("sha256").update(ultrafastAx).digest("hex");
   var ultrafastRequestPath = ultrafastPath.join(ultrafastOs.tmpdir(), `ultrafast-computer-use-${ultrafastCrypto.randomUUID()}.json`);
   await ultrafastFs.writeFile(ultrafastRequestPath, JSON.stringify({
     version: "jev-computer-use.request.v1",
     app: targetIdentity,
     goal: userGoal,
     accessibilityText: ultrafastAx,
     history: globalThis.ultrafastHistory ?? [],
   }), { mode: 0o600 });
   nodeRepl.write(ultrafastRequestPath);
   ```
4. Run the request file through:

   ```bash
   /Users/sj/.codex/skills/ultrafast-computer-use/scripts/decide-file.sh /tmp/ultrafast-computer-use-REQUEST.json
   ```

   The script invokes Jev and deletes the request file. Treat exit 78 or an `ok:false` response as Ultrafast
   unavailable and continue with ordinary local Computer Use reasoning.
5. Use an Ultrafast action only when `executionProbability >= 0.55`. Accept `DONE` only when
   `operationProbability >= 0.55` and `completionProbability >= 0.85`. Low-probability, malformed, unsupported,
   or failed decisions fall back to ordinary local Computer Use reasoning.
6. Immediately before execution, capture another full AX tree and compare its SHA-256 hash with the saved hash.
   If it changed, discard the decision and start again. If it matches, execute the selected `element_index` through
   the existing target binding, then observe the resulting state and verify progress.

Reuse recent executed actions in `history` when multiple Ultrafast steps are needed. Stop using Ultrafast once the requested
result is visibly complete.
