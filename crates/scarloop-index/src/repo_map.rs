//! The token-budgeted repo map (Aider-style, as CE-1's `repoMapItems`): files ranked by how many
//! files import them, then by path, each with its exported symbols as `kind name:line`.
//! Import resolution here is local and approximate: relative JS/TS specifiers, Python modules
//! under the root, and Rust `mod x;`. Tokens are estimated as ceil(JSON chars / 4).

use crate::{FileEntry, Index, Language};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapItem {
    pub path: String,
    pub imported_by: usize,
    pub is_test: bool,
    pub symbols: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoMap {
    pub budget: usize,
    pub files: Vec<MapItem>,
    pub omitted: usize,
    pub total_files: usize,
    pub tokens_used: usize,
}

pub fn tokens(s: &str) -> usize {
    s.chars().count().div_ceil(4)
}

fn dir_of(p: &str) -> &str {
    p.rfind('/').map(|i| &p[..i]).unwrap_or("")
}

fn join(dir: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = if dir.is_empty() { vec![] } else { dir.split('/').collect() };
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}

const JS_EXT: &[&str] = &[".ts", ".tsx", ".d.ts", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];

/// Where one file's imports point, among the indexed paths.
pub fn resolve(f: &FileEntry, paths: &HashSet<&str>) -> Vec<String> {
    let dir = dir_of(&f.path);
    let mut out = Vec::new();
    let mut push = |p: String| {
        if p != f.path && !out.contains(&p) {
            out.push(p);
        }
    };
    for i in &f.imports {
        let s = i.specifier.as_str();
        match f.language {
            Some(Language::Typescript | Language::Tsx | Language::Javascript) if s.starts_with('.') => {
                let Some(base) = join(dir, s) else { continue };
                let stem = base.strip_suffix(".js").or_else(|| base.strip_suffix(".jsx")).unwrap_or(&base).to_string();
                let mut cands = vec![base.clone()];
                for e in JS_EXT {
                    cands.push(format!("{stem}{e}"));
                    cands.push(format!("{base}/index{e}"));
                }
                if let Some(p) = cands.into_iter().find(|c| paths.contains(c.as_str())) {
                    push(p);
                }
            }
            Some(Language::Python) => {
                let level = s.chars().take_while(|c| *c == '.').count();
                let module = s[level..].replace('.', "/");
                let mut base = if level == 0 { String::new() } else { dir.to_string() };
                for _ in 1..level.max(1) {
                    base = dir_of(&base).to_string();
                }
                let joined = [base.as_str(), module.as_str()].iter().filter(|x| !x.is_empty()).cloned().collect::<Vec<_>>().join("/");
                for c in [format!("{joined}.py"), format!("{joined}/__init__.py")] {
                    if paths.contains(c.as_str()) {
                        push(c);
                        break;
                    }
                }
            }
            Some(Language::Rust) => {
                if let Some(m) = s.strip_prefix("mod ") {
                    for c in [format!("{}{m}.rs", if dir.is_empty() { String::new() } else { format!("{dir}/") }), format!("{}{m}/mod.rs", if dir.is_empty() { String::new() } else { format!("{dir}/") })] {
                        if paths.contains(c.as_str()) {
                            push(c);
                            break;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// `resolve` with the line and specifier each edge was read from, `(to, line, specifier)`, one per target. Each import
/// is resolved alone through `resolve`, so this cannot disagree with it.
pub fn resolve_edges(f: &FileEntry, paths: &HashSet<&str>) -> Vec<(String, usize, String)> {
    let mut out: Vec<(String, usize, String)> = Vec::new();
    for i in &f.imports {
        let one = FileEntry {
            path: f.path.clone(),
            language: f.language,
            bytes: 0,
            is_test: f.is_test,
            symbols: vec![],
            symbols_truncated: false,
            imports: vec![i.clone()],
            error: None,
        };
        for to in resolve(&one, paths) {
            if !out.iter().any(|e| e.0 == to) {
                out.push((to, i.line, i.specifier.clone()));
            }
        }
    }
    out
}

pub fn imported_by(index: &Index) -> HashMap<String, usize> {
    let paths: HashSet<&str> = index.files.iter().map(|f| f.path.as_str()).collect();
    let mut counts = HashMap::new();
    for f in &index.files {
        for to in resolve(f, &paths) {
            *counts.entry(to).or_insert(0) += 1;
        }
    }
    counts
}

pub fn items(index: &Index) -> Vec<MapItem> {
    let counts = imported_by(index);
    let mut items: Vec<MapItem> = index
        .files
        .iter()
        .map(|f| MapItem {
            path: f.path.clone(),
            imported_by: counts.get(&f.path).copied().unwrap_or(0),
            is_test: f.is_test,
            symbols: f.symbols.iter().filter(|s| s.exported).map(|s| format!("{} {}:{}", s.kind, s.name, s.line)).collect(),
        })
        .collect();
    items.sort_by(|a, b| b.imported_by.cmp(&a.imported_by).then_with(|| a.path.cmp(&b.path)));
    items
}

/// The longest prefix of the ranked items whose JSON fits `budget` tokens.
pub fn repo_map(index: &Index, budget: usize) -> RepoMap {
    let all = items(index);
    let total_files = index.files.len();
    let mut map = RepoMap { budget, files: vec![], omitted: 0, total_files, tokens_used: 0 };
    let mut used = tokens(&serde_json::to_string(&map).unwrap_or_default());
    let mut kept = 0;
    for it in &all {
        let cost = tokens(&serde_json::to_string(it).unwrap_or_default()) + 1;
        if used + cost > budget {
            break;
        }
        used += cost;
        kept += 1;
    }
    map.files = all[..kept].to_vec();
    map.omitted = all.len() - kept;
    map.tokens_used = used;
    map
}
