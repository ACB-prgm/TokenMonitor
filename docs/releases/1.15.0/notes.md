# TokenMonitor 1.15.0

- **Thread usage** shows the duration of completed or stopped Codex turns and the latest speed setting recorded for the selected chat, when available.
- Local subagent usage contributes to selected chat totals. Refreshes rotate through busy subagents so each gets a chance to update.
- The dashboard stays responsive while it checks continuation eligibility. Continuation also recognizes the usage-limit message emitted by Codex when the error code is missing.
- Guardian reviews preserve the enclosing user turn and its call context. **Efficiency Insights** shows the native `/compact` command when a thread is a good candidate for compaction.
- The bundled pricing catalog includes GPT-5.6 Sol rates after the December promotion.

Use **Update and install** in Settings → About, then restart Codex. New installations can download the package and SHA-256 file for macOS Apple silicon, Windows x64, or Windows ARM64. [Installation instructions](https://github.com/ACB-prgm/TokenMonitor/blob/v1.15.0/docs/guides/installation.md)

[Validation record](https://github.com/ACB-prgm/TokenMonitor/blob/v1.15.0/docs/releases/1.15.0/validation.md)
