# TokenMonitor 1.15.0 validation

Regression tests cover recorded turn duration and speed changes, guardian reviews across process restarts, continued dashboard updates during slow eligibility reads, and fair refresh of active subagent transcripts. The pricing suite checks the GPT-5.6 Sol promotion boundary.

Protected-main CI and the tagged release workflow check native packaging, bundled runtime startup, installation, updates, rollback, and hook discovery on macOS Apple silicon, Windows x64, and Windows ARM64. The release workflow verifies the source commit and SHA-256 checksums for each archive. [GitHub Actions](https://github.com/ACB-prgm/TokenMonitor/actions)

Tests exercise dashboard rendering and installed MCP startup. Desktop rendering and trusted lifecycle delivery require a separate check in the installed Codex host.
