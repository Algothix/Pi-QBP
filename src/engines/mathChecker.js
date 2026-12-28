/**
 * Safe deterministic mathematical verification powered by mathjs.
 * Never claims a calculation is verified when no deterministic check was performed.
 */

import { create, all } from 'mathjs';

const math = create(all, {});

// Restrict evaluation scope to safe math primitives only (no import/createUnit/evaluate).
const ALLOWED_FUNCTIONS = new Set([
  'sqrt',
  'sin',
  'cos',
  'tan',
  'log',
  'ln',
  'exp',
  'abs',
  'Abs',
]);

const ALLOWED_CONSTANTS = new Set(['pi', 'e']);

const ALLOWED_IDENTIFIERS = new Set([...ALLOWED_FUNCTIONS, ...ALLOWED_CONSTANTS]);

const SAFE_SCOPE = {
  sqrt: Math.sqrt,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  log: Math.log,
  ln: Math.log,
  exp: Math.exp,
  abs: Math.abs,
  Abs: Math.abs,
  pi: Math.PI,
  e: Math.E,
};

const FRAC_RE = /\\d?frac\{([^{}]+)\}\{([^{}]+)\}/g;
const SQRT_RE = /\\sqrt\{([^{}]+)\}/g;
const EQ_CANDIDATE_RE =
  /(?<![<>=!A-Za-z0-9])((?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+)(?:\s*[+\-*/^]\s*(?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+))*)\s*=\s*((?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+)(?:\s*[+\-*/^]\s*(?:\\d?frac\{[^{}]+\}\{[^{}]+\}|\\sqrt\{[^{}]+\}|[0-9()+.\-*/^\\{}]+))*)/g;

export function latexToMathStr(expr) {
  let s = String(expr ?? '').trim();
  s = s.replace(/\$/g, '');
  s = s.replace(/\\left/g, '').replace(/\\right/g, '');
  s = s.replace(/\\cdot/g, '*').replace(/\\times/g, '*').replace(/×/g, '*');
  s = s.replace(/\\div/g, '/').replace(/÷/g, '/');
  s = s.replace(/−/g, '-');
  s = s.replace(/\\pi/g, 'pi');

  for (let i = 0; i < 4; i++) {
    const next = s.replace(FRAC_RE, '(($1)/($2))');
    if (next === s) break;
    s = next;
  }
  for (let i = 0; i < 3; i++) {
    const next = s.replace(SQRT_RE, 'sqrt($1)');
    if (next === s) break;
    s = next;
  }

  s = s.replace(/\{/g, '(').replace(/\}/g, ')');
  return s.trim();
}

/**
 * Safely parse a pure algebraic/numeric expression into a mathjs AST node without eval().
 * Returns { node, freeSymbols } or null.
 */
export function safeParseMath(raw) {
  const cleaned = latexToMathStr(raw);
  if (!cleaned || cleaned.length > 100) {
    return null;
  }

  const words = cleaned.match(/[A-Za-z_]{2,}/g) ?? [];
  for (const word of words) {
    if (!ALLOWED_IDENTIFIERS.has(word)) {
      return null;
    }
  }

  if (/[^0-9A-Za-z_+\-*/^().\s]/.test(cleaned)) {
    return null;
  }

  try {
    const node = math.parse(cleaned);
    const freeSymbols = new Set();
    let unsafe = false;

    node.traverse((n, path, parent) => {
      if (n.isSymbolNode) {
        // Function name in a FunctionNode (e.g., sqrt in sqrt(4))
        if (parent && parent.isFunctionNode && path === 'fn') {
          if (!ALLOWED_FUNCTIONS.has(n.name)) {
            unsafe = true;
          }
          return;
        }
        if (!ALLOWED_CONSTANTS.has(n.name)) {
          freeSymbols.add(n.name);
        }
      } else if (n.isAccessorNode || n.isObjectNode || n.isArrayNode || n.isAssignmentNode) {
        unsafe = true;
      }
    });

    if (unsafe) {
      return null;
    }

    return { node, freeSymbols, cleaned };
  } catch {
    return null;
  }
}

function sameSymbols(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function evaluateNumericNode(node) {
  const compiled = node.compile();
  const val = compiled.evaluate(SAFE_SCOPE);
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    return val;
  }
  if (val && typeof val === 'object' && typeof val.re === 'number' && typeof val.im === 'number') {
    return val;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function numericDiffClose(a, b, tol = 1e-9) {
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < tol;
  }
  const aRe = typeof a === 'number' ? a : a.re;
  const aIm = typeof a === 'number' ? 0 : a.im;
  const bRe = typeof b === 'number' ? b : b.re;
  const bIm = typeof b === 'number' ? 0 : b.im;
  return Math.hypot(aRe - bRe, aIm - bIm) < tol;
}

function formatNumericVal(val) {
  if (typeof val === 'number') {
    return Number(val.toPrecision(6)).toString();
  }
  return `${Number(val.re.toPrecision(6))}${val.im >= 0 ? '+' : ''}${Number(val.im.toPrecision(6))}i`;
}

/**
 * Return true/false if both parse and mathjs can decide equivalence, else null.
 */
export function expressionsEquivalent(exprA, exprB) {
  const pa = safeParseMath(exprA);
  const pb = safeParseMath(exprB);
  if (!pa || !pb) return null;

  if (!sameSymbols(pa.freeSymbols, pb.freeSymbols)) {
    return false;
  }

  try {
    if (pa.freeSymbols.size === 0) {
      const va = evaluateNumericNode(pa.node);
      const vb = evaluateNumericNode(pb.node);
      if (va === null || vb === null) return null;
      return numericDiffClose(va, vb, 1e-9);
    }

    const diff = math.simplify(`(${pa.cleaned}) - (${pb.cleaned})`);
    if (diff.isConstantNode && Number(diff.value) === 0) {
      return true;
    }
    const str = diff.toString().trim();
    if (str === '0') {
      return true;
    }

    // Symbolic spot-check at deterministic non-degenerate points if simplify didn't collapse to 0
    const syms = [...pa.freeSymbols];
    const testPoints = [1.73205, 2.71828, 3.14159];
    for (const pt of testPoints) {
      const scope = { ...SAFE_SCOPE };
      syms.forEach((s, idx) => {
        scope[s] = pt + idx * 0.37;
      });
      const va = pa.node.compile().evaluate(scope);
      const vb = pb.node.compile().evaluate(scope);
      if (typeof va !== 'number' || typeof vb !== 'number' || !Number.isFinite(va) || !Number.isFinite(vb)) {
        return null;
      }
      if (Math.abs(va - vb) >= 1e-7) {
        return false;
      }
    }
    return true;
  } catch {
    return null;
  }
}

/**
 * Detect pairs of options that are mathematically equivalent via mathjs.
 * @param {string[]} options
 * @returns {Array<[number, number]>}
 */
export function findEquivalentOptions(options) {
  const pairs = [];
  const parsed = options.map((opt) => safeParseMath(opt));
  for (let i = 0; i < options.length; i++) {
    if (!parsed[i]) continue;
    for (let j = i + 1; j < options.length; j++) {
      if (!parsed[j]) continue;
      if (expressionsEquivalent(options[i], options[j]) === true) {
        pairs.push([i, j]);
      }
    }
  }
  return pairs;
}

/**
 * Run safe deterministic mathjs checks on arithmetic equations and option equivalence.
 *
 * @param {string} question
 * @param {string[]} options
 * @param {string} explanation
 */
export function verifyMathClaims(question, options = [], explanation = '') {
  const checked = [];
  const failures = [];

  const eqPairs = Array.isArray(options) && options.length >= 2 ? findEquivalentOptions(options) : [];

  const expText = String(explanation ?? '');
  EQ_CANDIDATE_RE.lastIndex = 0;
  let match;
  while ((match = EQ_CANDIDATE_RE.exec(expText)) !== null) {
    const lhsRaw = match[1].trim();
    const rhsRaw = match[2].trim();
    if (!lhsRaw || !rhsRaw) continue;
    if (!/[+\-*/^]|\\frac|\\sqrt/.test(lhsRaw + rhsRaw)) continue;

    const lhs = safeParseMath(lhsRaw);
    const rhs = safeParseMath(rhsRaw);
    if (!lhs || !rhs) continue;
    if (lhs.freeSymbols.size > 0 || rhs.freeSymbols.size > 0) continue;

    let lhsVal;
    let rhsVal;
    try {
      lhsVal = evaluateNumericNode(lhs.node);
      rhsVal = evaluateNumericNode(rhs.node);
    } catch {
      continue;
    }
    if (lhsVal === null || rhsVal === null) continue;

    const isEqual = numericDiffClose(lhsVal, rhsVal, 1e-6);
    const entry = {
      lhs: lhsRaw,
      rhs: rhsRaw,
      lhs_val: formatNumericVal(lhsVal),
      rhs_val: formatNumericVal(rhsVal),
      equal: isEqual,
    };
    checked.push(entry);
    if (!isEqual) {
      failures.push(
        `Arithmetic mismatch: '${lhsRaw}' (${entry.lhs_val}) != '${rhsRaw}' (${entry.rhs_val}).`
      );
    }
  }

  if (failures.length > 0) {
    return {
      performed: true,
      passed: false,
      message: failures.join(' '),
      checked_expressions: checked,
      equivalent_option_pairs: eqPairs,
    };
  }

  if (checked.length > 0) {
    return {
      performed: true,
      passed: true,
      message: `Verified ${checked.length} deterministic numeric equation(s) with mathjs.`,
      checked_expressions: checked,
      equivalent_option_pairs: eqPairs,
    };
  }

  if (eqPairs.length > 0) {
    return {
      performed: true,
      passed: false,
      message: `mathjs detected ${eqPairs.length} mathematically equivalent option pair(s).`,
      checked_expressions: checked,
      equivalent_option_pairs: eqPairs,
    };
  }

  return {
    performed: false,
    passed: null,
    message: 'No deterministic symbolic/numeric check could be applied to this question (skipped).',
    checked_expressions: [],
    equivalent_option_pairs: [],
  };
}
