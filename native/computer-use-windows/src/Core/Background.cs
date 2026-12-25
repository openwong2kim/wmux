// Background ("target-only") input: what can be posted to the target window
// alone, so the user's cursor, foreground window and focused control stay as
// they were. Pure logic; the helper (Helper/BackgroundInput.cs) gathers the
// window state, posts the messages and reads the effect back.
//
// The order is fixed:
//   1. What the action asks for (ActionRefusal): a chord, a horizontal wheel, the
//      middle button, modifiers, a right multi-click, text that moves focus.
//      Decided before any window state is read, so these go straight to
//      real input. A right click and a double or triple left click are
//      posted only to a Chromium or Electron window (Plan).
//   2. The target's state and the window that would receive (Plan).
//   3. Post: the click (or the wheel), then (for `type` with a field) confirm that the field
//      took focus and still covers the clicked point before any key is
//      posted, then the keys. Every message re-checks its receiver
//      (PostSequence).
//   4. Read the effect back, then compare cursor and foreground with before.
// - A refusal in 1 or 2, a receiver that changed or a first post that Windows
//   did not take posts nothing (not_delivered), so the action may fall back
//   to real input (SendInput), the default path.
// - Once a message was posted there is no fallback: the same input must never
//   arrive twice. PostMessage has no delivery ack, so a post is unverified
//   until a re-read confirms its effect.
// - If, after posting, the cursor sits on the target point and did not
//   before, or the foreground window changed to a window of the target
//   process, the posting caused it: delivered_unverified, never verified,
//   never a fallback. The user moving their own mouse or switching to
//   another app is not such a side effect, and neither is any change when
//   the user's own input arrived in between.

namespace WmuxComputerUse.Core;

public enum InputAction { Click, Type, PressKey, Hotkey, Scroll }

/// <summary>Why an action was not posted in the background. None = it can be.</summary>
public enum BackgroundRefusal
{
    None,
    Minimized,
    Hidden,
    OtherDesktop,
    Elevated,
    Modifiers,
    Button,
    MultiClick,
    Scroll,
    Chord,
    FocusMovingText,
    NoReceiver,
    HitTestFailed,
    TooManyChildren,
    DpiMismatch,
    NonClientArea,
    NoFocusedControl,
    PopupAtPoint,
    UnsupportedFramework,
    WheelUnsupported,
    NotAnswering,
    ChromiumNeedsClick,
    NotATextControl,
    SecretField,
    FocusMoved,
    NothingPosted,
    /// <summary>Nobody measured this window class; `tryBackground` posts to it anyway.</summary>
    UnknownFramework,
    /// <summary>A shortcut for the window the person types in: a shared key state would hold their keys down too.</summary>
    ChordInFront,
    /// <summary>The app did not answer in time, so a shortcut could arrive after its key state was put back.</summary>
    ChordNotAnswering,
    /// <summary>A right click on a toolkit window: its menu may open at the person's pointer.</summary>
    MenuAtPointer,
    /// <summary>A WinForms window with something over the point.</summary>
    CoveredWinForms,
    /// <summary>A text box whose selection could not be read, so the click would move its caret for good.</summary>
    SelectionUnread,
    /// <summary>A field that takes no focus: after the click the keys would go to another one.</summary>
    FieldNotFocusable,
}

/// <summary>The target top-level window as read right before posting.</summary>
/// <param name="OnCurrentDesktop">IVirtualDesktopManager's answer; null when that call failed (then it is not a reason to refuse).</param>
public readonly record struct TargetWindowState(bool Iconic, bool Visible, bool? OnCurrentDesktop, bool Elevated);

/// <summary>
/// What the action needs. `HasField`: `type` with an element index, so there
/// is a field to click before the keys. `Text`: what `type` types.
/// `Horizontal`: `scroll` left or right. `TryUnknown`: the agent asked to
/// post to a window class nobody measured (protocol `tryBackground`).
/// `Toolkits`: MFC, Qt and WinForms windows and dialogs take posted input
/// (protocol `neverFront`, or the agent asked with `tryBackground`).
/// `CtrlShiftOnly`: the modifiers of a hotkey are Ctrl and Shift, the ones a
/// background shortcut was measured with.
/// </summary>
public readonly record struct BackgroundRequest(InputAction Action, int Button = 0, int ClickCount = 1, int Modifiers = 0, bool HasField = false, string? Text = null, bool Horizontal = false, bool TryUnknown = false, bool CtrlShiftOnly = false, bool Toolkits = false);

/// <summary>Posted input beyond the windows that always get it: toolkit windows, and window classes nobody measured.</summary>
public readonly record struct BackgroundAllowance(bool Toolkits, bool Unknown);

/// <summary>
/// The window that would get the messages. For a pointer action (and `type`
/// with an index) it is the child a real click at the point would hit; for
/// keys without an index it is the target thread's focused window.
/// </summary>
/// <param name="ClassName">Window class of the receiver.</param>
/// <param name="InTargetProcess">The receiver belongs to the target pid (and, for keys, to the target window).</param>
/// <param name="InClientArea">The point is inside the receiver's client area (a click on a frame or scroll bar would need non-client messages).</param>
/// <param name="PopupAtPoint">A popup or menu of the target process lies over the point (it would take a real click, not the window under it).</param>
/// <param name="TextControl">The receiver's own UIA element is an Edit or Document.</param>
/// <param name="Secret">
/// With an index: the receiver's UIA element is (or may be) a password field.
/// Without one: the element that has keyboard focus inside the receiver is,
/// or no focused element could be read there.
/// </param>
/// <param name="HitTestFailed">A window on the way to the receiver did not answer WM_NCHITTEST in time.</param>
/// <param name="ChildrenTruncated">A window on the way had more children than the walk reads, so the receiver may be wrong.</param>
/// <param name="WindowDpi">GetDpiForWindow of the receiver (or of the target window, when it already differs); 0 when unread.</param>
/// <param name="MonitorDpi">The effective DPI of the monitor at the point; 0 when unread.</param>
/// <param name="Multiline">For `scroll`: the receiver has ES_MULTILINE. A single-line Edit hands the wheel to its parent (a combo box would change its selection).</param>
/// <param name="Uncovered">Nothing lies over the point: a real click there would reach this window. WinForms asks for that before it raises Click.</param>
/// <param name="ScrollUnread">For `scroll`: the receiver did not answer where it is scrolled to, so a posted wheel could not be read back.</param>
public readonly record struct Receiver(string ClassName, bool InTargetProcess, bool InClientArea = true, bool PopupAtPoint = false, bool TextControl = false, bool Secret = false, bool HitTestFailed = false,
    bool ChildrenTruncated = false, uint WindowDpi = 96, uint MonitorDpi = 96, bool Multiline = false, bool ScrollUnread = false, bool Uncovered = false);

/// <summary>Where an Edit or RichEdit control is scrolled to: its first visible line and its line count (null: unanswered).</summary>
public readonly record struct ScrollPosition(int? FirstLine, int? LineCount);

/// <summary>A plan: refused, or post (a click first, then keys, or a click alone, or keys alone).</summary>
public readonly record struct BackgroundPlan(BackgroundRefusal Refusal, bool ClickFirst, bool Keys)
{
    public bool Refused => Refusal != BackgroundRefusal.None;

    public static BackgroundPlan Refuse(BackgroundRefusal reason) => new(reason, false, false);
}

public enum Disposition { NotDelivered, DeliveredUnverified, Delivered }

/// <summary>
/// Why a posted action stopped before its keys: the click went in, so it ends
/// delivered_unverified. `FieldMoved`: the field had focus but no longer
/// covers the clicked point (the page scrolled or relaid out).
/// </summary>
public enum BackgroundStop { None, FocusUnconfirmed, FieldMoved, KeysNotPosted }

/// <summary>
/// How an action ended. `FallBack`: nothing was posted, so the foreground
/// (SendInput) path may send the same input instead; its own result then
/// reports `foreground`. `Stop`: the click was posted and the keys were not.
/// </summary>
public readonly record struct BackgroundOutcome(Disposition Disposition, bool FallBack, bool Verified, bool SideEffect, BackgroundRefusal Refusal, BackgroundStop Stop = BackgroundStop.None)
{
    public static BackgroundOutcome Refused(BackgroundRefusal reason) => new(Disposition.NotDelivered, true, false, false, reason);

    /// <summary>For posted text that did not verify: Verify.Observed of the field's value at the end of the read-back.</summary>
    public string? Observed { get; init; }

    /// <summary>What the agent should check after an unverified action (BackgroundInput.WithNote).</summary>
    public string? Note { get; init; }

    /// <summary>protocol ActionDelivery for a posted action: our side effect means the user's pointer or foreground did not stay as it was.</summary>
    public string Delivery => SideEffect ? "foreground" : "background";
}

/// <summary>
/// Cursor and foreground as seen before and after posting. `ForegroundAfterInTarget`:
/// the foreground window after posting belongs to the target process (the
/// target, a dialog or popup it owns, or another of its windows).
/// `UserInput`: the user's real input arrived in between (GetLastInputInfo
/// moved; posted messages never move it), so a change is the user's.
/// </summary>
public readonly record struct SideEffectProbe(bool CursorAtPointBefore, bool CursorAtPointAfter, nint ForegroundBefore, nint ForegroundAfter, bool ForegroundAfterInTarget, bool UserInput = false)
{
    public bool Ours => !UserInput
        && ((!CursorAtPointBefore && CursorAtPointAfter) || (ForegroundAfter != ForegroundBefore && ForegroundAfterInTarget));
}

/// <summary>The field after the posted click: whether it reports keyboard focus, and whether its fresh frame still covers the clicked point.</summary>
public readonly record struct FieldCheck(bool Focused, bool AtPoint);

/// <summary>The steps of a posted action; Execute calls them in its fixed order.</summary>
/// <param name="Click">Posts the click (for `scroll`, the wheel notches); returns how many messages went in (0: none).</param>
/// <param name="FieldAfterClick">After the click, before any key: the field's focus and frame. Gets whether the field had focus before the click (then the helper lets the click settle first, so an old focus does not pass).</param>
/// <param name="Keys">Posts the keys; returns how many messages went in (0: none). Throws for a failure after its first message.</param>
/// <param name="ReadBack">Re-reads the effect; true only when it is confirmed.</param>
/// <param name="Probe">Cursor and foreground compared with before posting.</param>
public sealed record BackgroundSteps(Func<int>? Click, Func<bool, FieldCheck>? FieldAfterClick, Func<int>? Keys, Func<bool> ReadBack, Func<SideEffectProbe> Probe)
{
    /// <summary>Before the click: whether the field already has keyboard focus.</summary>
    public Func<bool>? FocusBeforeClick { get; init; }

    /// <summary>Keys without a click: right before posting, whether the focused window is still the receiver.</summary>
    public Func<bool>? ReceiverStill { get; init; }

    /// <summary>
    /// With a field, after the focus check and right before the keys: whether
    /// the target thread's focused window is still the clicked one (a plain
    /// Edit, whose focus is read from its thread). False posts no key.
    /// </summary>
    public Func<bool>? ClickedReceiverFocused { get; init; }
}

/// <summary>
/// What an action does after its background attempt (Background.AfterAttempt).
/// `UseResult`: something was posted, so its result or stop stands.
/// `RealInput`: nothing was posted and real input is allowed.
/// `NeedsForeground`: nothing was posted and main asked for background only
/// (protocol `foreground: 'refuse'`), so the answer is needs_foreground.
/// `EndUnverified`: the attempt says nothing was posted but something was
/// counted as sent during the action; it ends delivered_unverified, never
/// with real input or needs_foreground (either could send it twice).
/// </summary>
public enum AfterAttempt { UseResult, RealInput, NeedsForeground, EndUnverified }

/// <summary>How a posted sequence ended (Background.PostSequence).</summary>
public enum PostEnd { Done, NothingPosted, ReceiverChanged, Refused }

public readonly record struct PostRun(PostEnd End, int Posted);

/// <summary>A child window in z-order, as a real click at the point would test it.</summary>
public readonly record struct ChildWindow(bool Visible, bool Enabled, bool Transparent, bool ContainsPoint);

/// <summary>The answer to WM_NCHITTEST: the window takes the click, lets it through (HTTRANSPARENT), or did not answer.</summary>
public enum HitTest { Hit, Transparent, Failed }

/// <summary>A top-level window of the target process (EnumWindows), for the popup check.</summary>
public readonly record struct TopLevelWindow(bool IsTarget, bool Visible, bool ContainsPoint, bool IsMenu, bool OwnedByTarget, bool ToolWindow);

/// <summary>A message to post: PostMessage(receiver, Msg, WParam, LParam).</summary>
/// <summary>Why the click ladder stopped before any pattern call (Background.PostInsteadOfPattern).</summary>
public enum PatternRefusal
{
    /// <summary>A pattern call would bring the covered target to the front.</summary>
    NeedsForeground,
    /// <summary>The element is still the target process's, but its accessibility parents no longer reach the target window.</summary>
    DetachedFromWindow,
    Other,
}

public readonly record struct PostedMessage(uint Msg, nuint WParam, nint LParam);

public static class Background
{
    public const uint WmMouseMove = 0x0200;
    public const uint WmLButtonDown = 0x0201;
    public const uint WmLButtonUp = 0x0202;
    public const uint WmLButtonDblClk = 0x0203;
    public const uint WmRButtonDown = 0x0204;
    public const uint WmRButtonUp = 0x0205;
    public const uint WmKeyDown = 0x0100;
    public const uint WmKeyUp = 0x0101;
    public const uint WmChar = 0x0102;
    public const uint WmCancelMode = 0x001F;
    public const uint WmMouseWheel = 0x020A;
    public const nuint MkLButton = 0x0001;
    public const nuint MkRButton = 0x0002;
    /// <summary>One wheel notch (WHEEL_DELTA).</summary>
    public const int WheelDelta = 120;

    /// <summary>Chromium's (and so Electron's) render widget.</summary>
    public const string ChromiumWidgetClass = "Chrome_RenderWidgetHostHWND";

    /// <summary>
    /// A Chromium or Electron window (the render widget or a Chrome_WidgetWin_*
    /// frame, which handles input for the page too): its posted keys need a
    /// posted click first.
    /// </summary>
    public static bool IsChromiumWidget(string className) =>
        string.Equals(className, ChromiumWidgetClass, StringComparison.OrdinalIgnoreCase)
        || className.StartsWith("Chrome_WidgetWin_", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// The window classes posted input goes to: the measured ones (Chromium's
    /// render widget and its Chrome_WidgetWin_* frames, Notepad's
    /// RichEditD2DPT and the RichEdit family, MFC, Qt and WinForms windows)
    /// and the plain Edit control.
    /// Anything else gets real input: common controls such as buttons, list
    /// and tree views act on clicks through GetMessagePos (the user's real
    /// cursor), a combo box dropdown takes mouse capture, and WPF, UWP /
    /// WinUI / XAML islands, Java, Flutter, SDL, games reading raw input
    /// or custom controls may drop posted input without a trace. Window
    /// class names are case-insensitive.
    /// </summary>
    public static bool AcceptsPostedInput(string className, bool toolkits = false)
    {
        if (className.Length == 0) return false;
        if (toolkits && (DrawsItself(className) || IsPlainEdit(className))) return true;
        if (IsChromiumWidget(className)) return true;
        if (className.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase)) return true; // RichEdit20W, RICHEDIT50W, RichEditD2DPT
        return string.Equals(className, "Edit", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// The windows MFC (frames, views, a program's own) and Qt (`Qt6121QWindowIcon`, `Qt5QWindow...`)
    /// draw themselves. Measured covered by another window: they take every
    /// click, the wheel and keys from the message, at the point it names. The
    /// standard controls inside an MFC window have classes of their own.
    /// </summary>
    public static bool TakesPostedClicks(string className)
    {
        if (className.StartsWith("AfxFrameOrView", StringComparison.OrdinalIgnoreCase) || className.StartsWith("AfxMDIFrame", StringComparison.OrdinalIgnoreCase)
            || className.StartsWith("AfxWnd", StringComparison.OrdinalIgnoreCase)) return true;
        // A program's own window: Afx:<module address>:... A control bar,
        // toolbar or ribbon has a name there (Afx:ToolBar:...): not measured.
        if (className.StartsWith("Afx:", StringComparison.OrdinalIgnoreCase))
        {
            var module = className.AsSpan(4);
            int colon = module.IndexOf(':');
            if (colon >= 0) module = module[..colon];
            return module.Length > 0 && module.IndexOfAnyExcept("0123456789abcdefABCDEF") < 0;
        }
        if (!className.StartsWith("Qt", StringComparison.OrdinalIgnoreCase)) return false;
        int i = 2;
        while (i < className.Length && char.IsAsciiDigit(className[i])) i++;
        return className.AsSpan(i).StartsWith("QWindow", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// A dialog itself (#32770, which is also what a program made of a single
    /// dialog is) and a Static in it that the program made clickable.
    /// Measured covered: every click arrives at the point, and the wheel on
    /// the dialog. Keys do not (the dialog takes them for its controls).
    /// </summary>
    public static bool IsDialogSurface(string className) => className == "#32770" || string.Equals(className, "Static", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Windows' own controls and WPF: known not to take posted clicks. The
    /// controls act at the person's real pointer (GetMessagePos), WPF drops
    /// them, so `tryBackground` does not reach them either.
    /// </summary>
    public static bool KnownNotToTakePosts(string className)
    {
        className = BaseClass(className);
        return className.StartsWith("Sys", StringComparison.OrdinalIgnoreCase)
            || className.StartsWith("HwndWrapper[", StringComparison.OrdinalIgnoreCase)
            || className.ToUpperInvariant() is "BUTTON" or "LISTBOX" or "COMBOBOX" or "COMBOLBOX" or "COMBOBOXEX32" or "SCROLLBAR" or "TOOLBARWINDOW32" or "#32768";
    }

    /// <summary>WinForms registers Windows' controls as WindowsForms10.&lt;class&gt;.app...: the class behind that name.</summary>
    private static string BaseClass(string className)
    {
        const string winForms = "WindowsForms10.";
        if (!className.StartsWith(winForms, StringComparison.OrdinalIgnoreCase)) return className;
        int end = className.IndexOf(".app.", StringComparison.OrdinalIgnoreCase);
        return end > winForms.Length ? className[winForms.Length..end] : className[winForms.Length..];
    }

    /// <summary>Main passes these on to the agent by the words "only by a real click" (ComputerService), so they say what works.</summary>
    public static string RowNeedsRealClick(string listClassName, bool leftButton) =>
        BaseClass(listClassName).Equals("ComboLBox", StringComparison.OrdinalIgnoreCase) ? ComboEntry
        : leftButton ? RowCanBeOpened
        : "a row of this list is right-clicked only by a real click; ask the user to do it or to let you bring the window to the front";

    public const string ComboEntry =
        "an entry of an open combo box is chosen only by a real click; ask the user to choose it or to let you bring the window to the front";

    public const string RowCanBeOpened =
        "a row of this list is chosen only by a real click; clickCount: 2 opens it while its window is in front, and to choose it ask the user to click it or to let you bring the window to the front";

    /// <summary>
    /// The list of files in Explorer and in the open and save dialogs: Invoke
    /// opens the item (measured: a folder). SelectionItem chooses it there.
    /// </summary>
    public static bool InvokeOpensItem(string listClassName) => listClassName.Equals("DirectUIHWND", StringComparison.OrdinalIgnoreCase);

    /// <summary>These lists number their rows for accessibility: the third row stays "the third row" when a new one comes on top. The same lists as InvokeIsDoubleClick.</summary>
    public static bool RowsAreKnownByPlace(string listClassName) => InvokeIsDoubleClick(listClassName);

    /// <summary>
    /// How far into a list view's row the click goes: past the check box, if
    /// there is one, onto the icon or the label. By the DPI of the screen, not
    /// of the window: a program that knows nothing of scaling says 96, and
    /// Windows stretches what it draws. 0 (could not be read) counts as 96.
    /// </summary>
    public static double RowStart(bool checkBoxes, uint screenDpi) => (checkBoxes ? 28 : 8) * (screenDpi == 0 ? 96 : screenDpi) / 96.0;

    public static bool IsListView(string className) => BaseClass(className).Equals("SysListView32", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Lists whose rows take Invoke for a double click (measured in MFC and
    /// WinForms programs: "chosen, click, double click, activate"), which opens
    /// the row in many programs. SelectionItem is no way out: a list box
    /// changes without telling its program. So a click there is a real one.
    /// `ComboLBox` is the opened list of a combo box.
    /// </summary>
    public static bool InvokeIsDoubleClick(string listClassName) =>
        BaseClass(listClassName).ToUpperInvariant() is "LISTBOX" or "COMBOLBOX" or "SYSLISTVIEW32";

    /// <summary>A window of a measured toolkit (docs: Toolkit windows).</summary>
    public static bool DrawsItself(string className) => TakesPostedClicks(className) || IsWinFormsWindow(className) || IsDialogSurface(className);

    /// <summary>The agent asked for it, and nothing is known against this class.</summary>
    public static bool Tries(BackgroundRequest r, string className) =>
        r.TryUnknown && className.Length > 0 && !KnownNotToTakePosts(className) && (!AcceptsPostedInput(className, toolkits: true) || IsWinFormsWindow(className));

    /// <summary>Whether posted clicks go to a target window of this class at all; the receiver at the point is checked on its own (Plan).</summary>
    public static bool TakesClicks(BackgroundAllowance allow, string className) =>
        IsChromiumWidget(className) || (allow.Toolkits && DrawsItself(className)) || (allow.Unknown && !AcceptsPostedInput(className, toolkits: true) && Unmeasured(className) == BackgroundRefusal.UnknownFramework);

    /// <summary>Why a class posted input does not go to is refused: nobody measured it (`tryBackground` may help), or it is known not to work.</summary>
    public static BackgroundRefusal Unmeasured(string className) =>
        className.Length == 0 || KnownNotToTakePosts(className) ? BackgroundRefusal.UnsupportedFramework : BackgroundRefusal.UnknownFramework;

    /// <summary>
    /// Whether a posted click on a field is enough to type after it, where
    /// UIA does not confirm the focus: these windows hold their fields
    /// without a window of their own, and report focus only while in front.
    /// The field must still be at the point, and its value is read back.
    /// </summary>
    public static bool ClickGivesFocus(BackgroundRequest r, string className) => (r.Toolkits && TakesPostedClicks(className)) || Tries(r, className);

    /// <summary>
    /// One window for the whole content, so keys go to it even while the
    /// thread reports no focused window (it does not while in the background).
    /// </summary>
    public static bool IsSingleWindow(BackgroundRequest r, string className) => r.Toolkits && TakesPostedClicks(className) && className.StartsWith("Qt", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Where a shortcut works in the background: the helper shares the
    /// window's key state while it posts (measured covered). Only posted, a
    /// shortcut types its letter, so it is never sent that way.
    /// </summary>
    public static bool TakesChords(BackgroundRequest r, string className) =>
        (r.Toolkits && (TakesPostedClicks(className) || IsWinFormsWindow(className))) || Tries(r, className);

    /// <summary>
    /// A window WinForms draws itself (a form, a panel, a control of the
    /// app's own). Measured covered: keys, shortcuts and the wheel work, but a
    /// double click never arrived (WinForms asks which window is really at the
    /// point), so mouse clicks are not posted to it.
    /// </summary>
    public static bool IsWinFormsWindow(string className) =>
        className.StartsWith("WindowsForms10.Window.", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// The window classes a posted vertical wheel goes to: only those it was
    /// measured to scroll while covered, with nothing taken from the user:
    /// the plain Edit, RichEdit20W and RICHEDIT50W. Chromium and Electron
    /// ignore it while covered (0/6 each). RichEditD2DPT (Notepad's own
    /// RichEdit, not a system class) was not measured, and a control that
    /// ignored the wheel would end unverified where real input would have
    /// scrolled, so it keeps real input.
    /// </summary>
    public static bool AcceptsPostedWheel(string className, bool toolkits = false) =>
        (toolkits && IsPlainEdit(className))
        || string.Equals(className, "Edit", StringComparison.OrdinalIgnoreCase)
        || string.Equals(className, "RichEdit20W", StringComparison.OrdinalIgnoreCase)
        || string.Equals(className, "RICHEDIT50W", StringComparison.OrdinalIgnoreCase);

    /// <summary>ES_MULTILINE (Edit and RichEdit).</summary>
    public const uint EsMultiline = 0x0004;

    /// <summary>ES_PASSWORD: an Edit control that masks what is typed.</summary>
    public const uint EsPassword = 0x0020;

    /// <summary>
    /// The plain Win32 Edit control, or a WinForms text box, which is one under
    /// a class name of its own. UIA reports its keyboard focus only while
    /// its window is in front, so in the background its focus is read from
    /// its own thread (GetGUIThreadInfo's hwndFocus).
    /// </summary>
    public static bool IsPlainEdit(string className) => string.Equals(className, "Edit", StringComparison.OrdinalIgnoreCase)
        || IsWinFormsTextBox(className);

    public static bool IsWinFormsTextBox(string className) => className.StartsWith("WindowsForms10.EDIT.", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Whether the clicked field has keyboard focus: UIA says so (the system's
    /// focused element or the field's HasKeyboardFocus), or, for a plain Edit
    /// only, its thread's focused window is the receiver itself. Null when
    /// UIA could not be read and the thread does not confirm it.
    /// </summary>
    public static bool? FieldFocused(bool? uia, string receiverClass, nint threadFocus, nint receiver)
    {
        if (uia == true) return true;
        if (IsPlainEdit(receiverClass) && receiver != 0 && threadFocus == receiver) return true;
        return uia;
    }

    /// <summary>
    /// A plain Edit is secret when its UIA element is (or may be) a password
    /// field or its window has ES_PASSWORD. A style that could not be read
    /// (null) counts as secret.
    /// </summary>
    public static bool EditSecret(bool uiaSecret, uint? style) => uiaSecret || style is not { } s || (s & EsPassword) != 0;

    /// <summary>
    /// Posted coordinates are read in the receiver's own DPI: a window that is
    /// DPI-unaware, or system-aware on a monitor of another DPI, would read
    /// the helper's physical pixels as logical ones and the click would land
    /// on another control. Only equal DPIs (both known) are posted.
    /// </summary>
    public static bool DpiMatches(uint windowDpi, uint monitorDpi) => windowDpi != 0 && windowDpi == monitorDpi;

    /// <summary>
    /// Text a single focus check cannot cover: a Tab (or any other control
    /// character) can move focus (the next DOM field, IsDialogMessage) so the
    /// rest would land somewhere unchecked, maybe a password field. Only one
    /// trailing newline (Enter at the end) is allowed.
    /// </summary>
    public static bool MovesFocus(string text)
    {
        var body = text;
        if (body.EndsWith("\r\n", StringComparison.Ordinal)) body = body[..^2];
        else if (body.EndsWith('\n') || body.EndsWith('\r')) body = body[..^1];
        foreach (var c in body)
        {
            if (char.IsControl(c)) return true;
        }
        return false;
    }

    /// <summary>
    /// What the action asks for that is never posted, whatever the target:
    /// messages carry no keyboard state (modifiers, chords), the middle
    /// button, a right double click and a horizontal wheel were not measured,
    /// and text that can move focus needs the per-chunk check of real input.
    /// A right click and a double or triple left click pass here, and Plan
    /// posts them only to a Chromium or Electron window (ClickNeedsChromium).
    /// </summary>
    public static BackgroundRefusal ActionRefusal(BackgroundRequest r)
    {
        switch (r.Action)
        {
            case InputAction.Scroll when r.Horizontal:
                return BackgroundRefusal.Scroll;
            case InputAction.Click:
                if (r.Button is not (0 or 1)) return BackgroundRefusal.Button;
                if (r.Modifiers > 0) return BackgroundRefusal.Modifiers;
                if (r.ClickCount is < 1 or > 3 || (r.Button == 1 && r.ClickCount != 1)) return BackgroundRefusal.MultiClick;
                return BackgroundRefusal.None;
            case InputAction.Hotkey when r.Modifiers > 0 && !r.CtrlShiftOnly:
                return BackgroundRefusal.Chord;
            case InputAction.Type when r.Text != null && MovesFocus(r.Text):
                return BackgroundRefusal.FocusMovingText;
            default:
                return BackgroundRefusal.None;
        }
    }

    /// <summary>
    /// A click other than a single left one (a right click, a double or
    /// triple left click): posted only to a Chromium or Electron window, where
    /// it was measured on a covered window. Other windows build a double
    /// click from the user's real cursor and clock (GetMessagePos,
    /// GetMessageTime) or open a menu at the real cursor, so they take real
    /// input. Refused with the reason ActionRefusal would have given.
    /// </summary>
    public static BackgroundRefusal ClickNeedsChromium(BackgroundRequest r, string receiverClass)
    {
        if (Tries(r, receiverClass)) return BackgroundRefusal.None;
        if (r.Toolkits && DrawsItself(receiverClass)) return r.Button == 0 || r.TryUnknown ? BackgroundRefusal.None : BackgroundRefusal.MenuAtPointer;
        if (r.Action != InputAction.Click || (r.Button == 0 && r.ClickCount == 1) || IsChromiumWidget(receiverClass)) return BackgroundRefusal.None;
        return r.Button != 0 ? BackgroundRefusal.Button : BackgroundRefusal.MultiClick;
    }

    /// <summary>The refusals ActionRefusal gives: what the action asks for, whatever the target.</summary>
    public static bool IsActionRefusal(BackgroundRefusal r) => r is BackgroundRefusal.Scroll or BackgroundRefusal.Button
        or BackgroundRefusal.Modifiers or BackgroundRefusal.MultiClick or BackgroundRefusal.Chord or BackgroundRefusal.FocusMovingText;

    /// <summary>
    /// The refusals every action shares, in order: the target window must be
    /// on screen here (not minimized, visible, on this virtual desktop) and
    /// not elevated (UIPI drops posted messages to it).
    /// </summary>
    public static BackgroundRefusal WindowRefusal(TargetWindowState w)
    {
        if (w.Iconic) return BackgroundRefusal.Minimized;
        if (!w.Visible) return BackgroundRefusal.Hidden;
        if (w.OnCurrentDesktop == false) return BackgroundRefusal.OtherDesktop;
        if (w.Elevated) return BackgroundRefusal.Elevated;
        return BackgroundRefusal.None;
    }

    /// <summary>What a pointer receiver must be (a click, or the click before `type` keys).</summary>
    private static BackgroundRefusal PointerReceiverRefusal(Receiver? r, BackgroundRequest q)
    {
        if (r is { HitTestFailed: true }) return BackgroundRefusal.HitTestFailed;
        if (r is { ChildrenTruncated: true }) return BackgroundRefusal.TooManyChildren;
        if (r is not { } rec || !rec.InTargetProcess) return BackgroundRefusal.NoReceiver;
        if (!DpiMatches(rec.WindowDpi, rec.MonitorDpi)) return BackgroundRefusal.DpiMismatch;
        if (rec.PopupAtPoint) return BackgroundRefusal.PopupAtPoint;
        if (!rec.InClientArea) return BackgroundRefusal.NonClientArea;
        if (Tries(q, rec.ClassName)) return BackgroundRefusal.None;
        if (!AcceptsPostedInput(rec.ClassName, q.Toolkits)) return Unmeasured(rec.ClassName);
        if (IsDialogSurface(rec.ClassName) && q.Action == InputAction.Type) return BackgroundRefusal.UnsupportedFramework;
        if (IsWinFormsWindow(rec.ClassName) && q.Action != InputAction.Scroll && !(q.Action == InputAction.Click && rec.Uncovered)) return BackgroundRefusal.CoveredWinForms;
        return BackgroundRefusal.None;
    }

    /// <summary>Whether and how to post `request` to `receiver`: the action first, then the window, then the receiver.</summary>
    public static BackgroundPlan Plan(TargetWindowState window, BackgroundRequest request, Receiver? receiver)
    {
        var refusal = ActionRefusal(request);
        if (refusal != BackgroundRefusal.None) return BackgroundPlan.Refuse(refusal);
        refusal = WindowRefusal(window);
        if (refusal != BackgroundRefusal.None) return BackgroundPlan.Refuse(refusal);
        switch (request.Action)
        {
            case InputAction.Click:
                refusal = PointerReceiverRefusal(receiver, request);
                if (refusal == BackgroundRefusal.None) refusal = ClickNeedsChromium(request, receiver!.Value.ClassName);
                return refusal != BackgroundRefusal.None ? BackgroundPlan.Refuse(refusal) : new(BackgroundRefusal.None, true, false);
            case InputAction.Scroll:
                // The wheel goes where a click at the point would, with the
                // same checks; its notches are the plan's pointer step.
                refusal = PointerReceiverRefusal(receiver, request);
                if (refusal != BackgroundRefusal.None) return BackgroundPlan.Refuse(refusal);
                // These draw and scroll themselves: there is no position to read.
                if (TakesChords(request, receiver!.Value.ClassName) || receiver.Value.ClassName == "#32770") return new(BackgroundRefusal.None, true, false);
                if (!AcceptsPostedWheel(receiver!.Value.ClassName, request.Toolkits) || !receiver.Value.Multiline) return BackgroundPlan.Refuse(BackgroundRefusal.WheelUnsupported);
                if (receiver.Value.ScrollUnread) return BackgroundPlan.Refuse(BackgroundRefusal.NotAnswering);
                return new(BackgroundRefusal.None, true, false);
            case InputAction.Type when request.HasField:
                // The field is clicked first, always: Chromium drops posted
                // keys that no posted click preceded, and for any other app it
                // moves focus inside the target without UIA SetFocus (which
                // can raise the window).
                refusal = PointerReceiverRefusal(receiver, request);
                if (refusal != BackgroundRefusal.None) return BackgroundPlan.Refuse(refusal);
                if (receiver!.Value.Secret) return BackgroundPlan.Refuse(BackgroundRefusal.SecretField);
                return new(BackgroundRefusal.None, true, true);
            default:
                // Keys into whatever the target thread has focused.
                if (receiver is not { } r) return BackgroundPlan.Refuse(BackgroundRefusal.NoFocusedControl);
                if (!r.InTargetProcess) return BackgroundPlan.Refuse(BackgroundRefusal.NoFocusedControl);
                if (!AcceptsPostedInput(r.ClassName, toolkits: true) && !Tries(request, r.ClassName)) return BackgroundPlan.Refuse(Unmeasured(r.ClassName));
                if (request.Modifiers > 0 && !TakesChords(request, r.ClassName) && !(request.Toolkits && IsWinFormsTextBox(r.ClassName))) return BackgroundPlan.Refuse(BackgroundRefusal.Chord);
                if (TakesChords(request, r.ClassName)) return r.Secret ? BackgroundPlan.Refuse(BackgroundRefusal.SecretField) : new(BackgroundRefusal.None, false, true);
                if (IsChromiumWidget(r.ClassName)) return BackgroundPlan.Refuse(BackgroundRefusal.ChromiumNeedsClick);
                if (!AcceptsPostedInput(r.ClassName, request.Toolkits)) return BackgroundPlan.Refuse(Unmeasured(r.ClassName));
                if (!r.TextControl) return BackgroundPlan.Refuse(BackgroundRefusal.NotATextControl);
                if (r.Secret) return BackgroundPlan.Refuse(BackgroundRefusal.SecretField);
                return new(BackgroundRefusal.None, false, true);
        }
    }

    /// <summary>
    /// Runs a plan in the fixed order (see the top of this file). Nothing
    /// posted counts as a refusal, so the caller may fall back. With a field,
    /// its focus is read before the click (an old focus must not pass for
    /// the click's), and after the click it must report focus and still cover
    /// the clicked point (a plain Edit must also still be its thread's focused
    /// window right before the keys); otherwise no key is posted and there is no
    /// fallback. Keys without a click are posted only while the focused
    /// window is still the receiver; otherwise nothing is posted.
    /// </summary>
    public static BackgroundOutcome Execute(BackgroundPlan plan, BackgroundSteps steps)
    {
        if (plan.Refused) return BackgroundOutcome.Refused(plan.Refusal);
        int posted = 0;
        bool focusBefore = plan.ClickFirst && plan.Keys && steps.FocusBeforeClick != null && steps.FocusBeforeClick();
        if (plan.ClickFirst)
        {
            posted = steps.Click!();
            if (posted == 0) return BackgroundOutcome.Refused(BackgroundRefusal.NothingPosted);
        }
        if (plan.Keys)
        {
            if (plan.ClickFirst)
            {
                var field = steps.FieldAfterClick!(focusBefore);
                if (!field.Focused) return Stopped(BackgroundStop.FocusUnconfirmed, steps);
                if (!field.AtPoint) return Stopped(BackgroundStop.FieldMoved, steps);
                if (steps.ClickedReceiverFocused != null && !steps.ClickedReceiverFocused()) return Stopped(BackgroundStop.FocusUnconfirmed, steps);
            }
            else if (steps.ReceiverStill != null && !steps.ReceiverStill())
            {
                return BackgroundOutcome.Refused(BackgroundRefusal.FocusMoved);
            }
            int keys = steps.Keys!();
            if (keys == 0)
            {
                if (posted == 0) return BackgroundOutcome.Refused(BackgroundRefusal.NothingPosted);
                return Stopped(BackgroundStop.KeysNotPosted, steps);
            }
        }
        bool confirmed = steps.ReadBack();
        bool ours = steps.Probe().Ours;
        bool verified = confirmed && !ours;
        return new(verified ? Disposition.Delivered : Disposition.DeliveredUnverified, false, verified, ours, BackgroundRefusal.None);
    }

    /// <summary>
    /// Whether a UIA action-pattern call (the click ladder's Invoke, Toggle,
    /// SelectionItem or ExpandCollapse, or setValue's Value) may be made now.
    /// Each of them brought a covered target window to the front, with
    /// WinForms and with Electron, so it is foreground input. Under
    /// `foreground: 'refuse'` main holds no foreground lease, so none is made
    /// unless the target already is the foreground window (then it cannot
    /// take the front from anyone). Otherwise the action answers
    /// needs_foreground before the call, and main re-sends it under the
    /// lease. The click is not posted instead, since a posted click lands on
    /// whatever is at the element's point and the pattern call presses
    /// exactly that element, except on a Chromium or Electron window when
    /// the page's own hit test at that point is the element
    /// (PostInsteadOfPattern, HitPathReaches).
    /// </summary>
    public static bool PatternCallAllowed(bool refuseForeground, bool targetInFront) => !refuseForeground || targetInFront;

    /// <summary>
    /// Whether the click ladder first tries LegacyIAccessible DoDefaultAction:
    /// only where every other pattern call would answer needs_foreground, that
    /// is under `refuse` with the target not in front. Measured on Windows 11
    /// (WinForms, Electron, Chrome, Calculator) with the target covered:
    /// DoDefaultAction never took the foreground, while Invoke, Toggle,
    /// SelectionItem, ExpandCollapse, Scroll and UIA SetFocus each did.
    /// </summary>
    public static bool DefaultActionFirst(bool refuseForeground, bool targetInFront) => refuseForeground && !targetInFront;

    /// <summary>
    /// Whether an element's default action is a press: a button, hyperlink,
    /// menu item, check box or radio button with a non-empty default action.
    /// A list, tree or data item's default action is often the double-click
    /// action, which opens things, so those never take this rung.
    /// </summary>
    public static bool DefaultActionIsPress(int controlType, string? defaultAction) =>
        !string.IsNullOrWhiteSpace(defaultAction) && controlType is ButtonType or CheckBoxType or HyperlinkType or MenuItemType or RadioButtonType;

    private const int ButtonType = 50000, CheckBoxType = 50002, HyperlinkType = 50005, MenuItemType = 50011, RadioButtonType = 50013;

    /// <summary>
    /// Whether an index click on an element with a ladder pattern may be
    /// posted at the element's point instead of failing the way `why` says:
    /// only under `refuse`, with the target not in front, nothing sent during
    /// the action (DoDefaultAction certainly did not run, or did not apply),
    /// and a target window that takes posted clicks (TakesClicks): a Chromium
    /// or Electron one, where a posted click is measured to land on a covered
    /// window, fully covered included, without taking the front or the
    /// cursor, or a toolkit or unmeasured one where the request allows it. Two refusals qualify: a pattern call
    /// that would raise the window (needs_foreground), and an element of the
    /// target process whose accessibility parents no longer reach the target
    /// window, which is what Chromium does to a fully covered window's page
    /// (it answered element_stale before). The caller also proves with the
    /// page's or window's own hit test (HitPathReaches) that the point lands on the
    /// element.
    /// </summary>
    public static bool PostInsteadOfPattern(PatternRefusal why, bool refuseForeground, bool targetInFront, bool takesPostedClicks, bool sentDuringAction) =>
        why != PatternRefusal.Other && refuseForeground && !targetInFront && takesPostedClicks && !sentDuringAction;

    /// <summary>
    /// An approximate hit test over any accessibility tree, after Chromium's
    /// own (BrowserAccessibility's ApproximateHitTest): from `root` down, the
    /// one child whose frame contains the point. True when that path passes
    /// through `target`, so a click at the point lands on it or inside it;
    /// false when no child at some level contains the point; null when it
    /// cannot tell. Tree order is not paint order (z-index can put an earlier
    /// sibling above a later one), so two or more children of one node that
    /// both contain the point prove nothing either way: null. So does a failed
    /// read, the depth limit or the budget: every child read and every frame
    /// read counts against `maxNodes`. `root` must contain the point (the
    /// caller checks).
    /// </summary>
    public static bool? HitPathReaches<T>(T root, T target, Func<T, IReadOnlyList<T>?> children, Func<T, bool?> containsPoint,
        Func<T, T, bool?> same, int maxNodes = 4000, int maxDepth = 64)
    {
        var node = root;
        int seen = 0;
        for (int depth = 0; depth <= maxDepth; depth++)
        {
            switch (same(node, target))
            {
                case null: return null;
                case true: return true;
            }
            var kids = children(node);
            if (kids == null) return null;
            seen += kids.Count;
            if (seen > maxNodes) return null;
            T? hit = default;
            int hits = 0;
            foreach (var kid in kids)
            {
                if (++seen > maxNodes) return null;
                switch (containsPoint(kid))
                {
                    case null: return null;
                    case true:
                        if (++hits > 1) return null;
                        hit = kid;
                        break;
                }
            }
            if (hits == 0) return false;
            node = hit!;
        }
        return null;
    }

    /// <summary>
    /// After the background attempt. `refuseForeground`: main sent
    /// `foreground: 'refuse'`. `sentDuringAction`: the helper's sent counter
    /// moved since the action began. needs_foreground is answered only when
    /// nothing at all went out (the protocol's rule); a stop after posting
    /// started is never turned into it.
    /// </summary>
    public static AfterAttempt Next(BackgroundOutcome outcome, bool refuseForeground, bool sentDuringAction)
    {
        if (!outcome.FallBack) return AfterAttempt.UseResult;
        if (sentDuringAction) return AfterAttempt.EndUnverified;
        return refuseForeground ? AfterAttempt.NeedsForeground : AfterAttempt.RealInput;
    }

    private static BackgroundOutcome Stopped(BackgroundStop stop, BackgroundSteps steps) =>
        new(Disposition.DeliveredUnverified, false, false, steps.Probe().Ours, BackgroundRefusal.None, stop);

    /// <summary>
    /// The child a real click hits among `zOrder` (topmost first): the first
    /// one that is visible, enabled, not WS_EX_TRANSPARENT, contains the point,
    /// and does not answer WM_NCHITTEST with HTTRANSPARENT (a group box lets
    /// the click through to the sibling behind it). -1 when none does; null
    /// when a hit test went unanswered (then nothing is posted).
    /// </summary>
    public static int? HitChild(IReadOnlyList<ChildWindow> zOrder, Func<int, HitTest> hitTest)
    {
        for (int i = 0; i < zOrder.Count; i++)
        {
            var c = zOrder[i];
            if (!c.Visible || !c.Enabled || c.Transparent || !c.ContainsPoint) continue;
            switch (hitTest(i))
            {
                case HitTest.Hit: return i;
                case HitTest.Failed: return null;
            }
        }
        return -1;
    }

    /// <summary>
    /// Whether a top-level window of the target process lies over the point
    /// as a popup would, whatever the screen z-order (another app may cover
    /// it): a menu, a window the target owns (a dropdown, a dialog), or a
    /// tool window (tooltips, unowned popups).
    /// </summary>
    public static bool BlocksPoint(TopLevelWindow w) =>
        !w.IsTarget && w.Visible && w.ContainsPoint && (w.IsMenu || w.OwnedByTarget || w.ToolWindow);

    /// <summary>
    /// After `messages[failed]` was not taken: what to post to undo what the
    /// messages before it pressed. A key-down whose key-up failed gets the
    /// key-up again; a button-down whose button-up failed gets the button-up
    /// again and WM_CANCELMODE (ends a capture or a drag the app started).
    /// </summary>
    public static List<PostedMessage> Repair(IReadOnlyList<PostedMessage> messages, int failed)
    {
        if (failed <= 0 || failed >= messages.Count) return [];
        var before = messages[failed - 1];
        var m = messages[failed];
        if (before.Msg == WmKeyDown && m.Msg == WmKeyUp) return [m];
        if (before.Msg is WmLButtonDown or WmLButtonDblClk && m.Msg == WmLButtonUp) return [m, new(WmCancelMode, 0, 0)];
        if (before.Msg == WmRButtonDown && m.Msg == WmRButtonUp) return [m, new(WmCancelMode, 0, 0)];
        return [];
    }

    /// <summary>
    /// Posts `messages` in order. Before each one the receiver must still be
    /// the window that was resolved (same handle, process and thread: a
    /// handle can be reused, and Chromium recreates its widgets).
    ///   - Changed before the first: nothing posted (clean not_delivered).
    ///   - Changed later: stop. No repair: the window that took the downs is
    ///     gone, and its handle may now be another app's.
    ///   - A post Windows refuses: the first means nothing posted; a later
    ///     one stops after Repair (each repair post re-checks the receiver).
    /// </summary>
    public static PostRun PostSequence(IReadOnlyList<PostedMessage> messages, Func<bool> receiverValid, Func<PostedMessage, bool> post)
    {
        for (int i = 0; i < messages.Count; i++)
        {
            if (!receiverValid()) return new(i == 0 ? PostEnd.NothingPosted : PostEnd.ReceiverChanged, i);
            if (post(messages[i])) continue;
            if (i == 0) return new(PostEnd.NothingPosted, 0);
            foreach (var r in Repair(messages, i))
            {
                if (!receiverValid()) break;
                post(r);
            }
            return new(PostEnd.Refused, i);
        }
        return new(PostEnd.Done, messages.Count);
    }

    /// <summary>Text for a refusal, used in notes and logs.</summary>
    public static string Describe(BackgroundRefusal r) => r switch
    {
        BackgroundRefusal.Minimized => "the target window is minimized",
        BackgroundRefusal.Hidden => "the target window is hidden",
        BackgroundRefusal.OtherDesktop => "the target window is on another virtual desktop",
        BackgroundRefusal.Elevated => "the target runs at a higher integrity level",
        BackgroundRefusal.Modifiers => "posted clicks cannot carry modifier keys",
        BackgroundRefusal.Button => "only a left click is posted, and a right click only to a Chromium-based, MFC or Qt window",
        BackgroundRefusal.MultiClick => "only a single click is posted, and a double or triple click only to a Chromium-based, MFC or Qt window",
        BackgroundRefusal.Scroll => "a horizontal wheel is not posted",
        BackgroundRefusal.Chord => "a shortcut with Alt or the Windows key, or one for this window, is not sent in the background",
        BackgroundRefusal.ChordInFront => "the app shares its keyboard with the window in front, so a background shortcut would hold down the user's keys too",
        BackgroundRefusal.ChordNotAnswering => "the app did not answer in time for a shortcut",
        BackgroundRefusal.MenuAtPointer => "many programs of this kind open their menu at the user's real pointer, over their work; tryBackground: true sends the right click anyway",
        BackgroundRefusal.CoveredWinForms => "this window acts on a click only where nothing covers it; tryBackground: true sends it anyway",
        BackgroundRefusal.SelectionUnread => "the text box did not tell where its caret is",
        BackgroundRefusal.FieldNotFocusable => "the field is disabled or takes no keyboard focus",
        // Main passes a text on to the agent when it names the field (ComputerService).
        BackgroundRefusal.UnknownFramework => "wmux does not know whether that window takes background input; tryBackground: true tries it",
        BackgroundRefusal.FocusMovingText => "the text has a Tab or another control character that can move focus",
        BackgroundRefusal.NoReceiver => "no window of the target process is at that point",
        BackgroundRefusal.HitTestFailed => "a window at that point did not answer a hit test in time",
        BackgroundRefusal.TooManyChildren => "a window at that point has more child windows than wmux reads",
        BackgroundRefusal.DpiMismatch => "the window at that point does not use the monitor's DPI, so posted coordinates would land elsewhere",
        BackgroundRefusal.FocusMoved => "focus moved to another window of the target before the keys were posted",
        BackgroundRefusal.NonClientArea => "the point is on a window frame or scroll bar",
        BackgroundRefusal.NoFocusedControl => "the target has no focused control to post keys to",
        BackgroundRefusal.PopupAtPoint => "a popup or menu of the target is at that point",
        BackgroundRefusal.UnsupportedFramework => "that window is not one posted input is known to work with",
        BackgroundRefusal.WheelUnsupported => "a posted wheel is known to scroll only multiline Edit and RichEdit controls",
        BackgroundRefusal.NotAnswering => "the control at that point did not answer in time",
        BackgroundRefusal.ChromiumNeedsClick => "a Chromium-based app takes posted keys only after a posted click; pass the field's index",
        BackgroundRefusal.NotATextControl => "the focused control is not a plain text control",
        BackgroundRefusal.SecretField => "the field is a password field, or wmux could not tell",
        BackgroundRefusal.NothingPosted => "Windows did not accept the posted message",
        _ => "",
    };

    // MARK: Messages

    /// <summary>MAKELPARAM of two coordinates, each a signed 16-bit value.</summary>
    public static nint PointLParam(int x, int y) => (nint)(uint)((ushort)(short)x | ((uint)(ushort)(short)y << 16));

    /// <summary>A single left click at a client point of the receiver: a move, then button down and up.</summary>
    public static List<PostedMessage> Click(int clientX, int clientY) => Click(clientX, clientY, 0, 1);

    /// <summary>
    /// A click at a client point of the receiver: a move, then a down and an
    /// up per click, as Windows sends them for a real click. Left: the second
    /// down is WM_LBUTTONDBLCLK and a third is WM_LBUTTONDOWN again. Right
    /// (button 1): WM_RBUTTONDOWN and WM_RBUTTONUP, once.
    /// </summary>
    public static List<PostedMessage> Click(int clientX, int clientY, int button, int count)
    {
        var at = PointLParam(clientX, clientY);
        var list = new List<PostedMessage> { new(WmMouseMove, 0, at) };
        if (button == 1)
        {
            list.Add(new(WmRButtonDown, MkRButton, at));
            list.Add(new(WmRButtonUp, 0, at));
            return list;
        }
        for (int i = 1; i <= count; i++)
        {
            list.Add(new(i == 2 ? WmLButtonDblClk : WmLButtonDown, MkLButton, at));
            list.Add(new(WmLButtonUp, 0, at));
        }
        return list;
    }

    /// <summary>
    /// `notches` vertical wheel notches at a screen point, one WM_MOUSEWHEEL
    /// each: WHEEL_DELTA up (positive) or down in the high word of wParam, no
    /// key or button state in its low word, and the point in screen
    /// coordinates (the wheel's lParam, unlike a click's).
    /// </summary>
    public static List<PostedMessage> Wheel(int screenX, int screenY, int notches, bool up)
    {
        var wParam = (nuint)((uint)(ushort)(short)(up ? WheelDelta : -WheelDelta) << 16);
        var at = PointLParam(screenX, screenY);
        var list = new List<PostedMessage>(notches);
        for (int n = 0; n < notches; n++) list.Add(new(WmMouseWheel, wParam, at));
        return list;
    }

    /// <summary>
    /// The wheel's read-back: the control's first visible line moved the way
    /// it turned (up: an earlier line) and its text kept its line count, so
    /// the move is not a log that grew and scrolled by itself. Unread on
    /// either side, or not moved (already at the end), is not confirmed.
    /// </summary>
    public static bool WheelScrolled(ScrollPosition before, ScrollPosition after, bool up) =>
        before.FirstLine is { } b && after.FirstLine is { } a && (up ? a < b : a > b)
        && before.LineCount is { } nb && after.LineCount == nb;

    /// <summary>
    /// WM_KEYDOWN / WM_KEYUP lParam: repeat count 1, the scan code in bits
    /// 16-23, the extended flag in bit 24; a key-up also sets the previous
    /// state and transition bits (30 and 31).
    /// </summary>
    public static nint KeyLParam(uint scanCode, bool extended, bool up)
    {
        uint l = 1u | ((scanCode & 0xFF) << 16);
        if (extended) l |= 1u << 24;
        if (up) l |= 0xC0000000u;
        return unchecked((nint)(int)l);
    }

    /// <summary>
    /// A named key: down and up only. The target's own TranslateMessage
    /// makes the WM_CHAR for Enter, Tab or Backspace, so posting one too
    /// would type it twice.
    /// </summary>
    public static List<PostedMessage> Key(ushort vk, uint scanCode, bool extended) =>
    [
        new(WmKeyDown, vk, KeyLParam(scanCode, extended, false)),
        new(WmKeyUp, vk, KeyLParam(scanCode, extended, true)),
    ];

    /// <summary>Text as one WM_CHAR per UTF-16 unit (both halves of a surrogate pair, in order).</summary>
    public static List<PostedMessage> Text(string text)
    {
        var list = new List<PostedMessage>(text.Length);
        foreach (var unit in text) list.Add(new(WmChar, unit, 1));
        return list;
    }
}
