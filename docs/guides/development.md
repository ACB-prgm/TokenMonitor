# Local Token Monitor DEV

For the experimental one-shot continuation test and its required app runtime,
see [DEV resume probe](../DEV-RESUME-PROBE.md).

Install build dependencies once with Node 24+ and npm:

```sh
npm --prefix plugins/token-monitor-embedded ci
```

From the repository root, build and install the current checkout:

```sh
npm run dev
```

Restart Codex, review the **Token Monitor DEV** hooks in its trust controls, then
ask **Open Token Monitor DEV**. Repeating `npm run dev` after source edits builds
a new version and refreshes the DEV installation. Already open panels and MCP
processes need a Codex restart to load that version. Installation never grants
hook trust automatically. Desktop rendering still needs verification in Codex.

The plugin ID is `token-monitor-dev@tokenmonitor-dev`. Its marketplace, server,
panel resource URLs, startup records, layout preferences, and fallback state
directory are separate from the release. Both read the existing Codex transcripts
and database without modifying them. A standard DEV build has five metadata hooks.
DEV shows its build version in Settings → About and does not run automatic release checks.
DEV and release builds both bundle the Token Monitor help skill with the documentation from the build's source. See [Using Token Monitor](using-token-monitor.md).

DEV uses the Node executable that runs the build; it does not bundle or download
a runtime. Keep that Node installation available. `CODEX_CLI_PATH` can point to a
native Codex CLI executable when `codex` is absent from PATH. Local artifacts live
in ignored `.build/tokenmonitor-dev/`. Each build creates an immutable snapshot
and updates the DEV catalog after successful compilation; old snapshots remain
available to running processes. Builds include uncommitted source changes.

Build without installing, or run validation:

```sh
npm run dev:build
npm run dev:test
npm --prefix plugins/token-monitor-embedded run typecheck
npm --prefix plugins/token-monitor-embedded run build
npm --prefix plugins/token-monitor-embedded test
```

The install command registers only the DEV marketplace and installs only the DEV
plugin. If that marketplace belongs to another checkout, it stops with the
existing path instead of silently taking it over. Remove the old DEV marketplace
explicitly before switching checkouts.

To remove DEV while retaining the release:

```sh
codex plugin remove token-monitor-dev@tokenmonitor-dev
codex plugin marketplace remove tokenmonitor-dev
```

After removal and closing DEV processes, `.build/tokenmonitor-dev/` may be deleted.
The regular release build and distribution workflow is unchanged. DEV artifacts
are machine-specific local builds, not public release packages.

## Direct opening experiment

Run `npm run dev -- --direct-open-hook` to install a DEV build whose
`UserPromptSubmit` hook calls `open_monitor` directly over MCP. DEV builds
omit the launcher that injects model instructions. The first direct call per
chat returns the panel resource data. Codex controls whether it renders the
thread panel. The experiment calls the thread tool and requests no fullscreen
model presentation.

Restart Codex, approve the DEV hook, and send a plain prompt in a fresh local
chat. Check whether the DEV pane appears beside the chat before clicking its
thread tab. The DEV startup record in `CODEX_HOME/token-monitor-dev/startup/`
can confirm tool execution independently of rendering. The release's startup
hook can still open its own panel if enabled. Run `npm run dev` to install the
standard DEV build again.

## Historical-thread discovery validation

The first catalogue request with no discovery cache scans session metadata in
`CODEX_HOME/sessions` and `CODEX_HOME/archived_sessions`. Warm launches reuse the
cache. Hooks and unknown host IDs use targeted lookup only; failed lookup does
not start a full scan. Use **Rescan threads** to find subsequently restored logs.
The cache is `CODEX_HOME/token-monitor-dev/discovery.json` for DEV and
`CODEX_HOME/token-monitor-embedded/discovery.json` for release. Codex's own
SQLite databases and JSONL files remain read-only.

`npm run dev:test` includes a real DEV MCP cold-start test with historical JSONL,
no database, no hook state, and no prior discovery cache. It verifies discovery
and historical usage through the actual MCP tools. The plugin suite additionally
covers archive filtering, more than 100 results, targeted lookup, cache reuse,
malformed headers, subagents, symlink escapes, and concurrent cache writers.

For a real fresh-install test, first build with `npm run dev:build`, record the
DEV marketplace registration, and quit Codex so its old DEV processes and hooks
cannot recreate state. In an external terminal:

1. Remove only `token-monitor-dev@tokenmonitor-dev`, then remove the
   `tokenmonitor-dev` marketplace using the commands above.
2. Move `CODEX_HOME/token-monitor-dev` to a dated backup outside that directory;
   do not delete it. Never move Codex's `sessions`, `archived_sessions`, or
   `state_*.sqlite` files, or the release plugin's state.
3. Run `npm run dev` from this checkout to reinstall DEV. Reopen Codex and review
   DEV hook trust.
4. Open DEV and verify progressive results, search, archived threads, selection
   of historical usage, rescan, and cache reuse after a restart. Compare with
   readable primary-session files, not the raw SQLite row count. Missing local
   files cannot be reconstructed by discovery.

Keep the backup until validation succeeds. Startup hooks may run before the
live panel opens; the isolated automated test proves the no-hook scenario.
A completed automated run does not substitute for checking the installed panel
following the required app restart.

## Durable-history validation

Run `npm --prefix plugins/token-monitor-embedded run history:bench` to create and clean up a synthetic million-call SQLite fixture. The benchmark reports warm/cached-cold query latency, incremental append costs, memory growth, retained data/journal bytes, and repeated retention-cycle sizes. Its assertions enforce the 50 ms / 250 ms p95 historical query targets and preserve summary counts across expiry. It never uses the real Codex history. See [historical storage](../reference/history-storage.md) and [the recorded benchmark](../evidence/history-benchmark.json).

`npm run dev:test` also runs the actual packaged hook and MCP server across process restarts, source loss, saved-chat selection, on-demand diagnostics, and restoration without duplicate calls. These checks use isolated temporary Codex homes. A new installed DEV version still needs a desktop restart before its panel/server can replace an already open version.

## Source and tests

[DEV builder](../../scripts/dev.mjs) · [DEV regression tests](../../scripts/dev.test.mjs).
