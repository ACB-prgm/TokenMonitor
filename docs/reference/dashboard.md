# Dashboard redesign

Below the thread selector, the dashboard shows eligible Efficiency Insights, then Thread Usage (context capacity, account allowances and lifetime thread spending), efficiency comparisons, latest-call diagnostics, and recent call history. Spending uses the dated schedules in the [pricing catalog](efficiency-metrics.md#pricing-catalog). See [Using Token Monitor](../guides/using-token-monitor.md) for common questions and efficiency tips.

The thread monitor fills the width available in its Codex pane. On systems where scrollbars take up layout space, the pane reserves that space so opening and closing Recent Calls previews keeps the chart and dashboard aligned.

The header leads with the searchable local-thread selector, followed by Rescan threads, Refresh metrics and Settings. Refresh and Settings use 32 px square controls with centered 16 px icons. Rescan matches their height and uses the same square icon control at widths up to 480 px. An undismissed release update fills the Settings button orange and adds “update available” to its accessible name. Refresh retrieves telemetry; Rescan discovers restored or newly available local transcripts. Search uses names, IDs and existing project filtering, with pending/results states inside the selector. Archived history remains part of analytics; an already-selected archived thread remains visible. Settings holds scale, About/version, update controls, and performance thresholds.

**Refresh metrics** runs the same check as the automatic two-second poll and clears the panel's retry delay after a connection failure. It reuses any check already in progress. Account allowances keep their own [refresh cadence](account-allowances.md#live-source). Use **Rescan threads** to rediscover local transcripts.

## Usage analytics

Open **Token Monitor Analytics** from Codex's main navigation to see all imported local chats, including archived chats and saved usage from missing transcripts. DEV labels the entry **Token Monitor DEV Analytics**. The conversation monitor's **Settings → Usage analytics** links to the same standalone app and keeps analytics available in the conversation pane if the host cannot open the link. **Thread monitor** returns to the current thread view within that pane.

The standalone view starts at Last 30 days with Weekly buckets. Choose Daily, Weekly or Monthly in the toolbar. Changing the date range keeps the selected grain. Buckets use UTC calendar dates, with weeks starting Monday. Periods include today. Model, effort and project filter the view. KPI cards switch the trend between estimated cost, total tokens, cost per call, context cost per call and cached input share. Total tokens adds recorded normal-call input and output. Cached input and reasoning output are already included in those counts. Rolling windows compare with the preceding equal-length period.

The trend defaults to Line, and the toolbar offers Columns. The line chart and KPI sparklines connect measured buckets across gaps. A single measurement appears as a marker. Total tokens uses K, M or B on KPI cards and the chart axis. Exact trend values shows full token counts and marks missing measurements as unavailable. Period totals and comparisons use recorded activity.

**View scale** defaults to Compact. Comfortable and Large resize typography, spacing, charts, and card widths, so the layout reflows with available space. The analytics preference saves locally when storage is available and is independent of the thread monitor's display scale.

**Your top models** ranks models in the selected slice by total recorded normal-call input tokens, including cached input. Each card shows the input count by reasoning effort and the same KPIs calculated from that model's totals. The project selection applies through the filter.

Cost composition reuses the thread monitor categories and shows normal-call dollars and share. Compaction charges appear separately and remain included in total estimated cost. The chart reports category coverage because older summaries and unpriced calls may lack a breakdown. A background replay fills categories from readable transcripts while keeping published totals available.

Thread outliers compare the selected activity with other threads at the same model and effort and compatible recorded pricing basis. Expected cost weights each peer group by the thread's call mix. Rankings require fully priced data and at least 20 calls on each side. Total estimated cost mode also includes threads without a suitable peer baseline. Expand a row to see context, output, compaction, and cache share. How to improve highlights a material context cost gap or offers a lower-effort trial when measured high-effort reasoning cost is substantial. Compaction outcomes respect date and project across all models and efforts.

For each matched group, multiply the other chats' total cost per call (including compaction charges) by the inspected thread's calls in that group. Sum across groups for the expected cost. The ranking delta is `100 × (observed cost / expected cost − 1)`. Context comparisons use input cost in place of total cost. The improvement card looks for a thread more than 30% above its matched context baseline. The effort card requires at least 20 priced High-effort calls with category coverage and reasoning at least 25% of normal-call cost. Spending and token KPI changes are relative percentages against a nonzero preceding-period value. Cached input change is a percentage-point difference.

Use analytics **Refresh** to reread saved totals while backfill is running.

## Efficiency comparisons

See [efficiency metrics](efficiency-metrics.md) for definitions, thresholds and coverage.

## Insights and call history

When an eligible forecast appears, **Compact now** shows the native Codex **Compact** command. Run it from the selected chat’s composer once the current turn ends.

Efficiency insights show capacity pressure followed by eligible compact-or-switch guidance. Spending changes, cache reuse and historical compaction losses remain outside insights; the KPI container reports spending and historical payback. The disclosure is hidden when neither capacity pressure nor an eligible forecast applies. Capacity alone never recommends compaction, and token measurements never establish task complexity, success, or quality.

Latest Call summarizes input, output and estimated cost on one line. Compaction Value (out of 100), turn-based payback estimates or unavailable reasons, and complete forecast diagnostics remain in expanded details. Recent Calls preserves mouse/keyboard preview and pinning, adds category costs and explicit units, and shows compactions as separate solid gray bars in Cost and Tokens. Gray bars are not stacked by category. Cost height includes the full attributed request and replacement-write charge after credits; Tokens height is request input plus output, without counting cached or reasoning tokens twice. Consecutive and trailing compactions receive their own chronological slots without changing normal-call numbers. Context and KPIs retain dotted compaction boundaries.

Compactions support the same hover, keyboard-focus, pinning, Escape and dismissal behavior as calls. Their previews and exact-value rows distinguish Recorded usage, Partly estimated and Estimated, with request cost, replacement-write estimate, credit, assumptions and fallback reasons. Unknown costs display an unavailable marker, and valid recorded tokens remain available. The primary thread spending total includes compaction charges, while normal-call composition remains separately identified. Older snapshots without usage details retain boundary markers. Recent Calls has no comparison reference overlay. Spending comparisons appear in the KPI container; the KPIs chart view retains running per-call averages.

## Validation

Validated with production builds, plugin typecheck/tests, and root development tests. Browser checks used the actual bundled panel and local MCP AppBridge preview, not a replacement mock UI.

- Widths: 760, 600, 380, and 320px; all four display scales at 320px; no horizontal document overflow.
- Collapsed KPI height: approximately 130px desktop and 127px at narrow widths with representative values.
- Light/dark rendering, keyboard picker navigation and focus restoration, empty/long-title search results, KPI Enter/Space disclosure, settings Escape, invalid threshold rejection, reset, and persistence after reload.
- Loading/missing telemetry, small amounts, capacity pressure, negative compaction savings, and absence of chart reference overlays.
- Preview counters stayed at zero model messages and zero model-context updates while telemetry polling continued.

Reproduce the preview after building:

```sh
npm --prefix plugins/token-monitor-embedded run typecheck
npm --prefix plugins/token-monitor-embedded run build
npm --prefix plugins/token-monitor-embedded test
npm run dev:test
node plugins/token-monitor-embedded/scripts/preview.mjs
python3 -m http.server 8765 --bind 127.0.0.1 --directory .build/embedded-preview
```

The preview includes scenario, width, theme, and disconnect controls. Installed Codex-host appearance still requires a local installation/restart and was not changed by this work. No release, installation, remote push, or new dependency is included.

## Consolidated Thread Usage

**Turn time** adds the elapsed durations of completed and interrupted top-level turns in the selected transcript. It uses Codex's recorded duration or, when that is missing, the timestamps of matching start and end records. It includes model work, tool execution, and waits within a turn. Gaps between turns, draft typing, and unfinished turns contribute no time. Nested turns and subagent runtimes are never added again. The dashboard shows a dash when timing records or the source transcript are unavailable.

**Speed setting** shows Fast, Standard, or Ultrafast when the selected chat has a recognized Codex `thread_settings_applied` record. The timestamp in the tooltip is when Codex last recorded the selection. The field updates when Codex writes another settings record, including between calls. Call pricing continues to use the tier evidence recorded for the call.

For a readable selected chat, recorded subagent calls roll into the Thread Usage totals, including costs with verified pricing and attributed compaction charges. The **Subagents** row shows recorded call count, input share and partial coverage. Refreshes check up to four changed subagent transcripts in rotation. A growing transcript can contribute its previously verified totals while awaiting its update, with partial coverage shown. The main chat retains its own context reading and recent-call sequence.

The standalone context bar and allowance blocks have been removed. Thread Usage now includes a compact consumed-context ring (about 57px at default scale) aligned with its title and primary cost, with a right-aligned caption to the left, exact values in a keyboard-focusable tooltip, and a compact monitoring/model/effort row. Post-compaction estimates remain explicitly approximate; unknown context remains unavailable.

During compaction, the context ring becomes a spinning arc with `COM` in its stationary center and a “Compacting…” caption, replacing the separate compaction status banner. Its existing context-utilization color thresholds stay in effect. The accessible indicator is indeterminate, and reduced-motion preferences stop the rotation while retaining the compaction label. Completion restores the consumed-context percentage, including the approximate post-compaction value while waiting for the next call.

Side-by-side allowance groups show the account's observed remaining allowance on the same line as the allowance label, with this thread's calibrated estimated contribution immediately below. These retain independent sources and formulas; the thread contribution does not subtract from the account observation. Reset times, source, age and staleness live in tooltips; resets also appear visibly when at most 5% remains. Awaiting-refresh values do not display stale remaining percentages or critical alerts.

Validated at 760/600/380/320px, light/dark themes and all display scales at 320px without overflow or cost/gauge collisions. Insight disclosure supports Enter/Space. Tests cover consumed/unknown/approximate context, critical resets, distinct quota/estimate accounting and visible Compaction Value scores.

The context caption stays left of the ring at all widths. Ring dimensions follow the display scale, and the allowance groups use two compact rows with account source/reset details in tooltips. Compaction Value retains its original neutral-to-amber/orange/red score scale in expanded details; it remains distinct from historical compaction payback assessments.

Allowance summaries lead with the selected thread's estimated usage beside the period label; observed account remaining appears on the second line. Efficiency Insights now sits immediately below thread selection and is omitted when neither capacity nor eligible forecast guidance applies. The KPI strip uses primary black thread values, inline delta/provisional badges, muted All chats values and subtle column separators; tight row spacing reduces its collapsed height without changing comparisons or severity rules. Provisional comparisons remain neutral.

KPI spacing and primary typography are tightened to keep deltas beside values at normal panel widths. All chats deltas use the same pill treatment as Thread deltas. A superscript asterisk replaces repeated provisional labels; opening the native KPI disclosure explains its meaning, minimum samples and reliability rules before the metric-specific coverage tables.


## Actionable compaction guidance and cache warmth

See [compaction recommendations](compaction.md) for turn-based guidance and cache warmth.

## Deprecated comparison retirement validation

Removed the other-chat cohort comparison payload and Recent Calls reference overlay. KPI aggregate comparisons remain the sole spending comparison, and insights retain capacity pressure plus eligible compact-or-switch guidance. The forecast uses explicit comparison readiness while retaining its existing other-chat turn estimates and compaction counterfactual.

All 292 plugin tests, TypeScript checking, the production build, four root development tests and documentation link checks passed locally. Regression coverage includes omitted deprecated fields, inert legacy metadata, import failures and frozen history, mixed-model aggregates with compaction charges, period selection, forecast readiness and hidden empty insights. The actual bundled preview was inspected at 760px and 320px; compact-or-switch details opened by keyboard without horizontal overflow. No installed-host verification, installation or release was performed.
