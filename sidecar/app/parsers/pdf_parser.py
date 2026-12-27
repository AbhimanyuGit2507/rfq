from __future__ import annotations

import io
import re
from typing import Any

import fitz  # PyMuPDF
import pdfplumber
from PIL import Image

# Our own limit below says no; Pillow's would refuse a large photo before it is read small.
Image.MAX_IMAGE_PIXELS = None

MAX_PDF_PAGES = 300
MIN_DIGITAL_CHARS = 200
MIN_TEXT_AREA_RATIO = 0.30
RENDER_DPI = 200
MAX_IMAGE_LONG_SIDE = 2000
# A few kilobytes can unpack to a picture that fills the memory. A 200-megapixel phone photo is the largest real one,
# and it comes as a JPEG, which is read at a fraction of its size.
MAX_PIXELS = 100_000_000


# Only drawn lines make a table. Guessing columns from the gaps between words cuts words in two
# ("304 stainless" became "30"), so a table without lines is read as text, row by row.
RULED = {"vertical_strategy": "lines", "horizontal_strategy": "lines"}

HEADER_WORDS = {
    "item", "line", "no", "qty", "quantity", "uom", "um", "unit", "units", "part", "sku", "description",
    "desc", "size", "material", "grade", "finish", "price", "mfg", "mpn", "product", "catalog", "pos",
}


def _looks_like_header(row: list[str]) -> bool:
    words = [set(re.findall(r"[a-z]+", cell.lower())) for cell in row]
    return sum(1 for w in words if w & HEADER_WORDS) >= 2


# A list often starts with title rows drawn as part of the table: the bid number, the bidder, the group.
TITLE_ROWS = 10
GROUP_HEADING = re.compile(r"\s*(group|section|lot|category|schedule)\b", re.IGNORECASE)


def _split_title(rows: list[list[str]]) -> tuple[list[list[str]], list[list[str]], int]:
    """(title rows, column headings and what follows, position of the headings). No title: everything follows."""
    for i, row in enumerate(rows[:TITLE_ROWS]):
        if _looks_like_header(row) and i + 1 < len(rows):
            return rows[:i], rows[i:], i
    return [], rows, 0


def _cells(table: Any) -> list[list[str]]:
    """The rows of a table. A heading that spans several rows, as in a side column, is given to each of them."""
    out: list[list[str]] = []
    boxes: list[Any] = []
    for row, text in zip(table.rows, table.extract()):
        cells = [(c or "").strip() for c in text]
        kept = list(row.cells)
        for i, box in enumerate(row.cells):
            above = boxes[i] if i < len(boxes) else None
            # Words only: a total or a price drawn over several rows belongs to all of them together.
            if box is None and above is not None and above[3] >= row.bbox[3] - 1 and re.search(r"[^\W\d_]{3}", out[-1][i]):
                cells[i], kept[i] = out[-1][i], above
        out.append(cells)
        boxes = kept
    return out


def _text_outside(page: Any, boxes: list[tuple[float, float, float, float]]) -> str:
    """The words that are not in a table, one line per printed row, wide gaps kept as three spaces."""

    def inside(w: dict[str, Any]) -> bool:
        x, y = (w["x0"] + w["x1"]) / 2, (w["top"] + w["bottom"]) / 2
        return any(x0 <= x <= x1 and top <= y <= bottom for x0, top, x1, bottom in boxes)

    rows: list[list[dict[str, Any]]] = []
    for w in sorted((w for w in page.extract_words() if not inside(w)), key=lambda w: (w["top"] + w["bottom"]) / 2):
        middle = (w["top"] + w["bottom"]) / 2
        if rows and rows[-1][0]["top"] <= middle <= rows[-1][0]["bottom"]:
            rows[-1].append(w)
        else:
            rows.append([w])

    lines = []
    for row in rows:
        row.sort(key=lambda w: w["x0"])
        line = row[0]["text"]
        for left, right in zip(row, row[1:]):
            wide = right["x0"] - left["x1"] > (right["bottom"] - right["top"])
            line += ("   " if wide else " ") + right["text"]
        lines.append(line)
    return "\n".join(lines).strip()


def _is_digital_page(page: fitz.Page) -> bool:
    text = page.get_text("text") or ""
    if len(text.strip()) >= MIN_DIGITAL_CHARS:
        return True
    page_rect = page.rect
    page_area = max(page_rect.width * page_rect.height, 1.0)
    blocks = page.get_text("blocks") or []
    text_area = 0.0
    for b in blocks:
        # block tuple: (x0, y0, x1, y1, text, block_no, block_type)
        if len(b) >= 7 and b[6] == 0 and str(b[4]).strip():
            text_area += max(0.0, (b[2] - b[0]) * (b[3] - b[1]))
    return (text_area / page_area) >= MIN_TEXT_AREA_RATIO


def render_pdf_page_png(data: bytes, page_num_1based: int, dpi: int = RENDER_DPI) -> bytes:
    doc = fitz.open(stream=data, filetype="pdf")
    try:
        page = doc[page_num_1based - 1]
        if any(i["width"] * i["height"] > MAX_PIXELS for i in page.get_image_info()):
            raise ValueError("A picture in the file is larger than can be read")
        # A page can be any size. More than what is sent on is only memory.
        zoom = min(dpi / 72.0, MAX_IMAGE_LONG_SIDE / max(page.rect.width, page.rect.height, 1.0))
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
        if max(img.width, img.height) > MAX_IMAGE_LONG_SIDE:
            img.thumbnail((MAX_IMAGE_LONG_SIDE, MAX_IMAGE_LONG_SIDE), Image.Resampling.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return buf.getvalue()
    finally:
        doc.close()


def normalise_image_to_png(data: bytes) -> bytes:
    opened = Image.open(io.BytesIO(data))
    opened.draft("RGB", (MAX_IMAGE_LONG_SIDE, MAX_IMAGE_LONG_SIDE))
    if opened.width * opened.height > MAX_PIXELS:
        raise ValueError("The picture is larger than can be read")
    img = opened.convert("RGB")
    if max(img.width, img.height) > MAX_IMAGE_LONG_SIDE:
        img.thumbnail((MAX_IMAGE_LONG_SIDE, MAX_IMAGE_LONG_SIDE), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def parse_pdf(attachment_id: str, data: bytes) -> dict[str, Any]:
    warnings: list[str] = []
    tables: list[dict[str, Any]] = []
    text_blocks: list[dict[str, Any]] = []
    scan_pages: list[dict[str, Any]] = []
    titles_seen: set[str] = set()

    fitz_doc = fitz.open(stream=data, filetype="pdf")
    try:
        total_pages = len(fitz_doc)
        pages_to_read = min(total_pages, MAX_PDF_PAGES)
        if total_pages > MAX_PDF_PAGES:
            warnings.append(f"PDF exceeded {MAX_PDF_PAGES} pages; truncated")

        digital_pages: set[int] = set()
        for idx in range(pages_to_read):
            page = fitz_doc[idx]
            page_no = idx + 1
            if _is_digital_page(page):
                digital_pages.add(page_no)
            else:
                scan_pages.append({"page": page_no, "imageKey": ""})
    finally:
        fitz_doc.close()

    if digital_pages:
        with pdfplumber.open(io.BytesIO(data)) as plumber_pdf:
            for page_no in sorted(digital_pages):
                p = plumber_pdf.pages[page_no - 1]
                ref = {"attachmentId": attachment_id, "page": page_no}
                table_boxes = []
                titles: list[str] = []
                for found in p.find_tables(RULED):
                    rows = _cells(found)
                    rows = [row for row in rows if any(row)]
                    if len(rows) < 2:
                        continue
                    table_boxes.append(found.bbox)
                    title, rows, skipped = _split_title(rows)
                    # A group heading right above the column headings belongs to the items below them.
                    group = [r for r in title[-1:] if sum(1 for c in r if c) == 1 and GROUP_HEADING.match("".join(r))]
                    for row in title[: len(title) - len(group)]:
                        line = "   ".join(" ".join(c.split()) for c in row if c)
                        if line not in titles_seen:
                            titles_seen.add(line)
                            titles.append(line)
                    previous = tables[-1] if tables else None
                    continues = (
                        previous is not None
                        and previous["ref"]["page"] == page_no - 1
                        and len(previous["headers"]) == len(rows[0])
                        and not _looks_like_header(rows[0])
                    )
                    headers = previous["headers"] if continues else rows[0]
                    body = rows if continues else group + rows[1:]
                    first_row = (1 if continues else 2) + skipped
                    row_numbers = [skipped] * (0 if continues else len(group))
                    row_numbers += range(first_row, first_row + len(body) - len(row_numbers))
                    tables.append(
                        {
                            "ref": ref,
                            "headerRowIndex": 1,
                            "headers": headers,
                            "rows": body,
                            "rowRefs": [{**ref, "row": n} for n in row_numbers],
                        }
                    )
                text = "\n".join([*titles, _text_outside(p, table_boxes)]).strip()
                if text:
                    text_blocks.append({"ref": ref, "text": text})

    kind = "pdf_scan" if (len(scan_pages) > 0 and not digital_pages) else "pdf_digital"
    return {
        "attachmentId": attachment_id,
        "kind": kind,
        "tables": tables,
        "textBlocks": text_blocks,
        "scanPages": scan_pages,
        "warnings": warnings,
    }


def extract_ocr_layout_boxes(data: bytes, pages: list[int]) -> list[dict[str, Any]]:
    """
    Phase 2 layout OCR (§12.4): returns text blocks with normalised [x0, y0, x1, y1] bounding boxes
    in 0..1 page coordinates so the workbench can highlight the source region.
    """
    is_pdf = data[:4] == b"%PDF"
    blocks_out: list[dict[str, Any]] = []
    if is_pdf:
        doc = fitz.open(stream=data, filetype="pdf")
        try:
            for p_num in pages:
                if p_num < 1 or p_num > len(doc):
                    continue
                page = doc[p_num - 1]
                w = max(page.rect.width, 1.0)
                h = max(page.rect.height, 1.0)
                for b in page.get_text("blocks") or []:
                    if len(b) >= 5 and str(b[4]).strip():
                        blocks_out.append(
                            {
                                "page": p_num,
                                "text": str(b[4]).strip(),
                                "bbox": [
                                    round(float(b[0]) / w, 4),
                                    round(float(b[1]) / h, 4),
                                    round(float(b[2]) / w, 4),
                                    round(float(b[3]) / h, 4),
                                ],
                            }
                        )
        finally:
            doc.close()
    else:
        img = Image.open(io.BytesIO(data))
        blocks_out.append(
            {
                "page": 1,
                "text": f"Image ({img.width}x{img.height})",
                "bbox": [0.05, 0.05, 0.95, 0.95],
            }
        )
    return blocks_out

