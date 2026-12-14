"""Run with:  pip install pytest && python -m pytest tests -q"""
import itertools
import random

from fastapi.testclient import TestClient

from app.main import app
from app.minimize import literals_of, minimum_cover
from app.presets import BUILTIN_PRESETS
from app.rules import Budget
from app.service import simplify

client = TestClient(app)
UNIVERSAL = BUILTIN_PRESETS["universal"]


def _covers(cubes, n):
    return [int(any((m & care) == value for value, care in cubes)) for m in range(1 << n)]


def _brute_min_cost(ones, n):
    """Independent check: try every combination of implicants (tiny n only)."""
    onset = set(ones)
    implicants = []
    for care in range(1 << n):
        for value in range(1 << n):
            if value & ~care:
                continue
            covered = frozenset(m for m in range(1 << n) if (m & care) == value)
            if covered <= onset:
                implicants.append((literals_of((value, care)), covered & frozenset(ones)))
    best = [10 ** 9]

    def search(done, cost):
        if cost >= best[0]:
            return
        if done == frozenset(ones):
            best[0] = cost
            return
        target = min(frozenset(ones) - done)
        for lits, covered in implicants:
            if target in covered:
                search(done | covered, cost + lits * 100_000 + 1)

    search(frozenset(), 0)
    return best[0]


def test_minimizer_is_exact_for_every_3_variable_function():
    n = 3
    for table in range(1 << (1 << n)):
        outputs = [(table >> i) & 1 for i in range(1 << n)]
        ones = [i for i, v in enumerate(outputs) if v]
        cover = minimum_cover(ones, n, Budget(5, 1, 1))
        assert _covers(cover.cubes, n) == outputs
        if ones:
            cost = sum(literals_of(c) for c in cover.cubes) * 100_000 + len(cover.cubes)
            assert cost == _brute_min_cost(ones, n), outputs


def test_minimizer_is_exact_on_random_4_variable_functions():
    random.seed(3)
    for _ in range(60):
        outputs = [int(random.random() < 0.5) for _ in range(16)]
        ones = [i for i, v in enumerate(outputs) if v]
        cover = minimum_cover(ones, 4, Budget(5, 1, 1))
        assert _covers(cover.cubes, 4) == outputs
        if ones:
            cost = sum(literals_of(c) for c in cover.cubes) * 100_000 + len(cover.cubes)
            assert cost == _brute_min_cost(ones, 4)


def test_simplify_forms_reach_the_cheapest_result():
    sop = simplify("(a + b)'(a' + c) + ab'c + a'bc", UNIVERSAL, form="sop")
    assert sop["result_literals"] == 6 and sop["minimal"] and sop["verified"]
    assert any(step["rule"] == "QM" and not step["on_sheet"] for step in sop["steps"])
    pos = simplify("xy + x'z + yz", UNIVERSAL, form="pos")
    assert pos["result_literals"] == 4 and pos["minimal"]
    anyform = simplify("(a + b)'(a' + c) + ab'c + a'bc", UNIVERSAL, form="any")
    assert anyform["result_literals"] <= sop["result_literals"] and not anyform["minimal"]


def test_simplify_endpoint_accepts_form():
    for form in ("sop", "pos", "any"):
        response = client.post("/api/simplify", json={"expression": "ab + ab'", "form": form})
        assert response.status_code == 200 and response.json()["result"] == "a"
    assert client.post("/api/simplify", json={"expression": "a", "form": "nope"}).status_code == 422


def test_circuit_with_two_outputs():
    nodes = [
        {"id": "a", "kind": "input", "label": "a"}, {"id": "b", "kind": "input", "label": "b"},
        {"id": "x", "kind": "gate", "gate": "XOR", "inputs": ["a", "b"]},
        {"id": "n", "kind": "gate", "gate": "AND", "inputs": ["a", "b"]},
        {"id": "s", "kind": "output", "label": "SUM", "inputs": ["x"]},
        {"id": "c", "kind": "output", "label": "CARRY", "inputs": ["n"]},
    ]
    body = client.post("/api/circuit/analyze", json={"nodes": nodes}).json()
    assert body["output_labels"] == ["SUM", "CARRY"]
    assert [row["outputs"] for row in body["truth_table"]["rows"]] == [[0, 0], [1, 0], [1, 0], [0, 1]]
    assert [o["label"] for o in body["outputs"]] == ["SUM", "CARRY"]


def test_circuit_n_input_gates_match_brute_force():
    nodes = [
        {"id": v, "kind": "input", "label": v} for v in "abc"
    ] + [
        {"id": "n", "kind": "gate", "gate": "NAND", "inputs": ["a", "b", "c"]},
        {"id": "m", "kind": "gate", "gate": "XNOR", "inputs": ["n", "a", "c"]},
        {"id": "o", "kind": "output", "label": "F", "inputs": ["m"]},
    ]
    body = client.post("/api/circuit/analyze", json={"nodes": nodes}).json()
    for a, b, c in itertools.product((0, 1), repeat=3):
        nand = 1 - (a & b & c)
        expected = 1 - (nand ^ a ^ c)
        assert body["truth_table"]["rows"][a * 4 + b * 2 + c]["outputs"] == [expected]


def test_bad_circuits_are_refused_with_a_message():
    loop = [
        {"id": "a", "kind": "input", "label": "a"},
        {"id": "g", "kind": "gate", "gate": "AND", "inputs": ["a", "h"]},
        {"id": "h", "kind": "gate", "gate": "OR", "inputs": ["g", "a"]},
        {"id": "o", "kind": "output", "label": "F", "inputs": ["h"]},
    ]
    response = client.post("/api/circuit/analyze", json={"nodes": loop})
    assert response.status_code == 422 and "loop" in response.json()["error"]["message"]
    empty = client.post("/api/circuit/analyze", json={"nodes": [{"id": "a", "kind": "input", "label": "a"}]})
    assert empty.status_code == 422
    dangling = [
        {"id": "a", "kind": "input", "label": "a"},
        {"id": "g", "kind": "gate", "gate": "AND", "inputs": ["a", None]},
        {"id": "o", "kind": "output", "label": "F", "inputs": ["g"]},
    ]
    assert client.post("/api/circuit/analyze", json={"nodes": dangling}).status_code == 422
