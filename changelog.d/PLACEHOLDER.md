### Added

- **Gemini CLI and Antigravity CLI (agy) panes pause at their usage limit too.** When Gemini CLI shows "Usage limit reached" (or its daily-quota error) or agy says you have exhausted your quota, the pane gets the same Limit chip as Claude Code and Codex, with the reset time when the agent prints one (for agy, also from its quota sensor). Scheduled prompts, agent messages and tasks handed to that pane wait until it resets. While Gemini CLI's limit dialog is open, wmux waits for you to answer it instead of pressing Enter on it.
