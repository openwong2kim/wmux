//! wmux-term — E0 스파이크 S-A1 크레이트 스켈레톤.
//!
//! **단일 크레이트 cfg 분기**(결정 문서 D5): 코어 로직은 `grid` 공용 모듈 1개,
//! 바인딩 레이어만 타깃별로 분기한다.
//!   - `#[cfg(target_arch = "wasm32")]` → wasm-bindgen 바인딩(`wasm_binding`)
//!   - `#[cfg(not(target_arch = "wasm32"))]` → napi-rs 바인딩(`napi_binding`)
//!
//! 스파이크 목적: 이중 타깃 배관(napi .node + wasm) 실증. VT 정확도는 E1 몫.

mod grid;

// 순수 라이브러리 표면(바인딩 없이도 grid를 노출 — cargo test·마이크로벤치용).
pub use grid::{FeedResult, Grid};

// 바인딩 레이어는 `bindings` 피처에서만 컴파일(마이크로벤치는 순수 Grid만 링크).
#[cfg(all(feature = "bindings", target_arch = "wasm32"))]
mod wasm_binding;

#[cfg(all(feature = "bindings", not(target_arch = "wasm32")))]
mod napi_binding;

#[cfg(all(
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod native_core;

#[cfg(all(
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod native_serialize;

#[cfg(all(
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod ring_pack;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod parity_support;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod scroll_parity;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod edit_parity;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod charset_parity;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod soft_reset_parity;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod feed_reads;

#[cfg(all(
    test,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod ascii_run_parity;

#[cfg(all(
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod native_transport;

#[cfg(all(
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod native_output;

#[cfg(test)]
mod test_allocator;

#[cfg(any(test, feature = "native-core"))]
// Without the bindings, only the output interpreter uses it.
#[cfg_attr(not(feature = "native-core"), allow(dead_code))]
mod fallible;

#[cfg(any(test, feature = "native-core"))]
mod output_interpreter;

#[cfg(any(
    test,
    all(
        feature = "native-core",
        feature = "bindings",
        not(target_arch = "wasm32")
    )
))]
mod wake_gate;

#[cfg(all(
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod native_interpreter;

#[cfg(any(
    test,
    all(
        feature = "native-core",
        feature = "bindings",
        not(target_arch = "wasm32")
    )
))]
mod process_table;

#[cfg(all(windows, any(test, all(feature = "native-core", feature = "bindings"))))]
mod native_pipe_listener;

#[cfg(all(unix, feature = "native-core"))]
mod socket_buffer;

// Which members of a pane's job a close stops on Windows (#3768): the rules
// and the order, tested on every OS, and the Win32 operations they drive.
#[cfg(any(
    test,
    all(
        windows,
        feature = "native-core",
        feature = "bindings",
        not(target_arch = "wasm32")
    )
))]
mod pane_stop_plan;

#[cfg(all(
    windows,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod pane_stop_win;

// A running pane's handles, copied from one process to another.
#[cfg(all(
    windows,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod pane_handover_win;

// The same across an exec of the daemon, where its panes stay its children.
#[cfg(all(
    unix,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod pane_handover_unix;

// The daemon's side of the pane reaper (#3776): pane job handles held by a
// process that outlives a crashed daemon.
#[cfg(all(
    windows,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod pane_reaper_win;
#[cfg(all(
    windows,
    feature = "native-core",
    feature = "bindings",
    not(target_arch = "wasm32")
))]
mod pane_reaper_protocol;

// The AgentDetector's row scan and hint tail (`line-scan-v2`). Its tests run with native-core.
#[cfg(feature = "native-core")]
#[cfg_attr(not(feature = "bindings"), allow(dead_code))]
mod line_scan;
