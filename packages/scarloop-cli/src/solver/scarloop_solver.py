# solver tools: the one fixed solver script (design D9 "one fixed script", D2 statuses, D3 Z3 limits, binding row B5).
# Reads request.json from the CURRENT directory, prints exactly ONE JSON object on stdout and exits 0. It runs inside
# the Rust sandbox (no network, no writes, read-only grants); it writes no file, opens no socket and never reads stdin.
# The host (src/solver/run.mjs) classifies whatever comes out: a crash or a kill is the host's problem.
#
# Requests:
#   {"tool": "versions"}                                         -> versions only (availability check, S10)
#   {"tool": "solve", "limit_s": N, "workers": 1|2, "ground": <qsolve-ground/1>}   -> CP-SAT, exact integers
#   {"tool": "smt", "limit_s": N, "decls": [...], "prelude": [...], "conditions": [...]} -> Z3
#   {"tool": "clash", "limit_s": N, "ground": <qsolve-ground/1>}  -> CP-SAT, names of constraints that clash
#   {"tool": "smt_shrink", "limit_s": N, "decls", "prelude", "conditions", "max_resolves": 20} -> smaller unsat core
# Every result carries "versions" and "wall_s"; and "request_sha256" (the SHA-256 of the request.json bytes it read),
# so the host can check the script solved the bytes the host wrote.
import json
import sys
import time
import hashlib
import platform

STARTED = time.monotonic()
RLIMIT = 5_000_000
MAX_MEMORY_MB = 1024
NAME_CHARS = set('abcdefghijklmnopqrstuvwxyz0123456789_')
BODY_CHARS = set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_+-*<>=() ')


def versions():
    out = {'python': platform.python_version()}
    try:
        import ortools
        out['ortools'] = str(ortools.__version__)
    except Exception as e:  # reported, so the host sees which piece is missing
        out['ortools'] = None
        out['ortools_error'] = type(e).__name__
    try:
        import importlib.metadata
        out['z3-solver'] = importlib.metadata.version('z3-solver')
    except Exception as e:
        out['z3-solver'] = None
        out['z3_error'] = type(e).__name__
    return out


def emit(obj, vers, req_sha):
    obj['versions'] = vers
    obj['wall_s'] = round(time.monotonic() - STARTED, 4)
    if req_sha is not None:
        obj['request_sha256'] = req_sha
    sys.stdout.write(json.dumps(obj, separators=(',', ':'), sort_keys=True))
    sys.stdout.write('\n')
    sys.stdout.flush()


# ---- small helpers that work with both the snake_case and the CamelCase OR-Tools API ----

def call(obj, snake, camel, *args):
    f = getattr(obj, snake, None)
    if f is None:
        f = getattr(obj, camel)
    return f(*args)


def prop(obj, snake, camel):
    v = getattr(obj, snake, None)
    if v is None:
        v = getattr(obj, camel)
    return v() if callable(v) else v


class ModelInvalid(Exception):
    pass


class BadRequest(Exception):
    pass


def as_int(v, what):
    if isinstance(v, bool) or not isinstance(v, int):
        raise BadRequest('%s must be a whole number' % what)
    return v


def limit_of(req):
    lim = req.get('limit_s')
    if isinstance(lim, bool) or not isinstance(lim, (int, float)) or not (0 < lim <= 600):
        raise BadRequest('limit_s must be a number of seconds above 0 and at most 600')
    return float(lim)


# ---- CP-SAT ----

def weighted(cp_model, vs, terms):
    xs = []
    cs = []
    for t in terms:
        c = as_int(t[0], 'a coefficient')
        i = as_int(t[1], 'a variable index')
        if i < 0 or i >= len(vs):
            raise ModelInvalid('variable index %d is not a variable' % i)
        xs.append(vs[i])
        cs.append(c)
    le = cp_model.LinearExpr
    f = getattr(le, 'weighted_sum', None) or getattr(le, 'WeightedSum')
    return f(xs, cs)


def holds(lhs, op, rhs):
    if op == '<=':
        return lhs <= rhs
    if op == '>=':
        return lhs >= rhs
    if op == '==':
        return lhs == rhs
    raise ModelInvalid('unknown operator %r' % (op,))


def add_linear(cp_model, m, vs, row, enforce=None):
    op = row.get('op')
    rhs = as_int(row.get('rhs'), 'a right-hand side')
    terms = row.get('terms')
    if not isinstance(terms, list):
        raise ModelInvalid('a linear row needs terms')
    if len(terms) == 0:
        # 0 op rhs is a constant: true adds nothing, false is a contradiction (or, under "if", the if must be off).
        if holds(0, op, rhs):
            return
        if enforce is None:
            call(m, 'add_bool_or', 'AddBoolOr', [])
        elif isinstance(enforce, list):
            # Several enforcement literals: they cannot all be on.
            call(m, 'add_bool_or', 'AddBoolOr', [call(l, 'negated', 'Not') for l in enforce])
        else:
            call(m, 'add', 'Add', enforce == 0)
        return
    expr = weighted(cp_model, vs, terms)
    if op == '<=':
        ct = call(m, 'add', 'Add', expr <= rhs)
    elif op == '>=':
        ct = call(m, 'add', 'Add', expr >= rhs)
    elif op == '==':
        ct = call(m, 'add', 'Add', expr == rhs)
    else:
        raise ModelInvalid('unknown operator %r' % (op,))
    if enforce is not None:
        call(ct, 'only_enforce_if', 'OnlyEnforceIf', enforce)


def bool_vars(vs, isbool, idxs, kind):
    out = []
    for i in idxs:
        i = as_int(i, 'a variable index')
        if i < 0 or i >= len(vs):
            raise ModelInvalid('variable index %d is not a variable' % i)
        if not isbool[i]:
            raise ModelInvalid('%s needs yes/no variables; variable %d is not one' % (kind, i))
        out.append(vs[i])
    return out


def intervals_of(m, vs, ivs, skip_empty=False):
    # Every interval is checked. With skip_empty (no_overlap), an interval of size 0 is then left out: it takes no
    # time and conflicts with nothing, which is what the checker (check.mjs) means too. CP-SAT's own no_overlap would
    # forbid a zero-size interval strictly inside another one, so it must not be passed in.
    out = []
    demands = []
    for n, iv in enumerate(ivs):
        i = as_int(iv.get('start'), 'an interval start')
        if i < 0 or i >= len(vs):
            raise ModelInvalid('variable index %d is not a variable' % i)
        size = as_int(iv.get('size'), 'an interval size')
        if skip_empty and size == 0:
            continue
        x = vs[i]
        out.append(call(m, 'new_interval_var', 'NewIntervalVar', x, size, x + size, 'iv%d_%d' % (i, n)))
        if 'demand' in iv:
            demands.append(as_int(iv.get('demand'), 'a demand'))
    return out, demands


def run_solve(req):
    from ortools.sat.python import cp_model
    limit = limit_of(req)
    workers = req.get('workers')
    if workers not in (1, 2) or isinstance(workers, bool):
        raise BadRequest('workers must be 1 or 2')
    ground = ground_of(req)

    m = cp_model.CpModel()
    vs, isbool = make_vars(m, ground)

    for c in ground.get('constraints') or []:
        for row in c.get('rows') or []:
            add_row(cp_model, m, vs, isbool, row)

    objective = ground.get('objective')
    obj_terms = None
    if objective is not None:
        sense = objective.get('sense')
        obj_terms = objective.get('terms') or []
        if sense not in ('min', 'max'):
            raise ModelInvalid('objective sense must be min or max')
        if len(obj_terms) > 0:
            expr = weighted(cp_model, vs, obj_terms)
            if sense == 'min':
                call(m, 'minimize', 'Minimize', expr)
            else:
                call(m, 'maximize', 'Maximize', expr)

    problem = call(m, 'validate', 'Validate')
    if problem:
        return {'ok': True, 'tool': 'solve', 'status': 'error', 'code': 'MODEL_INVALID', 'message': str(problem)[:300]}

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = limit
    solver.parameters.num_workers = workers
    solver.parameters.random_seed = 0
    solver.parameters.log_search_progress = False
    st = call(solver, 'solve', 'Solve', m)

    stats = {
        'conflicts': int(prop(solver, 'num_conflicts', 'NumConflicts')),
        'branches': int(prop(solver, 'num_branches', 'NumBranches')),
    }
    if st == cp_model.MODEL_INVALID:
        return {'ok': True, 'tool': 'solve', 'status': 'error', 'code': 'MODEL_INVALID', 'stats': stats}
    if st in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        values = {}
        ints = []
        for n, x in enumerate(vs):
            val = int(call(solver, 'value', 'Value', x))
            values[str(n)] = val
            ints.append(val)
        obj_value = None
        if obj_terms is not None:
            # Exact, from the values (never the solver's floating-point objective).
            obj_value = sum(int(t[0]) * ints[int(t[1])] for t in obj_terms)
        status = 'optimal' if st == cp_model.OPTIMAL else 'feasible'
        return {'ok': True, 'tool': 'solve', 'status': status, 'values': values, 'objective': obj_value, 'stats': stats}
    if st == cp_model.INFEASIBLE:
        return {'ok': True, 'tool': 'solve', 'status': 'infeasible', 'objective': None, 'stats': stats}
    return {'ok': True, 'tool': 'solve', 'status': 'unknown', 'objective': None, 'stats': stats}


# Row kinds that can be switched off by an assumption literal (clash); the others are always added hard.
SWITCHABLE_KINDS = ('linear', 'implies', 'exactly_one', 'at_most_one')


def run_clash(req):
    # Which named constraints clash: one assumption literal per switchable constraint, ONE worker, no objective;
    # on INFEASIBLE the solver's sufficient assumptions name the constraints that together cannot hold.
    from ortools.sat.python import cp_model
    limit = limit_of(req)
    ground = ground_of(req)

    m = cp_model.CpModel()
    vs, isbool = make_vars(m, ground)

    literals = []
    lit_names = {}
    always_on = []
    for n, c in enumerate(ground.get('constraints') or []):
        name = c.get('name')
        if not isinstance(name, str) or not name:
            raise ModelInvalid('constraint %d has no name' % n)
        rows = c.get('rows') or []
        if all(isinstance(row, dict) and row.get('t') in SWITCHABLE_KINDS for row in rows):
            lit = call(m, 'new_bool_var', 'NewBoolVar', 'qv_assume_%d' % n)
            literals.append(lit)
            lit_names[int(prop(lit, 'index', 'Index'))] = name
            for row in rows:
                add_row(cp_model, m, vs, isbool, row, enforce=lit)
        else:
            for row in rows:
                add_row(cp_model, m, vs, isbool, row)
            if name not in always_on:
                always_on.append(name)

    if literals:
        call(m, 'add_assumptions', 'AddAssumptions', literals)

    problem = call(m, 'validate', 'Validate')
    if problem:
        return {'ok': True, 'tool': 'clash', 'status': 'error', 'code': 'MODEL_INVALID', 'message': str(problem)[:300],
                'names': [], 'always_on': always_on}

    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = limit
    solver.parameters.num_workers = 1
    solver.parameters.random_seed = 0
    solver.parameters.log_search_progress = False
    st = call(solver, 'solve', 'Solve', m)

    if st == cp_model.MODEL_INVALID:
        return {'ok': True, 'tool': 'clash', 'status': 'error', 'code': 'MODEL_INVALID', 'names': [],
                'always_on': always_on}
    if st == cp_model.INFEASIBLE:
        names = []
        for idx in call(solver, 'sufficient_assumptions_for_infeasibility', 'SufficientAssumptionsForInfeasibility'):
            name = lit_names.get(int(idx))
            if name is not None and name not in names:
                names.append(name)
        return {'ok': True, 'tool': 'clash', 'status': 'infeasible', 'names': names, 'always_on': always_on}
    if st == cp_model.OPTIMAL:
        status = 'optimal'
    elif st == cp_model.FEASIBLE:
        status = 'feasible'
    else:
        status = 'unknown'
    return {'ok': True, 'tool': 'clash', 'status': status, 'names': [], 'always_on': always_on}


def ground_of(req):
    ground = req.get('ground')
    if not isinstance(ground, dict) or ground.get('schema') != 'qsolve-ground/1':
        raise BadRequest('ground must be a qsolve-ground/1 model')
    return ground


def make_vars(m, ground):
    vs = []
    isbool = []
    for n, v in enumerate(ground.get('vars') or []):
        if as_int(v.get('i'), 'a variable index') != n:
            raise ModelInvalid('variables must be numbered 0, 1, 2, ... in order')
        lo = as_int(v.get('lo'), 'a lower bound')
        hi = as_int(v.get('hi'), 'an upper bound')
        if lo > hi:
            raise ModelInvalid('variable %d has lo above hi' % n)
        if lo == 0 and hi == 1:
            vs.append(call(m, 'new_bool_var', 'NewBoolVar', 'v%d' % n))
            isbool.append(True)
        else:
            vs.append(call(m, 'new_int_var', 'NewIntVar', lo, hi, 'v%d' % n))
            isbool.append(False)
    return vs, isbool


def add_row(cp_model, m, vs, isbool, row, enforce=None):
    # enforce None: the row is added hard, exactly as the solve tool always has. enforce = a literal (clash only, and
    # only for SWITCHABLE_KINDS): the row holds only when that literal is true.
    t = row.get('t')
    if t == 'linear':
        add_linear(cp_model, m, vs, row, enforce=enforce)
    elif t == 'implies':
        lit = bool_vars(vs, isbool, [row.get('if')], 'implies')[0]
        add_linear(cp_model, m, vs, row.get('then') or {}, enforce=lit if enforce is None else [lit, enforce])
    elif t in ('exactly_one', 'at_most_one'):
        xs = bool_vars(vs, isbool, row.get('vars') or [], t)
        if enforce is None:
            if t == 'exactly_one':
                call(m, 'add_exactly_one', 'AddExactlyOne', xs)
            else:
                call(m, 'add_at_most_one', 'AddAtMostOne', xs)
        else:
            # Written as an enforced linear row (sum == 1 / sum <= 1), which CP-SAT accepts an enforcement literal on.
            idxs = [as_int(i, 'a variable index') for i in row.get('vars') or []]
            lin = {'op': '==' if t == 'exactly_one' else '<=', 'rhs': 1, 'terms': [[1, i] for i in idxs]}
            add_linear(cp_model, m, vs, lin, enforce=enforce)
    elif enforce is not None:
        raise ModelInvalid('row kind %r cannot be switched off' % (t,))
    elif t == 'all_different':
        xs = []
        for i in row.get('vars') or []:
            i = as_int(i, 'a variable index')
            if i < 0 or i >= len(vs):
                raise ModelInvalid('variable index %d is not a variable' % i)
            xs.append(vs[i])
        call(m, 'add_all_different', 'AddAllDifferent', xs)
    elif t == 'no_overlap':
        # Size-0 intervals are left out: they conflict with nothing (one meaning with check.mjs).
        ivs, _ = intervals_of(m, vs, row.get('intervals') or [], skip_empty=True)
        call(m, 'add_no_overlap', 'AddNoOverlap', ivs)
    elif t == 'cumulative':
        # Kept as before: a size-0 interval adds no load at any time in CP-SAT's cumulative, as in check.mjs.
        ivs, demands = intervals_of(m, vs, row.get('intervals') or [])
        if len(demands) != len(ivs):
            raise ModelInvalid('cumulative needs a demand for every interval')
        cap = as_int(row.get('capacity'), 'a capacity')
        call(m, 'add_cumulative', 'AddCumulative', ivs, demands, cap)
    else:
        raise ModelInvalid('unknown row kind %r' % (t,))



def check_name(name, what):
    if not isinstance(name, str) or not (1 <= len(name) <= 256) or not name[0].isalpha() or not set(name) <= NAME_CHARS:
        raise BadRequest('%s %r must be lower-case letters, digits and _' % (what, name))
    return name


def check_sort(sort):
    if sort not in ('Int', 'Bool'):
        raise BadRequest('a sort must be Int or Bool')
    return sort


def smt_parse(req, z3):
    # Reads decls, prelude and conditions. Returns (decls, sorts, bounds, tracked): bounds are the host facts asserted
    # UNTRACKED (never part of a core); tracked is [(label, assertion)] in request order.
    decls = {}
    sorts = {}
    bounds = []
    for d in req.get('decls') or []:
        name = check_name(d.get('name'), 'a declared name')
        sort = check_sort(d.get('sort'))
        if name in decls:
            raise BadRequest('%s is declared twice' % name)
        c = z3.Int(name) if sort == 'Int' else z3.Bool(name)
        decls[name] = c
        sorts[name] = sort
        # Host facts: declared bounds are asserted UNTRACKED (never part of a core).
        if d.get('lo') is not None:
            bounds.append(c >= as_int(d.get('lo'), 'lo'))
        if d.get('hi') is not None:
            bounds.append(c <= as_int(d.get('hi'), 'hi'))

    prelude_text = ''
    for f in req.get('prelude') or []:
        name = check_name(f.get('name'), 'a prelude function')
        if name in decls:
            raise BadRequest('%s is both declared and defined' % name)
        params = []
        for p in f.get('params') or []:
            params.append('(%s %s)' % (check_name(p.get('name'), 'a parameter'), check_sort(p.get('sort'))))
        body = f.get('body')
        if not isinstance(body, str) or not body or not set(body) <= BODY_CHARS:
            raise BadRequest('prelude %s has a body with characters outside the allowed set' % name)
        prelude_text += '(define-fun %s (%s) %s %s)\n' % (name, ' '.join(params), check_sort(f.get('sort')), body)

    tracked = []
    for cond in req.get('conditions') or []:
        label = cond.get('label')
        if not isinstance(label, str) or len(label) < 2 or label[0] != 'c' or not label[1:].isdigit():
            raise BadRequest('a label must be c1, c2, ...')
        printed = cond.get('printed')
        if not isinstance(printed, str):
            raise BadRequest('%s has no printed condition' % label)
        vec = z3.parse_smt2_string(prelude_text + '(assert ' + printed + ')', decls=decls)
        if len(vec) != 1:
            raise BadRequest('%s did not parse to exactly one assertion' % label)
        tracked.append((label, vec[0]))
    return decls, sorts, bounds, tracked


def smt_solver(z3, timeout_s, bounds, tracked):
    # One Z3 solver with the smt tool's limits (timeout, rlimit; the global memory cap is set by the caller).
    s = z3.Solver()
    s.set('timeout', max(1, int(timeout_s * 1000)))
    s.set('rlimit', RLIMIT)
    for b in bounds:
        s.add(b)
    for label, expr in tracked:
        # The tracking literal's name cannot clash with a declared name (those never contain "!").
        s.assert_and_track(expr, z3.Bool('qv!' + label))
    return s


def run_smt(req):
    import z3
    limit = limit_of(req)
    # Global memory cap first (macOS does not enforce the runner's memory limit; this and the size caps are the guard).
    z3.set_param('memory_max_size', MAX_MEMORY_MB)
    decls, sorts, bounds, tracked = smt_parse(req, z3)
    s = smt_solver(z3, limit, bounds, tracked)

    r = s.check()
    if r == z3.sat:
        mdl = s.model()
        model = {}
        for name, c in decls.items():
            v = mdl.eval(c, model_completion=True)
            model[name] = int(v.as_long()) if sorts[name] == 'Int' else bool(z3.is_true(v))
        return {'ok': True, 'tool': 'smt', 'status': 'sat', 'model': model}
    if r == z3.unsat:
        core = []
        for lit in s.unsat_core():
            n = str(lit)
            if n.startswith('qv!'):
                core.append(n[3:])
        core.sort(key=lambda l: int(l[1:]))
        return {'ok': True, 'tool': 'smt', 'status': 'unsat', 'core': core}
    return {'ok': True, 'tool': 'smt', 'status': 'unknown', 'reason': str(s.reason_unknown())[:300]}


def run_smt_shrink(req):
    # Deletion shrink of an unsat core: for each label in order, re-solve without it; keep the drop only when the
    # rest is still unsat. A sat or unknown re-solve keeps the label. Stops after max_resolves re-solves or when the
    # limit_s budget is spent.
    import z3
    started = time.monotonic()
    limit = limit_of(req)
    max_resolves = req.get('max_resolves', 20)
    if isinstance(max_resolves, bool) or not isinstance(max_resolves, int) or not (1 <= max_resolves <= 1000):
        raise BadRequest('max_resolves must be a whole number from 1 to 1000')
    z3.set_param('memory_max_size', MAX_MEMORY_MB)
    _, _, bounds, tracked = smt_parse(req, z3)
    seen = set()
    for label, _ in tracked:
        if label in seen:
            raise BadRequest('%s appears twice' % label)
        seen.add(label)

    per_solve = limit / max_resolves
    deadline = started + limit
    core = list(tracked)
    resolves = 0
    all_tried = True
    undecided = False
    for label, _ in list(tracked):
        remaining = deadline - time.monotonic()
        if resolves >= max_resolves or remaining <= 0:
            all_tried = False
            break
        candidate = [(l, e) for (l, e) in core if l != label]
        s = smt_solver(z3, min(per_solve, remaining), bounds, candidate)
        r = s.check()
        resolves += 1
        if r == z3.unsat:
            core = candidate
        elif r != z3.sat:
            undecided = True  # unknown: kept, but not shown to be needed
    labels = [l for (l, _) in core]
    labels.sort(key=lambda l: int(l[1:]))
    return {'ok': True, 'tool': 'smt_shrink', 'core': labels, 'minimal': all_tried and not undecided,
            'resolves': resolves}


def main():
    vers = None
    req_sha = None
    try:
        vers = versions()
        with open('request.json', 'rb') as fh:
            raw = fh.read()
        req_sha = hashlib.sha256(raw).hexdigest()
        req = json.loads(raw.decode('utf-8'))
        if not isinstance(req, dict):
            raise BadRequest('the request must be an object')
        tool = req.get('tool')
        if tool == 'versions':
            out = {'ok': True, 'tool': 'versions'}
        elif tool == 'solve':
            try:
                out = run_solve(req)
            except ModelInvalid as e:
                out = {'ok': True, 'tool': 'solve', 'status': 'error', 'code': 'MODEL_INVALID', 'message': str(e)[:300]}
        elif tool == 'clash':
            try:
                out = run_clash(req)
            except ModelInvalid as e:
                out = {'ok': True, 'tool': 'clash', 'status': 'error', 'code': 'MODEL_INVALID', 'message': str(e)[:300],
                       'names': [], 'always_on': []}
        elif tool == 'smt':
            out = run_smt(req)
        elif tool == 'smt_shrink':
            out = run_smt_shrink(req)
        else:
            raise BadRequest('unknown tool %r' % (tool,))
        emit(out, vers, req_sha)
    except Exception as e:
        emit({'ok': False, 'error': ('%s: %s' % (type(e).__name__, str(e)[:300]))}, vers or {}, req_sha)
    return 0


if __name__ == '__main__':
    sys.exit(main())
