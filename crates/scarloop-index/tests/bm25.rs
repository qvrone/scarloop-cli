//! The term rules and window counting of `bm25.rs`. The expected terms were produced by running the TypeScript
//! `identifierTerms` (libs/agent-runtime/src/context/sources/retrieval.ts), not by this crate.

use scarloop_index::bm25::{identifier_terms, window_stats};

fn terms_of(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    identifier_terms(line, &mut |t| out.push(String::from_utf8(t.to_vec()).unwrap()));
    out
}

#[test]
fn identifier_terms_equal_the_typescript_terms() {
    let cases: &[(&str, &[&str])] = &[
        ("HTTPServer", &["http", "server", "httpserver"]),
        ("getUserName2", &["get", "user", "name", "getusername2"]),
        ("ABcDEf", &["bc", "ef", "abcdef"]),
        ("XMLHttpRequest", &["xml", "http", "request", "xmlhttprequest"]),
        ("user_id and the Set", &["user", "id", "set"]),
        ("x1Y2", &["x1y2"]),
        ("a1b2C3", &["a1b2c3"]),
        ("OAuth2Token", &["auth", "token", "oauth2token"]),
        ("mixedUPPERlower", &["mixed", "uppe", "rlower", "mixedupperlower"]),
        ("HTMLParser2Go", &["html", "parser", "go", "htmlparser2go"]),
        ("AAbBCc", &["ab", "cc", "aabbcc"]),
        ("Ünïcode naïveBayes", &["code", "na", "ve", "bayes", "vebayes"]),
        ("0x1F 2fa v2Api", &["0x1f", "fa", "2fa", "api", "v2api"]),
    ];
    for (line, want) in cases {
        assert_eq!(terms_of(line), want.iter().map(|s| s.to_string()).collect::<Vec<_>>(), "{line}");
    }
}

#[test]
fn windows_start_every_stride_lines_and_stop_at_the_one_that_reaches_the_end() {
    // 20 lines, chunk 12, stride 6: windows 1-12, 7-18, 13-20 (the third reaches the end, so there is no fourth).
    let text: String = (0..20).map(|i| if i == 8 { "needle\n".to_string() } else { "x\n".to_string() }).collect();
    let stats = window_stats(&[text], &["needle".to_string()], 12, 6);
    assert_eq!(stats.doc_count, 3);
    assert_eq!(stats.df, vec![2]);
    let spans: Vec<(usize, usize)> = stats.windows.iter().map(|w| (w.start_line, w.end_line)).collect();
    assert_eq!(spans, vec![(1, 12), (7, 18)]);
    // `x` is one character, so it is not a term; each window's length counts only the needle.
    assert_eq!(stats.total_len, 2);
}

#[test]
fn a_trailing_newline_is_not_a_line_and_an_empty_file_is_one_empty_window() {
    let stats = window_stats(&["".to_string(), "\n".to_string(), "needle".to_string(), "needle\n".to_string()], &["needle".to_string()], 12, 6);
    assert_eq!(stats.doc_count, 4);
    assert_eq!(stats.df, vec![2]);
    assert_eq!(stats.windows.iter().map(|w| (w.file, w.start_line, w.end_line)).collect::<Vec<_>>(), vec![(2, 1, 1), (3, 1, 1)]);
}

#[test]
fn windows_come_back_in_file_order_whatever_the_thread_schedule() {
    let texts: Vec<String> = (0..400).map(|i| format!("needle {i}\nneedle\n")).collect();
    let stats = window_stats(&texts, &["needle".to_string()], 12, 6);
    let files: Vec<usize> = stats.windows.iter().map(|w| w.file).collect();
    let mut sorted = files.clone();
    sorted.sort_unstable();
    assert_eq!(files, sorted);
    assert_eq!(files.len(), 400);
}
