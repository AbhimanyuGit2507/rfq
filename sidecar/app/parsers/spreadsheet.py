from __future__ import annotations

import csv
import datetime
import io
import re
import zipfile
from decimal import Decimal
from typing import Any

import openpyxl
import xlrd
from charset_normalizer import from_bytes
from openpyxl.utils import range_boundaries

MAX_SHEETS = 50
MAX_ROWS_PER_SHEET = 20_000
MAX_COLS = 256
# A real workbook of 40 MB unpacks to a few hundred MB at most; one made to exhaust memory goes far beyond.
MAX_UNPACKED_BYTES = 250 * 1024 * 1024
MAX_CELLS = 4_000_000
MAX_MERGED = 5_000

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

SUBTOTAL_ROW_RE = re.compile(r"^\s*sub\s*-?\s*totals?\b", re.IGNORECASE)
# Only a row that says nothing but "total" ends the table. "Total station tripod" is an item.
TOTAL_ROW_RE = re.compile(
    r"^\s*(grand\s+)?totals?(\s+(bid|extended|price|amount|cost|value|qty|quantity|weight|due|usd))*[\s:=$\d.,-]*$",
    re.IGNORECASE,
)
# What stands under the total of any price list.
CLOSING_ROW_RE = re.compile(
    r"^\s*((sub|grand)?\s*-?\s*totals?|(sales\s+|state\s+|local\s+)?tax|vat|gst|hst|pst|freight|shipping|delivery|discount|deposit|balance|amount|surcharge|fuel)\b",
    re.IGNORECASE,
)
NOTHING_FOUND = "There are no items in this file"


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


def _looks_like_an_item(row: list[str]) -> bool:
    filled = [c.strip() for c in row if c.strip()]
    return len(filled) >= 2 and any(_is_numeric_like(c) for c in filled) and not CLOSING_ROW_RE.match(filled[0])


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


def _within_width(row: list[Any], sheet_name: str, warnings: list[str]) -> list[Any]:
    """Every row is made as wide as the widest, so one endless row would fill the memory."""
    if len(row) <= MAX_COLS:
        return row
    if any(str(c).strip() for c in row[MAX_COLS:] if c is not None):
        said = f"“{sheet_name}” has more than {MAX_COLS} columns; the columns after that were not read"
        if said not in warnings:
            warnings.append(said)
    return row[:MAX_COLS]


def _said_above(rows: list[list[str]]) -> str:
    """The number, address and dates of an order stand above its items. A merged cell is said once."""
    lines = []
    for row in rows:
        cells = [" ".join(c.split()) for c in row]
        said = [c for i, c in enumerate(cells) if c and (i == 0 or c != cells[i - 1])]
        if said:
            lines.append("   ".join(said))
    return "\n".join(lines)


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
        # Headings that are printed again further down score as well there. The items start at the first ones.
        printed = [c.strip().lower() for c in norm_rows[best_idx]]
        best_idx = next(i for i, r in enumerate(norm_rows) if [c.strip().lower() for c in r] == printed)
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
            continue
        # A list with a wide gap goes on below it. A remark that stands on its own there is not part of it.
        if consecutive_empty >= 5 and not _looks_like_an_item(row):
            continue
        consecutive_empty = 0
        first_non_empty = next((c for c in row if c.strip()), "")
        if SUBTOTAL_ROW_RE.match(first_non_empty):
            continue
        if TOTAL_ROW_RE.match(first_non_empty):
            more = next((i for i in range(r_idx + 1, len(norm_rows)) if _looks_like_an_item(norm_rows[i])), None)
            if more is not None:
                warnings.append(f"There is more under the total in “{sheet_name}”, from row {more + 1} on, that was not read")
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
        "above": _said_above(norm_rows[:header_row_index]) if header_row_index else "",
        "headers": headers,
        "rows": data_rows,
        "rowRefs": row_refs,
    }


def _refuse_bomb(data: bytes) -> None:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        if sum(i.file_size for i in z.infolist()) > MAX_UNPACKED_BYTES:
            raise ValueError("Workbook unpacks to more than can be read")


def _merged_ranges(archive: zipfile.ZipFile, sheet_path: str) -> list[tuple[int, int, int, int]]:
    """Read from the file itself: openpyxl builds every cell of a range, and a range can be the whole sheet."""
    xml = archive.read(sheet_path)
    refs = re.findall(rb'<(?:\w+:)?mergeCell\s[^>]*?ref="([A-Z]+\d+:[A-Z]+\d+)"', xml)
    return [range_boundaries(ref.decode()) for ref in refs[:MAX_MERGED]]


def _fill_merged(rows: list[list[str]], merged: list[tuple[int, int, int, int]]) -> None:
    """The value of a merged range stands in its first cell; give it to the others (§12.2), where there is a table."""
    width = max((len(r) for r in rows), default=0)
    for r in rows:
        r.extend([""] * (width - len(r)))
    for min_col, min_row, max_col, max_row in merged:
        if min_row > len(rows) or min_col > width or not rows[min_row - 1][min_col - 1]:
            continue
        value = rows[min_row - 1][min_col - 1]
        for r in range(min_row, min(max_row, len(rows)) + 1):
            for c in range(min_col, min(max_col, width) + 1):
                rows[r - 1][c - 1] = value


def parse_xlsx(attachment_id: str, data: bytes) -> dict[str, Any]:
    warnings: list[str] = []
    tables: list[dict[str, Any]] = []
    _refuse_bomb(data)
    cells_left = MAX_CELLS

    wb = openpyxl.load_workbook(io.BytesIO(data), data_only=True, read_only=True)
    try:
        all_sheets = wb.worksheets
        visible_sheets = [s for s in all_sheets if s.sheet_state == "visible"]
        target_sheets = visible_sheets if visible_sheets else all_sheets[:1]

        if len(target_sheets) > MAX_SHEETS:
            warnings.append(f"Workbook exceeded {MAX_SHEETS} sheets; truncated")
            target_sheets = target_sheets[:MAX_SHEETS]

        for sheet in target_sheets:
            raw_rows: list[list[str]] = []
            sheet.reset_dimensions()
            for row in sheet.iter_rows(max_row=MAX_ROWS_PER_SHEET + 35, values_only=True):
                raw_rows.append([_normalise_cell(v) for v in _within_width(row, sheet.title, warnings)])
                cells_left -= len(raw_rows[-1])
                if cells_left < 0:
                    raise ValueError("Workbook has more cells than can be read")
            _fill_merged(raw_rows, _merged_ranges(wb._archive, sheet._worksheet_path))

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
        "warnings": warnings if tables else [*warnings, NOTHING_FOUND],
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

    cells_left = MAX_CELLS
    for sh in targets:
        raw_rows: list[list[str]] = []
        for r_idx in range(min(sh.nrows, MAX_ROWS_PER_SHEET + 35)):
            row = sh.row_values(r_idx, 0, MAX_COLS + 1)
            raw_rows.append([_normalise_cell(v) for v in _within_width(row, sh.name, warnings)])
            cells_left -= len(raw_rows[-1])
            if cells_left < 0:
                raise ValueError("Workbook has more cells than can be read")
        tbl = _extract_table_from_rows(attachment_id, sh.name, raw_rows, warnings)
        if tbl:
            tables.append(tbl)

    return {
        "attachmentId": attachment_id,
        "kind": "xlsx",
        "tables": tables,
        "textBlocks": [],
        "scanPages": [],
        "warnings": warnings if tables else [*warnings, NOTHING_FOUND],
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
        raw_rows.append([c.strip() for c in _within_width(row, "CSV", warnings)])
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
        "warnings": warnings if tbl else [*warnings, NOTHING_FOUND],
    }

