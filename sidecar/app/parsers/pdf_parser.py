from __future__ import annotations

import io
from typing import Any

import fitz  # PyMuPDF
import pdfplumber
from PIL import Image

MAX_PDF_PAGES = 300
MIN_DIGITAL_CHARS = 200
MIN_TEXT_AREA_RATIO = 0.30
RENDER_DPI = 200
MAX_IMAGE_LONG_SIDE = 2000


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
        zoom = dpi / 72.0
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
    img = Image.open(io.BytesIO(data)).convert("RGB")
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
                txt = (page.get_text("text") or "").strip()
                if txt:
                    text_blocks.append(
                        {"ref": {"attachmentId": attachment_id, "page": page_no}, "text": txt}
                    )
            else:
                scan_pages.append({"page": page_no, "imageKey": ""})
    finally:
        fitz_doc.close()

    if digital_pages:
        with pdfplumber.open(io.BytesIO(data)) as plumber_pdf:
            for page_no in sorted(digital_pages):
                p = plumber_pdf.pages[page_no - 1]
                extracted = p.extract_tables({"vertical_strategy": "lines", "horizontal_strategy": "lines"})
                if not extracted:
                    extracted = p.extract_tables({"vertical_strategy": "text", "horizontal_strategy": "text"})
                for tbl in extracted or []:
                    cleaned_rows = [[(cell or "").strip() for cell in row] for row in tbl if any((cell or "").strip() for cell in row)]
                    if len(cleaned_rows) >= 2:
                        headers = cleaned_rows[0]
                        body = cleaned_rows[1:]
                        tables.append(
                            {
                                "ref": {"attachmentId": attachment_id, "page": page_no},
                                "headerRowIndex": 1,
                                "headers": headers,
                                "rows": body,
                                "rowRefs": [
                                    {"attachmentId": attachment_id, "page": page_no, "row": i + 2}
                                    for i in range(len(body))
                                ],
                            }
                        )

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

