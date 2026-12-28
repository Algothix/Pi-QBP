/**
 * Exact and near-duplicate detection using SHA-256 hashing and token-sort similarity (0-100).
 */

import crypto from 'node:crypto';

export function normalizeForMatch(text) {
  return String(text ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function questionHash(question, options = []) {
  const nq = normalizeForMatch(question);
  const nopts = (options ?? []).map((o) => normalizeForMatch(o)).sort();
  const payload = `${nq}||${nopts.join('|')}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Compute LCS length between two strings using 1D DP (Indel similarity matching RapidFuzz ratio).
 */
function lcsLength(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let i = 1; i <= m; i++) {
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      if (chA === b.charCodeAt(j - 1)) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = prev[j] > curr[j - 1] ? prev[j] : curr[j - 1];
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[n];
}

/**
 * Token-sort similarity ratio (0-100) matching RapidFuzz token_sort_ratio semantics.
 */
export function tokenSortRatio(a, b) {
  const sa = normalizeForMatch(a)
    .split(' ')
    .filter(Boolean)
    .sort()
    .join(' ');
  const sb = normalizeForMatch(b)
    .split(' ')
    .filter(Boolean)
    .sort()
    .join(' ');

  if (!sa && !sb) return 100.0;
  if (!sa || !sb) return 0.0;
  if (sa === sb) return 100.0;

  const totalLen = sa.length + sb.length;
  const lcs = lcsLength(sa, sb);
  return (2 * lcs * 100.0) / totalLen;
}

function getTextAndOpts(rec) {
  if (rec?.purified?.question) {
    return [rec.purified.question, rec.purified.options ?? []];
  }
  return [rec?.raw?.original_question ?? '', rec?.raw?.original_options ?? []];
}

/**
 * Compare all `records` against each other and `existingRecords`.
 *
 * @param {Array} records
 * @param {{ existingRecords?: Array, nearThreshold?: number, variantThreshold?: number }} options
 * @returns {Record<string, {
 *   status: 'UNIQUE' | 'EXACT_DUPLICATE' | 'NEAR_DUPLICATE' | 'VARIANT',
 *   matched_record_ids: string[],
 *   max_similarity: number,
 *   details: string
 * }>}
 */
export function detectDuplicates(
  records,
  { existingRecords = [], nearThreshold = 90.0, variantThreshold = 78.0 } = {}
) {
  const results = {};
  const seenHashes = new Map(); // hash -> string[]
  const seenTexts = []; // Array<[string, string]>

  for (const ext of existingRecords ?? []) {
    const [qTxt, opts] = getTextAndOpts(ext);
    if (!String(qTxt).trim()) continue;
    const h = questionHash(qTxt, opts);
    if (!seenHashes.has(h)) seenHashes.set(h, []);
    seenHashes.get(h).push(ext.record_id);
    seenTexts.push([ext.record_id, normalizeForMatch(qTxt)]);
  }

  for (const rec of records ?? []) {
    const [qTxt, opts] = getTextAndOpts(rec);
    if (!String(qTxt).trim()) {
      results[rec.record_id] = {
        status: 'UNIQUE',
        matched_record_ids: [],
        max_similarity: 0.0,
        details: 'Skipped duplicate check (empty question text).',
      };
      continue;
    }

    const h = questionHash(qTxt, opts);
    const normQ = normalizeForMatch(qTxt);

    const exactHits = (seenHashes.get(h) ?? []).filter((rid) => rid !== rec.record_id);
    if (exactHits.length > 0) {
      results[rec.record_id] = {
        status: 'EXACT_DUPLICATE',
        matched_record_ids: exactHits.slice(0, 10),
        max_similarity: 100.0,
        details: `Exact hash match with ${exactHits.length} record(s): ${exactHits.slice(0, 3).join(', ')}.`,
      };
    } else {
      let maxSim = 0.0;
      const nearHits = [];
      const variantHits = [];

      for (const [seenId, seenNorm] of seenTexts) {
        if (seenId === rec.record_id) continue;
        const sim = tokenSortRatio(normQ, seenNorm);
        if (sim > maxSim) maxSim = sim;
        if (sim >= nearThreshold) {
          nearHits.push(seenId);
        } else if (sim >= variantThreshold) {
          variantHits.push(seenId);
        }
      }

      const roundedMax = Math.round(maxSim * 100) / 100;
      if (nearHits.length > 0) {
        results[rec.record_id] = {
          status: 'NEAR_DUPLICATE',
          matched_record_ids: nearHits.slice(0, 10),
          max_similarity: roundedMax,
          details: `Near-duplicate (similarity ${maxSim.toFixed(1)}%) with ${nearHits.slice(0, 3).join(', ')}.`,
        };
      } else if (variantHits.length > 0) {
        results[rec.record_id] = {
          status: 'VARIANT',
          matched_record_ids: variantHits.slice(0, 10),
          max_similarity: roundedMax,
          details: `Possible question variant (similarity ${maxSim.toFixed(1)}%) with ${variantHits.slice(0, 3).join(', ')}.`,
        };
      } else {
        results[rec.record_id] = {
          status: 'UNIQUE',
          matched_record_ids: [],
          max_similarity: roundedMax,
          details: 'No exact or near duplicates detected.',
        };
      }
    }

    if (!seenHashes.has(h)) seenHashes.set(h, []);
    seenHashes.get(h).push(rec.record_id);
    seenTexts.push([rec.record_id, normQ]);
  }

  return results;
}
