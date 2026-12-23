# helper (design .a42-design.md D5.2, guard S14): the TS-vs-Z3 parser differential. Reads JSON {"decls": [{"name",
# "sort", "params"?}], "printed": ["<condition>", ...]} on stdin, declares the symbols in Z3, parses each printed
# condition with parse_smt2_string('(assert ' + printed + ')') and writes, for each one, Z3's own structural
# S-expression of the parsed term (.sexpr(), no simplify) as JSON on stdout. Stdlib + z3 only. Run with the venv python
# and -I.
import json
import sys

import z3


def main():
    req = json.load(sys.stdin)
    # Keep Z3's printer from aliasing shared subterms with let, eliding deep terms or cutting lines.
    for key, value in (
        ("pp.max_depth", 100000),
        ("pp.min_alias_size", 1000000),
        ("pp.max_width", 1000000),
        ("pp.max_num_lines", 1000000),
        ("pp.max_indent", 1000000),
        ("pp.max_ribbon", 1000000),
    ):
        try:
            z3.set_param(key, value)
        except Exception:
            pass
    sorts = {"int": z3.IntSort(), "bool": z3.BoolSort()}
    decls = {}
    for d in req["decls"]:
        name = d["name"]
        sort = sorts[d["sort"]]
        params = d.get("params")
        if params:
            decls[name] = z3.Function(name, *[sorts[p] for p in params], sort)
        else:
            decls[name] = z3.Const(name, sort)
    results = []
    for printed in req["printed"]:
        try:
            vec = z3.parse_smt2_string("(assert " + printed + ")", decls=decls)
            if len(vec) != 1:
                results.append({"ok": False, "error": "expected one assertion, got %d" % len(vec)})
            else:
                results.append({"ok": True, "sexpr": vec[0].sexpr()})
        except Exception as e:  # a parse error is a result, not a crash
            results.append({"ok": False, "error": str(e)})
    sys.stdout.write(json.dumps({"z3": z3.get_version_string(), "results": results}))


main()
