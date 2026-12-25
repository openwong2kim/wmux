// Throwaway, never merged. Drives a console window of another process: conctl <pid> read | keys <spec>...
#![allow(non_snake_case, clippy::all)]
use std::{ffi::c_void, ptr::null_mut, thread::sleep, time::Duration};
type H = *mut c_void;
#[link(name = "kernel32")]
extern "system" {
    fn FreeConsole() -> i32; fn AttachConsole(p: u32) -> i32; fn GetConsoleWindow() -> H; fn GetLastError() -> u32; fn SetConsoleCtrlHandler(f: H, a: i32) -> i32;
    fn CreateFileW(n: *const u16, a: u32, s: u32, p: H, c: u32, f: u32, t: H) -> H;
    fn GetConsoleScreenBufferInfo(h: H, b: *mut [i16; 11]) -> i32; fn ReadConsoleOutputCharacterW(h: H, b: *mut u16, n: u32, at: u32, r: *mut u32) -> i32;
    fn GetCurrentThreadId() -> u32;
}
#[link(name = "user32")]
extern "system" {
    fn SetForegroundWindow(h: H) -> i32; fn GetForegroundWindow() -> H; fn ShowWindow(h: H, c: i32) -> i32; fn SendInput(n: u32, i: *const [u32; 10], s: i32) -> u32;
    fn EnumWindows(f: unsafe extern "system" fn(H, isize) -> i32, l: isize) -> i32; fn IsWindowVisible(h: H) -> i32; fn GetWindowTextLengthW(h: H) -> i32; fn SystemParametersInfoW(a: u32, u: u32, p: H, f: u32) -> i32;
    fn GetWindowThreadProcessId(h: H, p: *mut u32) -> u32; fn AttachThreadInput(a: u32, b: u32, on: i32) -> i32; fn PostMessageW(h: H, m: u32, w: usize, l: isize) -> i32; fn VkKeyScanW(c: u16) -> i16; fn MapVirtualKeyW(c: u32, t: u32) -> u32;
}
unsafe fn key(vk: u16, unicode: u16, up: bool, ext: bool) {
    // INPUT { type, pad, KEYBDINPUT { vk, scan, flags, time, extra } }, 40 bytes
    let flags = (up as u32) * 2 + (ext as u32) + if vk == 0 { 4 } else { 0 };
    let scan = if vk == 0 { unicode } else { MapVirtualKeyW(vk as u32, 0) as u16 };
    let i = [1u32, 0, vk as u32 | (scan as u32) << 16, flags, 0, 0, 0, 0, 0, 0];
    if SendInput(1, &i, 40) != 1 { eprintln!("SendInput failed {}", GetLastError()); std::process::exit(3); }
    sleep(Duration::from_millis(12));
}
static mut WANT: u32 = 0; static mut FOUND: H = null_mut();
unsafe extern "system" fn each(h: H, _: isize) -> i32 { let mut p = 0; GetWindowThreadProcessId(h, &mut p); if p == WANT && IsWindowVisible(h) != 0 && GetWindowTextLengthW(h) > 0 { FOUND = h; return 0; } 1 }
fn main() {
    let a: Vec<String> = std::env::args().collect(); let window = a[1].starts_with('@'); let pid: u32 = a[1].trim_start_matches('@').parse().unwrap();
    unsafe {
        FreeConsole();
        if !window && AttachConsole(pid) == 0 { eprintln!("attach failed {}", GetLastError()); std::process::exit(2); }
        SetConsoleCtrlHandler(null_mut(), 1);
        if a[2] == "read" {
            let n: Vec<u16> = "CONOUT$\0".encode_utf16().collect(); let h = CreateFileW(n.as_ptr(), 0xC000_0000, 3, null_mut(), 3, 0, null_mut());
            let mut b = [0i16; 11]; GetConsoleScreenBufferInfo(h, &mut b); let mut text = String::new();
            for y in (b[3] - 40).max(0)..=b[8] { let mut r = vec![0u16; b[0] as usize]; let mut got = 0; ReadConsoleOutputCharacterW(h, r.as_mut_ptr(), b[0] as u32, (y as u32) << 16, &mut got); text += String::from_utf16_lossy(&r[..got as usize]).trim_end(); text += "\n"; }
            // Attached to that console, stdout still is the pipe we were given.
            print!("{}", text.trim_end()); return;
        }
        let w = if window { WANT = pid; EnumWindows(each, 0); FOUND } else { GetConsoleWindow() };
        // Off that console again, or its Ctrl+C ends this helper with the key still down.
        FreeConsole(); if w.is_null() { eprintln!("no window"); std::process::exit(5); }
        if a[2] == "close" { PostMessageW(w, 0x10, 0, 0); return; }
        if !window { ShowWindow(w, 9); } SystemParametersInfoW(0x2001, 0, null_mut(), 0); SetForegroundWindow(w); sleep(Duration::from_millis(120));
        if GetForegroundWindow() != w { let fg = GetWindowThreadProcessId(GetForegroundWindow(), null_mut()); let me = GetCurrentThreadId(); AttachThreadInput(me, fg, 1); key(0x12, 0, false, false); SetForegroundWindow(w); key(0x12, 0, true, false); AttachThreadInput(me, fg, 0); }
        sleep(Duration::from_millis(200)); if GetForegroundWindow() != w { eprintln!("not in front"); std::process::exit(4); }
        for spec in &a[3..] {
            if let Some(t) = spec.strip_prefix("text:") { for c in t.encode_utf16() { let s = VkKeyScanW(c); if s == -1 { key(0, c, false, false); key(0, c, true, false); } else { if s & 0x100 != 0 { key(0x10, 0, false, false); } if s & 0x600 == 0x600 { key(0, c, false, false); key(0, c, true, false); } else { key(s as u16 & 255, 0, false, false); key(s as u16 & 255, 0, true, false); } if s & 0x100 != 0 { key(0x10, 0, true, false); } } } continue; }
            let parts: Vec<&str> = spec.split('+').collect(); let (last, mods) = parts.split_last().unwrap();
            let m: Vec<u16> = mods.iter().map(|m| match *m { "ctrl" => 0x11, "shift" => 0x10, _ => 0x12 }).collect();
            let (vk, ext) = match *last { "enter" => (0x0d, false), "esc" => (0x1b, false), "tab" => (9, false), "back" => (8, false), "up" => (0x26, true), "home" => (0x24, true), "f1" => (0x70, false), "break" => (0x03, true), "pause" => (0x13, false), "space" => (0x20, false), k => (VkKeyScanW(k.encode_utf16().next().unwrap()) as u16 & 255, false) };
            for v in &m { key(*v, 0, false, false); } key(vk, 0, false, ext); key(vk, 0, true, ext); for v in m.iter().rev() { key(*v, 0, true, false); }
        }
    }
}
