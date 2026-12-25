# wmux shell integration hook for PowerShell 5.1 / 7+
# Emits OSC 7 (CWD) and OSC 7727 (git branch) on every prompt render.

if ($env:WMUX_SHELL_HOOK_ACTIVE -eq '1') { return }
$env:WMUX_SHELL_HOOK_ACTIVE = '1'

# Constrained Language Mode (AppLocker / WDAC) blocks .NET method calls on
# non-core types. Both [System.Net.Dns]::GetHostName() and [Console]::Write
# would throw "Method invocations are supported only on core types in this
# language mode" — and because PSReadLine renders the prompt on every
# keystroke, that surfaces as "Exception in custom key handler" on each key.
# Skip OSC emission entirely when not in FullLanguage mode.
$script:__wmux_skip_osc = $ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'

# Preserve the original prompt so user customisations are not lost.
if (Test-Path Function:\prompt) {
    Copy-Item Function:\prompt Function:\__wmux_original_prompt
}

function prompt {
    # Snapshot $? first and re-assert it immediately before delegating (#1267):
    # the Test-Path below resets $? to true, so the prompt we wrap would always
    # see "success" and an exit-code segment (oh-my-posh status, Starship)
    # would stay green after a failed command. -ErrorAction Ignore sets $?
    # false while recording nothing in $Error, so oh-my-posh's error-record
    # branch cannot mistake it for a real failure and report 1 over the true
    # exit code.
    $__wmux_ok = $?
    # Snapshot $LASTEXITCODE beside $? and put it back before returning (#1269).
    # The 'git rev-parse' below runs on every prompt render and overwrites it,
    # so after 'cmd /c exit 7' the user saw $LASTEXITCODE = 0 — or 128 outside a
    # git repo — instead of their own exit code. Since #1267 the wrapped prompt
    # correctly sees $? = $false, which makes this worse rather than harmless:
    # a prompt engine that falls back to $LASTEXITCODE when no $Error record
    # matches now renders wmux's git exit code as the user's. The daemon-mode
    # wrapper in src/daemon/shell-integration.ts does the same thing.
    $__wmux_le = $LASTEXITCODE
    $body = if (Test-Path Function:\__wmux_original_prompt) {
        if (-not $__wmux_ok) { Write-Error -Message 'wmux: last command failed' -ErrorAction Ignore }
        __wmux_original_prompt
    } else {
        "PS $($executionContext.SessionState.Path.CurrentLocation)$('>' * ($nestedPromptLevel + 1)) "
    }

    $oscPrefix = ''
    if (-not $script:__wmux_skip_osc) {
        try {
            # ESC / BEL as [char] codes, NOT the PowerShell `e / `a escapes.
            # The `e escape (escape char) only exists in PowerShell 6+. Under
            # Windows PowerShell 5.1 "`e" is the literal two-char string and
            # collapses to "e", so the prompt would emit visible `e]7;...` text
            # instead of a real OSC 7 sequence — a garbled prompt plus broken
            # cwd reporting, and the stray glyphs throw off the cursor baseline
            # that in-pane TUIs (codex, Claude Code) render against. [char]27 /
            # [char]7 work on 5.1 and 7+, matching the OSC 133 hook in
            # daemon/shell-integration.ts.
            $esc = [char]27
            $bel = [char]7

            # --- OSC 7: Current Working Directory ---
            $cwd = (Get-Location).ProviderPath
            $hostname = $env:COMPUTERNAME
            # file:// URI with forward slashes
            $uri = 'file://' + $hostname + '/' + ($cwd -replace '\\', '/')
            $oscPrefix += "$esc]7;$uri$bel"

            # --- OSC 7727: Git branch (best-effort) ---
            # Not on Windows: there it comes from wmux's own watcher.
            $gitExe = if ($env:OS -ne 'Windows_NT') { Get-Command git -ErrorAction SilentlyContinue }
            if ($gitExe) {
                # With Microsoft's build of git, no hook runs around this one.
                $lock = $env:COMMAND_HOOK_LOCK
                try {
                    $env:COMMAND_HOOK_LOCK = 'true'
                    $branch = & git rev-parse --abbrev-ref HEAD 2>$null
                } finally {
                    $env:COMMAND_HOOK_LOCK = $lock
                }
                if ($LASTEXITCODE -eq 0 -and $branch) {
                    $oscPrefix += "$esc]7727;$branch$bel"
                }
            }
        } catch {
            # OSC emission failed (constrained-mode edge case, console host
            # quirk, etc.) — disable for the rest of the session so we don't
            # spam errors on every prompt render.
            $script:__wmux_skip_osc = $true
        }
    }

    # Hand $LASTEXITCODE back exactly as the user's last command left it (#1269).
    # Last statement before the return: anything after it could set it again.
    $global:LASTEXITCODE = $__wmux_le

    return $oscPrefix + [string]$body
}
