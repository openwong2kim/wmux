using WmuxComputerUse.Core;

namespace WmuxComputerUse.Core.Tests;

public class BackgroundTests
{
    private static readonly TargetWindowState Normal = new(Iconic: false, Visible: true, OnCurrentDesktop: true, Elevated: false);
    private static readonly Receiver Win32Edit = new("Edit", InTargetProcess: true, TextControl: true);
    private static readonly Receiver Chromium = new(Background.ChromiumWidgetClass, InTargetProcess: true);
    private static readonly BackgroundRequest LeftClick = new(InputAction.Click);
    private static readonly BackgroundRequest FieldTyping = new(InputAction.Type, HasField: true, Text: "hi");
    private static readonly SideEffectProbe Quiet = new(false, false, 100, 100, false);

    /// <summary>Runs a plan with fakes that record whether posting happened.</summary>
    private static (BackgroundOutcome Outcome, bool Posted, bool ReadBack) Run(BackgroundPlan plan, int posts = 3, bool confirmed = false, SideEffectProbe? probe = null)
    {
        bool posted = false, readBack = false;
        Func<int> post = () => { posted = true; return posts; };
        var outcome = Background.Execute(plan, new BackgroundSteps(post, _ => new FieldCheck(true, true), post,
            () => { readBack = true; return confirmed; },
            () => probe ?? Quiet));
        return (outcome, posted, readBack);
    }

    /// <summary>Records the order Execute calls its steps in.</summary>
    private static (BackgroundOutcome Outcome, List<string> Calls) Trace(BackgroundPlan plan, int clicks = 3, bool focus = true, int keys = 5, bool confirmed = true,
        bool focusBefore = false, bool atPoint = true, bool receiverStill = true)
    {
        var calls = new List<string>();
        var outcome = Background.Execute(plan, new BackgroundSteps(
            () => { calls.Add("click"); return clicks; },
            before => { calls.Add($"focus(before={before})"); return new FieldCheck(focus, atPoint); },
            () => { calls.Add("keys"); return keys; },
            () => { calls.Add("readBack"); return confirmed; },
            () => { calls.Add("probe"); return Quiet; })
        {
            FocusBeforeClick = () => { calls.Add("focusBefore"); return focusBefore; },
            ReceiverStill = () => { calls.Add("receiverStill"); return receiverStill; },
        });
        return (outcome, calls);
    }

    public static TheoryData<string, TargetWindowState, BackgroundRequest, Receiver?, BackgroundRefusal> Refusals => new()
    {
        { "minimized", Normal with { Iconic = true }, LeftClick, Win32Edit, BackgroundRefusal.Minimized },
        { "hidden", Normal with { Visible = false }, LeftClick, Win32Edit, BackgroundRefusal.Hidden },
        { "other desktop", Normal with { OnCurrentDesktop = false }, LeftClick, Win32Edit, BackgroundRefusal.OtherDesktop },
        { "elevated", Normal with { Elevated = true }, LeftClick, Win32Edit, BackgroundRefusal.Elevated },
        { "right button", Normal, LeftClick with { Button = 1 }, Win32Edit, BackgroundRefusal.Button },
        { "middle button", Normal, LeftClick with { Button = 2 }, Win32Edit, BackgroundRefusal.Button },
        { "click with modifiers", Normal, LeftClick with { Modifiers = 1 }, Win32Edit, BackgroundRefusal.Modifiers },
        { "double click", Normal, LeftClick with { ClickCount = 2 }, Win32Edit, BackgroundRefusal.MultiClick },
        { "triple click on a button", Normal, LeftClick with { ClickCount = 3 }, new Receiver("Button", InTargetProcess: true), BackgroundRefusal.UnsupportedFramework },
        { "right click on an Edit", Normal, LeftClick with { Button = 1 }, Win32Edit, BackgroundRefusal.Button },
        { "middle click on Chromium", Normal, LeftClick with { Button = 2 }, Chromium, BackgroundRefusal.Button },
        { "right double click on Chromium", Normal, LeftClick with { Button = 1, ClickCount = 2 }, Chromium, BackgroundRefusal.MultiClick },
        { "four clicks on Chromium", Normal, LeftClick with { ClickCount = 4 }, Chromium, BackgroundRefusal.MultiClick },
        { "right click with modifiers on Chromium", Normal, LeftClick with { Button = 1, Modifiers = 1 }, Chromium, BackgroundRefusal.Modifiers },
        { "right click on Chromium under a popup", Normal, LeftClick with { Button = 1 }, Chromium with { PopupAtPoint = true }, BackgroundRefusal.PopupAtPoint },
        { "double click on Chromium at another DPI", Normal, LeftClick with { ClickCount = 2 }, Chromium with { WindowDpi = 120 }, BackgroundRefusal.DpiMismatch },
        { "horizontal scroll", Normal, new(InputAction.Scroll, Horizontal: true), Win32Edit, BackgroundRefusal.Scroll },
        { "scroll over Chromium", Normal, new(InputAction.Scroll), Chromium, BackgroundRefusal.WheelUnsupported },
        { "scroll over a button", Normal, new(InputAction.Scroll), new Receiver("Button", InTargetProcess: true), BackgroundRefusal.UnsupportedFramework },
        { "scroll over Notepad's RichEdit", Normal, new(InputAction.Scroll), new Receiver("RichEditD2DPT", InTargetProcess: true, Multiline: true), BackgroundRefusal.WheelUnsupported },
        { "scroll over a single-line Edit", Normal, new(InputAction.Scroll), Win32Edit with { Multiline = false }, BackgroundRefusal.WheelUnsupported },
        { "scroll over a control that did not say where it is", Normal, new(InputAction.Scroll), Win32Edit with { Multiline = true, ScrollUnread = true }, BackgroundRefusal.NotAnswering },
        { "scroll on a scroll bar", Normal, new(InputAction.Scroll), Win32Edit with { InClientArea = false }, BackgroundRefusal.NonClientArea },
        { "scroll under a popup", Normal, new(InputAction.Scroll), Win32Edit with { PopupAtPoint = true }, BackgroundRefusal.PopupAtPoint },
        { "scroll with nothing at the point", Normal, new(InputAction.Scroll), null, BackgroundRefusal.NoReceiver },
        { "scroll on a minimized window", Normal with { Iconic = true }, new(InputAction.Scroll), Win32Edit, BackgroundRefusal.Minimized },
        { "hotkey chord", Normal, new(InputAction.Hotkey, Modifiers: 2), Win32Edit, BackgroundRefusal.Chord },
        { "text with a Tab", Normal, FieldTyping with { Text = "user\tpass" }, Chromium, BackgroundRefusal.FocusMovingText },
        { "text with an inner newline", Normal, new(InputAction.Type, Text: "a\nb"), Win32Edit, BackgroundRefusal.FocusMovingText },
        { "text with a control character", Normal, new(InputAction.Type, Text: "a\u001Bb"), Win32Edit, BackgroundRefusal.FocusMovingText },
        { "nothing at the point", Normal, LeftClick, null, BackgroundRefusal.NoReceiver },
        { "another process at the point", Normal, LeftClick, Win32Edit with { InTargetProcess = false }, BackgroundRefusal.NoReceiver },
        { "hit test unanswered", Normal, LeftClick, Win32Edit with { HitTestFailed = true }, BackgroundRefusal.HitTestFailed },
        { "more children than read", Normal, LeftClick, Win32Edit with { ChildrenTruncated = true }, BackgroundRefusal.TooManyChildren },
        { "DPI-unaware window on a 150% monitor", Normal, LeftClick, Win32Edit with { WindowDpi = 96, MonitorDpi = 144 }, BackgroundRefusal.DpiMismatch },
        { "system-aware window on another monitor", Normal, FieldTyping, Chromium with { WindowDpi = 120, MonitorDpi = 96 }, BackgroundRefusal.DpiMismatch },
        { "window DPI unread", Normal, LeftClick, Win32Edit with { WindowDpi = 0, MonitorDpi = 96 }, BackgroundRefusal.DpiMismatch },
        { "monitor DPI unread", Normal, LeftClick, Win32Edit with { WindowDpi = 96, MonitorDpi = 0 }, BackgroundRefusal.DpiMismatch },
        { "common control button", Normal, LeftClick, new("Button", true), BackgroundRefusal.UnsupportedFramework },
        { "combo box", Normal, LeftClick, new("ComboBox", true), BackgroundRefusal.UnsupportedFramework },
        { "list view", Normal, LeftClick, new("SysListView32", true), BackgroundRefusal.UnsupportedFramework },
        { "frame or scroll bar", Normal, LeftClick, Win32Edit with { InClientArea = false }, BackgroundRefusal.NonClientArea },
        { "popup at the point", Normal, LeftClick, Win32Edit with { PopupAtPoint = true }, BackgroundRefusal.PopupAtPoint },
        { "WPF", Normal, LeftClick, new("HwndWrapper[App;;abc]", true), BackgroundRefusal.UnsupportedFramework },
        { "XAML island", Normal, LeftClick, new("Microsoft.UI.Content.DesktopChildSiteBridge", true), BackgroundRefusal.UnknownFramework },
        { "menu", Normal, LeftClick, new("#32768", true), BackgroundRefusal.UnsupportedFramework },
        { "Flutter", Normal, LeftClick, new("FLUTTERVIEW", true), BackgroundRefusal.UnknownFramework },
        { "Java", Normal, LeftClick, new("SunAwtCanvas", true), BackgroundRefusal.UnknownFramework },
        { "no focused control", Normal, new(InputAction.PressKey), null, BackgroundRefusal.NoFocusedControl },
        { "focus outside the target", Normal, new(InputAction.Type), Win32Edit with { InTargetProcess = false }, BackgroundRefusal.NoFocusedControl },
        { "Chromium keys with no field", Normal, new(InputAction.Type), Chromium, BackgroundRefusal.ChromiumNeedsClick },
        { "Chromium pressKey", Normal, new(InputAction.PressKey), Chromium, BackgroundRefusal.ChromiumNeedsClick },
        { "Chromium frame pressKey", Normal, new(InputAction.PressKey), new("Chrome_WidgetWin_1", true, TextControl: true), BackgroundRefusal.ChromiumNeedsClick },
        { "unmeasured focused window", Normal, new(InputAction.Type), new("SunAwtCanvas", true, TextControl: true), BackgroundRefusal.UnknownFramework },
        { "focused control is not text", Normal, new(InputAction.Type), new("Edit", true, TextControl: false), BackgroundRefusal.NotATextControl },
        { "not text wins over unread secrecy", Normal, new(InputAction.PressKey), new("Edit", true, TextControl: false, Secret: true), BackgroundRefusal.NotATextControl },
        { "focused password field", Normal, new(InputAction.PressKey), Win32Edit with { Secret = true }, BackgroundRefusal.SecretField },
        { "password field under the click", Normal, FieldTyping, Win32Edit with { Secret = true }, BackgroundRefusal.SecretField },
        { "field with no receiver", Normal, FieldTyping, null, BackgroundRefusal.NoReceiver },
    };

    [Theory]
    [MemberData(nameof(Refusals))]
    public void EveryRefusalIsNotDeliveredAndFallsBackWithoutPosting(string why, TargetWindowState window, BackgroundRequest request, Receiver? receiver, BackgroundRefusal reason)
    {
        var plan = Background.Plan(window, request, receiver);
        Assert.True(plan.Refused, why);
        Assert.Equal(reason, plan.Refusal);
        var (outcome, posted, readBack) = Run(plan);
        Assert.False(posted);
        Assert.False(readBack);
        Assert.Equal(Disposition.NotDelivered, outcome.Disposition);
        Assert.True(outcome.FallBack);
        Assert.False(outcome.Verified);
        Assert.NotEqual("", Background.Describe(reason));
    }

    [Theory]
    [InlineData(InputAction.Click, 2, 1, 0, BackgroundRefusal.Button)]
    [InlineData(InputAction.Click, 1, 2, 0, BackgroundRefusal.MultiClick)]
    [InlineData(InputAction.Click, 0, 4, 0, BackgroundRefusal.MultiClick)]
    [InlineData(InputAction.Click, 0, 1, 1, BackgroundRefusal.Modifiers)]
    [InlineData(InputAction.Hotkey, 0, 1, 2, BackgroundRefusal.Chord)]
    public void WhatTheActionAsksForIsDecidedBeforeAnyWindowState(InputAction action, int button, int clicks, int modifiers, BackgroundRefusal reason)
    {
        // No window state or receiver is needed to refuse these, and the
        // action's refusal wins over the window's.
        var request = new BackgroundRequest(action, button, clicks, modifiers);
        Assert.Equal(reason, Background.ActionRefusal(request));
        Assert.Equal(reason, Background.Plan(Normal with { Iconic = true }, request, null).Refusal);
    }

    [Theory]
    [InlineData(1, 1)]
    [InlineData(0, 2)]
    [InlineData(0, 3)]
    public void ARightOrMultiClickIsPostedOnlyToAChromiumWindow(int button, int clicks)
    {
        var request = LeftClick with { Button = button, ClickCount = clicks };
        Assert.Equal(BackgroundRefusal.None, Background.ActionRefusal(request));
        foreach (var chromium in new[] { Chromium, new Receiver("Chrome_WidgetWin_1", InTargetProcess: true) })
        {
            var plan = Background.Plan(Normal, request, chromium);
            Assert.False(plan.Refused);
            Assert.True(plan.ClickFirst);
            Assert.False(plan.Keys);
        }
        var other = Background.Plan(Normal, request, Win32Edit with { Multiline = true });
        Assert.Equal(button == 1 ? BackgroundRefusal.Button : BackgroundRefusal.MultiClick, other.Refusal);
        // The window's own refusals still come first.
        Assert.Equal(BackgroundRefusal.Minimized, Background.Plan(Normal with { Iconic = true }, request, Chromium).Refusal);
    }

    [Fact]
    public void ClicksArePostedAsWindowsSendsThem()
    {
        uint[] Msgs(int button, int count) => Background.Click(3, 4, button, count).Select(m => m.Msg).ToArray();
        Assert.Equal([Background.WmMouseMove, Background.WmLButtonDown, Background.WmLButtonUp], Msgs(0, 1));
        Assert.Equal([Background.WmMouseMove, Background.WmLButtonDown, Background.WmLButtonUp, Background.WmLButtonDblClk, Background.WmLButtonUp], Msgs(0, 2));
        Assert.Equal([Background.WmMouseMove, Background.WmLButtonDown, Background.WmLButtonUp, Background.WmLButtonDblClk, Background.WmLButtonUp,
            Background.WmLButtonDown, Background.WmLButtonUp], Msgs(0, 3));
        Assert.Equal([Background.WmMouseMove, Background.WmRButtonDown, Background.WmRButtonUp], Msgs(1, 1));
        var right = Background.Click(3, 4, 1, 1);
        Assert.Equal(Background.MkRButton, right[1].WParam);
        Assert.Equal((nuint)0, right[2].WParam);
        Assert.All(right, m => Assert.Equal(Background.PointLParam(3, 4), m.LParam));
        Assert.All(Background.Click(3, 4, 0, 3).Where(m => m.Msg is Background.WmLButtonDown or Background.WmLButtonDblClk), m => Assert.Equal(Background.MkLButton, m.WParam));
        Assert.Equal(Background.Click(3, 4), Background.Click(3, 4, 0, 1));
    }

    [Fact]
    public void AnUpThatFailedAfterADoubleClickOrRightDownIsRepaired()
    {
        var dbl = Background.Click(5, 5, 0, 2);
        Assert.Equal([Background.WmLButtonUp, Background.WmCancelMode], Background.Repair(dbl, 4).Select(m => m.Msg));
        var right = Background.Click(5, 5, 1, 1);
        Assert.Equal([Background.WmRButtonUp, Background.WmCancelMode], Background.Repair(right, 2).Select(m => m.Msg));
        Assert.Empty(Background.Repair(right, 1));
    }

    [Fact]
    public void AHorizontalWheelIsDecidedBeforeAnyWindowState()
    {
        var request = new BackgroundRequest(InputAction.Scroll, Horizontal: true);
        Assert.Equal(BackgroundRefusal.Scroll, Background.ActionRefusal(request));
        Assert.Equal(BackgroundRefusal.Scroll, Background.Plan(Normal with { Iconic = true }, request, null).Refusal);
    }

    [Theory]
    [InlineData("Edit")]
    [InlineData("RichEdit20W")]
    [InlineData("RICHEDIT50W")]
    public void AVerticalWheelOverAnEditOrRichEditIsPostedAsThePointerStep(string className)
    {
        var plan = Background.Plan(Normal, new(InputAction.Scroll), new Receiver(className, InTargetProcess: true, Multiline: true));
        Assert.False(plan.Refused);
        Assert.True(plan.ClickFirst);
        Assert.False(plan.Keys);
        // Posted and not read back as scrolled: delivered, unverified, no fall back.
        var (outcome, posted, readBack) = Run(plan, posts: 3, confirmed: false);
        Assert.True(posted);
        Assert.True(readBack);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
        Assert.Equal("background", outcome.Delivery);
        // Read back as scrolled: verified.
        Assert.Equal(Disposition.Delivered, Run(plan, confirmed: true).Outcome.Disposition);
    }

    [Theory]
    [InlineData("Edit", true)]
    [InlineData("edit", true)]
    [InlineData("richedit50w", true)]
    [InlineData("RichEdit20W", true)]
    [InlineData("RichEdit20A", false)]
    [InlineData("RichEditD2DPT", false)] // Notepad's own class: not measured with the wheel
    [InlineData(Background.ChromiumWidgetClass, false)]
    [InlineData("Chrome_WidgetWin_1", false)]
    [InlineData("Button", false)]
    [InlineData("", false)]
    public void ThePostedWheelIsLimitedToTheMeasuredClasses(string className, bool accepts)
    {
        Assert.Equal(accepts, Background.AcceptsPostedWheel(className));
    }

    [Fact]
    public void WheelNotchesCarryTheDeltaAndTheScreenPoint()
    {
        var down = Background.Wheel(-5, 700, 3, up: false);
        Assert.Equal(3, down.Count);
        Assert.All(down, m =>
        {
            Assert.Equal(Background.WmMouseWheel, m.Msg);
            // High word: -120 as a signed 16-bit value; low word: no keys or buttons.
            Assert.Equal(-Background.WheelDelta, (short)(ushort)(m.WParam >> 16));
            Assert.Equal(0u, (uint)(m.WParam & 0xFFFF));
            Assert.Equal(-5, (short)(ushort)((ulong)m.LParam & 0xFFFF));
            Assert.Equal(700, (short)(ushort)(((ulong)m.LParam >> 16) & 0xFFFF));
        });
        var up = Assert.Single(Background.Wheel(10, 20, 1, up: true));
        Assert.Equal(Background.WheelDelta, (short)(ushort)(up.WParam >> 16));
    }

    [Theory]
    [InlineData(0, 3, false, true)]
    [InlineData(10, 7, true, true)]
    [InlineData(10, 10, false, false)] // already at the end: not confirmed
    [InlineData(10, 12, true, false)]  // moved the other way
    [InlineData(null, 3, false, false)]
    [InlineData(0, null, false, false)]
    public void TheWheelIsConfirmedOnlyByTheFirstLineMovingItsWay(int? before, int? after, bool up, bool confirmed)
    {
        Assert.Equal(confirmed, Background.WheelScrolled(new(before, 300), new(after, 300), up));
    }

    [Theory]
    [InlineData(300, 301)]  // a log that grew and scrolled by itself
    [InlineData(300, null)] // the count went unanswered after
    [InlineData(null, 300)] // or before
    public void AMoveWithTheLineCountChangedOrUnreadIsNotConfirmed(int? countBefore, int? countAfter)
    {
        Assert.False(Background.WheelScrolled(new(120, countBefore), new(121, countAfter), up: false));
    }

    [Fact]
    public void PlainKeysAndClicksHaveNoActionRefusal()
    {
        Assert.Equal(BackgroundRefusal.None, Background.ActionRefusal(new(InputAction.Scroll)));
        Assert.Equal(BackgroundRefusal.None, Background.ActionRefusal(LeftClick));
        Assert.Equal(BackgroundRefusal.None, Background.ActionRefusal(new(InputAction.PressKey)));
        Assert.Equal(BackgroundRefusal.None, Background.ActionRefusal(new(InputAction.Hotkey)));
        Assert.Equal(BackgroundRefusal.None, Background.ActionRefusal(new(InputAction.Type, Text: "hello\n")));
    }

    [Theory]
    [InlineData("hello", false)]
    [InlineData("hello\n", false)]
    [InlineData("hello\r\n", false)]
    [InlineData("hello\r", false)]
    [InlineData("café \U0001F600", false)]
    [InlineData("a\tb", true)]
    [InlineData("\t", true)]
    [InlineData("hello\t", true)]
    [InlineData("a\nb", true)]
    [InlineData("hello\n\n", true)]
    [InlineData("a\bb", true)]
    [InlineData("a\u0000", true)]
    public void OnlyOneTrailingNewlineIsAllowedAmongControlCharacters(string text, bool moves)
    {
        Assert.Equal(moves, Background.MovesFocus(text));
    }

    [Fact]
    public void AnUnknownDesktopIsNoReasonToRefuse()
    {
        var plan = Background.Plan(Normal with { OnCurrentDesktop = null }, LeftClick, Win32Edit);
        Assert.False(plan.Refused);
    }

    [Fact]
    public void APlainLeftClickIsPosted()
    {
        var plan = Background.Plan(Normal, LeftClick, new("RichEditD2DPT", true));
        Assert.False(plan.Refused);
        Assert.True(plan.ClickFirst);
        Assert.False(plan.Keys);
    }

    [Fact]
    public void ChromiumTypingClicksTheFieldBeforeTheKeys()
    {
        var plan = Background.Plan(Normal, FieldTyping, Chromium);
        Assert.False(plan.Refused);
        Assert.True(plan.ClickFirst);
        Assert.True(plan.Keys);
    }

    [Fact]
    public void TypingIntoTheFocusedTextControlPostsKeysOnly()
    {
        var plan = Background.Plan(Normal, new(InputAction.Type, Text: "hi"), new("RichEditD2DPT", true, TextControl: true));
        Assert.False(plan.Refused);
        Assert.False(plan.ClickFirst);
        Assert.True(plan.Keys);
    }

    [Fact]
    public void AHotkeyWithoutModifiersIsAPlainKey()
    {
        Assert.False(Background.Plan(Normal, new(InputAction.Hotkey), Win32Edit).Refused);
    }

    [Fact]
    public void APostWithoutAConfirmingReadBackIsUnverified()
    {
        var (outcome, posted, readBack) = Run(Background.Plan(Normal, LeftClick, Win32Edit), confirmed: false);
        Assert.True(posted);
        Assert.True(readBack);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
        Assert.False(outcome.Verified);
        Assert.Equal("background", outcome.Delivery);
    }

    [Fact]
    public void AConfirmedReadBackIsVerified()
    {
        var (outcome, _, _) = Run(Background.Plan(Normal, FieldTyping, Chromium), confirmed: true);
        Assert.Equal(Disposition.Delivered, outcome.Disposition);
        Assert.True(outcome.Verified);
        Assert.False(outcome.FallBack);
        Assert.Equal("background", outcome.Delivery);
    }

    [Theory]
    [InlineData(false, true, 100, 100, false)] // the cursor arrived on our point
    [InlineData(false, false, 100, 200, true)] // the target came to the front
    [InlineData(false, false, 200, 300, true)] // the target was in front, then its dialog or popup took it
    [InlineData(false, true, 100, 200, true)]
    public void OurSideEffectIsDeliveredUnverifiedWithNoFallback(bool cursorBefore, bool cursorAfter, int frontBefore, int frontAfter, bool afterInTarget)
    {
        var probe = new SideEffectProbe(cursorBefore, cursorAfter, frontBefore, frontAfter, afterInTarget);
        // Even a confirmed read-back does not make it verified.
        var (outcome, posted, _) = Run(Background.Plan(Normal, LeftClick, Win32Edit), confirmed: true, probe: probe);
        Assert.True(posted);
        Assert.True(outcome.SideEffect);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
        Assert.False(outcome.Verified);
        Assert.Equal("foreground", outcome.Delivery);
    }

    [Theory]
    [InlineData(true, true, 100, 100, false)]   // the cursor was already there
    [InlineData(false, false, 200, 200, true)]  // the target was already in front
    [InlineData(true, false, 100, 100, false)]  // the user moved the mouse away
    [InlineData(false, false, 200, 100, false)] // the user switched to another app
    public void WhatWasAlreadySoOrTheUserDidIsNotOurSideEffect(bool cursorBefore, bool cursorAfter, int frontBefore, int frontAfter, bool afterInTarget)
    {
        var probe = new SideEffectProbe(cursorBefore, cursorAfter, frontBefore, frontAfter, afterInTarget);
        Assert.False(probe.Ours);
        var (outcome, _, _) = Run(Background.Plan(Normal, LeftClick, Win32Edit), confirmed: true, probe: probe);
        Assert.Equal(Disposition.Delivered, outcome.Disposition);
    }

    [Fact]
    public void NothingPostedIsARefusalThatFallsBack()
    {
        var (outcome, posted, readBack) = Run(Background.Plan(Normal, LeftClick, Win32Edit), posts: 0);
        Assert.True(posted);
        Assert.False(readBack);
        Assert.Equal(Disposition.NotDelivered, outcome.Disposition);
        Assert.True(outcome.FallBack);
        Assert.Equal(BackgroundRefusal.NothingPosted, outcome.Refusal);
    }

    [Fact]
    public void AFailureAfterTheFirstPostEndsTheActionWithoutFallback()
    {
        // A step throws once something went in: the exception reaches the
        // caller (an error with delivered_unverified), never a fallback.
        var plan = Background.Plan(Normal, LeftClick, Win32Edit);
        Assert.Throws<InvalidOperationException>(() =>
            Background.Execute(plan, new BackgroundSteps(() => throw new InvalidOperationException("posted 1 of 3"), null, null, () => true, () => Quiet)));
    }

    [Fact]
    public void FieldTypingClicksThenConfirmsFocusThenPostsKeys()
    {
        var (outcome, calls) = Trace(Background.Plan(Normal, FieldTyping, Chromium));
        Assert.Equal(["focusBefore", "click", "focus(before=False)", "keys", "readBack", "probe"], calls);
        Assert.Equal(Disposition.Delivered, outcome.Disposition);
    }

    [Fact]
    public void FocusIsReadBeforeTheClickAndHandedToTheCheckAfterIt()
    {
        var (_, calls) = Trace(Background.Plan(Normal, FieldTyping, Chromium), focusBefore: true);
        Assert.Equal(["focusBefore", "click", "focus(before=True)", "keys", "readBack", "probe"], calls);
    }

    [Fact]
    public void AnOldFocusOnAFieldThatMovedGetsNoKeysAndNoFallback()
    {
        // The field had focus before the click and still does, but its frame
        // no longer covers the clicked point (the page scrolled): the click
        // landed elsewhere, so no key goes in.
        var (outcome, calls) = Trace(Background.Plan(Normal, FieldTyping, Chromium), focusBefore: true, focus: true, atPoint: false);
        Assert.DoesNotContain("keys", calls);
        Assert.Equal(BackgroundStop.FieldMoved, outcome.Stop);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
        Assert.False(outcome.Verified);
    }

    [Fact]
    public void AFieldThatDidNotTakeFocusGetsNoKeysAndNoFallback()
    {
        var (outcome, calls) = Trace(Background.Plan(Normal, FieldTyping, Chromium), focus: false);
        Assert.Equal(["focusBefore", "click", "focus(before=False)", "probe"], calls);
        Assert.Equal(BackgroundStop.FocusUnconfirmed, outcome.Stop);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
        Assert.False(outcome.Verified);
    }

    [Fact]
    public void KeysRefusedAfterAPostedClickEndWithoutFallback()
    {
        var (outcome, _) = Trace(Background.Plan(Normal, FieldTyping, Chromium), keys: 0);
        Assert.Equal(BackgroundStop.KeysNotPosted, outcome.Stop);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
    }

    [Fact]
    public void AClickThatWasNotTakenPostsNoKeysAndFallsBack()
    {
        var (outcome, calls) = Trace(Background.Plan(Normal, FieldTyping, Chromium), clicks: 0);
        Assert.Equal(["focusBefore", "click"], calls);
        Assert.True(outcome.FallBack);
        Assert.Equal(Disposition.NotDelivered, outcome.Disposition);
    }

    [Fact]
    public void KeysWithoutAFieldNeedNoClickAndNoFocusCheck()
    {
        var (outcome, calls) = Trace(Background.Plan(Normal, new(InputAction.Type, Text: "hi"), Win32Edit));
        Assert.Equal(["receiverStill", "keys", "readBack", "probe"], calls);
        Assert.Equal(Disposition.Delivered, outcome.Disposition);
        var (none, _) = Trace(Background.Plan(Normal, new(InputAction.PressKey), Win32Edit), keys: 0);
        Assert.True(none.FallBack);
    }

    [Fact]
    public void FocusThatMovedBeforeTheKeysPostsNothingAndFallsBack()
    {
        var (outcome, calls) = Trace(Background.Plan(Normal, new(InputAction.PressKey), Win32Edit), receiverStill: false);
        Assert.Equal(["receiverStill"], calls);
        Assert.True(outcome.FallBack);
        Assert.Equal(Disposition.NotDelivered, outcome.Disposition);
        Assert.Equal(BackgroundRefusal.FocusMoved, outcome.Refusal);
    }

    [Theory]
    [InlineData(false, "Edit", 7, 7, true)]           // UIA silent in the background; the thread's focus is the Edit
    [InlineData(null, "EDIT", 7, 7, true)]
    [InlineData(false, "Edit", 8, 7, false)]          // the thread's focus is another window
    [InlineData(false, "Edit", 0, 7, false)]          // the thread has no focused window
    [InlineData(false, "Edit", 0, 0, false)]          // no receiver handle
    [InlineData(false, "RichEditD2DPT", 7, 7, false)] // only the plain Edit is judged by its thread
    [InlineData(null, Background.ChromiumWidgetClass, 7, 7, null)]
    [InlineData(true, "RichEdit20W", 8, 7, true)]     // UIA's answer still counts
    public void APlainEditHasFocusWhenItsThreadsFocusedWindowIsTheReceiver(bool? uia, string className, int threadFocus, int receiver, bool? focused)
    {
        Assert.Equal(focused, Background.FieldFocused(uia, className, threadFocus, receiver));
    }

    [Fact]
    public void AClickedEditThatLostItsThreadFocusGetsNoKeys()
    {
        bool keys = false;
        var outcome = Background.Execute(Background.Plan(Normal, FieldTyping, Win32Edit), new BackgroundSteps(
            () => 3, _ => new FieldCheck(true, true), () => { keys = true; return 2; }, () => true, () => Quiet)
        {
            ClickedReceiverFocused = () => false,
        });
        Assert.False(keys);
        Assert.Equal(BackgroundStop.FocusUnconfirmed, outcome.Stop);
        Assert.Equal(Disposition.DeliveredUnverified, outcome.Disposition);
        Assert.False(outcome.FallBack);
    }

    [Fact]
    public void AClickedEditStillFocusedRightBeforeTheKeysGetsThem()
    {
        var calls = new List<string>();
        var outcome = Background.Execute(Background.Plan(Normal, FieldTyping, Win32Edit), new BackgroundSteps(
            () => { calls.Add("click"); return 3; }, _ => { calls.Add("focus"); return new FieldCheck(true, true); },
            () => { calls.Add("keys"); return 2; }, () => true, () => Quiet)
        {
            ClickedReceiverFocused = () => { calls.Add("threadFocus"); return true; },
        });
        Assert.Equal(["click", "focus", "threadFocus", "keys"], calls);
        Assert.Equal(Disposition.Delivered, outcome.Disposition);
    }

    [Theory]
    [InlineData(false, 0x50010004u, false)] // WS_CHILD | WS_VISIBLE | ES_MULTILINE
    [InlineData(false, 0x50010020u, true)]  // ES_PASSWORD
    [InlineData(true, 0x50010004u, true)]   // UIA says password (or could not tell)
    [InlineData(false, null, true)]         // the style could not be read
    public void APlainEditIsSecretByItsUiaElementOrItsPasswordStyle(bool uiaSecret, uint? style, bool secret)
    {
        Assert.Equal(secret, Background.EditSecret(uiaSecret, style));
    }

    [Fact]
    public void APasswordStyleEditGetsNoBackgroundKeys()
    {
        var edit = Win32Edit with { Secret = Background.EditSecret(false, 0x50010020u) };
        Assert.Equal(BackgroundRefusal.SecretField, Background.Plan(Normal, new(InputAction.PressKey), edit).Refusal);
        Assert.Equal(BackgroundRefusal.SecretField, Background.Plan(Normal, FieldTyping, edit).Refusal);
    }

    [Theory]
    [InlineData(96u, 96u, true)]
    [InlineData(144u, 144u, true)]
    [InlineData(96u, 144u, false)]  // DPI-unaware window on a 150% monitor
    [InlineData(144u, 96u, false)]  // system-aware at 150% on a 100% monitor
    [InlineData(0u, 96u, false)]
    [InlineData(96u, 0u, false)]
    [InlineData(0u, 0u, false)]
    public void OnlyEqualKnownDpisArePosted(uint windowDpi, uint monitorDpi, bool matches)
    {
        Assert.Equal(matches, Background.DpiMatches(windowDpi, monitorDpi));
        var plan = Background.Plan(Normal, LeftClick, Win32Edit with { WindowDpi = windowDpi, MonitorDpi = monitorDpi });
        Assert.Equal(matches ? BackgroundRefusal.None : BackgroundRefusal.DpiMismatch, plan.Refusal);
    }

    [Theory]
    [InlineData(true, 100, 200, true)]   // cursor arrived and foreground moved, but the user typed or moved meanwhile
    [InlineData(false, 100, 200, true)]
    public void TheUsersOwnInputMeanwhileIsNotOurSideEffect(bool cursorAfter, int frontBefore, int frontAfter, bool afterInTarget)
    {
        var probe = new SideEffectProbe(false, cursorAfter, frontBefore, frontAfter, afterInTarget, UserInput: true);
        Assert.False(probe.Ours);
        var (outcome, _, _) = Run(Background.Plan(Normal, LeftClick, Win32Edit), confirmed: true, probe: probe);
        Assert.Equal(Disposition.Delivered, outcome.Disposition);
        Assert.Equal("background", outcome.Delivery);
    }

    /// <summary>PostSequence with a receiver that turns invalid before message `invalidAt` and a post that fails at `failAt`.</summary>
    private static (PostRun Run, List<uint> Posted) Sequence(IReadOnlyList<PostedMessage> messages, int invalidAt = -1, int failAt = -1)
    {
        var posted = new List<uint>();
        int checks = 0, attempts = 0;
        var run = Background.PostSequence(messages,
            () => invalidAt < 0 || checks++ < invalidAt,
            m =>
            {
                if (attempts++ == failAt) return false;
                posted.Add(m.Msg);
                return true;
            });
        return (run, posted);
    }

    [Fact]
    public void AnUnchangedReceiverTakesTheWholeSequence()
    {
        var (run, posted) = Sequence(Background.Click(1, 1));
        Assert.Equal(new PostRun(PostEnd.Done, 3), run);
        Assert.Equal(3, posted.Count);
    }

    [Fact]
    public void AReceiverReplacedBeforeTheFirstMessageIsACleanNothingPosted()
    {
        var (run, posted) = Sequence(Background.Click(1, 1), invalidAt: 0);
        Assert.Equal(new PostRun(PostEnd.NothingPosted, 0), run);
        Assert.Empty(posted);
    }

    [Fact]
    public void AReceiverReplacedMidSequenceStopsWithoutRepairingIntoTheNewWindow()
    {
        // Gone after the button went down: no up and no WM_CANCELMODE to a
        // handle that may now be another app's.
        var (run, posted) = Sequence(Background.Click(1, 1), invalidAt: 2);
        Assert.Equal(new PostRun(PostEnd.ReceiverChanged, 2), run);
        Assert.Equal([Background.WmMouseMove, Background.WmLButtonDown], posted);
    }

    [Fact]
    public void ARefusedPostAfterTheFirstStopsAndRepairsTheValidReceiver()
    {
        var (run, posted) = Sequence(Background.Click(1, 1), failAt: 2);
        Assert.Equal(new PostRun(PostEnd.Refused, 2), run);
        Assert.Equal([Background.WmMouseMove, Background.WmLButtonDown, Background.WmLButtonUp, Background.WmCancelMode], posted);
        var (first, none) = Sequence(Background.Click(1, 1), failAt: 0);
        Assert.Equal(new PostRun(PostEnd.NothingPosted, 0), first);
        Assert.Empty(none);
    }

    [Fact]
    public void ARealClickPassesThroughTransparentAndHiddenChildren()
    {
        // z-order, topmost first: hidden, disabled, WS_EX_TRANSPARENT, not at
        // the point, a group box (HTTRANSPARENT), then the edit behind it.
        var children = new List<ChildWindow>
        {
            new(Visible: false, Enabled: true, Transparent: false, ContainsPoint: true),
            new(Visible: true, Enabled: false, Transparent: false, ContainsPoint: true),
            new(Visible: true, Enabled: true, Transparent: true, ContainsPoint: true),
            new(Visible: true, Enabled: true, Transparent: false, ContainsPoint: false),
            new(Visible: true, Enabled: true, Transparent: false, ContainsPoint: true),
            new(Visible: true, Enabled: true, Transparent: false, ContainsPoint: true),
        };
        var tested = new List<int>();
        var pick = Background.HitChild(children, i => { tested.Add(i); return i == 4 ? HitTest.Transparent : HitTest.Hit; });
        Assert.Equal(5, pick);
        Assert.Equal([4, 5], tested);
    }

    [Fact]
    public void NoChildAtThePointLeavesTheParentAndAnUnansweredHitTestRefuses()
    {
        var one = new List<ChildWindow> { new(true, true, false, true) };
        Assert.Equal(-1, Background.HitChild([], _ => HitTest.Hit));
        Assert.Equal(-1, Background.HitChild(one, _ => HitTest.Transparent));
        Assert.Null(Background.HitChild(one, _ => HitTest.Failed));
    }

    [Theory]
    [InlineData(false, true, true, true, false, false, true)]   // a menu
    [InlineData(false, true, true, false, true, false, true)]   // an owned dropdown or dialog
    [InlineData(false, true, true, false, false, true, true)]   // a tool window
    [InlineData(false, true, true, false, false, false, false)] // another normal window of the app
    [InlineData(false, true, false, true, false, false, false)] // a menu elsewhere
    [InlineData(false, false, true, true, false, false, false)] // a hidden menu
    [InlineData(true, true, true, false, true, true, false)]    // the target itself
    public void PopupsOfTheTargetOverThePointBlockPosting(bool isTarget, bool visible, bool contains, bool menu, bool owned, bool tool, bool blocks)
    {
        Assert.Equal(blocks, Background.BlocksPoint(new TopLevelWindow(isTarget, visible, contains, menu, owned, tool)));
    }

    [Fact]
    public void AButtonUpThatFailedIsRepairedWithCancelMode()
    {
        var click = Background.Click(5, 5);
        Assert.Equal([Background.WmLButtonUp, Background.WmCancelMode], Background.Repair(click, 2).Select(m => m.Msg));
        Assert.Empty(Background.Repair(click, 1)); // the down itself failed: nothing is pressed
    }

    [Fact]
    public void AKeyUpThatFailedIsPostedAgain()
    {
        var keys = Background.Key(0x0D, 0x1C, false).Concat(Background.Key(0x0D, 0x1C, false)).ToList();
        Assert.Equal([keys[1]], Background.Repair(keys, 1));
        Assert.Empty(Background.Repair(keys, 2)); // the next down failed: the first press is complete
        Assert.Empty(Background.Repair(Background.Text("ab"), 1));
        Assert.Empty(Background.Repair(keys, 0));
    }

    [Fact]
    public void ClickMessagesCarryClientCoordinatesAndTheButton()
    {
        var m = Background.Click(10, 20);
        Assert.Equal([Background.WmMouseMove, Background.WmLButtonDown, Background.WmLButtonUp], m.Select(x => x.Msg));
        Assert.All(m, x => Assert.Equal((nint)(10 | (20 << 16)), x.LParam));
        Assert.Equal(Background.MkLButton, m[1].WParam);
        Assert.Equal((nuint)0, m[2].WParam);
        // Negative coordinates stay signed 16-bit values; MAKELPARAM zero-extends through a DWORD.
        Assert.Equal(unchecked((nint)0xFFFF_FFFFL), Background.PointLParam(-1, -1));
    }

    [Fact]
    public void KeyMessagesSetScanCodeExtendedAndUpBits()
    {
        var enter = Background.Key(0x0D, 0x1C, extended: false);
        Assert.Equal(Background.WmKeyDown, enter[0].Msg);
        Assert.Equal((nuint)0x0D, enter[0].WParam);
        Assert.Equal((nint)0x001C0001, enter[0].LParam);
        Assert.Equal(Background.WmKeyUp, enter[1].Msg);
        Assert.Equal(unchecked((nint)(int)0xC01C0001), enter[1].LParam);
        var left = Background.Key(0x25, 0x4B, extended: true);
        Assert.Equal((nint)0x014B0001, left[0].LParam);
        Assert.Equal(unchecked((nint)(int)0xC14B0001), left[1].LParam);
    }

    [Fact]
    public void TextIsOneCharMessagePerUnitWithSurrogatesInOrder()
    {
        var m = Background.Text("a\U0001F600");
        Assert.Equal(3, m.Count);
        Assert.All(m, x => Assert.Equal(Background.WmChar, x.Msg));
        Assert.Equal((nuint)'a', m[0].WParam);
        Assert.Equal((nuint)0xD83D, m[1].WParam);
        Assert.Equal((nuint)0xDE00, m[2].WParam);
    }

    [Theory]
    [InlineData("Chrome_RenderWidgetHostHWND", true)]
    [InlineData("Chrome_WidgetWin_1", true)]
    [InlineData("RichEditD2DPT", true)]
    [InlineData("RICHEDIT50W", true)]
    [InlineData("RichEdit20W", true)]
    [InlineData("Edit", true)]
    [InlineData("EDIT", true)]
    [InlineData("Button", false)]        // clicks act through GetMessagePos (the real cursor)
    [InlineData("ComboBox", false)]      // the dropdown takes mouse capture
    [InlineData("ListBox", false)]
    [InlineData("SysListView32", false)]
    [InlineData("SysTreeView32", false)]
    [InlineData("Notepad", false)]
    [InlineData("HwndWrapper[x;;y]", false)]
    [InlineData("Windows.UI.Core.CoreWindow", false)]
    [InlineData("Qt5152QWindowIcon", false)]
    [InlineData("AfxFrameOrView140su", false)]
    [InlineData("WindowsForms10.EDIT.app.0.2360855_r3_ad1", false)]
    [InlineData("SunAwtFrame", false)]
    [InlineData("FLUTTERVIEW", false)]
    [InlineData("SDL_app", false)]
    [InlineData("EditPlus", false)]
    [InlineData("", false)]
    public void PostedInputIsLimitedToMeasuredAndStandardWindows(string className, bool accepts)
    {
        Assert.Equal(accepts, Background.AcceptsPostedInput(className));
    }

    private const string Mfc = "AfxFrameOrView140su", Qt = "Qt6121QWindowIcon", WinForms = "WindowsForms10.Window.8.app.0.2360855_r3_ad1", Unknown = "ProbeOwnDrawing";
    private static readonly BackgroundRequest CtrlS = new(InputAction.Hotkey, Modifiers: 1, CtrlShiftOnly: true, Toolkits: true);
    private static readonly BackgroundRequest ToolkitClick = LeftClick with { Toolkits = true };

    [Theory]
    [InlineData("Qt5152QWindowIcon", true)]
    [InlineData("Qt5QWindowIcon", true)]
    [InlineData("QtSomething", false)]
    [InlineData(Mfc, true)]
    [InlineData("AfxWnd140su", true)]
    [InlineData("AfxMDIFrame140su", true)]
    [InlineData("Afx:00007FF6A1B20000:8:0000000000010003", true)]
    [InlineData("AfxControlBar140su", false)]
    [InlineData("Afx:ToolBar:7ff6a1b20000:8:10003:10", false)]
    [InlineData("Afx:RibbonBar:7ff6a1b20000:8:10003:10", false)]
    [InlineData("Afx:DockPane:7ff6a1b20000:8:10003:10", false)]
    [InlineData(WinForms, true)]
    [InlineData("WindowsForms10.EDIT.app.0.2360855_r3_ad1", true)]
    [InlineData("WindowsForms10.SysListView32.app.0.2360855_r3_ad1", false)]
    [InlineData("#32770", true)]
    [InlineData("Static", true)]
    public void ToolkitWindowsTakePostedInputOnlyWhereItIsAllowed(string className, bool accepts)
    {
        Assert.Equal(accepts, Background.AcceptsPostedInput(className, toolkits: true));
        Assert.False(Background.AcceptsPostedInput(className));
        // Without it nothing changes: every action on such a window is refused, so it gets real input.
        var window = new Receiver(className, InTargetProcess: true, TextControl: true, Uncovered: true);
        foreach (var request in new[] { LeftClick, LeftClick with { ClickCount = 2 }, new(InputAction.Scroll), new(InputAction.PressKey), CtrlS with { Toolkits = false } })
        {
            Assert.True(Background.Plan(Normal, request, window).Refused);
        }
    }

    [Theory]
    [InlineData(Mfc)]
    [InlineData(Qt)]
    [InlineData(WinForms)]
    [InlineData("#32770")]
    [InlineData("Static")]
    public void ARightClickOnAToolkitWindowIsPostedOnlyWhenTheAgentAsks(string className)
    {
        var window = new Receiver(className, InTargetProcess: true, Uncovered: true);
        var right = ToolkitClick with { Button = 1 };
        Assert.Equal(BackgroundRefusal.MenuAtPointer, Background.Plan(Normal, right, window).Refusal);
        Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, right with { TryUnknown = true }, window).Refusal);
        Assert.Contains("tryBackground: true", Background.Describe(BackgroundRefusal.MenuAtPointer));
    }

    [Theory]
    [InlineData(Mfc)]
    [InlineData(Qt)]
    public void MfcAndQtWindowsTakeLeftClicksTheWheelKeysAndShortcuts(string className)
    {
        var window = new Receiver(className, InTargetProcess: true);
        foreach (var request in new[] { ToolkitClick, ToolkitClick with { ClickCount = 2 }, new(InputAction.Scroll, Toolkits: true), new(InputAction.Type, HasField: true, Text: "a", Toolkits: true), new(InputAction.Type, Text: "a", Toolkits: true), new(InputAction.PressKey, Toolkits: true), CtrlS })
        {
            Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, request, window).Refusal);
        }
        Assert.Equal(BackgroundRefusal.SecretField, Background.Plan(Normal, new(InputAction.Type, Text: "a", Toolkits: true), window with { Secret = true }).Refusal);
        Assert.Equal(BackgroundRefusal.Chord, Background.Plan(Normal, CtrlS with { CtrlShiftOnly = false }, window).Refusal);
    }

    [Fact]
    public void AWinFormsWindowTakesAPostedClickOnlyWhereNothingCoversIt()
    {
        var covered = new Receiver(WinForms, InTargetProcess: true);
        foreach (var click in new[] { ToolkitClick, ToolkitClick with { ClickCount = 2 } })
        {
            Assert.Equal(BackgroundRefusal.CoveredWinForms, Background.Plan(Normal, click, covered).Refusal);
            Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, click, covered with { Uncovered = true }).Refusal);
        }
        foreach (var request in new[] { new(InputAction.Scroll, Toolkits: true), new(InputAction.PressKey, Toolkits: true), CtrlS })
        {
            Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, request, covered).Refusal);
        }
    }

    [Fact]
    public void AWinFormsTextBoxTakesKeysAndShortcutsButNoPassword()
    {
        var box = new Receiver("WindowsForms10.EDIT.app.0.2360855_r3_ad1", InTargetProcess: true, TextControl: true);
        Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, CtrlS, box).Refusal);
        Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, new(InputAction.Type, HasField: true, Text: "a", Toolkits: true), box).Refusal);
        Assert.Equal(BackgroundRefusal.SecretField, Background.Plan(Normal, CtrlS, box with { Secret = true }).Refusal);
        Assert.Equal(BackgroundRefusal.Chord, Background.Plan(Normal, CtrlS with { Toolkits = false }, box).Refusal);
    }

    [Theory]
    [InlineData(Background.ChromiumWidgetClass, false, false, true)]
    [InlineData(Qt, true, false, true)]
    [InlineData(Qt, false, false, false)]
    [InlineData("#32770", true, false, true)]
    [InlineData(Unknown, true, false, false)]
    [InlineData(Unknown, true, true, true)]
    [InlineData("SysListView32", true, true, false)]
    [InlineData("Edit", true, true, false)]
    public void AnIndexClickMayBePostedWhereTheTargetTakesPostedClicks(string className, bool toolkits, bool unknown, bool takes)
    {
        Assert.Equal(takes, Background.TakesClicks(new BackgroundAllowance(toolkits, unknown), className));
    }

    [Theory]
    [InlineData("#32770", BackgroundRefusal.None)]
    [InlineData("Static", BackgroundRefusal.WheelUnsupported)]
    public void ADialogTakesClicksButNoKeys(string className, BackgroundRefusal wheel)
    {
        var window = new Receiver(className, InTargetProcess: true);
        foreach (var click in new[] { ToolkitClick, ToolkitClick with { ClickCount = 2 } })
        {
            Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, click, window).Refusal);
        }
        Assert.Equal(wheel, Background.Plan(Normal, new(InputAction.Scroll, Toolkits: true), window).Refusal);
        foreach (var keys in new[] { new(InputAction.Type, HasField: true, Text: "a", Toolkits: true), new(InputAction.PressKey, Toolkits: true), CtrlS })
        {
            Assert.True(Background.Plan(Normal, keys, window).Refused);
        }
    }

    [Fact]
    public void AnUnknownWindowIsPostedToOnlyWhenTheAgentAsks()
    {
        var window = new Receiver(Unknown, InTargetProcess: true);
        foreach (var request in new[] { LeftClick, LeftClick with { ClickCount = 2 }, new(InputAction.Scroll), new(InputAction.PressKey) })
        {
            Assert.Equal(BackgroundRefusal.UnknownFramework, Background.Plan(Normal, request, window).Refusal);
            Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, request with { TryUnknown = true }, window).Refusal);
        }
        Assert.Equal(BackgroundRefusal.UnknownFramework, Background.Plan(Normal, CtrlS, window).Refusal);
        Assert.Equal(BackgroundRefusal.None, Background.Plan(Normal, CtrlS with { TryUnknown = true }, window).Refusal);
        // Main finds the way out by this name.
        Assert.Contains("tryBackground", Background.Describe(BackgroundRefusal.UnknownFramework));
    }

    [Theory]
    [InlineData("Button")]
    [InlineData("ComboBox")]
    [InlineData("SysListView32")]
    [InlineData("#32768")]
    [InlineData("HwndWrapper[App;;abc]")]
    [InlineData("WindowsForms10.SysListView32.app.0.2360855_r3_ad1")]
    [InlineData("WindowsForms10.BUTTON.app.0.2360855_r3_ad1")]
    public void WindowsOwnControlsAndWpfAreNotTriedEither(string className)
    {
        Assert.Equal(BackgroundRefusal.UnsupportedFramework, Background.Plan(Normal, LeftClick with { TryUnknown = true }, new Receiver(className, InTargetProcess: true)).Refusal);
    }

    [Theory]
    [InlineData("Edit")]
    [InlineData("RichEditD2DPT")]
    [InlineData(Background.ChromiumWidgetClass)]
    public void AShortcutIsNeverPostedToAWindowItWasNotMeasuredWith(string className)
    {
        Assert.Equal(BackgroundRefusal.Chord, Background.Plan(Normal, CtrlS with { TryUnknown = true }, new Receiver(className, InTargetProcess: true, TextControl: true)).Refusal);
    }

    public static TheoryData<BackgroundRefusal> PrePostRefusals => new()
    {
        BackgroundRefusal.Chord, BackgroundRefusal.Scroll, BackgroundRefusal.Button, BackgroundRefusal.Minimized,
        BackgroundRefusal.DpiMismatch, BackgroundRefusal.ChromiumNeedsClick, BackgroundRefusal.FocusMoved, BackgroundRefusal.NothingPosted,
        BackgroundRefusal.WheelUnsupported,
    };

    [Theory]
    [MemberData(nameof(PrePostRefusals))]
    public void RefuseModeTurnsAPrePostRefusalIntoNeedsForeground(BackgroundRefusal reason)
    {
        var refused = BackgroundOutcome.Refused(reason);
        Assert.Equal(AfterAttempt.NeedsForeground, Background.Next(refused, refuseForeground: true, sentDuringAction: false));
        // Allow mode: real input, as before.
        Assert.Equal(AfterAttempt.RealInput, Background.Next(refused, refuseForeground: false, sentDuringAction: false));
    }

    [Theory]
    [InlineData(BackgroundStop.None)]
    [InlineData(BackgroundStop.FocusUnconfirmed)]
    [InlineData(BackgroundStop.FieldMoved)]
    [InlineData(BackgroundStop.KeysNotPosted)]
    public void RefuseModeNeverTurnsAPostStartedActionIntoNeedsForeground(BackgroundStop stop)
    {
        // Something was posted (a result, or a stop after the click): it stands.
        var posted = new BackgroundOutcome(Disposition.DeliveredUnverified, false, false, false, BackgroundRefusal.None, stop);
        Assert.Equal(AfterAttempt.UseResult, Background.Next(posted, refuseForeground: true, sentDuringAction: true));
        Assert.Equal(AfterAttempt.UseResult, Background.Next(posted, refuseForeground: false, sentDuringAction: true));
    }

    [Fact]
    public void ARefusalAfterSomethingWasSentEndsUnverifiedInEitherMode()
    {
        // The rule: needs_foreground (and real input) only when nothing went out.
        var refused = BackgroundOutcome.Refused(BackgroundRefusal.NothingPosted);
        Assert.Equal(AfterAttempt.EndUnverified, Background.Next(refused, refuseForeground: true, sentDuringAction: true));
        Assert.Equal(AfterAttempt.EndUnverified, Background.Next(refused, refuseForeground: false, sentDuringAction: true));
    }

    [Fact]
    public void TheRequestGateAdmitsOneRequestAtATime()
    {
        var gate = new RequestGate();
        Assert.True(gate.TryEnter());
        Assert.True(gate.Busy);
        // A second request while the first is in flight is refused.
        Assert.False(gate.TryEnter());
        gate.Exit();
        Assert.False(gate.Busy);
        Assert.True(gate.TryEnter());
        gate.Exit();
    }

    [Fact]
    public void ActionRefusalsAreExactlyWhatActionRefusalCanReturn()
    {
        // Every refusal ActionRefusal gives is one, and no target-state refusal is.
        var requests = new BackgroundRequest[]
        {
            new(InputAction.Scroll, Horizontal: true), new(InputAction.Click, Button: 2), new(InputAction.Click, Modifiers: 1),
            new(InputAction.Click, ClickCount: 4), new(InputAction.Hotkey, Modifiers: 1), new(InputAction.Type, Text: "a\tb"),
        };
        var fromAction = requests.Select(Background.ActionRefusal).ToHashSet();
        foreach (var r in Enum.GetValues<BackgroundRefusal>())
        {
            Assert.Equal(fromAction.Contains(r), Background.IsActionRefusal(r));
        }
    }

    [Fact]
    public void ExecuteNeverReportsAFallBackOnceTheClickWasPosted()
    {
        // Every stop after the posted click is UseResult for Next, so refuse
        // mode cannot re-send it.
        foreach (var (focus, atPoint, keys) in new[] { (false, true, 5), (true, false, 5), (true, true, 0) })
        {
            var (outcome, _) = Trace(Background.Plan(Normal, FieldTyping, Chromium), focus: focus, atPoint: atPoint, keys: keys);
            Assert.False(outcome.FallBack);
            Assert.Equal(AfterAttempt.UseResult, Background.Next(outcome, refuseForeground: true, sentDuringAction: true));
        }
    }

    // A UIA action-pattern call brings a covered target window to the front
    // (measured with WinForms and Electron), so without the foreground lease
    // (`refuse`) it is made only for a target already in front (#2978).
    [Theory]
    [InlineData(false, false, true)]
    [InlineData(false, true, true)]
    [InlineData(true, true, true)]
    [InlineData(true, false, false)]
    public void PatternCallsNeedTheLeaseUnlessTheTargetIsInFront(bool refuseForeground, bool targetInFront, bool allowed)
    {
        Assert.Equal(allowed, Background.PatternCallAllowed(refuseForeground, targetInFront));
    }

    // DoDefaultAction did not take the front where every other pattern call
    // did, so it goes first exactly where those would answer needs_foreground.
    [Theory]
    [InlineData(true, false, true)]
    [InlineData(true, true, false)]
    [InlineData(false, false, false)]
    [InlineData(false, true, false)]
    public void DefaultActionGoesFirstOnlyForACoveredTargetWithoutTheLease(bool refuseForeground, bool targetInFront, bool first)
    {
        Assert.Equal(first, Background.DefaultActionFirst(refuseForeground, targetInFront));
    }

    // A posted click stands in for a raising pattern call, or for a page
    // Chromium detached from its fully covered window, only on a Chromium
    // window under refuse that is not in front, and only when nothing went out.
    [Theory]
    [InlineData(PatternRefusal.NeedsForeground, true, false, true, false, true)]
    [InlineData(PatternRefusal.DetachedFromWindow, true, false, true, false, true)]
    [InlineData(PatternRefusal.Other, true, false, true, false, false)]
    [InlineData(PatternRefusal.NeedsForeground, false, false, true, false, false)]
    [InlineData(PatternRefusal.DetachedFromWindow, true, true, true, false, false)]
    [InlineData(PatternRefusal.NeedsForeground, true, false, false, false, false)]
    [InlineData(PatternRefusal.DetachedFromWindow, true, false, true, true, false)]
    public void PostsInsteadOfAPatternCallOnlyOnACoveredWindowThatTakesClicks(PatternRefusal why, bool refuse, bool inFront, bool chromium, bool sent, bool post)
    {
        Assert.Equal(post, Background.PostInsteadOfPattern(why, refuse, inFront, chromium, sent));
    }

    /// <summary>A node of a fake page: a name, whether its frame holds the point, its children in tree order.</summary>
    private sealed record Node(string Name, bool Contains, params Node[] Kids);

    private static bool? Hit(Node root, string target, int maxNodes = 4000) =>
        Background.HitPathReaches(root, Find(root, target)!, n => n.Kids, n => n.Contains, (a, b) => ReferenceEquals(a, b), maxNodes);

    private static Node? Find(Node n, string name) =>
        n.Name == name ? n : n.Kids.Select(k => Find(k, name)).FirstOrDefault(f => f != null);

    [Fact]
    public void HitPathReachesTheElementAndWhatIsInsideIt()
    {
        var page = new Node("doc", true,
            new Node("header", false),
            new Node("main", true, new Node("button", true, new Node("label", true))));
        Assert.True(Hit(page, "button"));
        Assert.True(Hit(page, "main"));
    }

    [Fact]
    public void SiblingsThatBothHoldThePointProveNothing()
    {
        // A dialog appended to the page covers the button's point.
        var later = new Node("doc", true,
            new Node("main", true, new Node("button", true)),
            new Node("dialog", true, new Node("ok", true)));
        Assert.Null(Hit(later, "button"));
        Assert.Null(Hit(later, "ok"));
        // An overlay earlier in tree order may be above by z-index.
        var earlier = new Node("doc", true,
            new Node("overlay", true),
            new Node("main", true, new Node("button", true)));
        Assert.Null(Hit(earlier, "button"));
    }

    [Fact]
    public void APathThatEndsBeforeTheElementIsFalse()
    {
        // The element's frame does not hold the point (it moved).
        var page = new Node("doc", true, new Node("main", true, new Node("button", false)));
        Assert.False(Hit(page, "button"));
        // The point falls on another branch.
        var other = new Node("doc", true, new Node("nav", true), new Node("main", false, new Node("button", false)));
        Assert.False(Hit(other, "button"));
    }

    [Fact]
    public void AFailedReadOrTheBudgetProvesNothing()
    {
        var page = new Node("doc", true, new Node("a", false), new Node("b", false), new Node("button", true));
        Assert.Null(Background.HitPathReaches(page, page.Kids[2], n => null, n => n.Contains, (a, b) => ReferenceEquals(a, b)));
        Assert.Null(Background.HitPathReaches(page, page.Kids[2], n => n.Kids, n => n.Name == "button" ? null : n.Contains, (a, b) => ReferenceEquals(a, b)));
        Assert.Null(Background.HitPathReaches(page, page.Kids[2], n => n.Kids, n => n.Contains, (a, b) => a.Name == "button" ? null : ReferenceEquals(a, b)));
        // Three children read and three frames read: six.
        Assert.True(Hit(page, "button", maxNodes: 6));
        Assert.Null(Hit(page, "button", maxNodes: 5));
        Assert.Null(Hit(page, "button", maxNodes: 2));
    }

    // Only roles whose default action is a press; a list, tree or data item's
    // default action can be the double click, which opens things.
    [Theory]
    [InlineData(50000, "Press", true)]   // button
    [InlineData(50002, "Check", true)]   // check box
    [InlineData(50005, "Jump", true)]    // hyperlink
    [InlineData(50011, "Execute", true)] // menu item
    [InlineData(50013, "Select", true)]  // radio button
    [InlineData(50000, "", false)]
    [InlineData(50000, "  ", false)]
    [InlineData(50000, null, false)]
    [InlineData(50007, "Double Click", false)] // list item
    [InlineData(50024, "Double Click", false)] // tree item
    [InlineData(50029, "Open", false)]         // data item
    [InlineData(50004, "", false)]             // edit
    [InlineData(50003, "Open", false)]         // combo box
    public void DefaultActionOnlyWhereItIsAPress(int controlType, string? defaultAction, bool press)
    {
        Assert.Equal(press, Background.DefaultActionIsPress(controlType, defaultAction));
    }

    [Theory]
    [InlineData("ListBox", true)]
    [InlineData("ComboLBox", true)]
    [InlineData("SysListView32", true)]
    [InlineData("WindowsForms10.LISTBOX.app.0.62e1f5_r10_ad1", true)]
    [InlineData("WindowsForms10.SysListView32.app.0.62e1f5_r10_ad1", true)]
    // A tree has no Invoke; elsewhere Invoke is a press.
    [InlineData("SysTreeView32", false)]
    [InlineData("Chrome_RenderWidgetHostHWND", false)]
    [InlineData("HwndWrapper[App;;1]", false)]
    [InlineData("WindowsForms10.Window.8.app.0.1d1005a_r13_ad1", false)]
    public void ARowOfAWindowsListIsClickedNotInvoked(string listClassName, bool expected) =>
        Assert.Equal(expected, Background.InvokeIsDoubleClick(listClassName));

    [Theory]
    [InlineData("SysListView32", true)]
    [InlineData("SysListView32", false)]
    [InlineData("ComboLBox", true)]
    public void ARefusedRowSaysWhatWorks(string listClassName, bool leftButton) =>
        // Main passes the text on by these words.
        Assert.Contains("only by a real click", Background.RowNeedsRealClick(listClassName, leftButton));

    [Theory]
    [InlineData(true, 96u, 28)]
    [InlineData(true, 144u, 42)]
    [InlineData(true, 192u, 56)]
    [InlineData(false, 144u, 12)]
    [InlineData(true, 0u, 28)]
    public void TheClickOnARowFollowsTheScreensScaling(bool checkBoxes, uint screenDpi, double expected) =>
        // Also for a window that says 96 there.
        Assert.Equal(expected, Background.RowStart(checkBoxes, screenDpi));

    [Theory]
    [InlineData("ListBox", true)]
    [InlineData("SysListView32", true)]
    [InlineData("WindowsForms10.SysListView32.app.0.62e1f5_r10_ad1", true)]
    [InlineData("SysTreeView32", false)] // its items have a handle
    [InlineData("DirectUIHWND", false)]
    public void KnowsWhichRowsAreOnlyANumber(string className, bool expected) => Assert.Equal(expected, Background.RowsAreKnownByPlace(className));

    [Fact]
    public void AFileIsChosenNotOpened()
    {
        // Not a double click: SelectionItem works there, so no real click is needed.
        Assert.True(Background.InvokeOpensItem("DirectUIHWND"));
        Assert.False(Background.InvokeIsDoubleClick("DirectUIHWND"));
        Assert.False(Background.InvokeOpensItem("SysListView32"));
        Assert.False(Background.InvokeOpensItem("Chrome_RenderWidgetHostHWND"));
    }
}
