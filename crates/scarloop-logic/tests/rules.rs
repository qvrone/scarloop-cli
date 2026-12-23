use scarloop_logic::{answer, Edge, LogicError, Query, MAX_FACTS};

fn e(from: &str, to: &str, label: &str) -> Edge {
    Edge { from: from.into(), to: to.into(), label: label.into() }
}
fn q(edges: Vec<Edge>, from: &[&str], goals: &[&str]) -> Query {
    Query { edges, from: from.iter().map(|s| s.to_string()).collect(), goals: goals.iter().map(|s| s.to_string()).collect() }
}

#[test]
fn role_chain_grants_through_inheritance_with_its_proof() {
    // alice is a member of support; support inherits from ops; ops grants refund.issue.
    let edges = vec![
        e("person:alice", "role:support", "member"),
        e("role:support", "role:ops", "inherits"),
        e("role:ops", "perm:refund.issue", "grants"),
        e("role:sales", "perm:deal.close", "grants"),
    ];
    let out = answer(&q(edges, &["person:alice"], &["perm:refund.issue", "perm:deal.close"])).unwrap();
    let refund = &out.answers[0];
    assert!(refund.holds);
    assert_eq!(refund.from.as_deref(), Some("person:alice"));
    let labels: Vec<&str> = refund.proof.iter().map(|p| p.label.as_str()).collect();
    assert_eq!(labels, ["member", "inherits", "grants"]);
    assert!(!out.answers[1].holds, "alice has no path to sales' permission");
    assert!(out.answers[1].proof.is_empty());
}

#[test]
fn step_is_blocked_by_a_failed_step_any_depth_away() {
    // send_invoice -> build_invoice -> fetch_order(failed). fetch_customer is fine.
    let edges = vec![
        e("step:send_invoice", "step:build_invoice", "depends"),
        e("step:build_invoice", "step:fetch_order", "depends"),
        e("step:build_invoice", "step:fetch_customer", "depends"),
    ];
    let out = answer(&q(edges, &["step:send_invoice"], &["step:fetch_order", "step:other_failed"])).unwrap();
    assert!(out.answers[0].holds);
    assert_eq!(out.answers[0].proof.len(), 2);
    assert!(!out.answers[1].holds);
}

#[test]
fn send_target_owner_named_only_through_derivation_edges() {
    // The owner typed "acme invoices"; a read tool returned the contact for it; the agent wants to email it.
    let edges = vec![
        e("owner:acme invoices", "value:acme-account-17", "lookup"),
        e("value:acme-account-17", "email:billing@acme.example", "contact_of"),
        e("tool:inbox_read", "email:attacker@evil.example", "read_from_untrusted"),
    ];
    let out = answer(&q(edges, &["owner:acme invoices"], &["email:billing@acme.example", "email:attacker@evil.example"])).unwrap();
    assert!(out.answers[0].holds, "derived from what the owner named");
    assert!(!out.answers[1].holds, "an address seen only in untrusted text is not owner-named");
}

#[test]
fn cycles_terminate_and_the_shortest_proof_wins() {
    let edges = vec![
        e("a", "b", "x"),
        e("b", "c", "x"),
        e("c", "a", "x"),
        e("a", "c", "shortcut"),
        e("c", "goal", "x"),
    ];
    let out = answer(&q(edges, &["a"], &["goal"])).unwrap();
    let labels: Vec<&str> = out.answers[0].proof.iter().map(|p| p.label.as_str()).collect();
    assert_eq!(labels, ["shortcut", "x"]);
}

#[test]
fn a_start_is_its_own_goal_with_an_empty_proof() {
    let out = answer(&q(vec![], &["owner:x"], &["owner:x"])).unwrap();
    assert!(out.answers[0].holds);
    assert!(out.answers[0].proof.is_empty());
}

#[test]
fn oversized_input_is_refused_not_truncated() {
    let edges: Vec<Edge> = (0..=MAX_FACTS).map(|i| e(&format!("n{i}"), &format!("n{}", i + 1), "x")).collect();
    match answer(&q(edges, &["n0"], &["n1"])) {
        Err(LogicError::TooLarge(n)) => assert!(n > MAX_FACTS),
        other => panic!("expected TooLarge, got {other:?}"),
    }
}
