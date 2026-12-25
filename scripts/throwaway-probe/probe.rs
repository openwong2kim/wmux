// Throwaway, never merged. What a console program finds and gets. rustc probe.rs
#![allow(non_snake_case, non_camel_case_types, clippy::all)]
use std::{ffi::c_void, fs::OpenOptions, io::Write, ptr::null_mut, time::Duration};
type H = *mut c_void;
#[link(name = "kernel32")]
extern "system" {
    fn GetErrorMode() -> u32; fn GetCurrentProcess() -> H; fn GetPriorityClass(h: H) -> u32;
    fn GetProcessPriorityBoost(h: H, v: *mut i32) -> i32;
    fn GetProcessAffinityMask(h: H, p: *mut usize, s: *mut usize) -> i32;
    fn IsProcessInJob(p: H, j: H, r: *mut i32) -> i32;
    fn QueryInformationJobObject(j: H, c: i32, b: *mut c_void, n: u32, r: *mut u32) -> i32;
    fn GetProcessShutdownParameters(l: *mut u32, f: *mut u32) -> i32;
    fn GetProcessMitigationPolicy(p: H, c: i32, b: *mut c_void, n: usize) -> i32;
    fn GetProcessInformation(p: H, c: i32, b: *mut c_void, n: u32) -> i32;
    fn GetHandleInformation(h: H, f: *mut u32) -> i32; fn GetStdHandle(n: u32) -> H; fn GetFileType(h: H) -> u32;
    fn GetConsoleMode(h: H, m: *mut u32) -> i32; fn SetConsoleMode(h: H, m: u32) -> i32;
    fn GetConsoleCP() -> u32; fn GetConsoleOutputCP() -> u32; fn GetACP() -> u32; fn GetOEMCP() -> u32;
    fn GetConsoleScreenBufferInfo(h: H, b: *mut [i16; 11]) -> i32;
    fn GetConsoleCursorInfo(h: H, b: *mut [u32; 2]) -> i32;
    fn GetConsoleWindow() -> H; fn GetConsoleTitleW(b: *mut u16, n: u32) -> u32; fn GetConsoleProcessList(b: *mut u32, n: u32) -> u32;
    fn GetStartupInfoW(b: *mut [usize; 13]);
    fn SetConsoleCtrlHandler(f: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
    fn ReadConsoleInputW(h: H, b: *mut [u16; 10], n: u32, r: *mut u32) -> i32;
    fn ReadFile(h: H, b: *mut u8, n: u32, r: *mut u32, o: H) -> i32;
    fn WriteFile(h: H, b: *const u8, n: u32, r: *mut u32, o: H) -> i32;
    fn GetLastError() -> u32; fn CloseHandle(h: H) -> i32;
    fn CreateProcessW(a: *const u16, c: *mut u16, p: H, t: H, i: i32, f: u32, e: H, d: *const u16, s: *mut [usize; 13], o: *mut [usize; 3]) -> i32;
    fn GetTickCount64() -> u64; fn GetUserDefaultUILanguage() -> u16; fn ProcessIdToSessionId(p: u32, s: *mut u32) -> i32;
}
#[link(name = "user32")]
extern "system" { fn IsWindowVisible(h: H) -> i32; fn GetClassNameW(h: H, b: *mut u16, n: i32) -> i32; }
#[link(name = "advapi32")]
extern "system" { fn OpenProcessToken(p: H, a: u32, t: *mut H) -> i32; fn GetTokenInformation(t: H, c: i32, b: *mut c_void, n: u32, r: *mut u32) -> i32; }
#[link(name = "ntdll")]
extern "system" { fn NtQueryObject(h: H, c: i32, b: *mut c_void, n: u32, r: *mut u32) -> i32; }

fn log(path: &str, text: &str) {
    let mut f = OpenOptions::new().create(true).append(true).open(path).expect("log");
    writeln!(f, "{} {}", unsafe { GetTickCount64() }, text).ok();
}
static mut LOG: String = String::new();
static mut SEEN: u32 = 0;
unsafe extern "system" fn on_ctrl(kind: u32) -> i32 {
    #[allow(static_mut_refs)]
    log(&LOG, &format!("event {}", ["ctrl-c", "ctrl-break", "close", "", "", "logoff", "shutdown"].get(kind as usize).unwrap_or(&"?")));
    SEEN += 1;
    (kind < 2) as i32
}
fn wide(b: &[u16]) -> String { String::from_utf16_lossy(&b[..b.iter().position(|c| *c == 0).unwrap_or(b.len())]) }
unsafe fn peb_params() -> *const u8 {
    let peb: *const u8;
    std::arch::asm!("mov {}, gs:[0x60]", out(reg) peb);
    *(peb.add(0x20) as *const *const u8)
}
unsafe fn report(path: &str) {
    let me = GetCurrentProcess();
    let mut out: Vec<(String, String)> = vec![];
    let mut put = |k: &str, v: String| out.push((k.into(), v));
    let p = peb_params();
    put("ctrl-c ignored", ((*(p.add(0x18) as *const u32) & 1) == 1).to_string());
    put("error mode", format!("{:#x}", GetErrorMode()));
    put("priority class", format!("{:#x}", GetPriorityClass(me)));
    let mut boost = -1; GetProcessPriorityBoost(me, &mut boost); put("priority boost off", boost.to_string());
    let (mut a, mut s) = (0, 0); GetProcessAffinityMask(me, &mut a, &mut s); put("affinity", format!("{a:#x} of {s:#x}"));
    let mut mem = 0u32; GetProcessInformation(me, 0, &mut mem as *mut _ as _, 4); put("memory priority", mem.to_string());
    let mut thr = [1u32, 0, 0]; GetProcessInformation(me, 4, thr.as_mut_ptr() as _, 12); put("power throttling", format!("{:?}", &thr[1..]));
    let (mut l, mut f) = (0, 0); GetProcessShutdownParameters(&mut l, &mut f); put("shutdown order", format!("{l:#x} {f}"));
    for c in 0..20 { let mut v = 0u64; if GetProcessMitigationPolicy(me, c, &mut v as *mut _ as _, if c == 0 { 8 } else { 4 }) != 0 { put(&format!("mitigation {c}"), format!("{v:#x}")); } }
    let mut inj = 0; IsProcessInJob(me, null_mut(), &mut inj); put("in a job", (inj != 0).to_string());
    if inj != 0 {
        let mut b = [0u64; 18]; QueryInformationJobObject(null_mut(), 9, b.as_mut_ptr() as _, 144, null_mut()); put("job limit flags", format!("{:#x}", b[2] as u32));
        let mut u = 0u32; QueryInformationJobObject(null_mut(), 4, &mut u as *mut _ as _, 4, null_mut()); put("job ui limits", format!("{u:#x}"));
    }
    let exe = std::env::current_exe().unwrap();
    for (name, flags) in [("breakaway", 0x0100_0000u32), ("new process group", 0x200), ("new console", 0x10), ("detached", 8), ("no window", 0x0800_0000)] {
        let mut line: Vec<u16> = format!("\"{}\" exit 0", exe.display()).encode_utf16().chain([0]).collect();
        let mut si = [0usize; 13]; si[0] = 104; let mut pi = [0usize; 3];
        let ok = CreateProcessW(std::ptr::null(), line.as_mut_ptr(), null_mut(), null_mut(), 0, flags, null_mut(), std::ptr::null(), &mut si, &mut pi);
        put(&format!("child with {name}"), if ok != 0 { CloseHandle(pi[0] as H); CloseHandle(pi[1] as H); "starts".into() } else { format!("error {}", GetLastError()) });
    }
    let mut kinds = std::collections::BTreeMap::<String, u32>::new(); let mut inherit = 0;
    for h in (4..0x1000usize).step_by(4) { let mut fl = 0; if GetHandleInformation(h as H, &mut fl) != 0 {
        if fl & 1 != 0 { inherit += 1; }
        let mut b = [0u16; 600]; let mut r = 0; NtQueryObject(h as H, 2, b.as_mut_ptr() as _, 1200, &mut r);
        let len = b[0] as usize / 2; let at = (*(b.as_ptr().add(4) as *const usize) - b.as_ptr() as usize) / 2;
        *kinds.entry(String::from_utf16_lossy(&b[at..at + len])).or_default() += 1; } }
    put("open handles", format!("{kinds:?}")); put("inheritable handles", inherit.to_string());
    for (n, id) in [("stdin", -10i32), ("stdout", -11), ("stderr", -12)] { let h = GetStdHandle(id as u32); let mut m = 0; let c = GetConsoleMode(h, &mut m); put(n, format!("type {} mode {}", GetFileType(h), if c != 0 { format!("{m:#x}") } else { "none".into() })); }
    put("code pages", format!("in {} out {} ansi {} oem {}", GetConsoleCP(), GetConsoleOutputCP(), GetACP(), GetOEMCP()));
    put("ui language", format!("{:#x}", GetUserDefaultUILanguage()));
    let o = GetStdHandle(-11i32 as u32); let mut b = [0i16; 11]; GetConsoleScreenBufferInfo(o, &mut b);
    put("buffer", format!("{}x{}", b[0], b[1])); put("window", format!("{}x{} max {}x{}", b[7] - b[5] + 1, b[8] - b[6] + 1, b[9], b[10])); put("attributes", format!("{:#x}", b[4]));
    let mut c = [0u32; 2]; GetConsoleCursorInfo(o, &mut c); put("cursor", format!("size {} visible {}", c[0], c[1]));
    let w = GetConsoleWindow(); let mut cl = [0u16; 128]; GetClassNameW(w, cl.as_mut_ptr(), 128); put("console window", format!("{} {} visible {}", !w.is_null(), wide(&cl), IsWindowVisible(w)));
    let mut t = [0u16; 512]; GetConsoleTitleW(t.as_mut_ptr(), 512); put("title", wide(&t));
    let mut ids = [0u32; 32]; put("processes on the console", GetConsoleProcessList(ids.as_mut_ptr(), 32).to_string());
    let mut si = [0usize; 13]; GetStartupInfoW(&mut si); put("startup flags", format!("{:#x} show {}", (si[7] >> 32) as u32, si[8] as u16));
    let mut tok = null_mut(); OpenProcessToken(me, 8, &mut tok); let mut e = 0u32; let mut r = 0; GetTokenInformation(tok, 20, &mut e as *mut _ as _, 4, &mut r); let mut et = 0u32; GetTokenInformation(tok, 18, &mut et as *mut _ as _, 4, &mut r);
    let mut il = [0u8; 64]; GetTokenInformation(tok, 25, il.as_mut_ptr() as _, 64, &mut r); let sid = *(il.as_ptr() as *const *const u8); put("token", format!("elevated {e} type {et} integrity {:#x}", *(sid.add(8) as *const u32)));
    let mut ses = 0; ProcessIdToSessionId(std::process::id(), &mut ses); put("session", ses.to_string());
    put("folder", std::env::current_dir().map(|d| d.display().to_string()).unwrap_or_default());
    put("command line", std::env::args().collect::<Vec<_>>().join(" "));
    for (k, v) in std::env::vars_os() { put(&format!("env {}", k.to_string_lossy()), v.to_string_lossy().into()); }
    let mut f = std::fs::File::create(path).unwrap();
    for (k, v) in out { writeln!(f, "{k}\t{}", v.replace(['\r', '\n', '\t'], " ")).unwrap(); }
}
fn main() {
    let args: Vec<String> = std::env::args().collect(); let arg = |i: usize| args.get(i).map(String::as_str).unwrap_or("");
    unsafe {
        let input = GetStdHandle(-10i32 as u32);
        match arg(1) {
            "report" => report(arg(2)),
            "mark" => log(arg(2), &args[3..].join(" ")),
            "exit" => std::process::exit(arg(2).parse().unwrap_or(0)),
            "idle" => { log(arg(2), &format!("started {}", std::process::id())); println!("idle"); loop { std::thread::sleep(Duration::from_secs(1)); } }
            "spam" => { log(arg(2), &format!("started {}", std::process::id())); let mut n = 0u64; loop { println!("line {n} of a lot of output, long enough to look like a build log"); n += 1; } }
            "events" => { LOG = arg(2).into(); SetConsoleCtrlHandler(Some(on_ctrl), 1); log(arg(2), &format!("started {}", std::process::id())); println!("events"); while SEEN < 3 { std::thread::sleep(Duration::from_millis(50)); } std::thread::sleep(Duration::from_millis(300)); }
            "cooked" => { log(arg(2), &format!("started {}", std::process::id())); println!("cooked"); loop { let mut b = [0u8; 4096]; let mut n = 0; let ok = ReadFile(input, b.as_mut_ptr(), 4096, &mut n, null_mut()); log(arg(2), &format!("read ok {ok} error {} {:?}", if ok == 0 { GetLastError() } else { 0 }, String::from_utf8_lossy(&b[..n as usize]))); if n == 0 { break; } } }
            // Every key as a program with raw input gets it, until q.
            "raw" => { let mut m = 0; GetConsoleMode(input, &mut m); SetConsoleMode(input, 0x8); log(arg(2), &format!("started {}", std::process::id())); println!("raw"); loop { let mut r = [0u16; 10]; let mut n = 0; ReadConsoleInputW(input, &mut r, 1, &mut n); if r[0] == 1 && r[2] != 0 { log(arg(2), &format!("key vk {:#x} char {:#x} state {:#x}", r[5], r[7], (r[8] as u32) | (r[9] as u32) << 16)); if r[7] == 113 { break; } } else if r[0] != 1 { log(arg(2), &format!("record {}", r[0])); } } SetConsoleMode(input, m); }
            // The same as bytes, as programs with VT input get it, until q.
            "vt" => { let mut m = 0; GetConsoleMode(input, &mut m); SetConsoleMode(input, 0x200); log(arg(2), &format!("started {}", std::process::id())); println!("vt"); loop { let mut b = [0u8; 256]; let mut n = 0; ReadFile(input, b.as_mut_ptr(), 256, &mut n, null_mut()); log(arg(2), &format!("bytes {:x?}", &b[..n as usize])); if n == 0 || b[..n as usize] == [113] { break; } } SetConsoleMode(input, m); }
            "korean949" => { let mut n = 0; let t = b"cp949 [\xC7\xD1\xB1\xDB]\r\n"; WriteFile(GetStdHandle(-11i32 as u32), t.as_ptr(), t.len() as u32, &mut n, null_mut()); }
            _ => {}
        }
    }
}
