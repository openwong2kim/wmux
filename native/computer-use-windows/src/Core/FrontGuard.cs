namespace WmuxComputerUse.Core;

/// <summary>Whose the window in front is, for <see cref="FrontGuard"/>.</summary>
public enum FrontKind
{
    /// <summary>No window is in front.</summary>
    None,
    /// <summary>The window the person is in, or another one of that program.</summary>
    Persons,
    /// <summary>A window of a program an agent works in.</summary>
    Agents,
    /// <summary>The taskbar, Start or a window switcher: the person is on the way to another window.</summary>
    Switcher,
    /// <summary>Any other program.</summary>
    Other,
}

public enum FrontStep
{
    Nothing,
    /// <summary>The person went to this window: it is theirs from now on.</summary>
    Follow,
    /// <summary>Give the front back to the person's window.</summary>
    GiveBack,
}

/// <summary>
/// Under `neverFront`: which window the person is in, and whether a program an
/// agent works in may stay in front (docs/computer-use-windows.md, Giving the
/// front back). Helper FrontKeeper looks every <see cref="PollMs"/>, from the
/// first action until <see cref="WatchMs"/> after the last, and asks here. Only
/// a press that can switch windows lets an agent's program stay in front.
/// </summary>
public sealed class FrontGuard
{
    public const int PollMs = 20;

    /// <summary>How long after an action a program is watched: a dialog can take a second or two to open.</summary>
    public const int WatchMs = 3000;

    /// <summary>How long after a press that can switch windows a change of the front counts as the person's.</summary>
    public const int SwitchMs = 300;

    /// <summary>
    /// A third program in front this long is where the person is, with no press:
    /// one they started can take seconds to open.
    /// </summary>
    public const int StaysMs = 500;

    /// <summary>How long after Ctrl or a click a new window of the person's program can be one they opened.</summary>
    public const int OpensMs = 1000;

    /// <summary>No window in front for this long is not just the moment between two windows.</summary>
    public const int NoneMs = 60;

    /// <summary>How often one action's program is sent back, so that one that insists is not fought for seconds.</summary>
    public const int MaxReturns = 5;

    private long? switchedAt;
    private long? noneSince;
    private long? otherSince;

    /// <summary>The person did something that can open a window `agoMs` ago, recently enough.</summary>
    public static bool Opened(long agoMs) => agoMs <= OpensMs;

    /// <summary>Of the person's window or its program, or of a window an agent works in or its program.</summary>
    public static FrontKind Classify(bool none, bool switcher, bool personsWindow, bool agentsWindow, bool personsProcess, bool agentsProcess) =>
        none ? FrontKind.None
        : switcher ? FrontKind.Switcher
        : personsWindow ? FrontKind.Persons
        // The person and an agent can be in two windows of one program.
        : agentsWindow ? FrontKind.Agents
        : personsProcess ? FrontKind.Persons
        : agentsProcess ? FrontKind.Agents
        : FrontKind.Other;

    /// <summary>
    /// Shell windows that are in front only while the person picks another
    /// one: the taskbars, Start and search, Alt+Tab and Task View.
    /// </summary>
    public static bool IsSwitcher(string className) => className is
        "Shell_TrayWnd" or "Shell_SecondaryTrayWnd" or "NotifyIconOverflowWindow" or "TopLevelWindowForOverflowXamlIsland"
        or "Windows.UI.Core.CoreWindow" or "XamlExplorerHostIslandWindow" or "MultitaskingViewFrame" or "TaskSwitcherWnd" or "ForegroundStaging";

    /// <summary>
    /// One look at the front. `press`: since the last look the person pressed
    /// the left Alt, the Windows key, or a mouse button outside their program.
    /// </summary>
    public FrontStep Look(FrontKind front, bool press, long now)
    {
        if (press || front == FrontKind.Switcher) switchedAt = now;
        bool switched = switchedAt is { } at && now - at <= SwitchMs;
        if (front != FrontKind.None) noneSince = null;
        if (front != FrontKind.Other) otherSince = null;
        switch (front)
        {
            case FrontKind.Agents or FrontKind.Other when switched:
                // The press has done its work.
                switchedAt = null;
                return FrontStep.Follow;
            case FrontKind.Agents:
                return FrontStep.GiveBack;
            case FrontKind.Other:
                otherSince ??= now;
                return now - otherSince >= StaysMs ? FrontStep.Follow : FrontStep.Nothing;
            case FrontKind.None:
                noneSince ??= now;
                return !switched && now - noneSince >= NoneMs ? FrontStep.GiveBack : FrontStep.Nothing;
            default:
                return FrontStep.Nothing;
        }
    }
}
