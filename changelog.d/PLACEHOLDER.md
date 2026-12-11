### Added

- **Gemini CLI and Antigravity CLI (agy) panes pause at their usage limit too.** When Gemini CLI shows "Usage limit reached" or agy says you have exhausted your quota, the pane gets the same Limit chip as Claude Code and Codex, with the reset time when the agent prints it (for agy, also from its quota sensor). Scheduled prompts, agent messages and work handed to that pane wait until it resets, and Resume at reset continues it. While Gemini CLI's limit dialog is still open, wmux waits for you to answer it instead of pressing Enter on it.
