"""Step-by-step simplification.

How it works, in plain words
----------------------------
1. Rewrite operators that are not AND/OR/NOT (XOR, NAND...) with those three     (DEF)
2. Push complements inward with De Morgan and remove double complements          (T5, INV)
3. Repeat the "reduce" rules until none applies: constants, x+x', x+x, absorption... (P1 P5 T1-T4 T6)
4. From that point, THREE routes are tried and the shortest result is kept:
       as is            -> only factor at the end
       sum of products  -> multiply out with P4b, reduce after every step, then factor
       product of sums  -> multiply out with P4a, reduce after every step, then factor
   "Shortest" means fewest written variables (x'y + xy' has 4), then fewest nodes, then fewest steps.
5. The result is double-checked against the original on every row of the truth table.

Each step changes ONE place in the expression and is named after a rule of the course sheet.

Three forms can be asked for (`form`):
    sop  -> rules multiply the expression out to a sum of products (no factoring), then an EXACT
            minimisation (minimize.py) makes sure it is the cheapest sum of products. When the rules
            already got there, nothing is added; otherwise ONE extra step, "QM", jumps to the minimum.
    pos  -> the same, for a product of sums.
    any  -> the three rule routes above (may factor); if an exact minimum SOP or POS is shorter than
            the best of them, that is used instead.
The exact step is the only part that is not a course rule; it is labelled as such and every result is
still checked against the truth table.
"""
from __future__ import annotations

from dataclasses import dataclass, field

from .expr import (
    Node, literal_count, node_count, children, render, text_of, And, Or, Not, Gate, Var, Const,
    evaluate_bits, variable_masks,
)
from .minimize import Cover, cube_text, minimal_form, term_count
from .rules import (
    EXPAND_PRODUCT, EXPAND_SUM, FACTOR, REDUCE, RULES, Budget, BudgetExceeded, Rewrite, _short, phase_of,
)


@dataclass
class Found:
    """A rewrite located inside the whole tree."""
    node: Node                      # the whole tree after the rewrite
    rewrite: Rewrite
    path_before: list[int]          # child positions leading to the changed node in the old tree
    path_after: list[int]           # ... and in the new tree (shorter when the result merged into its parent)
    merged: bool = False            # the result joined its parent's operand list (P3)


@dataclass
class Branch:
    """One line of work: the current tree plus the steps taken to get there."""
    root: Node
    steps: list[dict] = field(default_factory=list)
    expansions: int = 0             # how many distributions (P4 forward) were done

    def copy(self) -> "Branch":
        return Branch(self.root, list(self.steps), self.expansions)


def _replace_child(parent: Node, index: int, new_child: Node) -> tuple[Node, bool]:
    """Returns (parent with one operand replaced, merged?). `merged` is True when the new operand is
    of the same kind as the parent (an AND inside an AND), so its operands are spliced in (P3)."""
    if isinstance(parent, Not):
        return Not(new_child), False
    if isinstance(parent, Gate):
        args = list(parent.args)
        args[index] = new_child
        return Gate(parent.name, parent.table, tuple(args)), False
    items = list(parent.items)
    kind = type(parent)
    if isinstance(new_child, kind):
        items[index:index + 1] = list(new_child.items)
        return kind(tuple(items)), True
    items[index] = new_child
    return kind(tuple(items)), False


class Engine:
    def __init__(self, budget: Budget) -> None:
        self.budget = budget
        # "Nothing inside this subtree matches" memory. Rules only look at their own node, so once a subtree
        # has been checked it stays clean until it is replaced by a new object. Keyed by id(); the node itself
        # is stored too so Python cannot reuse the id for another object.
        self.reduce_clean: dict[int, Node] = {}

    # -- finding one rewrite ------------------------------------------------------------------
    def find(self, node: Node, rules: list, clean: dict[int, Node]) -> Found | None:
        """Leftmost, innermost match first: the operands are searched before the node itself."""
        if id(node) in clean:
            return None
        for index, child in enumerate(children(node)):
            found = self.find(child, rules, clean)
            if found is not None:
                new_parent, merged = _replace_child(node, index, found.node)
                rewrite = found.rewrite
                if merged and "P3" not in rewrite.also:
                    rewrite.also = rewrite.also + ["P3"]
                return Found(
                    new_parent, rewrite,
                    [index] + found.path_before,
                    [] if merged else [index] + found.path_after,
                    merged,
                )
        for rule in rules:
            rewrite = rule(node, self.budget)
            if rewrite is not None:
                return Found(rewrite.new, rewrite, [], [])
        clean[id(node)] = node
        return None

    # -- taking one step ----------------------------------------------------------------------
    def apply_one(self, branch: Branch, rules: list, clean: dict[int, Node]) -> bool:
        self.budget.check_time()
        found = self.find(branch.root, rules, clean)
        if found is None:
            return False
        if len(branch.steps) >= self.budget.max_steps:
            raise BudgetExceeded("steps")
        if node_count(found.node) > self.budget.max_nodes:
            raise BudgetExceeded("size")

        _, before_span = render(branch.root, found.path_before)
        after_text, after_span = render(found.node, found.path_after)
        rewrite = found.rewrite
        info = RULES[rewrite.rule]
        branch.steps.append({
            "number": len(branch.steps) + 1,
            "rule": rewrite.rule,
            "rule_name": info["name"],
            "equation": info["equation"],
            "on_sheet": info["on_sheet"],
            "dual": info["dual"],
            "phase": phase_of(rewrite.rule, rewrite.direction),
            "direction": rewrite.direction,
            "also": [{"id": r, "name": RULES[r + "a"]["name"]} for r in rewrite.also],
            "explain": rewrite.explain,
            "focus_before": rewrite.focus_before,
            "focus_after": rewrite.focus_after,
            "before_span": list(before_span),
            "after": after_text,
            "after_span": list(after_span),
            "literals": literal_count(found.node),
        })
        if rewrite.direction == "forward" and rewrite.rule in ("P4a", "P4b"):
            branch.expansions += 1
        branch.root = found.node
        return True

    # -- loops --------------------------------------------------------------------------------
    def reduce_loop(self, branch: Branch) -> None:
        while self.apply_one(branch, REDUCE, self.reduce_clean):
            pass

    def expand_loop(self, branch: Branch, expander: list) -> None:
        """Reduce as much as possible, and only when stuck multiply out one more place."""
        expand_clean: dict[int, Node] = {}
        while True:
            if self.apply_one(branch, REDUCE, self.reduce_clean):
                continue
            if self.apply_one(branch, expander, expand_clean):
                continue
            return

    def factor_loop(self, branch: Branch) -> None:
        """Factoring comes last and is never mixed with multiplying out, which would undo each other forever."""
        factor_clean: dict[int, Node] = {}
        while True:
            if self.apply_one(branch, REDUCE, self.reduce_clean):
                continue
            if self.apply_one(branch, FACTOR, factor_clean):
                continue
            return


def _cost(branch: Branch) -> tuple[int, int, int]:
    return (literal_count(branch.root), node_count(branch.root), len(branch.steps))


def _is_literal(node: Node) -> bool:
    return isinstance(node, (Var, Const)) or (isinstance(node, Not) and isinstance(node.child, Var))


def _is_two_level(node: Node, form: str) -> bool:
    """A flat sum of products (form "sop") or product of sums ("pos"), literals only."""
    outer, inner = (Or, And) if form == "sop" else (And, Or)
    if _is_literal(node):
        return True
    if isinstance(node, inner):
        return all(_is_literal(item) for item in node.items)
    if isinstance(node, outer):
        return all(_is_literal(item) or (isinstance(item, inner) and all(_is_literal(x) for x in item.items))
                   for item in node.items)
    return False


def _form_cost(node: Node) -> tuple[int, int]:
    return (literal_count(node), term_count(node))


def _minimize_step(base: Branch, target: Node, cover: Cover, variables: list[str], form: str, fallback: bool) -> None:
    """Adds the one non-sheet step that jumps from base.root to the exact minimum `target`."""
    product = form == "sop"
    before = text_of(base.root)
    after = text_of(target)
    shown = [cube_text(c, variables, product) for c in cover.primes]
    listing = ", ".join(shown[:8]) + (f" … (+{len(shown) - 8} more)" if len(shown) > 8 else "")
    chosen = ", ".join(cube_text(c, variables, product) for c in cover.cubes) or ("0" if product else "1")
    essentials = ", ".join(cube_text(c, variables, product) for c in cover.essential)
    groups = "1s" if product else "0s"
    intro = ("The rules ran out of room, so the minimum is computed directly from the truth table. " if fallback
             else "The rules cannot always reach the cheapest form, so the function is minimised exactly. ")
    why = (f"{intro}(1) Every prime implicant, the biggest possible groups of {groups} on the K-map "
           f"(what repeating the consensus rule T6 would find): {listing or 'none'}. "
           + (f"(2) Essential, because each is the only one covering some row: {essentials}. " if essentials else "")
           + f"(3) The cheapest set of primes that covers every row: {chosen}."
           + ("" if cover.exact else " (The search hit its time limit, so this is the best cover found, not proven cheapest.)"))
    base.steps.append({
        "number": len(base.steps) + 1,
        "rule": "QM",
        "rule_name": RULES["QM"]["name"],
        "equation": RULES["QM"]["equation"],
        "on_sheet": False,
        "dual": "",
        "phase": "minimize",
        "direction": "forward",
        "also": [],
        "explain": why,
        "focus_before": _short(before),
        "focus_after": _short(after),
        "before_span": [0, len(before)],
        "after": after,
        "after_span": [0, len(after)],
        "literals": literal_count(target),
    })
    base.root = target


def _truth_outputs(start: Node, variables: list[str]) -> list[int]:
    masks, full = variable_masks(variables)
    bits = evaluate_bits(start, masks, full)
    return [(bits >> i) & 1 for i in range(1 << len(variables))]


def _two_level_branch(engine: Engine, prefix: Branch, form: str) -> Branch | None:
    """Multiplies out to a sum of products (or product of sums). None when the rules ran out of budget."""
    branch = prefix.copy()
    try:
        engine.expand_loop(branch, EXPAND_SUM if form == "sop" else EXPAND_PRODUCT)
    except BudgetExceeded:
        return None
    return branch


def _any_routes(engine: Engine, prefix: Branch) -> tuple[Branch, list[dict], str | None]:
    """The original strategy: three routes, keep the shortest."""
    plans = [
        ("as is, then factor", None),
        ("multiply out to a sum of products, then factor", EXPAND_SUM),
        ("multiply out to a product of sums, then factor", EXPAND_PRODUCT),
    ]
    finished: list[tuple[Branch, str]] = []
    routes: list[dict] = []
    for name, expander in plans:
        branch = prefix.copy()
        try:
            if expander is not None:
                engine.expand_loop(branch, expander)
            engine.factor_loop(branch)
        except BudgetExceeded as stop:
            routes.append({"name": name, "status": "gave_up", "reason": stop.reason,
                           "literals": None, "steps": None, "chosen": False})
            if stop.reason == "time":
                break               # no time is left for the remaining routes either
            continue
        if expander is not None and branch.expansions == 0:
            continue                # nothing to multiply out: identical to the first route
        finished.append((branch, name))
        routes.append({"name": name, "status": "ok", "reason": None,
                       "literals": literal_count(branch.root), "steps": len(branch.steps), "chosen": False})
    if finished:
        best, best_name = min(finished, key=lambda pair: _cost(pair[0]))
        for route in routes:
            route["chosen"] = route["name"] == best_name and route["status"] == "ok"
        return best, routes, None
    stopped = next((r["reason"] for r in routes if r["status"] == "gave_up"), None)
    return prefix, routes, stopped      # every route ran out of budget; the common start is still valid


def simplify_tree(start: Node, budget: Budget, form: str = "any", variables: list[str] | None = None,
                  exact_budget: Budget | None = None) -> dict:
    """Runs the whole strategy. Returns a plain dict (the API layer turns it into the response).

    `variables` and `exact_budget` switch the exact minimiser on; without them only the rules run.
    """
    engine = Engine(budget)
    prefix = Branch(start)
    start_text = text_of(start)
    start_literals = literal_count(start)

    stopped: str | None = None
    routes: list[dict] = []
    best: Branch | None = None
    minimal = False
    exact_note: str | None = None

    try:
        engine.reduce_loop(prefix)
    except BudgetExceeded as stop:
        stopped = stop.reason           # out of budget before any route could start
        best = prefix

    can_exact = variables is not None and exact_budget is not None
    outputs = _truth_outputs(start, variables) if can_exact else None

    if form == "any":
        if best is None:
            best, routes, stopped = _any_routes(engine, prefix)
        if can_exact and outputs is not None:
            found: list[tuple[str, Node, Cover]] = []
            for kind in ("sop", "pos"):
                try:
                    node, cover = minimal_form(outputs, variables, kind, exact_budget)
                    found.append((kind, node, cover))
                except BudgetExceeded as stop:
                    exact_note = stop.reason
            if found:
                kind, node, cover = min(found, key=lambda item: _form_cost(item[1]))
                if literal_count(node) < literal_count(best.root):
                    base = _two_level_branch(engine, prefix, kind) or prefix.copy()
                    if not _is_two_level(base.root, kind) or _form_cost(base.root) > _form_cost(node):
                        _minimize_step(base, node, cover, variables, kind, fallback=base is prefix)
                    for route in routes:
                        route["chosen"] = False
                    routes.append({"name": f"exact minimum {'sum of products' if kind == 'sop' else 'product of sums'}",
                                   "status": "ok", "reason": None, "literals": literal_count(base.root),
                                   "steps": len(base.steps), "chosen": True})
                    best = base
        minimal = False                 # factored forms may still be shorter than any two-level form
    else:
        label = "sum of products" if form == "sop" else "product of sums"
        base: Branch | None = None
        rules_failed = best is not None             # the first reduce loop already ran out of budget
        if best is None:
            base = _two_level_branch(engine, prefix, form)
            if base is None:
                rules_failed = True
                routes.append({"name": f"rules: multiply out to a {label}", "status": "gave_up", "reason": "size",
                               "literals": None, "steps": None, "chosen": False})
                base = prefix.copy()
            else:
                routes.append({"name": f"rules: multiply out to a {label}", "status": "ok", "reason": None,
                               "literals": literal_count(base.root), "steps": len(base.steps), "chosen": True})
        else:
            base = prefix.copy()                    # the reduce loop itself ran out of budget
        rules_ok = _is_two_level(base.root, form)

        if can_exact and outputs is not None:
            try:
                node, cover = minimal_form(outputs, variables, form, exact_budget)
            except BudgetExceeded as stop:
                exact_note = stop.reason
                routes.append({"name": "exact minimization (Quine–McCluskey)", "status": "gave_up",
                               "reason": "time" if stop.reason == "time" else "size",
                               "literals": None, "steps": None, "chosen": False})
            else:
                if not rules_ok or _form_cost(node) < _form_cost(base.root):
                    _minimize_step(base, node, cover, variables, form, fallback=rules_failed)
                    for route in routes:
                        route["chosen"] = False
                    routes.append({"name": "exact minimization (Quine–McCluskey)", "status": "ok", "reason": None,
                                   "literals": literal_count(base.root), "steps": len(base.steps), "chosen": True})
                else:
                    routes.append({"name": "exact minimization (Quine–McCluskey)", "status": "ok", "reason": None,
                                   "literals": literal_count(node), "steps": None, "chosen": False})
                minimal = cover.exact
        best = base
        if not can_exact:
            minimal = False

    return {
        "start_text": start_text,
        "start_literals": start_literals,
        "result": best.root,
        "result_text": text_of(best.root),
        "result_literals": literal_count(best.root),
        "steps": best.steps,
        "routes": routes,
        "stopped": stopped,
        "form": form,
        "minimal": minimal,
        "exact_note": exact_note,
    }
