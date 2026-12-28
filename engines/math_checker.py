"""Safe deterministic mathematical verification powered by SymPy.

Never claims a calculation is verified when no deterministic check was performed.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

import sympy as sp
from sympy.parsing.sympy_parser import (
    convert_xor,
    implicit_multiplication_application,
    parse_expr,
    standard_transformations,
)

_TRANSFORMS = standard_transformations + (
    implicit_multiplication_application,
    convert_xor,
)

_ALLOWED_LOCALS: dict[str, Any] = {
    "sqrt": sp.sqrt,
    "sin": sp.sin,
    "cos": sp.cos,
    "tan": sp.tan,
    "log": sp.log,
    "ln": sp.log,
    "exp": sp.exp,
    "pi": sp.pi,
    "e": sp.E,
    "Abs": sp.Abs,
    "abs": sp.Abs,
    "Rational": sp.Rational,
}

_FRAC_RE = re.compile(r"\\d?frac\{([^{}]+)\}\{([^{}]+)\}")
_SQRT_RE = re.compile(r"\\sqrt\{([^{}]+)\}")
_EQ_CANDIDATE_RE = re.compile(
    r"(?<![<>=!A-Za-z0-9])"
    r"((?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+)(?:\s*[+\-*/^]\s*(?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+))*)"
    r"\s*=\s*"
    r"((?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+)(?:\s*[+\-*/^]\s*(?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+))*)"
)


@dataclass
class MathCheckResult:
    performed: bool
    passed: bool | None  # None when skipped / inconclusive
    message: str
    checked_expressions: list[dict[str, Any]] = field(default_factory=list)
    equivalent_option_pairs: list[tuple[int, int]] = field(default_factory=list)


def _latex_to_sympy_str(expr: str) -> str:
    s = expr.strip()
    s = s.replace("$", "")
    s = s.replace("\\left", "").replace("\\right", "")
    s = s.replace("\\cdot", "*").replace("\\times", "*").replace("×", "*")
    s = s.replace("\\div", "/").replace("÷", "/")
    s = s.replace("−", "-")
    s = s.replace("\\pi", "pi")
    # Iteratively convert simple nested \frac{a}{b}
    for _ in range(4):
        new_s = _FRAC_RE.sub(r"((\1)/(\2))", s)
        if new_s == s:
            break
        s = new_s
    for _ in range(3):
        new_s = _SQRT_RE.sub(r"sqrt(\1)", s)
        if new_s == s:
            break
        s = new_s
    s = s.replace("{", "(").replace("}", ")")
    return s.strip()


def safe_parse_math(raw: str) -> sp.Expr | None:
    """Safely parse a pure algebraic/numeric expression into SymPy without eval()."""
    cleaned = _latex_to_sympy_str(raw)
    if not cleaned or len(cleaned) > 100:
        return None
    # Reject arbitrary words longer than 5 chars except whitelisted math functions
    for word in re.findall(r"[A-Za-z_]{2,}", cleaned):
        if word not in _ALLOWED_LOCALS:
            # Allow simple single-char vars multiplied together? Too ambiguous -> skip safely.
            return None
    if re.search(r"[^0-9A-Za-z_+\-*/^().\s]", cleaned):
        return None
    try:
        expr = parse_expr(
            cleaned,
            local_dict=_ALLOWED_LOCALS,
            transformations=_TRANSFORMS,
            evaluate=True,
        )
        if isinstance(expr, sp.Expr):
            return expr
        return None
    except Exception:
        return None


def expressions_equivalent(expr_a: str, expr_b: str) -> bool | None:
    """Return True/False if both parse and SymPy can decide equivalence, else None."""
    pa = safe_parse_math(expr_a)
    pb = safe_parse_math(expr_b)
    if pa is None or pb is None:
        return None
    # Only compare if they share compatible free symbols (or both numeric)
    if pa.free_symbols != pb.free_symbols:
        return False
    try:
        diff = sp.simplify(pa - pb)
        if diff == 0:
            return True
        if not diff.free_symbols:
            try:
                val = complex(diff.evalf())
                return abs(val) < 1e-9
            except Exception:
                return None
        return False
    except Exception:
        return None


def find_equivalent_options(options: list[str]) -> list[tuple[int, int]]:
    """Detect pairs of options that are mathematically equivalent via SymPy."""
    pairs: list[tuple[int, int]] = []
    parsed: list[sp.Expr | None] = [safe_parse_math(opt) for opt in options]
    for i in range(len(options)):
        if parsed[i] is None:
            continue
        for j in range(i + 1, len(options)):
            if parsed[j] is None:
                continue
            if parsed[i].free_symbols != parsed[j].free_symbols:
                continue
            try:
                diff = sp.simplify(parsed[i] - parsed[j])
                if diff == 0:
                    pairs.append((i, j))
                elif not diff.free_symbols and abs(complex(diff.evalf())) < 1e-9:
                    pairs.append((i, j))
            except Exception:
                continue
    return pairs


def verify_math_claims(
    question: str,
    options: list[str],
    explanation: str,
) -> MathCheckResult:
    """Run safe deterministic SymPy checks on arithmetic equations and option equivalence."""
    checked: list[dict[str, Any]] = []
    failures: list[str] = []

    eq_pairs = find_equivalent_options(options) if len(options) >= 2 else []

    # Check purely numeric equalities written inside the explanation (e.g., "2 + 3 = 5")
    for match in _EQ_CANDIDATE_RE.finditer(explanation or ""):
        lhs_raw, rhs_raw = match.group(1).strip(), match.group(2).strip()
        if not lhs_raw or not rhs_raw:
            continue
        # Only verify when at least one side has an arithmetic operator or fraction
        if not re.search(r"[+\-*/^]|\\frac|\\sqrt", lhs_raw + rhs_raw):
            continue
        lhs = safe_parse_math(lhs_raw)
        rhs = safe_parse_math(rhs_raw)
        if lhs is None or rhs is None:
            continue
        # Skip equations with unbound symbolic variables (those are definitions/formulas, not numeric checks)
        if lhs.free_symbols or rhs.free_symbols:
            continue
        try:
            diff = sp.simplify(lhs - rhs)
            is_equal = bool(diff == 0 or abs(complex(diff.evalf())) < 1e-6)
        except Exception:
            continue
        entry = {
            "lhs": lhs_raw,
            "rhs": rhs_raw,
            "lhs_val": str(lhs.evalf(6)),
            "rhs_val": str(rhs.evalf(6)),
            "equal": is_equal,
        }
        checked.append(entry)
        if not is_equal:
            failures.append(f"Arithmetic mismatch: '{lhs_raw}' ({entry['lhs_val']}) != '{rhs_raw}' ({entry['rhs_val']}).")

    if failures:
        return MathCheckResult(
            performed=True,
            passed=False,
            message=" ".join(failures),
            checked_expressions=checked,
            equivalent_option_pairs=eq_pairs,
        )

    if checked:
        return MathCheckResult(
            performed=True,
            passed=True,
            message=f"Verified {len(checked)} deterministic numeric equation(s) with SymPy.",
            checked_expressions=checked,
            equivalent_option_pairs=eq_pairs,
        )

    if eq_pairs:
        return MathCheckResult(
            performed=True,
            passed=False,
            message=f"SymPy detected {len(eq_pairs)} mathematically equivalent option pair(s).",
            checked_expressions=checked,
            equivalent_option_pairs=eq_pairs,
        )

    return MathCheckResult(
        performed=False,
        passed=None,
        message="No deterministic symbolic/numeric check could be applied to this question (skipped).",
        checked_expressions=[],
        equivalent_option_pairs=[],
    )
