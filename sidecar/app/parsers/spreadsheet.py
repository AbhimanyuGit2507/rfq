from __future__ import annotations

import csv
import datetime
import io
import re
from decimal import Decimal
from typing import Any

import openpyxl
import xlrd
from charset_normalizer import from_bytes

MAX_SHEETS = 50
MAX_ROWS_PER_SHEET = 20_000

HEADER_LEXICON = {
    "qty",
    "quantity",
    "uom",
    "unit",
    "part",
    "p/n",
    "pn",
    "sku",
    "mpn",
    "item",
    "description",
    "desc",
    "mfr",
    "manufacturer",
    "size",
    "material",
    "price",
    "line",
    "notes",
    "diameter",
    "length",
    "finish",
    "thread",
}

TOTAL_ROW_RE = re.compile(r"^\s*(sub\s*-?\s*total|grand\s+total|total)\b", re.IGNORECASE)


def _normalise_cell(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, (datetime.datetime, datetime.date)):
        return val.date().isoformat() if isinstance(val, datetime.datetime) else val.isoformat()
    if isinstance(val, int):
        return str(val)
    if isinstance(val, float):
        # Avoid float precision artifacts (e.g. 12.300000000000001)
        d = Decimal(str(val)).normalize()
        s = format(d, "f")
        if "." in s:
            s = s.rstrip("0").rstrip(".")
        return s
    return str(val).strip()


def _is_numeric_like(s: str) -> bool:
    cleaned = s.replace(",", "").replace("$", "").strip()
    if not cleaned:
        return False
    try:
        Decimal(cleaned)
        return True
    except Exception:
        return False


def _score_header_row(rows: list[list[str]], idx: int) -> float:
    row = rows[idx]
    non_empty = [c for c in row if c.strip()]
    if len(non_empty) < 2:
        return 0.0

    text_cells = [c for c in non_empty if not _is_numeric_like(c)]
    if not text_cells:
        return 0.0

    lex_hits = 0
    for c in text_cells:
        tokens = set(re.split(r"[^a-z0-9/]+", c.lower()))
        if tokens & HEADER_LEXICON:
            lex_hits += 1

    lex_share = lex_hits / max(len(non_empty), 1)
    score = len(text_cells) * 0.5 + lex_hits * 2.5 + lex_share * 3.0

    # Check if rows below look like tabular data (non-empty + numeric column)
    below = rows[idx + 1 : idx + 6]
    if below:
        non_empty_below = sum(1 for r in below if any(c.strip() for c in r))
        numeric_below = sum(1 for r in below if any(_is_numeric_like(c) for c in r))
        score += (non_empty_below / len(below)) * 1.5 + (numeric_below / len(below)) * 2.0

    return score


def _extract_table_from_rows(
    attachment_id: str,
    sheet_name: str,
    raw_rows: list[list[str]],
    warnings: list[str],
) -> dict[str, Any] | None:
    if not raw_rows:
        return None

    # Trim trailing empty columns per row while keeping uniform width
    max_cols = max((len(r) for r in raw_rows), default=0)
    if max_cols == 0:
        return None
    norm_rows = [r + [""] * (max_cols - len(r)) for r in raw_rows]

    scan_limit = min(30, len(norm_rows))
    best_idx: int | None = None
    best_score = 0.0
    for idx in range(scan_limit):
        s = _score_header_row(norm_rows, idx)
        if s > best_score:
            best_score = s
            best_idx = idx

    if best_idx is None or best_score < 4.0:
        header_row_index = None
        headers = [f"col_{i}" for i in range(max_cols)]
        data_start = 0
    else:
        header_row_index = best_idx
        headers = [c if c else f"col_{i}" for i, c in enumerate(norm_rows[best_idx])]
        data_start = best_idx + 1

    data_rows: list[list[str]] = []
    row_refs: list[dict[str, Any]] = []
    consecutive_empty = 0

    for r_idx in range(data_start, len(norm_rows)):
        if len(data_rows) >= MAX_ROWS_PER_SHEET:
            warnings.append(f"Sheet '{sheet_name}' exceeded {MAX_ROWS_PER_SHEET} rows; truncated")
            break
        row = norm_rows[r_idx]
        if not any(c.strip() for c in row):
            consecutive_empty += 1
            if consecutive_empty >= 5:
                break
            continue
        consecutive_empty = 0
        first_non_empty = next((c for c in row if c.strip()), "")
        if TOTAL_ROW_RE.match(first_non_empty):
            break
        data_rows.append(row)
        row_refs.append(
            {
                "attachmentId": attachment_id,
                "sheet": sheet_name,
                "row": r_idx + 1,  # 1-based Excel row
            }
        )

    if not data_rows:
        return None

    return {
        "ref": {"attachmentId": attachment_id, "sheet": sheet_name},
        "headerRowIndex": (header_row_index + 1) if header_row_index is not None else None,
        "headers": headers,
        "rows": data_rows,
        "rowRefs": row_refs,
    }


def parse_xlsx(attachment_id: str, data: bytes) -> dict[str, Any]:
    warnings: list[str] = []
    tables: list[dict[str, Any]] = []

    wb = openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=False)
    try:
        all_sheets = wb.worksheets
        visible_sheets = [s for s in all_sheets if s.sheet_state == "visible"]
        target_sheets = visible_sheets if visible_sheets else all_sheets[:1]

        if len(target_sheets) > MAX_SHEETS:
            warnings.append(f"Workbook exceeded {MAX_SHEETS} sheets; truncated")
            target_sheets = target_sheets[:MAX_SHEETS]

        for sheet in target_sheets:
            # Propagate merged top-left cell across merged range (§12.2)
            merged_ranges = list(sheet.merged_cells.ranges)
            for m_range in merged_ranges:
                top_left_val = sheet.cell(m_range.min_row, m_range.min_col).value
                sheet.unmerge_cells(str(m_range))
                for r in range(m_range.min_row, m_range.max_row + 1):
                    for c in range(m_range.min_col, m_range.max_col + 1):
                        sheet.cell(r, c).value = top_left_val

            raw_rows: list[list[str]] = []
            for row in sheet.iter_rows(values_only=True):
                raw_rows.append([_normalise_cell(v) for v in row])
                if len(raw_rows) >= MAX_ROWS_PER_SHEET + 35:
                    break

            tbl = _extract_table_from_rows(attachment_id, sheet.title, raw_rows, warnings)
            if tbl:
                tables.append(tbl)
    finally:
        wb.close()

    return {
        "attachmentId": attachment_id,
        "kind": "xlsx",
        "tables": tables,
        "textBlocks": [],
        "scanPages": [],
        "warnings": warnings,
    }


def parse_xls(attachment_id: str, data: bytes) -> dict[str, Any]:
    warnings: list[str] = []
    tables: list[dict[str, Any]] = []
    book = xlrd.open_workbook(file_contents=data)
    sheet_names = book.sheet_names()
    visible = [book.sheet_by_index(i) for i in range(book.nsheets) if book.sheet_by_index(i).visibility == 0]
    targets = visible if visible else ([book.sheet_by_index(0)] if sheet_names else [])
    if len(targets) > MAX_SHEETS:
        warnings.append(f"Workbook exceeded {MAX_SHEETS} sheets; truncated")
        targets = targets[:MAX_SHEETS]

    for sh in targets:
        raw_rows: list[list[str]] = []
        for r_idx in range(min(sh.nrows, MAX_ROWS_PER_SHEET + 35)):
            raw_rows.append([_normalise_cell(sh.cell_value(r_idx, c_idx)) for c_idx in range(sh.ncols)])
        tbl = _extract_table_from_rows(attachment_id, sh.name, raw_rows, warnings)
        if tbl:
            tables.append(tbl)

    return {
        "attachmentId": attachment_id,
        "kind": "xlsx",
        "tables": tables,
        "textBlocks": [],
        "scanPages": [],
        "warnings": warnings,
    }


def parse_csv(attachment_id: str, data: bytes) -> dict[str, Any]:
    warnings: list[str] = []
    detected = from_bytes(data).best()
    text = str(detected) if detected is not None else data.decode("utf-8", errors="replace")

    sample = text[:8192]
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel

    reader = csv.reader(io.StringIO(text), dialect)
    raw_rows: list[list[str]] = []
    for row in reader:
        raw_rows.append([c.strip() for c in row])
        if len(raw_rows) >= MAX_ROWS_PER_SHEET + 35:
            warnings.append(f"CSV exceeded {MAX_ROWS_PER_SHEET} rows; truncated")
            break

    tbl = _extract_table_from_rows(attachment_id, "CSV", raw_rows, warnings)
    return {
        "attachmentId": attachment_id,
        "kind": "csv",
        "tables": [tbl] if tbl else [],
        "textBlocks": [],
        "scanPages": [],
        "warnings": warnings,
    }

