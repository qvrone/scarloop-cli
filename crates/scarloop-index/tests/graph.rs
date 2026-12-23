//! Community detection (`graph.rs`). The agreement with the TypeScript Louvain on thousands of random and planted
//! graphs is checked in libs/agent-runtime/src/graphrag/communities-native.spec.ts, against the TypeScript
//! implementation; these are the small cases whose answer can be read off the graph.

use scarloop_index::graph::{community_groups, louvain, NONE};

/// Two 4-cliques (0-3 and 4-7) joined by the single edge 3-4.
fn two_cliques() -> Vec<(u32, u32)> {
    let mut edges = Vec::new();
    for base in [0u32, 4] {
        for a in 0..4 {
            for b in (a + 1)..4 {
                edges.push((base + a, base + b));
            }
        }
    }
    edges.push((3, 4));
    edges
}

#[test]
fn two_cliques_joined_by_a_bridge_are_two_communities() {
    let groups = community_groups(8, &two_cliques(), 5, 200);
    let members: Vec<Vec<u32>> = groups.iter().map(|g| g.members.clone()).collect();
    assert_eq!(members, vec![vec![0, 1, 2, 3], vec![4, 5, 6, 7]]);
    // The bridge (the last edge, index 12) is inside neither community; every clique edge is inside its own.
    assert_eq!(groups[0].inside, (0..6).collect::<Vec<u32>>());
    assert_eq!(groups[1].inside, (6..12).collect::<Vec<u32>>());
}

#[test]
fn a_community_of_one_is_not_a_community_and_the_list_is_cut_at_max_groups() {
    // 0-1 and 2-3 and 4-5 are three pairs; 6 is alone.
    let edges = vec![(0, 1), (2, 3), (4, 5)];
    let all = community_groups(7, &edges, 5, 200);
    assert_eq!(all.iter().map(|g| g.members.clone()).collect::<Vec<_>>(), vec![vec![0, 1], vec![2, 3], vec![4, 5]]);
    let cut = community_groups(7, &edges, 5, 2);
    assert_eq!(cut.len(), 2);
}

#[test]
fn repeated_edges_add_weight_and_self_loops_and_unknown_ends_never_cluster_but_a_self_loop_inside_a_community_still_counts_as_inside() {
    let edges = vec![(0, 1), (0, 1), (1, 1), (NONE, 0), (9, 1), (2, 3)];
    let groups = community_groups(4, &edges, 5, 200);
    assert_eq!(groups.iter().map(|g| g.members.clone()).collect::<Vec<_>>(), vec![vec![0, 1], vec![2, 3]]);
    assert_eq!(groups[0].inside, vec![0, 1, 2]);
    assert_eq!(groups[1].inside, vec![5]);
}

#[test]
fn no_edges_means_every_node_alone() {
    assert!(community_groups(5, &[], 5, 200).is_empty());
    let singles = louvain(3, &[], 5);
    assert_eq!(singles, vec![vec![0], vec![1], vec![2]]);
}

#[test]
fn the_same_graph_always_gives_the_same_communities() {
    let first = community_groups(8, &two_cliques(), 5, 200);
    for _ in 0..20 {
        assert_eq!(community_groups(8, &two_cliques(), 5, 200), first);
    }
}
