// /G3/G5: the symbol rules that must equal X4's TypeScript path, and the repo map budget.
use scarloop_index::{index_file, repo_map::repo_map, Index};

fn syms(path: &str, src: &str) -> Vec<String> {
    index_file(path, src.as_bytes()).symbols.iter().map(|s| format!("{}|{}|{}|{}", s.name, s.kind, s.line, s.exported)).collect()
}

#[test]
fn ts_declarations_and_export_modifier() {
    let src = "export function f() {}\nfunction* g() {}\nexport abstract class A {}\ninterface I {}\nexport type T = 1;\nenum E { a }\nexport default function d() {}\n";
    assert_eq!(syms("a.ts", src), ["f|function|1|true", "g|function|2|false", "A|class|3|true", "I|interface|4|false", "T|type|5|true", "E|enum|6|false", "d|function|7|true"]);
}

#[test]
fn ts_overloads_and_ambient_signatures_are_functions() {
    let src = "function o(a: string): void;\nfunction o(a: any) {}\nexport declare function x(): void;\ndeclare const c: number;\n";
    assert_eq!(syms("a.ts", src), ["o|function|1|false", "o|function|2|false", "x|function|3|true", "c|const|4|false"]);
}

#[test]
fn variable_statements_at_any_depth_but_not_for_initializers_or_patterns() {
    let src = "const a = 1, b = 2;\nfunction f() { let inner = 1; for (let i = 0; i < 1; i++) {} for (const k of []) {} }\nconst { d } = {};\nvar v;\n";
    assert_eq!(syms("a.ts", src), ["a|const|1|false", "b|const|1|false", "f|function|2|false", "inner|const|2|false", "v|const|4|false"]);
}

#[test]
fn class_and_function_expressions_are_not_symbols() {
    assert_eq!(syms("a.ts", "const A = class B {};\nconst g = function h() {};\n"), ["A|const|1|false", "g|const|2|false"]);
}

#[test]
fn javascript_class_names_are_identifiers() {
    assert_eq!(syms("a.mjs", "export class K extends Error {}\n"), ["K|class|1|true"]);
}

#[test]
fn a_nul_byte_does_not_end_the_file() {
    assert_eq!(syms("a.ts", "const s = `a\0b`;\nfunction after() {}\n"), ["s|const|1|false", "after|function|2|false"]);
}

#[test]
fn ts_line_breaks_include_cr_and_unicode_separators() {
    assert_eq!(syms("a.ts", "// x\u{2028}const a = 1;\rconst b = 2;\r\nconst c = 3;\n"), ["a|const|2|false", "b|const|3|false", "c|const|4|false"]);
}

#[test]
fn python_defs_at_any_depth_exported_only_at_top_and_public() {
    let src = "def f():\n    def g(): pass\nasync def _h(): pass\n@dec\nclass C:\n    def m(self): pass\n";
    assert_eq!(syms("a.py", src), ["f|def|1|true", "g|def|2|false", "_h|def|3|false", "C|class|5|true", "m|def|6|false"]);
}

#[test]
fn python_syntax_error_has_no_symbols() {
    let f = index_file("a.py", b"def f(:\n  pass\n");
    assert!(f.symbols.is_empty());
    assert_eq!(f.error.as_deref(), Some("SyntaxError"));
    let py2 = index_file("b.py", b"def f():\n    print 'x'\n");
    assert!(py2.symbols.is_empty(), "python 2 is a SyntaxError for ast");
}

#[test]
fn rust_and_go_symbols() {
    assert_eq!(syms("a.rs", "pub fn f() {}\nstruct S;\npub trait T {}\nconst C: u8 = 1;\n"), ["f|function|1|true", "S|class|2|false", "T|interface|3|true", "C|const|4|false"]);
    assert_eq!(
        syms("a.go", "package p\nfunc F() {}\ntype s struct{}\ntype I interface{}\nconst X = 1\nfunc g() { const y = 2 }\n"),
        ["F|function|2|true", "s|class|3|false", "I|interface|4|true", "X|const|5|true", "g|function|6|false"]
    );
}

#[test]
fn symbols_are_capped_at_200_per_file() {
    let src: String = (0..250).map(|i| format!("const a{i} = 1;\n")).collect();
    let f = index_file("a.ts", src.as_bytes());
    assert_eq!(f.symbols.len(), 200);
    assert!(f.symbols_truncated);
}

#[test]
fn repo_map_fits_the_budget_most_imported_first() {
    let files = vec![
        index_file("a.ts", b"import './lib';\nexport const a = 1;\n"),
        index_file("b.ts", b"import { x } from './lib.js';\nexport const b = 1;\n"),
        index_file("lib.ts", b"export function x() {}\n"),
    ];
    let index = Index { root: ".".into(), files, elapsed_ms: 0 };
    let full = repo_map(&index, 10_000);
    assert_eq!(full.files[0].path, "lib.ts");
    assert_eq!(full.files[0].imported_by, 2);
    assert_eq!(full.files[0].symbols, ["function x:1"]);
    assert_eq!(full.omitted, 0);
    // Every budget: kept files are a ranked prefix, and with any file kept the total fits the budget.
    let mut fewer = false;
    for budget in 0..=full.tokens_used {
        let m = repo_map(&index, budget);
        assert_eq!(m.files.len() + m.omitted, 3);
        assert!(m.files.iter().zip(&full.files).all(|(a, b)| a.path == b.path));
        if !m.files.is_empty() {
            assert!(m.tokens_used <= budget, "used {} of {}", m.tokens_used, budget);
        }
        fewer |= m.files.len() < 3 && !m.files.is_empty();
    }
    assert!(fewer, "some budget keeps part of the map");
    // The smallest budget that keeps everything is exactly what it uses; one token less drops a file.
    let least = (0..=10_000).find(|&b| repo_map(&index, b).omitted == 0).unwrap();
    assert_eq!(repo_map(&index, least).tokens_used, least);
    assert_eq!(repo_map(&index, least - 1).omitted, 1);
}

// The in-memory entry point the live tools call.
#[test]
fn index_texts_equals_index_file_per_path_and_is_sorted() {
    let files = vec![("b.ts".to_string(), "export const b = 1;\n".to_string()), ("a.ts".to_string(), "import { b } from './b.js';\nexport function a() {}\n".to_string())];
    let index = scarloop_index::index_texts(&files);
    assert_eq!(index.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["a.ts", "b.ts"]);
    for (path, text) in &files {
        let alone = index_file(path, text.as_bytes());
        let got = index.files.iter().find(|f| &f.path == path).unwrap();
        assert_eq!(got.symbols, alone.symbols);
        assert_eq!(got.imports, alone.imports);
    }
}

#[test]
fn resolve_edges_keeps_the_line_and_specifier_and_agrees_with_resolve() {
    use std::collections::HashSet;
    let files = vec![
        ("a.ts".to_string(), "\nimport { b } from './b.js';\nimport 'react';\n".to_string()),
        ("b.ts".to_string(), "export const b = 1;\n".to_string()),
    ];
    let index = scarloop_index::index_texts(&files);
    let paths: HashSet<&str> = index.files.iter().map(|f| f.path.as_str()).collect();
    let a = index.files.iter().find(|f| f.path == "a.ts").unwrap();
    assert_eq!(scarloop_index::repo_map::resolve_edges(a, &paths), vec![("b.ts".to_string(), 2, "./b.js".to_string())]);
    assert_eq!(scarloop_index::repo_map::resolve(a, &paths), vec!["b.ts".to_string()]);
}
