//! scarloop-sandbox: read one JSON request on stdin, run the command under OS isolation, print one JSON result on
//! stdout. Exit 0 whenever a result was printed, including a refusal: the error is in the JSON.
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod linux_fence;
#[cfg(target_os = "linux")]
mod linux_meta;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod macos;
mod request;
mod run;
mod snapshot;

use std::io::Read;

fn main() {
    let mut raw = String::new();
    let info = || run::SandboxInfo { platform: run::PLATFORM, landlock_abi: None, network_granted: false, memory_limit_enforced: false };
    let result = if let Err(e) = std::io::stdin().take(1 << 20).read_to_string(&mut raw) {
        run::RunResult::failed("bad_request", format!("stdin: {e}"), info())
    } else {
        match serde_json::from_str::<request::Request>(&raw).map_err(|e| e.to_string()).and_then(|r| r.validate()) {
            Ok(plan) => run::execute(plan),
            Err(m) => run::RunResult::failed("bad_request", m, info()),
        }
    };
    println!("{}", serde_json::to_string(&result).expect("result serialises"));
}
