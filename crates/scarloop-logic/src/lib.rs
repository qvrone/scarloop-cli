//! Datalog spike for the gate.
//!
//! ZEN decision tables answer flat questions: one row matches or none does. Three gate questions are
//! recursive and a table cannot express them:
//!   - can this person act, through any chain of roles?
//!   - is this automation step blocked, through any chain of dependencies, by a failed step?
//!   - was this send target named by the owner, directly or through values derived from what the owner named?
//! All three are reachability over typed edges. This crate answers them with a Datalog program (ascent),
//! and returns for every answer the shortest proof: the exact edges that make it true, so the proof can be
//! written into the signed audit row the way a rule id is today.
//!
//! Datalog always terminates (finite facts, monotone rules), so a recursive question cannot hang the gate;
//! MAX_FACTS bounds the input as well. Nothing here acts: it only decides.

use ascent::ascent;
use ascent::lattice::Dual;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Inputs above this many nodes or edges are refused (the caller treats a refusal as "ask a person").
pub const MAX_FACTS: usize = 200_000;

ascent! {
    struct Reach;
    relation edge(u32, u32, u32);       // from, to, index into the input edges
    relation start(u32);
    // Shortest hop count from a start node to every node it reaches.
    lattice dist(u32, u32, Dual<u32>);
    dist(s, s, Dual(0)) <-- start(s);
    dist(s, t, Dual(d + 1)) <-- dist(s, x, ?Dual(d)), edge(x, t, _);
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct Edge {
    pub from: String,
    pub to: String,
    pub label: String,
}

#[derive(Debug, Deserialize)]
pub struct Query {
    pub edges: Vec<Edge>,
    /// Where the chain may start (a person, a step, the values the owner named).
    pub from: Vec<String>,
    /// What is asked about (a permission, the failed steps, a send target).
    pub goals: Vec<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Answer {
    pub goal: String,
    pub holds: bool,
    /// The start node the shortest proof begins at.
    pub from: Option<String>,
    /// The edges, in order, from `from` to `goal`. Empty when `holds` is false, or when goal is itself a start.
    pub proof: Vec<Edge>,
}

#[derive(Debug, Serialize)]
pub struct Output {
    pub answers: Vec<Answer>,
    pub facts: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LogicError {
    TooLarge(usize),
}

impl std::fmt::Display for LogicError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LogicError::TooLarge(n) => write!(f, "SCARLOOP_LOGIC_TOO_LARGE: {n} facts > {MAX_FACTS}"),
        }
    }
}

pub fn answer(q: &Query) -> Result<Output, LogicError> {
    let mut ids: HashMap<String, u32> = HashMap::new();
    let mut names: Vec<String> = Vec::new();
    let mut intern = |s: &str| -> u32 {
        if let Some(&i) = ids.get(s) {
            return i;
        }
        let i = names.len() as u32;
        names.push(s.to_string());
        ids.insert(s.to_string(), i);
        i
    };
    let facts = q.edges.len() + q.from.len() + q.goals.len();
    if facts > MAX_FACTS {
        return Err(LogicError::TooLarge(facts));
    }
    let mut prog = Reach::default();
    for (i, e) in q.edges.iter().enumerate() {
        let (a, b) = (intern(&e.from), intern(&e.to));
        prog.edge.push((a, b, i as u32));
    }
    let starts: Vec<u32> = q.from.iter().map(|s| intern(s)).collect();
    for &s in &starts {
        prog.start.push((s,));
    }
    let goal_ids: Vec<u32> = q.goals.iter().map(|g| intern(g)).collect();
    prog.run();

    // dist index: (start, node) -> hops
    let mut dist: HashMap<(u32, u32), u32> = HashMap::with_capacity(prog.dist.len());
    for (s, t, Dual(d)) in prog.dist.iter() {
        dist.insert((*s, *t), *d);
    }
    // incoming edges per node, for proof reconstruction
    let mut incoming: HashMap<u32, Vec<(u32, u32)>> = HashMap::new();
    for (a, b, i) in prog.edge.iter() {
        incoming.entry(*b).or_default().push((*a, *i));
    }

    let answers = q
        .goals
        .iter()
        .zip(goal_ids)
        .map(|(goal, g)| {
            // The closest start that reaches the goal (ties: the first start given).
            let best = starts
                .iter()
                .filter_map(|&s| dist.get(&(s, g)).map(|&d| (d, s)))
                .min_by_key(|&(d, _)| d);
            match best {
                None => Answer { goal: goal.clone(), holds: false, from: None, proof: vec![] },
                Some((d, s)) => {
                    // Walk back: an incoming edge from a node exactly one hop closer to `s`.
                    let mut proof = Vec::with_capacity(d as usize);
                    let (mut node, mut left) = (g, d);
                    while left > 0 {
                        let (prev, i) = incoming[&node]
                            .iter()
                            .copied()
                            .filter(|(p, _)| dist.get(&(s, *p)) == Some(&(left - 1)))
                            .min_by_key(|&(_, i)| i)
                            .expect("a node at distance d>0 has a predecessor at d-1");
                        proof.push(q.edges[i as usize].clone());
                        node = prev;
                        left -= 1;
                    }
                    proof.reverse();
                    Answer { goal: goal.clone(), holds: true, from: Some(names[s as usize].clone()), proof }
                }
            }
        })
        .collect();
    Ok(Output { answers, facts })
}

/// JSON in, JSON out: the shape the TypeScript side and the napi addon use.
pub fn answer_json(input: &str) -> Result<String, String> {
    let q: Query = serde_json::from_str(input).map_err(|e| format!("SCARLOOP_LOGIC_BAD_INPUT: {e}"))?;
    let out = answer(&q).map_err(|e| e.to_string())?;
    serde_json::to_string(&out).map_err(|e| e.to_string())
}

#[cfg(feature = "napi")]
mod node {
    use napi_derive::napi;

    /// `logicAnswer(json)`: see `answer_json`. Errors are thrown with their SCARLOOP_LOGIC_* code.
    #[napi(js_name = "logicAnswer")]
    pub fn logic_answer(input: String) -> napi::Result<String> {
        super::answer_json(&input).map_err(napi::Error::from_reason)
    }
}
