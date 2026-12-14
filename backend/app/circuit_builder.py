"""Analyses a circuit that the USER DREW (gates, inputs and several outputs) instead of one typed expression.

The drawing arrives as a netlist: a flat list of nodes that point at the nodes feeding them. Per output we
return exactly what the Lab returns for a typed function (truth table, forms, K-map, circuit), plus one
truth table that shows every output side by side.

Truth tables are computed straight on the netlist with bitsets (one big integer per node, bit r = row r),
so a circuit that reuses a sub-circuit many times costs nothing extra. The written expression of an output
is rebuilt from the drawing only while that stays readable; otherwise the SOP form is shown instead.
"""
from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, Field

from .ast_nodes import Binary, Const, Node, Unary, Var
from .config import MAX_VARIABLES
from .errors import ApiError
from .evaluator import row_bits
from .expr import from_parsed, text_of, variable_masks
from .presets import STD_AND, STD_NAND, STD_NOR, STD_NOT, STD_OR, STD_XNOR, STD_XOR
from .schemas import AnalyzeResponse
from .service import _assemble, synthesize

GateName = Literal["AND", "OR", "NOT", "NAND", "NOR", "XOR", "XNOR"]
MAX_NODES = 80
MAX_GATE_INPUTS = 8
MAX_WRITTEN_SIZE = 3000          # nodes of the expanded expression before we fall back to the SOP form
_ID = re.compile(r"^[A-Za-z0-9_-]{1,24}$")
_OUT_LABEL = re.compile(r"^[A-Za-z][A-Za-z0-9_]{0,7}$")


class BuilderNode(BaseModel):
    id: str = Field(min_length=1, max_length=24)
    kind: Literal["input", "const", "gate", "output"]
    label: str = Field(default="", max_length=12)
    gate: GateName | None = None
    inputs: list[str | None] = Field(default_factory=list, max_length=MAX_GATE_INPUTS)


class CircuitAnalyzeRequest(BaseModel):
    nodes: list[BuilderNode] = Field(min_length=1, max_length=MAX_NODES)
    circuit_mode: Literal["expression", "sop", "pos"] = "expression"


class MultiTruthRow(BaseModel):
    index: int
    inputs: list[int]
    outputs: list[int]


class MultiTruthTable(BaseModel):
    variables: list[str]
    output_labels: list[str]
    rows: list[MultiTruthRow]


class CircuitOutput(BaseModel):
    label: str
    analysis: AnalyzeResponse


class CircuitAnalyzeResponse(BaseModel):
    variables: list[str]
    output_labels: list[str]
    truth_table: MultiTruthTable
    outputs: list[CircuitOutput]
    gate_count: int
    warnings: list[str]


def _bad(message: str) -> ApiError:
    return ApiError("invalid_circuit", message, 422)


def _name(node: BuilderNode) -> str:
    return node.label or node.gate or node.id


def _validate(req: CircuitAnalyzeRequest) -> dict[str, BuilderNode]:
    by_id: dict[str, BuilderNode] = {}
    for node in req.nodes:
        if not _ID.match(node.id):
            raise _bad(f"Bad node id {node.id!r}.")
        if node.id in by_id:
            raise _bad(f"Two nodes share the id {node.id!r}.")
        by_id[node.id] = node

    input_names: set[str] = set()
    output_names: set[str] = set()
    for node in req.nodes:
        if node.kind in ("input", "const") and node.inputs:
            raise _bad(f"{node.kind.capitalize()} {_name(node)!r} cannot have wires going into it.")
        if node.kind == "input":
            letter = node.label.lower()
            if len(letter) != 1 or not "a" <= letter <= "z":
                raise _bad("Every input must be named with a single letter (a to z).")
            if letter in input_names:
                raise _bad(f"Two inputs are both called {letter!r}. Give each input its own letter.")
            input_names.add(letter)
        elif node.kind == "const":
            if node.label not in ("0", "1"):
                raise _bad("A constant must be 0 or 1.")
        elif node.kind == "gate":
            if node.gate is None:
                raise _bad(f"Gate {node.id!r} has no type.")
            need_min, need_max = (1, 1) if node.gate == "NOT" else (2, MAX_GATE_INPUTS)
            if not need_min <= len(node.inputs) <= need_max:
                raise _bad(f"{node.gate} gate needs {need_min if need_min == need_max else f'{need_min} to {need_max}'} input(s).")
        else:
            if not _OUT_LABEL.match(node.label):
                raise _bad("Every output needs a name: a letter followed by up to 7 letters, digits or _.")
            if node.label.lower() in output_names:
                raise _bad(f"Two outputs are both called {node.label!r}. Give each output its own name.")
            output_names.add(node.label.lower())
            if len(node.inputs) != 1:
                raise _bad(f"Output {node.label!r} must have exactly one wire.")

    for node in req.nodes:
        for source in node.inputs:
            if source is None:
                where = f"{node.gate} gate" if node.kind == "gate" else f"output {node.label!r}"
                raise _bad(f"The {where} has an input with no wire. Connect every input.")
            if source not in by_id:
                raise _bad(f"A wire points at a node that does not exist ({source!r}).")
            if by_id[source].kind == "output":
                raise _bad("An output cannot feed another gate.")
    if not output_names:
        raise _bad("Add at least one output.")
    return by_id


def _topological(by_id: dict[str, BuilderNode]) -> list[str]:
    order: list[str] = []
    state: dict[str, int] = {}          # 1 = being visited, 2 = done

    def visit(node_id: str) -> None:
        stack = [(node_id, 0)]
        while stack:
            current, index = stack.pop()
            if index == 0:
                if state.get(current) == 2:
                    continue
                if state.get(current) == 1:
                    raise _bad("The circuit has a loop: a wire leads back into its own source. Remove it.")
                state[current] = 1
            sources = [s for s in by_id[current].inputs if s is not None]
            if index < len(sources):
                stack.append((current, index + 1))
                stack.append((sources[index], 0))
            else:
                state[current] = 2
                order.append(current)

    for node_id in by_id:
        visit(node_id)
    return order


def _gate_bits(gate: str, args: list[int], full: int) -> int:
    if gate == "NOT":
        return full ^ args[0]
    acc = args[0]
    for value in args[1:]:
        acc = acc & value if gate in ("AND", "NAND") else acc | value if gate in ("OR", "NOR") else acc ^ value
    return full ^ acc if gate in ("NAND", "NOR", "XNOR") else acc


_BASE = {"AND": STD_AND, "OR": STD_OR, "XOR": STD_XOR}
_NEGATED = {"NAND": (STD_NAND, "AND"), "NOR": (STD_NOR, "OR"), "XNOR": (STD_XNOR, "XOR")}


def _fold(op, items: list[Node]) -> Node:
    acc = items[0]
    for item in items[1:]:
        acc = Binary(op, acc, item)
    return acc


def _gate_node(gate: str, args: list[Node]) -> Node:
    if gate == "NOT":
        return Unary(STD_NOT, args[0])
    if gate in _BASE:
        return _fold(_BASE[gate], args)
    two_input_op, base = _NEGATED[gate]
    if len(args) == 2:
        return Binary(two_input_op, args[0], args[1])
    return Unary(STD_NOT, _fold(_BASE[base], args))     # 3+ inputs: an AND/OR/XOR followed by an inverter


def analyze_circuit(req: CircuitAnalyzeRequest) -> dict:
    by_id = _validate(req)
    order = _topological(by_id)
    outputs = [n for n in req.nodes if n.kind == "output"]

    # Which nodes does any output actually use?
    used: set[str] = set()
    stack = [o.id for o in outputs]
    while stack:
        current = stack.pop()
        if current in used:
            continue
        used.add(current)
        stack.extend(s for s in by_id[current].inputs if s is not None)

    variables = sorted({n.label.lower() for n in req.nodes if n.kind == "input" and n.id in used})
    if len(variables) > MAX_VARIABLES:
        raise _bad(f"Too many inputs in use ({len(variables)}). The limit is {MAX_VARIABLES}.")

    warnings: list[str] = []
    unused_inputs = sorted(n.label.lower() for n in req.nodes if n.kind == "input" and n.id not in used)
    if unused_inputs:
        warnings.append(f"Input(s) {', '.join(unused_inputs)} do not reach any output and were left out of the tables.")
    loose = sum(1 for n in req.nodes if n.kind == "gate" and n.id not in used)
    if loose:
        warnings.append(f"{loose} gate(s) are not connected to any output and were ignored.")

    # Truth tables on the netlist (bitsets), and the written expression where it stays readable.
    masks, full = variable_masks(variables)
    rows = 1 << len(variables)
    bits: dict[str, int] = {}
    trees: dict[str, Node] = {}
    sizes: dict[str, int] = {}
    for node_id in order:
        if node_id not in used:
            continue
        node = by_id[node_id]
        if node.kind == "input":
            bits[node_id] = masks[node.label.lower()]
            trees[node_id] = Var(node.label.lower())
            sizes[node_id] = 1
        elif node.kind == "const":
            bits[node_id] = full if node.label == "1" else 0
            trees[node_id] = Const(int(node.label))
            sizes[node_id] = 1
        elif node.kind == "gate":
            sources = [s for s in node.inputs if s is not None]
            bits[node_id] = _gate_bits(node.gate or "", [bits[s] for s in sources], full)
            sizes[node_id] = 1 + sum(sizes[s] for s in sources)
            if sizes[node_id] <= MAX_WRITTEN_SIZE:
                trees[node_id] = _gate_node(node.gate or "", [trees[s] for s in sources])
        else:
            source = node.inputs[0]
            assert source is not None
            bits[node_id] = bits[source]
            sizes[node_id] = sizes[source]
            if source in trees:
                trees[node_id] = trees[source]

    results = []
    columns: list[list[int]] = []
    for out in outputs:
        column = [(bits[out.id] >> i) & 1 for i in range(rows)]
        columns.append(column)
        if out.id in trees:
            tree = trees[out.id]
            analysis = _assemble(text_of(from_parsed(tree)), "circuit", tree, variables, column, req.circuit_mode)
        else:
            analysis = synthesize(column, variables, "auto", req.circuit_mode)
            analysis["warnings"].append(
                "This output reuses shared parts so many times that its written expression would be huge: "
                "the canonical form is shown instead.")
        analysis["function_label"] = f"{out.label}({', '.join(variables)})" if variables else out.label
        results.append({"label": out.label, "analysis": analysis})

    table_rows = [
        {"index": i, "inputs": row_bits(i, len(variables)), "outputs": [col[i] for col in columns]}
        for i in range(rows)
    ]
    return {
        "variables": variables,
        "output_labels": [o.label for o in outputs],
        "truth_table": {"variables": variables, "output_labels": [o.label for o in outputs], "rows": table_rows},
        "outputs": results,
        "gate_count": sum(1 for n in req.nodes if n.kind == "gate" and n.id in used),
        "warnings": warnings,
    }
