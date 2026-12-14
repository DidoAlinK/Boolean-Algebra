"""Exact two-level minimisation (Quine-McCluskey + minimum cover).

Why this exists
---------------
The rule-based simplifier in simplify.py applies the course rules one by one. That is great for
showing steps, but a rule search can get stuck on a local optimum, so it cannot promise "this is the
simplest form". This module can: it works on the truth table and finds

  1. EVERY prime implicant (the biggest possible groups of 1s on a K-map), then
  2. the cheapest set of them that covers every 1 of the function.

Cost = fewest letters written, then fewest terms. For a POS answer the same method is run on the
complement of the function and the result is flipped with De Morgan.

A cube is a pair (value, care): `care` has a 1 for every variable that appears in the term, and `value`
holds that variable's required bit there. Row numbers follow the app convention: the FIRST variable is
the most significant bit.
"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass

from .expr import And, Const, Node, Not, Or, Var, make
from .rules import Budget, BudgetExceeded

Cube = tuple[int, int]            # (value, care)


@dataclass
class Cover:
    cubes: list[Cube]             # the chosen terms
    primes: list[Cube]            # every prime implicant found
    essential: list[Cube]         # primes that are the only cover of some 1
    exact: bool                   # False when the budget ran out and a good-but-unproven cover was kept


def literals_of(cube: Cube) -> int:
    return bin(cube[1]).count("1")


def prime_implicants(ones: list[int], n: int, budget: Budget) -> list[Cube]:
    """Quine-McCluskey: keep merging cubes that differ in exactly one cared-for bit."""
    full = (1 << n) - 1
    current: set[Cube] = {(m, full) for m in ones}
    primes: set[Cube] = set()
    while current:
        by_care: dict[int, set[int]] = defaultdict(set)
        for value, care in current:
            by_care[care].add(value)
        merged: set[Cube] = set()
        used: set[Cube] = set()
        for care, values in by_care.items():
            for value in values:
                budget.tick()
                bits = care
                while bits:
                    bit = bits & -bits
                    bits ^= bit
                    if not value & bit and (value | bit) in values:
                        merged.add((value, care & ~bit))
                        used.add((value, care))
                        used.add((value | bit, care))
        primes |= current - used
        current = merged
    return sorted(primes)


def _row_masks(n: int) -> tuple[list[int], int]:
    """For each variable the set of rows where it is 1, as one big integer (bit r = row r)."""
    rows = 1 << n
    full = (1 << rows) - 1
    masks = []
    for k in range(n):
        block = 1 << (n - 1 - k)
        unit = ((1 << block) - 1) << block
        mask = 0
        for start in range(0, rows, 2 * block):
            mask |= unit << start
        masks.append(mask)
    return masks, full


MAX_PRIMES = 6000          # beyond this the cover problem is too big for a free server


def minimum_cover(ones: list[int], n: int, budget: Budget) -> Cover:
    """Cheapest set of prime implicants covering every 1.

    Exact unless the time budget runs out during the final search (then the best cover found so far is
    kept and `exact` is False). Every earlier phase raises BudgetExceeded instead, because there is no
    valid answer to fall back on yet. Everything works on row bitsets: bit r of an integer = row r.
    """
    if not ones:
        return Cover([], [], [], True)
    primes = prime_implicants(ones, n, budget)
    if len(primes) > MAX_PRIMES:
        raise BudgetExceeded("size")
    var_masks, full = _row_masks(n)
    onset = 0
    for m in ones:
        onset |= 1 << m

    covers: list[int] = []
    for value, care in primes:
        budget.tick()
        mask = full
        for k in range(n):
            bit = 1 << (n - 1 - k)
            if care & bit:
                mask &= var_masks[k] if value & bit else full ^ var_masks[k]
        covers.append(mask & onset)

    # Essential primes: a 1 that only one prime covers forces that prime.
    once = twice = 0
    for c in covers:
        twice |= once & c
        once |= c
    forced_rows = once & ~twice
    essential = [i for i, c in enumerate(covers) if c & forced_rows]
    done = 0
    for i in essential:
        done |= covers[i]
    remaining = onset & ~done
    chosen_base = list(essential)
    base_cost = sum(literals_of(primes[i]) for i in chosen_base) * 100_000 + len(chosen_base)

    exact = True
    best_extra: list[int] = []
    if remaining:
        candidates = [i for i in range(len(primes)) if covers[i] & remaining]

        # Column dominance: drop a prime that another prime beats (covers at least as much, costs no more).
        if len(candidates) <= 400:
            def dominated(i: int) -> bool:
                ci, li = covers[i] & remaining, literals_of(primes[i])
                for j in candidates:
                    budget.tick()
                    if j == i:
                        continue
                    cj, lj = covers[j] & remaining, literals_of(primes[j])
                    if ci & ~cj:
                        continue                  # j misses something i covers
                    if lj < li or (lj == li and (cj != ci or j < i)):
                        return True
                return False

            keep = [i for i in candidates if not dominated(i)]
            candidates = keep or candidates

        # Greedy answer first: a valid fallback and a good starting bound for the exact search.
        left = remaining
        while left:
            pick = max(candidates, key=lambda i: ((covers[i] & left).bit_count(), -literals_of(primes[i])))
            budget.tick()
            best_extra.append(pick)
            left &= ~covers[pick]
        best_cost = base_cost + sum(literals_of(primes[i]) for i in best_extra) * 100_000 + len(best_extra)

        def search(left_rows: int, picked: list[int], cost_so_far: int) -> None:
            nonlocal best_extra, best_cost
            budget.tick()
            if cost_so_far >= best_cost:
                return
            if not left_rows:
                best_extra, best_cost = list(picked), cost_so_far
                return
            # Branch on the uncovered 1 that has the fewest candidate primes (looking at a few is enough).
            options: list[int] | None = None
            rows, looked = left_rows, 0
            while rows and looked < 12:
                bit = rows & -rows
                rows ^= bit
                looked += 1
                opts = [i for i in candidates if covers[i] & bit]
                if options is None or len(opts) < len(options):
                    options = opts
                    if len(opts) <= 1:
                        break
            assert options is not None
            for i in sorted(options, key=lambda i: (-(covers[i] & left_rows).bit_count(), literals_of(primes[i]))):
                picked.append(i)
                search(left_rows & ~covers[i], picked, cost_so_far + literals_of(primes[i]) * 100_000 + 1)
                picked.pop()

        try:
            search(remaining, [], base_cost)
        except BudgetExceeded:
            exact = False

    best = chosen_base + best_extra
    cubes = sorted((primes[i] for i in best), key=lambda c: _sort_key(c, n))
    return Cover(cubes, primes, sorted((primes[i] for i in essential), key=lambda c: _sort_key(c, n)), exact)


def _sort_key(cube: Cube, n: int) -> tuple:
    value, care = cube
    # pattern like "1-0": '-' sorts before '0' before '1', so shorter (bigger) groups come first.
    return (-(n - literals_of(cube)), "".join(
        "-" if not care >> (n - 1 - k) & 1 else str(value >> (n - 1 - k) & 1) for k in range(n)))


# -- cubes <-> expression trees and text ---------------------------------------------------------
def cube_text(cube: Cube, variables: list[str], product: bool = True) -> str:
    """"a'bc" for a product term; for a sum clause the literals are complemented and joined with +."""
    n = len(variables)
    value, care = cube
    parts = []
    for k, name in enumerate(variables):
        if care >> (n - 1 - k) & 1:
            bit = value >> (n - 1 - k) & 1
            positive = bit == 1 if product else bit == 0
            parts.append(name if positive else name + "'")
    if not parts:
        return "1" if product else "0"
    return "".join(parts) if product else "(" + " + ".join(parts) + ")"


def cubes_to_sop(cubes: list[Cube], variables: list[str]) -> Node:
    if not cubes:
        return Const(0)
    n = len(variables)
    terms: list[Node] = []
    for value, care in cubes:
        literals: list[Node] = []
        for k, name in enumerate(variables):
            if care >> (n - 1 - k) & 1:
                literals.append(Var(name) if value >> (n - 1 - k) & 1 else Not(Var(name)))
        if not literals:
            return Const(1)
        terms.append(make(And, literals))
    return make(Or, terms)


def cubes_to_pos(cubes_of_complement: list[Cube], variables: list[str]) -> Node:
    """f = NOT(g) and g is a sum of products, so f is a product of sums with every literal flipped."""
    if not cubes_of_complement:
        return Const(1)
    n = len(variables)
    clauses: list[Node] = []
    for value, care in cubes_of_complement:
        literals: list[Node] = []
        for k, name in enumerate(variables):
            if care >> (n - 1 - k) & 1:
                literals.append(Not(Var(name)) if value >> (n - 1 - k) & 1 else Var(name))
        if not literals:
            return Const(0)
        clauses.append(make(Or, literals))
    return make(And, clauses)


def term_count(node: Node) -> int:
    """Number of terms of a two-level form (an OR of products, or an AND of sums)."""
    if isinstance(node, (Or, And)):
        return len(node.items)
    return 1


def minimal_form(outputs: list[int], variables: list[str], form: str, budget: Budget) -> tuple[Node, Cover]:
    """`form` is "sop" or "pos". `outputs[i]` is the function on row i."""
    n = len(variables)
    if form == "sop":
        cover = minimum_cover([i for i, v in enumerate(outputs) if v == 1], n, budget)
        return cubes_to_sop(cover.cubes, variables), cover
    cover = minimum_cover([i for i, v in enumerate(outputs) if v == 0], n, budget)
    return cubes_to_pos(cover.cubes, variables), cover
