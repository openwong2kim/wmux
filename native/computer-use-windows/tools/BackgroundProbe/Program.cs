// Lets the built helper work in C++ and C# test apps while another window
// covers them and a "person" types into that window. Each step says what the
// app must have understood and which way the input must have gone; the person
// must keep every character and the front. Anything else ends with exit code 1.
//
//   BackgroundProbe <helper.exe> <RunLimited.exe> <C++ apps folder> <work folder>
//
// Run it elevated on a CI runner's desktop: it talks to the helper through
// pipes, which its own reduced token could not create. Everything it starts
// runs through RunLimited, at the integrity level of a normal program.

using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace BackgroundProbe;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        switch (args)
        {
            case ["app-winforms-own", var log]: Apps.WinFormsOwn(log); return 0;
            case ["app-winforms-slow", var log]: Apps.WinFormsSlow("winforms-slow", log, 100, 0); return 0;
            case ["app-winforms-pumps", var log]: Apps.WinFormsSlow("winforms-pumps", log, 0, 100); return 0;
            case ["app-winforms-stuck", var log]: Apps.WinFormsSlow("winforms-stuck", log, 900, 0); return 0;
            case ["app-winforms-text", var log]: Apps.WinFormsText(log); return 0;
            case ["app-winforms-front", var log]: Apps.WinFormsFront(log); return 0;
            case ["person", var report, var stop, var place]: Apps.Person(report, stop, place == "beside", place is "away" or "anytime", place == "ctrl"); return 0;
            case [var helper, var limited, var apps, var work]: return new Probe(helper, limited, apps, work).Run();
            default: Console.Error.WriteLine("usage: BackgroundProbe <helper.exe> <RunLimited.exe> <C++ apps folder> <work folder>"); return 2;
        }
    }
}

/// <summary>How the helper must have sent it: `Posted` as window messages, `Pressed` as an accessibility call. Both leave the front alone.</summary>
internal enum Way { Posted, Pressed }

internal sealed class Probe(string helperExe, string limited, string cppApps, string work)
{
    /// <summary>Shortcuts in the round with Ctrl. The fault it is for hit one in five.</summary>
    private const int Many = 60;
    private const int AnswerMs = 30_000, WindowMs = 30_000, ReactMs = 5_000;
    /// <summary>How long an app gets to show that it understood something it must not have been sent, or got twice.</summary>
    private const int SilenceMs = 300;
    /// <summary>The front must be back this soon after a program took it, and stay.</summary>
    private const int BackMs = 1_000, StayMs = 600;
    /// <summary>The round in which the app takes the front by itself, so that it moves and characters get lost.</summary>
    private const string Taken = "taken";
    /// <summary>The round in which the person also presses Ctrl or Shift now and then, as for Ctrl+C or a capital letter.</summary>
    private const string Ctrl = "ctrl";
    /// <summary>The round under "Only when I'm away": nobody types, and the probe presses a key when the person is to come back.</summary>
    private const string Away = "away";
    private const int AwayMs = 2_000;
    private const string PersonThere = "the person is there";
    /// <summary>The round under "Any time": real clicks into covered apps, and nobody types.</summary>
    private const string AnyTime = "anytime";

    private readonly List<string> failures = [];
    private readonly StringBuilder table = new("| | App | Step | Result | ms |\n| --- | --- | --- | --- | --- |\n");
    private Process helper = null!;
    private Watch watch = null!;
    private int requests;

    public int Run()
    {
        Directory.CreateDirectory(work);
        helper = Process.Start(new ProcessStartInfo(limited, Quote(helperExe)) { RedirectStandardInput = true, RedirectStandardOutput = true, UseShellExecute = false })!;
        Round("covered", ["mfc", "mfc-dialog", "winforms-own", "winforms-text", "win32-message", "win32-cursor"]);
        Round("beside", ["winforms-own"]);
        Round(Taken, ["winforms-own", "winforms-front"]);
        Round(Ctrl, ["mfc", "winforms-own"]);
        Round(AnyTime, ["winforms-own", "winforms-slow", "winforms-pumps", "winforms-stuck"]);
        Round(Away, ["winforms-own", "winforms-front"]);
        helper.StandardInput.Close();
        if (!helper.WaitForExit(10_000)) Fail("the helper did not end when its input closed");
        var verdict = failures.Count == 0 ? "Background input: every step as expected." : $"Background input: {failures.Count} FAILED\n\n" + string.Join("\n", failures.Select(f => $"- {f}"));
        Console.WriteLine($"{table}\n{verdict}");
        if (Environment.GetEnvironmentVariable("GITHUB_STEP_SUMMARY") is { Length: > 0 } summary) File.AppendAllText(summary, $"## Background input in C++ and C# apps\n\n{verdict}\n\n{table}\n");
        return failures.Count == 0 ? 0 : 1;
    }

    private void Fail(string what) => failures.Add(what);

    private static string Quote(string s) => $"\"{s}\"";

    /// <summary>All apps of one round are open, the person types in front of them (or beside), and the steps run one after another.</summary>
    private void Round(string place, string[] names)
    {
        string folder = Path.Combine(work, place), report = Path.Combine(folder, "person.json"), stop = Path.Combine(folder, "stop");
        Directory.CreateDirectory(folder);
        string Log(string name) => Path.Combine(folder, name + ".log");
        foreach (var name in names)
        {
            var command = name switch
            {
                "winforms-own" or "winforms-slow" or "winforms-pumps" or "winforms-stuck" or "winforms-text" or "winforms-front" => $"{Quote(Environment.ProcessPath!)} app-{name} {Quote(Log(name))}",
                "win32-message" or "win32-cursor" => $"{Quote(Path.Combine(cppApps, "win32.exe"))} {Quote(Log(name))} {name["win32-".Length..]}",
                _ => $"{Quote(Path.Combine(cppApps, name + ".exe"))} {Quote(Log(name))}",
            };
            Native.Start($"{Quote(limited)} {command}");
        }
        var windows = new Dictionary<string, nint>();
        foreach (var name in names)
        {
            nint window = 0;
            if (Wait.Until(() => (window = Native.Find($"PROBE {name}")) != 0, WindowMs)) windows[name] = window;
            else Fail($"{place}, {name}: no window");
        }
        Native.Start($"{Quote(limited)} {Quote(Environment.ProcessPath!)} person {Quote(report)} {Quote(stop)} {place}");
        nint person = 0;
        if (!Wait.Until(() => (person = Native.Find("PERSON")) != 0 && Native.GetForegroundWindow() == person, WindowMs)) Fail($"{place}: the person's window did not come to the front, so nothing was tested");
        else
        {
            using (watch = new Watch(person))
            {
                foreach (var (name, window) in windows) Try($"{place}, {name}", () => Steps(new App(this, place, name, window, person, Log(name)), place, name));
            }
            // While the person is there nothing may move, as in the other rounds.
            if (place is Away or AnyTime) watch.Seen.RemoveAll(s => !s.Contains(PersonThere));
            else if (place == Taken) watch.Seen.RemoveAll(s => s.Contains("the front went to"));
            foreach (var seen in watch.Seen) Fail($"{place}: {seen}");
            string still = place switch { Taken => "the pointer never moved", Away => "never moved while the person was there", _ => "never moved" };
            // Under "Any time" both move with each click: ReallyClicks looks where they are afterwards.
            if (place != AnyTime) table.Append($"| {place} | front and pointer | looked at every millisecond | {(watch.Seen.Count == 0 ? still : $"**moved {watch.Seen.Count} times**")} | |\n");
        }

        File.WriteAllText(stop, "");
        if (!Wait.Until(() => File.Exists(report), WindowMs)) Fail($"{place}: no report from the person");
        else
        {
            var saw = JsonSerializer.Deserialize<Apps.Report>(File.ReadAllText(report))!;
            table.Append($"| {place} | person | typed the whole time | {saw.Typed.Length} characters, {(saw.Arrived == saw.Typed ? "all arrived in order" : $"**{saw.Arrived.Length} arrived, or not in order**")} | |\n");
            if (saw.Typed.Length < 50 && place is not (Away or AnyTime)) Fail($"{place}: the person typed only {saw.Typed.Length} characters, too few to prove anything");
            if (saw.Arrived != saw.Typed && place != Taken) Fail($"{place}: the person typed {saw.Typed.Length} characters and got {saw.Arrived.Length}, or in another order");
        }
        foreach (var window in windows.Values) Native.PostMessageW(window, 0x10 /* WM_CLOSE */, 0, 0);
        if (!Wait.Until(() => windows.Values.All(w => !Native.Windows().Contains(w)) && Native.Find("PERSON") == 0, WindowMs)) Fail($"{place}: the test apps did not close");
    }

    private void Try(string what, Action run)
    {
        try
        {
            run();
        }
        catch (Exception e)
        {
            Fail($"{what}: {e.GetType().Name}: {e.Message}");
        }
    }

    private static void Steps(App app, string place, string name)
    {
        const string ask = "tryBackground: true";
        if (place == Ctrl)
        {
            app.ManyShortcuts(name == "mfc");
            return;
        }
        switch (name)
        {
            case "mfc":
                app.UnderAnyTime();
                app.Reacts("click", app.Click(), [$"L {app.At}"], Way.Posted);
                app.Reacts("double click", app.Click(count: 2), [$"L {app.At}", $"D {app.At}"], Way.Posted);
                app.Refused("right click", app.Click("right"), ask);
                app.Reacts("right click, tryBackground", app.Click("right", ask: true), [$"R {app.At}"], Way.Posted);
                app.KeysWheelAndShortcut();
                app.Reacts("button by index", app.ClickIndex("button Press"), ["B"], Way.Pressed);
                break;
            case "mfc-dialog":
                app.UnderAnyTime();
                app.Reacts("click", app.Click(), [$"L {app.At}"], Way.Posted);
                app.Reacts("double click", app.Click(count: 2), [$"L {app.At}", $"D {app.At}"], Way.Posted);
                app.Refused("right click", app.Click("right"), ask);
                app.Reacts("wheel", app.Wheel(), ["W -120", "W -120"], Way.Posted);
                app.Refused("Ctrl+S", app.Shortcut(), "focused control");
                app.Reacts("owner-drawn button by index", app.ClickIndex("button Own"), ["O"], Way.Pressed);
                app.Reacts("clickable Static by index", app.ClickIndex(@"\S.* Label"), ["B"], Way.Posted);
                break;
            case "winforms-own" when place == AnyTime:
                for (int i = 1; i <= 5; i++) app.ReallyClicks($"real click, {i} of 5", $"L {app.At}", $"K {app.At}");
                break;
            case "winforms-stuck": app.TypesMeanwhile(); break;
            case "winforms-slow" or "winforms-pumps":
                // The front and the pointer must wait until it has handled the release.
                for (int i = 1; i <= 3; i++) app.ReallyClicks($"real click into a slow app, {i} of 3", $"L {app.At}", $"K {app.At}", "U");
                break;
            case "winforms-own" when place == Away: app.WhileAway(); break;
            case "winforms-front" when place == Away: app.LeftInFrontWhileAway(); break;
            case "winforms-own" when place == Taken: break; // the other window the person works in
            case "winforms-own" when place == "covered":
                app.UnderAnyTime();
                app.Refused("click", app.Click(), "nothing covers it");
                app.Refused("double click", app.Click(count: 2), "nothing covers it");
                // The last posted click tells the helper where keys go.
                app.Reacts("right click, tryBackground", app.Click("right", ask: true), [$"R {app.At}"], Way.Posted);
                app.KeysWheelAndShortcut();
                break;
            case "winforms-own":
                app.UnderAnyTime();
                app.Reacts("click", app.Click(), [$"L {app.At}", $"K {app.At}"], Way.Posted);
                // WinForms raises MouseDown for the second press as well.
                app.Reacts("double click", app.Click(count: 2), [$"L {app.At}", $"K {app.At}", $"L {app.At}", $"D {app.At}"], Way.Posted);
                app.Refused("right click", app.Click("right"), ask);
                app.KeysWheelAndShortcut();
                break;
            case "winforms-front":
                app.Takes("raises itself", "Raise", back: true);
                app.Takes("opens a dialog after a second", "Dialog", back: true);
                app.Takes("opens a dialog after 2.5 seconds of typing", "Late", back: true);
                app.Takes("opens a window it does not own", "Loose", back: true);
                app.Takes("takes the front twice, 1.2 seconds apart", "Twice", back: true, times: 2);
                app.TakesAfterRefusal("opens a dialog after a refused action", "Late");
                app.Takes("opens a menu", "Menu", back: true);
                app.TakesAfterAltTab("opens a dialog in the same second as the person's Alt+Tab to another window", "Late", 1600, Native.Find("PROBE winforms-own"));
                app.TakesFromItsOtherWindow(Native.Find("PROBE second"));
                app.Takes("raises itself while the person switches windows", "Raise", back: false);
                app.StaysAfterTheNextAction("is where the person went, and the agent goes on");
                break;
            case "winforms-text":
                var full = string.Concat(Enumerable.Repeat("0123456789", 5));
                app.Reacts("type by index", app.TypeIndex("edit Name", full), [.. Growing("", full)], Way.Posted);
                // The click before the text lands in the middle of the full box; the text must still go to its end.
                app.Reacts("type into the full box", app.TypeIndex("edit Name", "abc"), [.. Growing(full, "abc")], Way.Posted);
                app.Reacts("Ctrl+S after typing", app.Shortcut(), ["S"], Way.Posted);
                app.Reacts("button by index", app.ClickIndex("button First"), ["F"], Way.Pressed);
                break;
            case "win32-message":
                app.UnderAnyTime();
                app.Refused("click", app.Click(), ask);
                app.Refused("Ctrl+S", app.Shortcut(), ask);
                app.Reacts("click, tryBackground", app.Click(ask: true), [$"L {app.At}"], Way.Posted);
                app.Reacts("double click, tryBackground", app.Click(count: 2, ask: true), [$"L {app.At}", $"D {app.At}"], Way.Posted);
                app.Reacts("Ctrl+S, tryBackground", app.Shortcut(ask: true), ["S"], Way.Posted);
                break;
            case "win32-cursor":
                app.Refused("click", app.Click(), ask);
                // It acts at the person's pointer, which nobody can prevent: the answer must not call it done.
                app.Warns("double click, tryBackground", app.Click(count: 2, ask: true), "screenshot");
                break;
        }
    }

    /// <summary>What the text box logs while `text` arrives behind `before`, one character after another.</summary>
    private static IEnumerable<string> Growing(string before, string text) => Enumerable.Range(1, text.Length).Select(n => $"E {before}{text[..n]}");

    private JsonNode Call(string method, JsonObject parameters)
    {
        int id = ++requests;
        helper.StandardInput.WriteLine(new JsonObject { ["id"] = id, ["method"] = method, ["params"] = parameters }.ToJsonString());
        helper.StandardInput.Flush();
        while (true)
        {
            var read = helper.StandardOutput.ReadLineAsync();
            if (!read.Wait(AnswerMs)) throw new TimeoutException($"the helper did not answer {method}");
            var answer = JsonNode.Parse(read.Result ?? throw new EndOfStreamException($"the helper ended during {method}"))!;
            if (answer["id"]?.GetValue<int>() == id) return answer;
        }
    }

    /// <summary>One request, ready to send: the method and what it adds to the snapshot and target.</summary>
    private sealed record Step(string Method, JsonObject Parameters, string? Element = null);

    /// <summary>One test app, and the steps in the words of the helper's protocol, sent as main sends them under Never.</summary>
    private sealed class App
    {
        private const int X = 200, Y = 200;
        private readonly Probe probe;
        private readonly string place, name, log, windowId, selector;
        private readonly nint window, person;
        private readonly uint pid;

        /// <summary>The clicked point in the client coordinates of the child window there, as the app logs it.</summary>
        public string At { get; }

        public App(Probe probe, string place, string name, nint window, nint person, string log)
        {
            (this.probe, this.place, this.name, this.window, this.person, this.log) = (probe, place, name, window, person, log);
            Native.GetWindowThreadProcessId(window, out pid);
            selector = $"pid:{pid}";
            var listed = Result(probe.Call("listWindows", new() { ["app"] = selector }))["windows"]!.AsArray();
            windowId = listed.First(w => w!["title"]!.GetValue<string>() == $"PROBE {name}")!["id"]!.GetValue<string>();
            var screen = Screen(X, Y);
            var hit = Native.GetAncestor(Native.WindowFromPoint(screen), 2 /* GA_ROOT */);
            if ((hit == person) != (place != "beside")) throw new InvalidOperationException($"the app is not {place}: the window at the point is \"{Native.Title(hit)}\"");
            var child = Native.ChildWindowFromPointEx(window, new(X, Y), 0);
            if (child == 0) child = window;
            Native.ScreenToClient(child, ref screen);
            At = $"{screen.X} {screen.Y}";
        }

        private Native.Point Screen(int x, int y)
        {
            var p = new Native.Point(x, y);
            Native.ClientToScreen(window, ref p);
            return p;
        }

        private static JsonNode Result(JsonNode answer) => answer["result"] ?? throw new InvalidOperationException(answer.ToJsonString());

        private JsonNode State() => Result(probe.Call("getAppState", new() { ["app"] = selector, ["window"] = windowId, ["mode"] = "ax", ["maxNodes"] = 400, ["maxDepth"] = 30 }));

        private string[] Lines()
        {
            if (!File.Exists(log)) return [];
            using var reader = new StreamReader(new FileStream(log, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
            return reader.ReadToEnd().Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        }

        // MARK: Requests

        private JsonObject Point()
        {
            // Points are relative to the window; one pixel is one point on a runner's display.
            var bounds = State()["window"]!["bounds"]!;
            var screen = Screen(X, Y);
            return new() { ["x"] = screen.X - bounds["x"]!.GetValue<double>(), ["y"] = screen.Y - bounds["y"]!.GetValue<double>() };
        }

        private static JsonObject Asking(JsonObject parameters, bool ask)
        {
            if (ask) parameters["tryBackground"] = true;
            return parameters;
        }

        public Step Click(string button = "left", int count = 1, bool ask = false) =>
            new("click", Asking(new() { ["point"] = Point(), ["button"] = button, ["clickCount"] = count, ["modifiers"] = new JsonArray() }, ask));
        public Step ClickIndex(string element) => new("click", new() { ["button"] = "left", ["clickCount"] = 1, ["modifiers"] = new JsonArray() }, element);
        public Step TypeIndex(string element, string text) => new("type", new() { ["text"] = text }, element);
        public Step Wheel() => new("scroll", new() { ["point"] = Point(), ["direction"] = "down", ["amount"] = 2 });
        public Step Shortcut(bool ask = false) => new("hotkey", Asking(new() { ["modifiers"] = new JsonArray("ctrl"), ["key"] = "s" }, ask));

        private (JsonNode Answer, long Ms) Send(string title, Step step, bool never = true, bool allow = false)
        {
            probe.watch.Step = $"{name}: {title}";
            var state = State();
            var p = step.Parameters;
            p["snapshotId"] = state["snapshotId"]!.GetValue<string>();
            p["target"] = new JsonObject { ["pid"] = pid, ["windowId"] = windowId };
            p["foreground"] = allow ? "allow" : "refuse";
            if (place == Away) p["awayMs"] = AwayMs;
            else if (never) p["neverFront"] = true;
            if (step.Element != null)
            {
                var tree = state["tree"]!.GetValue<string>();
                var line = Regex.Match(tree, $@"^\s*(\d+) {step.Element}\b", RegexOptions.Multiline | RegexOptions.IgnoreCase);
                if (!line.Success) throw new InvalidOperationException($"no element \"{step.Element}\" in the tree:\n{tree}");
                p["index"] = int.Parse(line.Groups[1].Value);
            }
            // Two clicks in a row must not make a double click.
            Thread.Sleep((int)Native.GetDoubleClickTime() + 50);
            var clock = Stopwatch.StartNew();
            return (probe.Call(step.Method, p), clock.ElapsedMilliseconds);
        }

        // MARK: Expectations

        private void Report(string step, string? wrong, string fine, long ms)
        {
            probe.table.Append($"| {place} | {name} | {step} | {(wrong == null ? fine : $"**{wrong.Replace("|", "\\|").ReplaceLineEndings(" ")}**")} | {ms} |\n");
            if (wrong != null) probe.Fail($"{place}, {name}, {step}: {wrong}");
        }

        private static string Answered(JsonNode answer) => (answer["result"] ?? answer["error"])!.ToJsonString();

        /// <summary>The app logs exactly `lines`, in that order and nothing after them, and the helper says it went `way`, in the background.</summary>
        public void Reacts(string step, Step request, string[] lines, Way way)
        {
            int had = Lines().Length;
            var (answer, ms) = Send(step, request);
            Wait.Until(() => Lines().Length - had >= lines.Length, ReactMs);
            Thread.Sleep(SilenceMs);
            var got = Lines()[had..];
            var method = way == Way.Posted ? "synthetic" : "accessibility";
            string? wrong = answer["result"] is not { } result ? $"refused: {Answered(answer)}"
                : !got.SequenceEqual(lines) ? $"the app logged [{string.Join(", ", got)}], not [{string.Join(", ", lines)}]"
                : result["method"]!.GetValue<string>() != method || result["delivery"]?.GetValue<string>() != "background" ? $"went another way than {way}: {Answered(answer)}"
                : null;
            Report(step, wrong, $"yes, {way.ToString().ToLowerInvariant()}", ms);
        }

        /// <summary>The helper sends nothing and its reason holds `because`.</summary>
        public void Refused(string step, Step request, string because, bool never = true)
        {
            int had = Lines().Length;
            var (answer, ms) = Send(step, request, never);
            Thread.Sleep(SilenceMs);
            var got = Lines()[had..];
            string? wrong = got.Length > 0 ? $"must not be sent, but the app logged [{string.Join(", ", got)}]"
                : answer["error"]?["code"]?.GetValue<string>() != "needs_foreground" || !answer["error"]!["message"]!.GetValue<string>().Contains(because) ? $"refused for another reason than \"{because}\", or not at all: {Answered(answer)}"
                : null;
            Report(step, wrong, "refused, nothing sent", ms);
        }

        /// <summary>The helper sends it, does not call it verified, and says what to check.</summary>
        public void Warns(string step, Step request, string about)
        {
            var (answer, ms) = Send(step, request);
            bool fine = answer["result"] is { } r && r["verification"]!.GetValue<string>() == "unverified" && r["note"]?.GetValue<string>().Contains(about) == true;
            Report(step, fine ? null : $"no warning about \"{about}\": {Answered(answer)}", "unverified, with a warning", ms);
        }

        /// <summary>
        /// The pressed button makes the app take the front a moment later.
        /// `back`: the person's window has it again soon and keeps it.
        /// Otherwise the person pressed Alt just then, and it stays.
        /// </summary>
        public void Takes(string step, string button, bool back, int times = 1) => Takes(step, button, back, person, () => { if (!back) Native.PressAlt(); return true; }, times);

        /// <summary>An action that sends nothing must not end the watch over the one before.</summary>
        public void TakesAfterRefusal(string step, string button) =>
            Takes(step, button, true, person, () => Send(step, Click("right")).Answer["error"] != null);

        /// <summary>The person is in the app now; another action must not pull them out.</summary>
        public void StaysAfterTheNextAction(string step)
        {
            bool before = Native.GetForegroundWindow() == window;
            var (answer, ms) = Send(step, ClickIndex("button Raise"));
            Thread.Sleep(StayMs);
            string? wrong = !before ? "the person was not in the app, so nothing was tested"
                : answer["result"] == null ? $"refused: {Answered(answer)}"
                : Native.GetForegroundWindow() != window ? "the person was taken out of the window they went to"
                : null;
            Report(step, wrong, "left in front", ms);
        }

        /// <summary>The person goes to `other` with Alt+Tab before the app takes the front: `other` gets it back, not their first window.</summary>
        public void TakesAfterAltTab(string step, string button, int afterMs, nint other)
        {
            // Alt+Tab goes to the window that was in front before this one.
            PutInFront(other);
            PutInFront(person);
            Takes(step, button, true, other, () =>
            {
                Thread.Sleep(afterMs);
                Native.AltTab();
                return Wait.Until(() => Native.GetForegroundWindow() == other, 700);
            });
            PutInFront(person);
        }

        /// <summary>The person works in another window of the agent's program, as with two browser windows.</summary>
        public void TakesFromItsOtherWindow(nint second)
        {
            PutInFront(second);
            Takes("opens a window while the person is in another one of this program", "Loose", true, second, () => true);
            Takes("the same, but the person pressed Ctrl just then, as in Ctrl+N", "Loose", false, second, () => { Native.PressCtrl(); return true; });
            PutInFront(person);
        }

        /// <summary>
        /// As a switch of the person's, with a press before it. Windows lets
        /// only the program that sent the last input do this, and the person
        /// types all the time: hence again until it works.
        /// </summary>
        private static void PutInFront(nint window)
        {
            bool there = Wait.Until(() =>
            {
                if (Native.GetForegroundWindow() == window) return true;
                Native.PressAlt();
                Native.TakeFront(window);
                return Native.GetForegroundWindow() == window;
            }, 3_000);
            if (!there) throw new InvalidOperationException($"\"{Native.Title(window)}\" did not come to the front");
        }

        private void Takes(string step, string button, bool back, nint owner, Func<bool> meanwhile, int times = 1)
        {
            int had = Lines().Length;
            var (answer, _) = Send(step, ClickIndex($"button {button}"));
            string? wrong = meanwhile() ? null : $"the step before it did not work, in front is \"{Native.Title(Native.GetForegroundWindow())}\", so nothing was tested";
            long ms = 0;
            if (answer["result"] == null) wrong = $"refused: {Answered(answer)}";
            if (wrong != null)
            {
                Report(step, wrong, "", 0);
                return;
            }
            if (!Wait.Until(() => Lines().Length >= had + times, ReactMs) || Lines()[had..].Count(l => l == "T") != times) wrong = "the app did not get the front, so nothing was tested";
            else
            {
                var clock = Stopwatch.StartNew();
                bool returned = Wait.Until(() => Native.GetForegroundWindow() == owner, BackMs);
                ms = clock.ElapsedMilliseconds;
                if (returned != back) wrong = back ? $"the front did not go back; it is with \"{Native.Title(Native.GetForegroundWindow())}\"" : "the front was taken from the window the person went to or opened";
                else if (back)
                {
                    Thread.Sleep(StayMs);
                    if (Native.GetForegroundWindow() != owner) wrong = "the front went back, but did not stay";
                }
            }
            Report(step, wrong, back ? "the window the person was in got the front back" : "left in front", ms);
        }

        /// <summary>
        /// A shortcut must never type its letter. When the person presses Ctrl or Shift
        /// in the very moment, the helper may say so instead, but rarely.
        /// </summary>
        public void ManyShortcuts(bool leftClick)
        {
            Send("where the keys go", leftClick ? Click() : Click("right", ask: true));
            Thread.Sleep(SilenceMs);
            var state = State();
            int right = 0, said = 0;
            var wrong = new List<string>();
            var clock = Stopwatch.StartNew();
            for (int i = 1; i <= Many; i++)
            {
                if (i % 25 == 0) state = State();
                int had = Lines().Length;
                var answer = probe.Call("hotkey", new()
                {
                    ["modifiers"] = new JsonArray("ctrl"), ["key"] = "s", ["snapshotId"] = state["snapshotId"]!.GetValue<string>(),
                    ["target"] = new JsonObject { ["pid"] = pid, ["windowId"] = windowId }, ["foreground"] = "refuse", ["neverFront"] = true,
                });
                Wait.Until(() => Lines().Length > had, answer["error"] == null ? 1_000 : SilenceMs);
                Thread.Sleep(30);
                var got = string.Join(", ", Lines()[had..]);
                if (answer["error"] != null) said++;
                if (got == "S") right++;
                else if (answer["error"] == null) wrong.Add($"no. {i}: [{got}]");
                else if (got != "") wrong.Add($"no. {i}: [{got}], and the helper said so");
            }
            bool fine = wrong.All(w => w.EndsWith("said so")) && right >= Many * 95 / 100;
            string count = $"{right} right, {said} times the helper reported a clash{(wrong.Count > 0 ? "; " + string.Join(", ", wrong.Take(8)) : "")}";
            Report($"Ctrl+S, {Many} times", fine ? null : count, count, clock.ElapsedMilliseconds);
        }

        /// <summary>What the front does once the person presses a key: their window has it soon, and keeps it.</summary>
        private string? GoesBack()
        {
            if (!Wait.Until(() => Native.GetForegroundWindow() == person, BackMs)) return $"the front did not go back; it is with \"{Native.Title(Native.GetForegroundWindow())}\"";
            Thread.Sleep(StayMs);
            return Native.GetForegroundWindow() == person ? null : "the front went back, but did not stay";
        }

        /// <summary>The pointer is where the person had it, and that is not the clicked point.</summary>
        private string? PointerBack(Native.Point before)
        {
            Native.GetCursorPos(out var now);
            if (before == Screen(X, Y)) return "the pointer was on the clicked point before the click, so nothing was tested";
            return now == before ? null : $"the pointer is at {now}, not back at {before}";
        }

        private static void NobodyThere() => Thread.Sleep(AwayMs + 300);

        /// <summary>A real click brings the covered app forward; the app logs `lines`, and the person's window gets the front back, and the pointer its place.</summary>
        public void ReallyClicks(string step, params string[] lines)
        {
            int had = Lines().Length;
            Native.GetCursorPos(out var before);
            var (answer, ms) = Send(step, Click(), never: false, allow: true);
            Wait.Until(() => Lines().Length - had >= lines.Length, 1_000);
            Thread.Sleep(SilenceMs);
            var got = Lines()[had..];
            string? wrong = answer["result"]?["delivery"]?.GetValue<string>() != "foreground" ? $"no real input: {Answered(answer)}"
                : !got.SequenceEqual(lines) ? $"the app logged [{string.Join(", ", got)}], not [{string.Join(", ", lines)}]"
                : GoesBack() ?? PointerBack(before);
            Report(step, wrong, "real input, and the front and the pointer went back", ms);
        }

        /// <summary>The app needs 900 ms for the click, and the person starts to type after 300: their window has the front again at once.</summary>
        public void TypesMeanwhile()
        {
            const string step = "real click into an app that hangs, and the person starts to type";
            Native.GetCursorPos(out var before);
            var typed = Task.Run(() =>
            {
                if (!Wait.Fast(() => Native.GetForegroundWindow() == window, AnswerMs)) return -1;
                Thread.Sleep(300);
                bool late = Native.GetForegroundWindow() == window;
                var clock = Stopwatch.StartNew();
                Native.PressCtrl();
                return late && Wait.Fast(() => Native.GetForegroundWindow() == person, 2_000) ? clock.ElapsedMilliseconds : -1;
            });
            var (answer, ms) = Send(step, Click(), never: false, allow: true);
            string? wrong = typed.Result < 0 ? $"the app did not have the front for 300 ms, or the person's window did not get it back: {Answered(answer)}"
                : typed.Result > 250 ? $"the front went back only {typed.Result} ms after the first key"
                : answer["result"]?["note"]?.GetValue<string>().Contains("Check whether the action took effect") != true ? $"the agent does not hear that the click may be lost: {Answered(answer)}"
                : GoesBack() ?? PointerBack(before);
            Report(step, wrong, $"the front went back {typed.Result} ms after the first key, and the pointer too", ms);
            Thread.Sleep(1_000);
        }

        public void WhileAway()
        {
            Native.PressCtrl();
            foreach (var step in new[] { $"real click, {PersonThere}", $"real click right after, {PersonThere}" })
            {
                int had = Lines().Length;
                var (answer, ms) = Send(step, Click(), allow: true);
                Thread.Sleep(SilenceMs);
                bool fine = answer["error"]?["code"]?.GetValue<string>() == "front_not_allowed" && answer["error"]!["disposition"]!.GetValue<string>() == "not_delivered"
                    && Lines().Length == had && Native.GetForegroundWindow() == person;
                Report(step, fine ? null : $"not refused, or something happened: {Answered(answer)}", "refused, nothing sent", ms);
                Native.PressCtrl();
            }
            // As under Never while they are there, as under Any time while not.
            Reacts("right click, tryBackground, the person is there", Click("right", ask: true), [$"R {At}"], Way.Posted);
            Reacts("Ctrl+S, the person is there", Shortcut(), ["S"], Way.Posted);
            NobodyThere();
            // Again and again: the helper's own input is not the person's.
            for (int i = 1; i <= 4; i++) ReallyClicks($"real click, the person is away, {i} of 4", $"L {At}", $"K {At}");
            Refused("double click that needs the front, the person is away", Click(count: 2), "");
            NobodyThere();
            ComesBack("a key", Native.PressCtrl);
            NobodyThere();
            ComesBack("the mouse", Native.MoveMouse);
            Native.PressCtrl();
            Reacts("right click, tryBackground, the person is back", Click("right", ask: true), [$"R {At}"], Way.Posted);
            Reacts("Ctrl+S, the person is back", Shortcut(), ["S"], Way.Posted);
        }

        /// <summary>The person comes back while the app has the front, in the middle of an action.</summary>
        private void ComesBack(string how, Action touch)
        {
            string step = $"50 key presses, the person comes back in between with {how}";
            int had = Lines().Length;
            var back = Task.Run(() =>
            {
                bool started = Wait.Fast(() => Native.GetForegroundWindow() == window && Lines().Length > had + 2, AnswerMs);
                touch();
                return started;
            });
            var (answer, ms) = Send(step, new("pressKey", new() { ["key"] = "x", ["repeat"] = 50 }), allow: true);
            bool front = Native.GetForegroundWindow() == person;
            int got = Lines().Length - had;
            string? wrong = !back.Result || got >= 50 ? $"the person was not back in time ({got} arrived), so nothing was tested"
                : answer["error"]?["code"]?.GetValue<string>() != "front_not_allowed" || answer["error"]!["disposition"]!.GetValue<string>() != "delivered_unverified" ? $"not stopped: {Answered(answer)}"
                : !front ? "the answer came before the front was back"
                : GoesBack();
            Report(step, wrong, $"stopped after {got}, and the front went back", ms);
        }

        /// <summary>A window the agent opened stays in front until the person is back.</summary>
        public void LeftInFrontWhileAway()
        {
            NobodyThere();
            foreach (var button in new[] { "Late", "Loose" })
            {
                string step = $"\"{button}\" left in front, then the person comes back";
                int had = Lines().Length;
                PressForReal(button);
                bool there = Wait.Until(() => Lines().Length > had && Native.GetForegroundWindow() != person, ReactMs);
                Thread.Sleep(StayMs);
                there &= Native.GetForegroundWindow() != person;
                var clock = Stopwatch.StartNew();
                Native.PressCtrl();
                bool back = Wait.Until(() => Native.GetForegroundWindow() == person, BackMs);
                long ms = clock.ElapsedMilliseconds;
                Report(step, !there ? "the app was not in front, so nothing was tested" : back ? GoesBack() : $"the front was not back after {BackMs} ms", "the front went back", ms);
                NobodyThere();
            }
        }

        private void PressForReal(string button)
        {
            var (answer, _) = Send(button, ClickIndex($"button {button}"), allow: true);
            if (answer["result"] == null) throw new InvalidOperationException(Answered(answer));
        }

        /// <summary>With "Any time" main sends no `neverFront`, and nothing new may happen in the background.</summary>
        public void UnderAnyTime() => Refused("click under Any time", Click(), "", never: false);

        public void KeysWheelAndShortcut()
        {
            Reacts("type", new("type", new() { ["text"] = "def" }), ["C d", "C e", "C f"], Way.Posted);
            Reacts("pressKey, twice", new("pressKey", new() { ["key"] = "x", ["repeat"] = 2 }), ["C x", "C x"], Way.Posted);
            Reacts("wheel", Wheel(), ["W -120", "W -120"], Way.Posted);
            for (int i = 1; i <= 3; i++) Reacts($"Ctrl+S, {i} of 3", Shortcut(), ["S"], Way.Posted);
        }
    }
}
