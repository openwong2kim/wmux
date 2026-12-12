### Fixed

- **The pre-commit secret check now runs for repositories inside WSL.** A repository opened through its `\\wsl$\…` or `\\wsl.localhost\…` share gets its check made executable inside the distro, so Linux git runs it. A repository that already had the check is repaired the next time wmux opens it. (#PRNUM)
- **Task worktrees of a repository inside WSL survive a `git worktree prune` run in WSL.** wmux locks each such worktree when it creates it, and takes off only its own lock when the task closes; a lock you set yourself stays. (#PRNUM)
- **A bot worker in WSL starts with exactly one settings file.** The worker's own settings, with its rules and wmux's hooks, are the only `--settings` Claude Code receives. (#PRNUM)
