//! A repository indexer for large codebases. Files (via `ignore`, honouring .gitignore), symbols and import specifiers
//! (via tree-sitter: TypeScript, TSX, JavaScript, Python, Rust, Go) and a token-budgeted repo map. The JS/TS and
//! Python symbol rules mirror X4's TypeScript path (`code-parse-ts.ts`, `code-parse-py.ts`) so CE-1's `find_symbol`
//! and `repo_map` see the same set.

use rayon::prelude::*;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use tree_sitter::{Node, Parser, Tree};

mod symbols;
pub use symbols::extract;

pub mod bm25;
pub mod graph;

#[cfg(feature = "napi")]
mod napi_addon;

/// X4's `CONTEXT_RETRIEVAL_LIMITS.maxSymbolsPerFile`.
pub const MAX_SYMBOLS_PER_FILE: usize = 200;
/// Files above this size are listed but not parsed.
pub const MAX_PARSE_BYTES: u64 = 1 << 20;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Typescript,
    Tsx,
    Javascript,
    Python,
    Rust,
    Go,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Symbol {
    pub name: String,
    pub kind: &'static str,
    pub line: usize,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Import {
    pub specifier: String,
    pub line: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub language: Option<Language>,
    pub bytes: u64,
    pub is_test: bool,
    pub symbols: Vec<Symbol>,
    pub symbols_truncated: bool,
    pub imports: Vec<Import>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    pub root: String,
    pub files: Vec<FileEntry>,
    pub elapsed_ms: u128,
}

pub fn language_of(path: &str) -> Option<Language> {
    let base = path.rsplit('/').next().unwrap_or(path);
    let ext = match base.rfind('.') {
        Some(i) if i > 0 => base[i..].to_ascii_lowercase(),
        _ => return None,
    };
    Some(match ext.as_str() {
        ".ts" | ".mts" | ".cts" => Language::Typescript,
        ".tsx" => Language::Tsx,
        ".js" | ".jsx" | ".mjs" | ".cjs" => Language::Javascript,
        ".py" => Language::Python,
        ".rs" => Language::Rust,
        ".go" => Language::Go,
        _ => return None,
    })
}

/// X4's `isTestPath`, without a regex dependency.
pub fn is_test_path(path: &str) -> bool {
    let base = path.rsplit('/').next().unwrap_or(path);
    let spec_or_test = {
        // /\.(spec|test)\.[^.]+$/ on the base name
        let parts: Vec<&str> = base.split('.').collect();
        parts.len() >= 3 && {
            let n = parts.len();
            (parts[n - 2] == "spec" || parts[n - 2] == "test") && !parts[n - 1].is_empty()
        }
    };
    let dir = format!("/{path}");
    spec_or_test
        || dir.contains("/__tests__/")
        || dir.contains("/test/")
        || dir.contains("/tests/")
        || (base.starts_with("test_") && base.ends_with(".py"))
        || base.ends_with("_test.py")
}

/// Line starts by byte offset. JS/TS count `\n`, `\r\n`, `\r`, U+2028 and U+2029 as breaks (the
/// TypeScript scanner); Python counts `\n`, `\r\n` and `\r`.
pub struct Lines(Vec<usize>);

impl Lines {
    pub fn new(src: &[u8], unicode_breaks: bool) -> Self {
        let mut starts = vec![0];
        let mut i = 0;
        while i < src.len() {
            match src[i] {
                b'\n' => starts.push(i + 1),
                b'\r' => {
                    if src.get(i + 1) == Some(&b'\n') {
                        i += 1;
                    }
                    starts.push(i + 1);
                }
                0xE2 if unicode_breaks && src.get(i + 1) == Some(&0x80) && matches!(src.get(i + 2), Some(0xA8) | Some(0xA9)) => {
                    i += 2;
                    starts.push(i + 1);
                }
                _ => {}
            }
            i += 1;
        }
        Lines(starts)
    }

    /// 1-based line of a byte offset.
    pub fn line_of(&self, byte: usize) -> usize {
        match self.0.binary_search(&byte) {
            Ok(i) => i + 1,
            Err(i) => i,
        }
    }
}

fn parser_for(lang: Language) -> Parser {
    let mut p = Parser::new();
    let l: tree_sitter::Language = match lang {
        Language::Typescript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        Language::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        Language::Javascript => tree_sitter_javascript::LANGUAGE.into(),
        Language::Python => tree_sitter_python::LANGUAGE.into(),
        Language::Rust => tree_sitter_rust::LANGUAGE.into(),
        Language::Go => tree_sitter_go::LANGUAGE.into(),
    };
    p.set_language(&l).expect("grammar version matches tree-sitter");
    p
}

pub(crate) fn parse(lang: Language, src: &[u8]) -> Option<Tree> {
    thread_local! {
        static PARSERS: std::cell::RefCell<HashMap<u8, Parser>> = std::cell::RefCell::new(HashMap::new());
    }
    PARSERS.with(|ps| {
        let mut ps = ps.borrow_mut();
        let p = ps.entry(lang as u8).or_insert_with(|| parser_for(lang));
        p.reset();
        p.parse(src, None)
    })
}

pub(crate) fn text<'a>(n: Node, src: &'a [u8]) -> &'a str {
    std::str::from_utf8(&src[n.byte_range()]).unwrap_or("")
}

/// One file's entry from its repo-relative path and bytes.
pub fn index_file(path: &str, src: &[u8]) -> FileEntry {
    let language = language_of(path);
    let mut entry = FileEntry {
        path: path.to_string(),
        language,
        bytes: src.len() as u64,
        is_test: is_test_path(path),
        symbols: vec![],
        symbols_truncated: false,
        imports: vec![],
        error: None,
    };
    let Some(lang) = language else { return entry };
    if src.len() as u64 > MAX_PARSE_BYTES {
        entry.error = Some("too_large".into());
        return entry;
    }
    let got = extract(lang, src);
    entry.error = got.error;
    entry.imports = got.imports;
    let mut syms = got.symbols;
    syms.sort_by_key(|s| s.line); // stable, as X4's sort
    entry.symbols_truncated = syms.len() > MAX_SYMBOLS_PER_FILE;
    syms.truncate(MAX_SYMBOLS_PER_FILE);
    entry.symbols = syms;
    entry
}

/// Every file under `root` that `ignore` would keep (.gitignore, .ignore, hidden files skipped),
/// sorted by path, parsed in parallel.
pub fn index_repo(root: &Path) -> std::io::Result<Index> {
    let t0 = std::time::Instant::now();
    let paths = std::sync::Mutex::new(Vec::new());
    ignore::WalkBuilder::new(root)
        .require_git(false)
        .build_parallel()
        .run(|| {
            let paths = &paths;
            Box::new(move |r| {
                if let Ok(e) = r {
                    if e.file_type().map(|t| t.is_file()).unwrap_or(false) {
                        paths.lock().unwrap().push(e.into_path());
                    }
                }
                ignore::WalkState::Continue
            })
        });
    let mut paths = paths.into_inner().unwrap();
    paths.sort();
    let files: Vec<FileEntry> = paths
        .par_iter()
        .map(|p| {
            let rel = p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/");
            match std::fs::read(p) {
                Ok(src) => index_file(&rel, &src),
                Err(e) => {
                    let mut f = index_file(&rel, b"");
                    f.error = Some(format!("read_failed: {e}"));
                    f
                }
            }
        })
        .collect();
    Ok(Index { root: root.to_string_lossy().into_owned(), files, elapsed_ms: t0.elapsed().as_millis() })
}

/// The same index over files already in memory (a collection revision's corpus), as `(path, text)`. Sorted by path and
/// parsed in parallel, exactly as `index_repo`; `root` is empty.
pub fn index_texts(files: &[(String, String)]) -> Index {
    let t0 = std::time::Instant::now();
    let mut entries: Vec<FileEntry> = files.par_iter().map(|(path, text)| index_file(path, text.as_bytes())).collect();
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Index { root: String::new(), files: entries, elapsed_ms: t0.elapsed().as_millis() }
}

pub mod repo_map;
