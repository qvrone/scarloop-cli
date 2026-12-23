//! Community detection for the RET-2 GraphRAG build, a faithful port of `detectCommunities` in
//! `libs/agent-runtime/src/graphrag/communities.ts` (rule GR-COMM-1: Louvain modularity optimisation over the
//! undirected graph, parallel edges adding weight, a fixed visiting order, ties to the lowest community) plus the
//! one-pass grouping of each community's inside edges that `buildCommunities` used to do with one scan of ALL edges
//! per community.
//!
//! The graph arrives as integers. The caller sorts the entity ids with JavaScript's own string order and numbers
//! them, so "the lowest id" is "the lowest index" here and no string comparison happens in Rust at all (UTF-16 and
//! UTF-8 order differ for some characters; this way they cannot disagree). Every weight is a multiple of one half
//! and far below 2^52, so every sum is exact whatever order it is taken in, and the only inexact operations, the
//! product and the division in the modularity gain, are the same IEEE operations in the same order as the
//! TypeScript expression. Same inputs, same communities, bit for bit.

pub const NONE: u32 = u32::MAX;

/// Adjacency of a weighted undirected graph: for each node its neighbours (ascending) and the summed weight.
type Adjacency = Vec<Vec<(u32, f64)>>;

/// Sort `(from, to, weight)` triples and add the weights of equal pairs.
fn build(n: usize, mut triples: Vec<(u32, u32, f64)>) -> Adjacency {
    triples.sort_unstable_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
    let mut adj: Adjacency = vec![Vec::new(); n];
    for (a, b, w) in triples {
        let list = &mut adj[a as usize];
        match list.last_mut() {
            Some(last) if last.0 == b => last.1 += w,
            _ => list.push((b, w)),
        }
    }
    adj
}

/// Louvain over nodes `0..n` and `edges` (pairs of node indices; a pair with `NONE`, an index past `n` or two equal
/// ends adds nothing). Returns the groups of original nodes the last level ended with, every group non-empty.
pub fn louvain(n: usize, edges: &[(u32, u32)], max_levels: usize) -> Vec<Vec<u32>> {
    let mut triples: Vec<(u32, u32, f64)> = Vec::with_capacity(edges.len() * 2);
    for &(a, b) in edges {
        if (a as usize) >= n || (b as usize) >= n || a == b {
            continue;
        }
        triples.push((a, b, 1.0));
        triples.push((b, a, 1.0));
    }
    let mut adj = build(n, triples);
    let mut selfw: Vec<f64> = vec![0.0; n];
    let mut members: Vec<Vec<u32>> = (0..n as u32).map(|i| vec![i]).collect();

    for _level in 0..max_levels {
        let n = adj.len();
        let degree: Vec<f64> = (0..n).map(|i| adj[i].iter().map(|x| x.1).sum::<f64>() + 2.0 * selfw[i]).collect();
        let m2: f64 = degree.iter().sum();
        if m2 == 0.0 {
            break;
        }
        let mut comm: Vec<u32> = (0..n as u32).collect();
        let mut total = degree.clone();
        let mut moved_any = false;
        let mut scratch: Vec<f64> = vec![0.0; n];
        let mut touched: Vec<u32> = Vec::new();
        for _pass in 0..20 {
            let mut moved = false;
            for i in 0..n {
                let own = comm[i];
                touched.clear();
                for &(j, w) in &adj[i] {
                    let c = comm[j as usize];
                    // Every weight is at least one half, so a zero slot is a community not seen yet.
                    if scratch[c as usize] == 0.0 {
                        touched.push(c);
                    }
                    scratch[c as usize] += w;
                }
                total[own as usize] -= degree[i];
                let mut best = own;
                let mut best_gain = scratch[own as usize] - (total[own as usize] * degree[i]) / m2;
                touched.sort_unstable();
                for &c in &touched {
                    let gain = scratch[c as usize] - (total[c as usize] * degree[i]) / m2;
                    if gain > best_gain + 1e-12 {
                        best = c;
                        best_gain = gain;
                    }
                }
                for &c in &touched {
                    scratch[c as usize] = 0.0;
                }
                total[best as usize] += degree[i];
                if best != own {
                    comm[i] = best;
                    moved = true;
                    moved_any = true;
                }
            }
            if !moved {
                break;
            }
        }
        if !moved_any {
            break;
        }
        // Aggregate: each community becomes one node, numbered in order of its first member.
        let mut label: Vec<u32> = vec![NONE; n];
        let mut next_n = 0u32;
        for &c in &comm {
            if label[c as usize] == NONE {
                label[c as usize] = next_n;
                next_n += 1;
            }
        }
        let next_n = next_n as usize;
        let mut next_self = vec![0.0f64; next_n];
        let mut next_members: Vec<Vec<u32>> = vec![Vec::new(); next_n];
        let mut next_triples: Vec<(u32, u32, f64)> = Vec::new();
        for i in 0..n {
            let ci = label[comm[i] as usize];
            next_self[ci as usize] += selfw[i];
            let moved_members = std::mem::take(&mut members[i]);
            next_members[ci as usize].extend(moved_members);
            for &(j, w) in &adj[i] {
                let cj = label[comm[j as usize] as usize];
                if ci == cj {
                    next_self[ci as usize] += w / 2.0;
                } else {
                    next_triples.push((ci, cj, w));
                }
            }
        }
        adj = build(next_n, next_triples);
        selfw = next_self;
        members = next_members;
        if adj.len() == 1 {
            break;
        }
    }
    members
}

/// One community as the build wants it: its members (ascending index) and the indices, in edge order, of the
/// edges with both ends inside it (a self-loop on a member counts, as it did when `buildCommunities` filtered).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Group {
    pub members: Vec<u32>,
    pub inside: Vec<u32>,
}

/// GR-COMM-1 end to end: Louvain, communities of one dropped, biggest first then lowest first member, at most
/// `max_groups`, and each one's inside edges found in a single pass over `edges`.
pub fn community_groups(n: usize, edges: &[(u32, u32)], max_levels: usize, max_groups: usize) -> Vec<Group> {
    let mut groups: Vec<Vec<u32>> = louvain(n, edges, max_levels).into_iter().filter(|g| g.len() >= 2).collect();
    for g in &mut groups {
        g.sort_unstable();
    }
    groups.sort_by(|a, b| b.len().cmp(&a.len()).then(a[0].cmp(&b[0])));
    groups.truncate(max_groups);
    let mut group_of: Vec<u32> = vec![NONE; n];
    for (gi, g) in groups.iter().enumerate() {
        for &m in g {
            group_of[m as usize] = gi as u32;
        }
    }
    let mut inside: Vec<Vec<u32>> = vec![Vec::new(); groups.len()];
    for (ei, &(a, b)) in edges.iter().enumerate() {
        if (a as usize) >= n || (b as usize) >= n {
            continue;
        }
        let (ga, gb) = (group_of[a as usize], group_of[b as usize]);
        if ga != NONE && ga == gb {
            inside[ga as usize].push(ei as u32);
        }
    }
    groups.into_iter().zip(inside).map(|(members, inside)| Group { members, inside }).collect()
}
