"""Exact and near-duplicate detection using hashing and RapidFuzz."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field

from rapidfuzz import fuzz

from schemas.question_schema import ProcessingRecord


@dataclass
class DuplicateMatchResult:
    status: str = "UNIQUE"  # UNIQUE | EXACT_DUPLICATE | NEAR_DUPLICATE | VARIANT
    matched_record_ids: list[str] = field(default_factory=list)
    max_similarity: float = 0.0
    details: str = "No duplicates detected."


def _normalize_for_match(text: str) -> str:
    s = (text or "").lower().strip()
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    s = re.sub(r"\s+", " ", s)
    return s


def _question_hash(question: str, options: list[str]) -> str:
    nq = _normalize_for_match(question)
    nopts = sorted(_normalize_for_match(o) for o in options)
    payload = nq + "||" + "|".join(nopts)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def detect_duplicates(
    records: list[ProcessingRecord],
    *,
    existing_records: list[ProcessingRecord] | None = None,
    near_threshold: float = 90.0,
    variant_threshold: float = 78.0,
) -> dict[str, DuplicateMatchResult]:
    """Compare all `records` against each other and `existing_records`."""
    results: dict[str, DuplicateMatchResult] = {}

    def _get_text_and_opts(rec: ProcessingRecord) -> tuple[str, list[str]]:
        if rec.purified and rec.purified.question:
            return rec.purified.question, rec.purified.options
        return rec.raw.original_question, rec.raw.original_options

    # Index seen items (starting with previously persisted records)
    seen_hashes: dict[str, list[str]] = {}
    seen_texts: list[tuple[str, str]] = []

    for ext in existing_records or []:
        q_txt, opts = _get_text_and_opts(ext)
        if not q_txt.strip():
            continue
        h = _question_hash(q_txt, opts)
        seen_hashes.setdefault(h, []).append(ext.record_id)
        seen_texts.append((ext.record_id, _normalize_for_match(q_txt)))

    for rec in records:
        q_txt, opts = _get_text_and_opts(rec)
        if not q_txt.strip():
            results[rec.record_id] = DuplicateMatchResult(
                status="UNIQUE", details="Skipped duplicate check (empty question text)."
            )
            continue

        h = _question_hash(q_txt, opts)
        norm_q = _normalize_for_match(q_txt)

        exact_hits = [rid for rid in seen_hashes.get(h, []) if rid != rec.record_id]
        if exact_hits:
            results[rec.record_id] = DuplicateMatchResult(
                status="EXACT_DUPLICATE",
                matched_record_ids=exact_hits[:10],
                max_similarity=100.0,
                details=f"Exact hash match with {len(exact_hits)} record(s): {', '.join(exact_hits[:3])}.",
            )
        else:
            max_sim = 0.0
            near_hits: list[str] = []
            variant_hits: list[str] = []
            for seen_id, seen_norm in seen_texts:
                if seen_id == rec.record_id:
                    continue
                sim = float(fuzz.token_sort_ratio(norm_q, seen_norm))
                if sim > max_sim:
                    max_sim = sim
                if sim >= near_threshold:
                    near_hits.append(seen_id)
                elif sim >= variant_threshold:
                    variant_hits.append(seen_id)

            if near_hits:
                results[rec.record_id] = DuplicateMatchResult(
                    status="NEAR_DUPLICATE",
                    matched_record_ids=near_hits[:10],
                    max_similarity=round(max_sim, 2),
                    details=(
                        f"Near-duplicate (similarity {max_sim:.1f}%) with "
                        f"{', '.join(near_hits[:3])}."
                    ),
                )
            elif variant_hits:
                results[rec.record_id] = DuplicateMatchResult(
                    status="VARIANT",
                    matched_record_ids=variant_hits[:10],
                    max_similarity=round(max_sim, 2),
                    details=(
                        f"Possible question variant (similarity {max_sim:.1f}%) with "
                        f"{', '.join(variant_hits[:3])}."
                    ),
                )
            else:
                results[rec.record_id] = DuplicateMatchResult(
                    status="UNIQUE",
                    matched_record_ids=[],
                    max_similarity=round(max_sim, 2),
                    details="No exact or near duplicates detected.",
                )

        # Add current record to seen pool so subsequent duplicates in same batch are caught
        seen_hashes.setdefault(h, []).append(rec.record_id)
        seen_texts.append((rec.record_id, norm_q))

    return results
