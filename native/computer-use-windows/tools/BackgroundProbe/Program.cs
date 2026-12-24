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
            case ["app-winforms-text", var log]: Apps.WinFormsText(log); return 0;
            case ["person", var report, var stop, var place]: Apps.Person(report, stop, place == "beside"); return 0;
            case [var helper, var limited, var apps, var work]: return new Probe(helper, limited, apps, work).Run();
            default: Console.Error.WriteLine("usage: BackgroundProbe <helper.exe> <RunLimited.exe> <C++ apps folder> <work folder>"); return 2;
        }
    }
}

/// <summary>How the helper must have sent it: `Posted` as window messages, `Pressed` as an accessibility call. Both leave the front alone.</summary>
internal enum Way { Posted, Pressed }

internal sealed class Probe(string helperExe, string limited, string cppApps, string work)
{
    private const int AnswerMs = 30_000, WindowMs = 30_000, ReactMs = 5_000;
    /// <summary>How long an app gets to show that it understood something it must not have been sent, or got twice.</summary>
    private const int SilenceMs = 300;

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
                "winforms-own" or "winforms-text" => $"{Quote(Environment.ProcessPath!)} app-{name} {Quote(Log(name))}",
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
            foreach (var seen in watch.Seen) Fail($"{place}: {seen}");
            table.Append($"| {place} | front and pointer | looked at every millisecond | {(watch.Seen.Count == 0 ? "never moved" : $"**moved {watch.Seen.Count} times**")} | |\n");
        }

        File.WriteAllText(stop, "");
        if (!Wait.Until(() => File.Exists(report), WindowMs)) Fail($"{place}: no report from the person");
        else
        {
            var saw = JsonSerializer.Deserialize<Apps.Report>(File.ReadAllText(report))!;
            table.Append($"| {place} | person | typed the whole time | {saw.Typed.Length} characters, {(saw.Arrived == saw.Typed ? "all arrived in order" : $"**{saw.Arrived.Length} arrived, or not in order**")} | |\n");
            if (saw.Typed.Length < 50) Fail($"{place}: the person typed only {saw.Typed.Length} characters, too few to prove anything");
            if (saw.Arrived != saw.Typed) Fail($"{place}: the person typed {saw.Typed.Length} characters and got {saw.Arrived.Length}, or in another order");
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
        private readonly nint window;
        private readonly uint pid;

        /// <summary>The clicked point in the client coordinates of the child window there, as the app logs it.</summary>
        public string At { get; }

        public App(Probe probe, string place, string name, nint window, nint person, string log)
        {
            (this.probe, this.place, this.name, this.window, this.log) = (probe, place, name, window, log);
            Native.GetWindowThreadProcessId(window, out pid);
            selector = $"pid:{pid}";
            var listed = Result(probe.Call("listWindows", new() { ["app"] = selector }))["windows"]!.AsArray();
            windowId = listed.First(w => w!["title"]!.GetValue<string>() == $"PROBE {name}")!["id"]!.GetValue<string>();
            var screen = Screen(X, Y);
            var hit = Native.GetAncestor(Native.WindowFromPoint(screen), 2 /* GA_ROOT */);
            if ((hit == person) != (place == "covered")) throw new InvalidOperationException($"the app is not {place}: the window at the point is \"{Native.Title(hit)}\"");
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

        private (JsonNode Answer, long Ms) Send(string title, Step step, bool never = true)
        {
            probe.watch.Step = $"{name}: {title}";
            var state = State();
            var p = step.Parameters;
            p["snapshotId"] = state["snapshotId"]!.GetValue<string>();
            p["target"] = new JsonObject { ["pid"] = pid, ["windowId"] = windowId };
            p["foreground"] = "refuse";
            if (never) p["neverFront"] = true;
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
