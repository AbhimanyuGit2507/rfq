import io
import os
import fitz
import openpyxl
from fastapi.testclient import TestClient

from app.main import app
from app.parsers.pdf_parser import extract_ocr_layout_boxes, parse_pdf
from app.parsers.spreadsheet import parse_csv, parse_xlsx
from app.pdf.renderer import render_quote_pdf_bytes

os.environ["INTERNAL_API_KEY"] = "test-sidecar-secret-key"


def test_health_and_auth():
    client = TestClient(app)
    assert client.get("/healthz").status_code == 200
    resp = client.post(
        "/v1/parse",
        json={"attachmentId": "11111111-1111-1111-1111-111111111111", "url": "http://x", "filename": "a.csv", "mimeType": "text/csv"},
        headers={"X-Internal-Key": "wrong"},
    )
    assert resp.status_code == 401


def test_xlsx_merged_headers_hidden_sheet_and_total_stop():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "BOM"
    ws["A1"] = "Company Banner - RFQ 8812"
    ws.merge_cells("A1:D1")
    ws["A2"] = "Item #"
    ws["B2"] = "Qty"
    ws["C2"] = "UOM"
    ws["D2"] = "Description"
    ws.append([1, 24, "EA", '1/2"-13 x 2" 304 SS Hex Bolt'])
    ws.append([2, 12.5, "FT", "THHN 12/2 Copper Wire"])
    ws.append(["Total", 36.5, "", ""])
    ws.append([99, 100, "EA", "Should not be read after Total"])

    hidden = wb.create_sheet("Notes")
    hidden.sheet_state = "hidden"
    hidden["A1"] = "Hidden"

    buf = io.BytesIO()
    wb.save(buf)
    parsed = parse_xlsx("11111111-1111-1111-1111-111111111111", buf.getvalue())
    assert len(parsed["tables"]) == 1
    tbl = parsed["tables"][0]
    assert tbl["ref"]["sheet"] == "BOM"
    assert tbl["headerRowIndex"] == 2
    assert len(tbl["rows"]) == 2
    assert tbl["rows"][1][1] == "12.5"


def test_csv_semicolon_and_encoding():
    raw = "Qty;Unit;Part Number;Description\n10;BX;HB-100;Hex Bolt 304\n".encode("latin-1")
    parsed = parse_csv("11111111-1111-1111-1111-111111111111", raw)
    assert len(parsed["tables"]) == 1
    assert parsed["tables"][0]["rows"][0] == ["10", "BX", "HB-100", "Hex Bolt 304"]


def test_pdf_digital_vs_scan_detection():
    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_textbox(
        fitz.Rect(72, 72, 540, 720),
        "Request for Quotation " + ("bolt screw washer nut " * 20),
    )
    doc.new_page()  # blank page -> scan
    parsed = parse_pdf("11111111-1111-1111-1111-111111111111", doc.tobytes())
    assert parsed["kind"] == "pdf_digital"
    assert len(parsed["textBlocks"]) == 1
    assert len(parsed["scanPages"]) == 1
    assert parsed["scanPages"][0]["page"] == 2


def test_quote_pdf_render():
    pdf_bytes, sha, pages, ver = render_quote_pdf_bytes(
        {
            "companyName": "Acme Fasteners LLC",
            "quoteNumber": "Q-2026-000001",
            "version": 1,
            "quoteDate": "2026-12-16",
            "validUntil": "2027-01-15",
            "customerName": "Plant 2 Corp",
            "lines": [
                {
                    "line_no": 1,
                    "sku": "HB-050-13-200-304",
                    "description": 'Hex Bolt 1/2"-13 x 2" 304 SS',
                    "qty": "2",
                    "uom": "BX",
                    "unit_price": "18.00",
                    "extended_price": "36.00",
                }
            ],
            "subtotal": "36.00",
            "freightAmount": "0.00",
            "total": "36.00",
        }
    )
    assert pages == 1
    assert len(sha) == 64
    assert ver == "v2"
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    txt = doc[0].get_text()
    assert "Q-2026-000001" in txt
    assert "36.00" in txt
    assert "Tax not included" in txt


def test_ocr_layout_boxes_pdf_and_image():
    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_textbox(fitz.Rect(72, 72, 400, 140), "25 ea 3/8-16 hex nut 316SS")
    boxes = extract_ocr_layout_boxes(doc.tobytes(), [1])
    assert len(boxes) >= 1
    assert boxes[0]["page"] == 1
    assert len(boxes[0]["bbox"]) == 4
    assert all(0.0 <= c <= 1.0 for c in boxes[0]["bbox"])
    assert "3/8-16" in boxes[0]["text"]

    from PIL import Image

    img_buf = io.BytesIO()
    Image.new("RGB", (320, 200), color="white").save(img_buf, format="PNG")
    img_boxes = extract_ocr_layout_boxes(img_buf.getvalue(), [1])
    assert len(img_boxes) == 1
    assert img_boxes[0]["bbox"] == [0.05, 0.05, 0.95, 0.95]


def _quote_model(**extra):
    line = dict(line_no=1, sku="S", description="d", qty="1", uom="EA", unit_price="0.0375", extended_price="0.04", note=None)
    return dict(quoteNumber="Q-1", quoteDate="2026-01-01", validUntil="", customerName="c", lines=[line],
                subtotal="1.00", freightAmount="0.00", total="1.00", **extra)


def _pdf_text(model):
    import pymupdf

    from app.pdf.renderer import render_quote_pdf_bytes

    with pymupdf.open(stream=render_quote_pdf_bytes(model)[0], filetype="pdf") as doc:
        return "".join(p.get_text() for p in doc)


def test_draft_pdf_is_marked_and_final_is_not():
    assert "DRAFT" in _pdf_text(_quote_model(draft=True))
    assert "DRAFT" not in _pdf_text(_quote_model(draft=False))


def test_branding_colour_cannot_load_a_url(monkeypatch):
    from app.pdf import renderer

    asked = []
    monkeypatch.setattr(renderer, "_inline_only", lambda url, *a, **k: asked.append(url) or {"string": b""})
    assert "Q-1" in _pdf_text(_quote_model(primaryColor="red; background: url(http://127.0.0.1/x)"))
    assert asked == []
