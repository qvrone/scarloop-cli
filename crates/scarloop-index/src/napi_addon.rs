//! The Node addon (feature `napi`). Results cross as JSON text: one `JSON.parse` in V8 is faster than
//! building the object graph through N-API calls, and keeps the shape identical to the CLI's.

use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::path::PathBuf;

#[napi(js_name = "indexRepo")]
pub fn index_repo(root: String) -> Result<String> {
    let index = crate::index_repo(&PathBuf::from(root)).map_err(|e| Error::from_reason(e.to_string()))?;
    serde_json::to_string(&index).map_err(|e| Error::from_reason(e.to_string()))
}

#[derive(serde::Deserialize)]
struct InFile {
    path: String,
    text: String,
}

#[derive(serde::Serialize)]
struct Edge {
    from: String,
    to: String,
    line: usize,
    specifier: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Texts<'a> {
    files: &'a [crate::FileEntry],
    edges: Vec<Edge>,
    elapsed_ms: u128,
}

/// Index files already in memory. Input is JSON `[{ path, text }]`; output is the index plus the import edges the
/// local resolver finds among those paths (relative JS/TS, Python modules, Rust `mod`).
#[napi(js_name = "indexFiles")]
pub fn index_files(files_json: String) -> Result<String> {
    let input: Vec<InFile> = serde_json::from_str(&files_json).map_err(|e| Error::from_reason(e.to_string()))?;
    let pairs: Vec<(String, String)> = input.into_iter().map(|f| (f.path, f.text)).collect();
    let index = crate::index_texts(&pairs);
    let paths: std::collections::HashSet<&str> = index.files.iter().map(|f| f.path.as_str()).collect();
    let mut edges = Vec::new();
    for f in &index.files {
        for (to, line, specifier) in crate::repo_map::resolve_edges(f, &paths) {
            edges.push(Edge { from: f.path.clone(), to, line, specifier });
        }
    }
    serde_json::to_string(&Texts { files: &index.files, edges, elapsed_ms: index.elapsed_ms }).map_err(|e| Error::from_reason(e.to_string()))
}

/// Window statistics for the BM25 ranker (`bm25.rs`). `texts` are the file texts in order, `terms` the distinct
/// lower-case query terms. The result is JSON `{ docCount, totalLen, df, windows }`, each window the array `[file,
/// startLine, endLine, len, ...tf]`; only windows holding a query term are listed.
#[napi(js_name = "bm25Windows")]
pub fn bm25_windows(texts: Vec<String>, terms: Vec<String>, chunk_lines: u32, chunk_stride: u32) -> Result<String> {
    if terms.iter().any(|t| t.is_empty() || !t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())) {
        return Err(Error::from_reason("bm25Windows: terms must be non-empty lower-case ASCII letters and digits"));
    }
    let stats = crate::bm25::window_stats(&texts, &terms, chunk_lines as usize, chunk_stride as usize);
    let windows: Vec<Vec<u64>> = stats
        .windows
        .iter()
        .map(|w| {
            let mut row = vec![w.file as u64, w.start_line as u64, w.end_line as u64, w.len];
            row.extend(w.tf.iter().map(|&f| u64::from(f)));
            row
        })
        .collect();
    serde_json::to_string(&serde_json::json!({
        "docCount": stats.doc_count,
        "totalLen": stats.total_len,
        "df": stats.df,
        "windows": windows,
    }))
    .map_err(|e| Error::from_reason(e.to_string()))
}

/// GR-COMM-1 community detection (`graph.rs`). `edges` is a flat `[from0, to0, from1, to1, ...]` of node indices
/// (4294967295 marks an end that is not a known node). The result is a flat `Uint32Array`: `[groups, (members,
/// ...member indices, inside, ...edge indices) per group]`.
#[napi(js_name = "communityGroups")]
pub fn community_groups(n: u32, edges: Uint32Array, max_levels: u32, max_groups: u32) -> Result<Uint32Array> {
    let flat: &[u32] = edges.as_ref();
    if flat.len() % 2 != 0 {
        return Err(Error::from_reason("communityGroups: edges must hold pairs of node indices"));
    }
    let pairs: Vec<(u32, u32)> = flat.chunks_exact(2).map(|c| (c[0], c[1])).collect();
    let groups = crate::graph::community_groups(n as usize, &pairs, max_levels as usize, max_groups as usize);
    let mut out: Vec<u32> = vec![groups.len() as u32];
    for g in &groups {
        out.push(g.members.len() as u32);
        out.extend(&g.members);
        out.push(g.inside.len() as u32);
        out.extend(&g.inside);
    }
    Ok(Uint32Array::new(out))
}

#[napi(js_name = "repoMap")]
pub fn repo_map(root: String, budget: u32) -> Result<String> {
    let index = crate::index_repo(&PathBuf::from(root)).map_err(|e| Error::from_reason(e.to_string()))?;
    serde_json::to_string(&crate::repo_map::repo_map(&index, budget as usize)).map_err(|e| Error::from_reason(e.to_string()))
}
