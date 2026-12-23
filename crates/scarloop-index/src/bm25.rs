//! The counting half of the BM25 ranker in `libs/agent-runtime/src/context/sources/retrieval.ts` (`rankedHits`). Rust
//! does the part that scales with the corpus (split every file into lines, every line into identifier terms, every
//! overlapping window into term frequencies); the caller finishes with the same floating-point expression the
//! TypeScript ranker uses, so scores come out bit for bit the same (Rust and V8 may differ in the last bit of `ln`, so
//! the logarithm is never computed here).
//!
//! The term rules mirror `identifierTerms`:
//!   words are runs of ASCII letters and digits (any other byte, including every byte of a non-ASCII letter,
//!   separates); a word is cut where a lower-case letter or digit meets an upper-case letter (`getUser`),
//!   where an upper-case run meets a capitalised word (`HTTPServer` -> `HTTP Server`), and between a letter and
//!   a digit in either order (`user2` -> `user 2`); each part longer than one character and not a stop word is a
//!   term, and so is the whole word when it was cut (and is longer than one character).
//! Lines are `text.split('\n')` minus a trailing empty piece; windows are `chunk_lines` lines starting every
//! `chunk_stride` lines until one reaches the end.

use rayon::prelude::*;
use std::collections::HashMap;

const STOP: [&str; 12] = ["the", "and", "for", "with", "this", "that", "from", "are", "was", "not", "but", "its"];

fn is_upper(b: u8) -> bool {
    b.is_ascii_uppercase()
}
fn is_lower(b: u8) -> bool {
    b.is_ascii_lowercase()
}
fn is_digit(b: u8) -> bool {
    b.is_ascii_digit()
}
fn is_alpha(b: u8) -> bool {
    b.is_ascii_alphabetic()
}

/// Calls `emit` with every term (lower-case ASCII) of one line, in the order `identifierTerms` yields them.
pub fn identifier_terms(line: &str, emit: &mut impl FnMut(&[u8])) {
    let bytes = line.as_bytes();
    let mut buf: Vec<u8> = Vec::with_capacity(32);
    let mut cuts: Vec<usize> = Vec::with_capacity(8);
    let mut i = 0;
    while i < bytes.len() {
        if !bytes[i].is_ascii_alphanumeric() {
            i += 1;
            continue;
        }
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphanumeric() {
            i += 1;
        }
        let w = &bytes[start..i];
        cuts.clear();
        for k in 1..w.len() {
            let (p, c) = (w[k - 1], w[k]);
            if ((is_lower(p) || is_digit(p)) && is_upper(c)) || (is_alpha(p) && is_digit(c)) || (is_digit(p) && is_alpha(c)) {
                cuts.push(k);
            }
        }
        // An upper-case run of two or more, followed by a lower-case letter, gives its last capital to the next part.
        let mut k = 0;
        while k < w.len() {
            if is_upper(w[k]) {
                let run_start = k;
                while k < w.len() && is_upper(w[k]) {
                    k += 1;
                }
                if k - run_start >= 2 && k < w.len() && is_lower(w[k]) {
                    cuts.push(k - 1);
                }
            } else {
                k += 1;
            }
        }
        cuts.sort_unstable();
        cuts.dedup();
        let mut from = 0;
        for &cut in cuts.iter().chain(std::iter::once(&w.len())) {
            let part = &w[from..cut];
            from = cut;
            if part.len() > 1 {
                buf.clear();
                buf.extend(part.iter().map(|b| b.to_ascii_lowercase()));
                // Every byte is ASCII, so this is valid UTF-8.
                if !STOP.contains(&std::str::from_utf8(&buf).unwrap_or("")) {
                    emit(&buf);
                }
            }
        }
        if !cuts.is_empty() && w.len() > 1 {
            buf.clear();
            buf.extend(w.iter().map(|b| b.to_ascii_lowercase()));
            emit(&buf);
        }
    }
}

/// `viewLines`: split on `\n`, and a trailing empty piece after the last newline is not a line.
fn view_lines(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.len() > 1 && lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

/// One window that holds at least one query term.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Window {
    pub file: usize,
    pub start_line: usize,
    pub end_line: usize,
    pub len: u64,
    /// Frequency of each query term in the window, in the order the terms were given.
    pub tf: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Stats {
    /// Every window of every file, matching or not (BM25's N).
    pub doc_count: usize,
    /// Sum of every window's term count (BM25's average length is this over `doc_count`).
    pub total_len: u64,
    /// Windows containing each query term.
    pub df: Vec<usize>,
    /// The windows with at least one query term, in file order then line order.
    pub windows: Vec<Window>,
}

struct FileStats {
    doc_count: usize,
    total_len: u64,
    df: Vec<usize>,
    windows: Vec<Window>,
}

fn file_stats(file: usize, text: &str, index: &HashMap<&[u8], usize>, n_terms: usize, chunk_lines: usize, chunk_stride: usize) -> FileStats {
    let lines = view_lines(text);
    let n = lines.len();
    let mut line_len: Vec<u32> = Vec::with_capacity(n);
    let mut line_tf: Vec<u32> = vec![0; n * n_terms];
    for (li, line) in lines.iter().enumerate() {
        let mut len = 0u32;
        identifier_terms(line, &mut |term| {
            len += 1;
            if let Some(&t) = index.get(term) {
                line_tf[li * n_terms + t] += 1;
            }
        });
        line_len.push(len);
    }
    let mut out = FileStats { doc_count: 0, total_len: 0, df: vec![0; n_terms], windows: Vec::new() };
    let mut start = 0;
    while start < n {
        let end = n.min(start + chunk_lines);
        let mut len = 0u64;
        let mut tf = vec![0u32; n_terms];
        for li in start..end {
            len += u64::from(line_len[li]);
            for t in 0..n_terms {
                tf[t] += line_tf[li * n_terms + t];
            }
        }
        out.doc_count += 1;
        out.total_len += len;
        if tf.iter().any(|&f| f > 0) {
            for (t, &f) in tf.iter().enumerate() {
                if f > 0 {
                    out.df[t] += 1;
                }
            }
            out.windows.push(Window { file, start_line: start + 1, end_line: end, len, tf });
        }
        if end == n {
            break;
        }
        start += chunk_stride;
    }
    out
}

/// Window statistics for `terms` over `texts`. `terms` must be lower-case ASCII and distinct.
pub fn window_stats<S: AsRef<str> + Sync>(texts: &[S], terms: &[String], chunk_lines: usize, chunk_stride: usize) -> Stats {
    let index: HashMap<&[u8], usize> = terms.iter().enumerate().map(|(i, t)| (t.as_bytes(), i)).collect();
    let n_terms = terms.len();
    let per_file: Vec<FileStats> = texts
        .par_iter()
        .enumerate()
        .map(|(i, t)| file_stats(i, t.as_ref(), &index, n_terms, chunk_lines.max(1), chunk_stride.max(1)))
        .collect();
    let mut stats = Stats { doc_count: 0, total_len: 0, df: vec![0; n_terms], windows: Vec::new() };
    for f in per_file {
        stats.doc_count += f.doc_count;
        stats.total_len += f.total_len;
        for (t, d) in f.df.iter().enumerate() {
            stats.df[t] += d;
        }
        stats.windows.extend(f.windows);
    }
    stats
}
