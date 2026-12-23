//! Symbols and import specifiers per language. JS/TS and Python follow X4's TypeScript path exactly; Rust and Go have
//! no TypeScript counterpart.

use crate::{parse, text, Import, Language, Lines, Symbol};
use tree_sitter::Node;

pub struct Extracted {
    pub symbols: Vec<Symbol>,
    pub imports: Vec<Import>,
    pub error: Option<String>,
}

pub fn extract(lang: Language, src: &[u8]) -> Extracted {
    let mut out = Extracted { symbols: vec![], imports: vec![], error: None };
    // tree-sitter's lexer reads a NUL byte as the end of input; the TypeScript scanner does not.
    // A space keeps every byte offset (and so every line) where it was.
    let cleaned;
    let src: &[u8] = if src.contains(&0) {
        cleaned = src.iter().map(|&b| if b == 0 { b' ' } else { b }).collect::<Vec<u8>>();
        &cleaned
    } else {
        src
    };
    let Some(tree) = parse(lang, src) else {
        out.error = Some("parser_unavailable".into());
        return out;
    };
    let root = tree.root_node();
    let lines = Lines::new(src, lang != Language::Python);
    let mut ctx = Ctx { src, lines: &lines, out: &mut out };
    match lang {
        Language::Typescript | Language::Tsx | Language::Javascript => walk(root, &mut |n| ctx.js(n)),
        Language::Python => {
            // `ast` rejects the file, so the TS path has no symbols for it; Python 2 statements are errors too.
            let mut py2 = false;
            walk(root, &mut |n| py2 |= matches!(n.kind(), "print_statement" | "exec_statement"));
            if root.has_error() || py2 {
                ctx.out.error = Some("SyntaxError".into());
                return out;
            }
            walk(root, &mut |n| ctx.py(n));
        }
        Language::Rust => walk(root, &mut |n| ctx.rust(n)),
        Language::Go => walk(root, &mut |n| ctx.go(n)),
    }
    if root.has_error() && out.error.is_none() {
        out.error = Some("parse_error".into());
    }
    out
}

/// Pre-order over every node, as `ts.forEachChild` / `ast.walk` visit (order is irrelevant after the line sort).
fn walk<'t>(root: Node<'t>, f: &mut impl FnMut(Node<'t>)) {
    let mut c = root.walk();
    loop {
        f(c.node());
        if c.goto_first_child() {
            continue;
        }
        loop {
            if c.goto_next_sibling() {
                break;
            }
            if !c.goto_parent() {
                return;
            }
        }
    }
}

struct Ctx<'a> {
    src: &'a [u8],
    lines: &'a Lines,
    out: &'a mut Extracted,
}

/// The string literal's content (without quotes), or None.
fn string_content(n: Node, src: &[u8]) -> Option<String> {
    match n.kind() {
        "string" | "interpreted_string_literal" | "raw_string_literal" => {
            let t = text(n, src);
            if t.len() >= 2 {
                Some(t[1..t.len() - 1].to_string())
            } else {
                None
            }
        }
        _ => None,
    }
}

impl Ctx<'_> {
    fn line(&self, n: Node) -> usize {
        self.lines.line_of(n.start_byte())
    }

    fn sym(&mut self, name: Option<Node>, kind: &'static str, exported: bool, ident_kinds: &[&str]) {
        if let Some(name) = name {
            if ident_kinds.contains(&name.kind()) {
                self.out.symbols.push(Symbol { name: text(name, self.src).to_string(), kind, line: self.line(name), exported });
            }
        }
    }

    fn import(&mut self, spec: String, at: Node) {
        let line = self.line(at);
        self.out.imports.push(Import { specifier: spec, line });
    }

    fn js(&mut self, n: Node) {
        // An `export` modifier: the declaration sits in an export statement, directly or under `declare`.
        let exported = || {
            let p = n.parent();
            match p.map(|p| p.kind()) {
                Some("export_statement") => true,
                Some("ambient_declaration") => p.and_then(|p| p.parent()).map(|g| g.kind() == "export_statement").unwrap_or(false),
                _ => false,
            }
        };
        const ID: &[&str] = &["identifier"];
        const TID: &[&str] = &["type_identifier"];
        match n.kind() {
            "function_declaration" | "generator_function_declaration" | "function_signature" => {
                self.sym(n.child_by_field_name("name"), "function", exported(), ID)
            }
            // The JavaScript grammar names a class with `identifier`, TypeScript's with `type_identifier`.
            "class_declaration" | "abstract_class_declaration" => self.sym(n.child_by_field_name("name"), "class", exported(), &["identifier", "type_identifier"]),
            "interface_declaration" => self.sym(n.child_by_field_name("name"), "interface", exported(), TID),
            "type_alias_declaration" => self.sym(n.child_by_field_name("name"), "type", exported(), TID),
            "enum_declaration" => self.sym(n.child_by_field_name("name"), "enum", exported(), ID),
            "lexical_declaration" | "variable_declaration" => {
                // A `for (...)` initializer is a declaration list, not a variable statement.
                if n.parent().map(|p| p.kind() == "for_statement").unwrap_or(false) {
                    return;
                }
                let e = exported();
                let mut c = n.walk();
                for d in n.named_children(&mut c) {
                    if d.kind() == "variable_declarator" {
                        self.sym(d.child_by_field_name("name"), "const", e, ID);
                    }
                }
            }
            "import_statement" | "export_statement" => {
                if let Some(s) = n.child_by_field_name("source").and_then(|s| string_content(s, self.src)) {
                    self.import(s, n);
                }
            }
            "import_require_clause" => {
                if let Some(s) = n.child_by_field_name("source").and_then(|s| string_content(s, self.src)) {
                    self.import(s, n);
                }
            }
            "call_expression" => {
                let Some(f) = n.child_by_field_name("function") else { return };
                let is_load = match f.kind() {
                    "import" => true,
                    "identifier" => text(f, self.src) == "require",
                    "member_expression" => text(f, self.src) == "module.require",
                    _ => false,
                };
                if is_load {
                    let first = n.child_by_field_name("arguments").and_then(|a| a.named_child(0));
                    if let Some(s) = first.and_then(|a| string_content(a, self.src)) {
                        self.import(s, n);
                    }
                }
            }
            _ => {}
        }
    }

    fn py(&mut self, n: Node) {
        let kind = match n.kind() {
            "function_definition" => "def",
            "class_definition" => "class",
            "import_statement" => {
                let mut c = n.walk();
                for m in n.children_by_field_name("name", &mut c) {
                    let m = if m.kind() == "aliased_import" { m.child_by_field_name("name").unwrap_or(m) } else { m };
                    let s = text(m, self.src).to_string();
                    self.import(s, n);
                }
                return;
            }
            "import_from_statement" => {
                if let Some(m) = n.child_by_field_name("module_name") {
                    let s = text(m, self.src).to_string();
                    self.import(s, n);
                }
                return;
            }
            _ => return,
        };
        let Some(name) = n.child_by_field_name("name") else { return };
        let top = n.start_position().column == 0;
        let s = text(name, self.src).to_string();
        let exported = top && !s.starts_with('_');
        // `ast` reports the `def`/`class` statement's line, which is the name's line.
        self.out.symbols.push(Symbol { name: s, kind, line: self.line(n), exported });
    }

    fn rust(&mut self, n: Node) {
        let kind = match n.kind() {
            "function_item" | "function_signature_item" => "function",
            "struct_item" | "union_item" => "class",
            "enum_item" => "enum",
            "trait_item" => "interface",
            "type_item" => "type",
            "const_item" | "static_item" => "const",
            "use_declaration" => {
                if let Some(a) = n.child_by_field_name("argument") {
                    let s = text(a, self.src).to_string();
                    self.import(s, n);
                }
                return;
            }
            "mod_item" => {
                if n.child_by_field_name("body").is_none() {
                    if let Some(name) = n.child_by_field_name("name") {
                        let s = format!("mod {}", text(name, self.src));
                        self.import(s, n);
                    }
                }
                return;
            }
            "extern_crate_declaration" => {
                if let Some(name) = n.child_by_field_name("name") {
                    let s = text(name, self.src).to_string();
                    self.import(s, n);
                }
                return;
            }
            _ => return,
        };
        let mut c = n.walk();
        let exported = n.children(&mut c).any(|ch| ch.kind() == "visibility_modifier");
        self.sym(n.child_by_field_name("name"), kind, exported, &["identifier", "type_identifier"]);
    }

    fn go(&mut self, n: Node) {
        let upper = |s: &str| s.chars().next().map(|c| c.is_uppercase()).unwrap_or(false);
        match n.kind() {
            "function_declaration" | "method_declaration" => {
                if let Some(name) = n.child_by_field_name("name") {
                    let s = text(name, self.src).to_string();
                    self.out.symbols.push(Symbol { exported: upper(&s), name: s, kind: "function", line: self.line(name) });
                }
            }
            "type_spec" | "type_alias" => {
                if let Some(name) = n.child_by_field_name("name") {
                    let kind = match n.child_by_field_name("type").map(|t| t.kind()) {
                        Some("struct_type") => "class",
                        Some("interface_type") => "interface",
                        _ => "type",
                    };
                    let s = text(name, self.src).to_string();
                    self.out.symbols.push(Symbol { exported: upper(&s), name: s, kind, line: self.line(name) });
                }
            }
            "const_spec" | "var_spec" => {
                // Top level only: the spec's declaration sits in the source file.
                let decl = n.parent().and_then(|p| if p.kind() == "var_spec_list" { p.parent() } else { Some(p) });
                if decl.and_then(|d| d.parent()).map(|f| f.kind() != "source_file").unwrap_or(true) {
                    return;
                }
                let mut c = n.walk();
                for name in n.children_by_field_name("name", &mut c) {
                    let s = text(name, self.src).to_string();
                    self.out.symbols.push(Symbol { exported: upper(&s), name: s, kind: "const", line: self.line(name) });
                }
            }
            "import_spec" => {
                if let Some(s) = n.child_by_field_name("path").and_then(|p| string_content(p, self.src)) {
                    self.import(s, n);
                }
            }
            _ => {}
        }
    }
}
