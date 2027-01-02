import io
import os
import zipfile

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
    assert ver == "v3"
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


def test_quote_pdf_reads_like_a_letter_from_the_distributor():
    line = dict(line_no=1, sku="HB-1", description="Hex bolt", qty="12000", uom="EA", unit_price="0.0375", extended_price="45000.00", note=None)
    text = _pdf_text(
        dict(_quote_model(companyName="Acme", companyAddress="1 Mill Rd\nToledo, OH", companyPhone="555-0100", companyEmail="sales@acme.test",
                          preparedBy="Rae Ortiz", termsText="Net 30.\nNo returns."),
             quoteDate="2026-12-16", validUntil="2027-01-15", lines=[line], subtotal="45000.00", total="45000.00")
    )
    for said in ("Quote Q-1", "December 16, 2026", "January 15, 2027", "555-0100", "sales@acme.test", "Rae Ortiz", "12,000", "$0.0375", "$45,000.00"):
        assert said in text, said
    assert "$45,000.00" not in _pdf_text(_quote_model(currency="GBP"))
    assert "£1.00" in _pdf_text(_quote_model(currency="GBP"))
    assert "None" not in text and "version" not in text
    assert "version 2" in _pdf_text(_quote_model(version=2))


ID = "11111111-1111-1111-1111-111111111111"
ROWS = [
    ["1", "100", "EA", "1/2-13 x 2 hex bolt 304 stainless"],
    ["2", "50", "BX", "3/8 flat washer zinc"],
    ["3", "25", "EA", "5/16-18 hex nut grade 8"],
]


def _rfq_page(doc, rows, ruled, before=(), after=()):
    page = doc.new_page()
    y = 72
    for line in before:
        page.insert_text((72, y), line)
        y += 16
    y += 14
    xs = [72, 120, 170, 220, 520]
    for row in rows:
        for x, cell in zip(xs, row):
            page.insert_text((x + 3, y + 11), cell)
        if ruled:
            for left, right in zip(xs, xs[1:]):
                page.draw_rect(fitz.Rect(left, y, right, y + 16))
        y += 16
    y += 30
    for line in after:
        page.insert_text((72, y), line)
        y += 14


BEFORE = ["Acme Industrial Supply - Request for Quotation 8812", "Please quote the parts below, delivered to Dayton OH by March 3."]
AFTER = [
    "Also please quote 40 ea 1/4-20 x 1 socket head cap screws.",
    "Substitutes are fine on the washers. Call with any questions about this request.",
]
HEADER = ["Item", "Qty", "UOM", "Description"]


def test_pdf_text_around_a_table_is_kept_and_the_table_is_not_repeated():
    doc = fitz.open()
    _rfq_page(doc, [HEADER, *ROWS], ruled=True, before=BEFORE, after=AFTER)
    parsed = parse_pdf(ID, doc.tobytes())
    assert [t["headers"] for t in parsed["tables"]] == [HEADER]
    assert parsed["tables"][0]["rows"] == ROWS
    assert parsed["textBlocks"][0]["text"].split("\n") == [*BEFORE, *AFTER]


def test_pdf_table_without_lines_keeps_every_word_of_a_row():
    doc = fitz.open()
    _rfq_page(doc, [HEADER, *ROWS], ruled=False, before=BEFORE, after=AFTER)
    parsed = parse_pdf(ID, doc.tobytes())
    assert parsed["tables"] == []
    lines = [" ".join(line.split()) for line in parsed["textBlocks"][0]["text"].split("\n")]
    assert lines == [*BEFORE, " ".join(HEADER), *(" ".join(r) for r in ROWS), *AFTER]


def test_pdf_table_that_runs_on_to_the_next_page_keeps_its_first_row():
    doc = fitz.open()
    _rfq_page(doc, [HEADER, *ROWS], ruled=True, before=BEFORE, after=AFTER)
    more = [["4", "10", "EA", "5/8-11 x 3 hex bolt grade 5"], ["5", "12", "EA", "M10 lock washer"]]
    _rfq_page(doc, more, ruled=True, after=AFTER * 2)
    _rfq_page(doc, [HEADER, ["6", "7", "EA", "M8 nut"]], ruled=True, after=AFTER * 2)
    tables = parse_pdf(ID, doc.tobytes())["tables"]
    assert [t["headers"] for t in tables] == [HEADER] * 3
    assert tables[1]["rows"] == more
    assert [r["row"] for r in tables[1]["rowRefs"]] == [1, 2]
    assert tables[2]["rows"] == [["6", "7", "EA", "M8 nut"]]


def test_xlsx_with_a_huge_merged_range_stays_small():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Qty", "Description", "Part"])
    ws.append([5, "Hex nut", "HN-1"])
    plain = io.BytesIO()
    wb.save(plain)
    buf = io.BytesIO()
    with zipfile.ZipFile(plain) as src, zipfile.ZipFile(buf, "w") as dst:
        for name in src.namelist():
            xml = src.read(name)
            if name == "xl/worksheets/sheet1.xml":
                xml = xml.replace(b"</sheetData>", b'</sheetData><mergeCells><mergeCell ref="A2:XFD1048576"/></mergeCells>')
            dst.writestr(name, xml)
    res = parse_xlsx("a", buf.getvalue())
    assert res["tables"][0]["rows"] == [["5", "5", "5"]]


def test_xlsx_that_unpacks_to_far_more_than_it_weighs_is_refused():
    import pytest

    wb = openpyxl.Workbook()
    raw = io.BytesIO()
    wb.save(raw)
    with zipfile.ZipFile(raw, "a", zipfile.ZIP_DEFLATED) as z:
        z.writestr("xl/media/big.bin", b"0" * (300 * 1024 * 1024))
    with pytest.raises(ValueError, match="unpacks"):
        parse_xlsx("a", raw.getvalue())


def test_a_slow_file_does_not_stop_the_health_check(monkeypatch):
    import threading
    import time

    import app.main as main

    async def fetch(_url):
        return b"Qty,Description\n1,Nut"

    def slow(*_args):
        time.sleep(1.5)
        return {"slow": True}

    monkeypatch.setattr(main, "_fetch_bytes", fetch)
    monkeypatch.setattr(main, "parse_csv", slow)
    with TestClient(app) as client:
        headers = {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}
        body = {"attachmentId": "a", "url": "u", "filename": "a.csv", "mimeType": "text/csv"}
        t = threading.Thread(target=lambda: client.post("/v1/parse", json=body, headers=headers))
        t.start()
        time.sleep(0.3)
        started = time.monotonic()
        assert client.get("/healthz").status_code == 200
        assert time.monotonic() - started < 1.0
        t.join()


def test_pdf_title_rows_above_the_column_headings_are_not_taken_for_them():
    doc = fitz.open()
    title = ["Bid 4471", "", "", "Ridge Water Works, sealed bid"]
    _rfq_page(doc, [title, HEADER, *ROWS], ruled=True, before=BEFORE)
    _rfq_page(doc, [title, HEADER, ["4", "10", "EA", "M8 nut"]], ruled=True, after=AFTER * 2)
    parsed = parse_pdf(ID, doc.tobytes())
    first, second = parsed["tables"]
    assert (first["headers"], first["rows"]) == (HEADER, ROWS)
    assert [r["row"] for r in first["rowRefs"]] == [3, 4, 5]
    assert (second["headers"], second["rows"]) == (HEADER, [["4", "10", "EA", "M8 nut"]])
    # The title is still read, once: it may hold the buyer's reference.
    assert [b["text"].count("Bid 4471") for b in parsed["textBlocks"]] == [1, 0]


def test_pdf_group_heading_above_the_column_headings_stays_with_the_items():
    doc = fitz.open()
    group = ["", "", "", "GROUP 2: ZINC NUTS"]
    _rfq_page(doc, [["Bid 4471", "", "", ""], group, HEADER, *ROWS], ruled=True, before=BEFORE)
    table = parse_pdf(ID, doc.tobytes())["tables"][0]
    assert table["headers"] == HEADER
    assert table["rows"] == [group, *ROWS]


def test_list_that_prints_its_column_headings_again_keeps_the_items_above():
    text = "Item,Description,Qty\nGROUP 1: TEES,,\n1,8 x 6 MJ,5\nItem,Description,Qty\n2,8 x 8 MJ,7\n3,8 x 4 MJ,9\n"
    table = parse_csv(ID, text.encode())["tables"][0]
    assert table["headerRowIndex"] == 1
    assert ["1", "8 x 6 MJ", "5"] in table["rows"]


def _csv_items(*rows: str) -> list[str]:
    parsed = parse_csv("a", "\n".join(["Description,Qty,UOM", *rows]).encode())
    return [r[0] for r in parsed["tables"][0]["rows"]]


def test_an_item_that_starts_with_total_does_not_end_the_table():
    assert _csv_items("Hex nut,4,EA", "Total station tripod,1,EA", "Flat washer,9,EA") == [
        "Hex nut",
        "Total station tripod",
        "Flat washer",
    ]


def test_items_below_a_subtotal_are_kept():
    assert _csv_items("Hex nut,4,EA", "Subtotal,4,", "Flat washer,9,EA", "Grand total:,13,", "Prices held for 30 days,,") == [
        "Hex nut",
        "Flat washer",
    ]


def test_pdf_heading_in_a_side_column_that_spans_its_items_is_given_to_each_of_them():
    doc = fitz.open()
    page = doc.new_page()
    xs, ys = [40, 160, 420, 540], [60, 90, 120, 150, 180]
    cells = [
        ["Group", "Item description", "Qty"],
        ["Zinc nuts", "M8", "10"],
        [None, "M10", "20"],
        ["Washers", "M8", "30"],
    ]
    for r, row in enumerate(cells):
        for c, text in enumerate(row):
            if text is not None:
                tall = 2 if r + 1 < len(cells) and cells[r + 1][c] is None else 1
                page.draw_rect(fitz.Rect(xs[c], ys[r], xs[c + 1], ys[r + tall]))
                page.insert_text((xs[c] + 4, ys[r] + 18), text, fontsize=10)
    page.insert_textbox(fitz.Rect(40, 220, 540, 400), "Please quote the items above for delivery to our yard. " * 6, fontsize=10)
    table = parse_pdf(ID, doc.tobytes())["tables"][0]
    assert table["rows"] == [["Zinc nuts", "M8", "10"], ["Zinc nuts", "M10", "20"], ["Washers", "M8", "30"]]


HEAD = "Qty,UOM,Part\n"


def test_items_after_a_gap_of_blank_rows_are_kept():
    out = parse_csv("a", (HEAD + "5,EA,HB-1\n" + ",,\n" * 8 + "7,EA,HB-2\n" + ",,\n" * 300).encode())
    assert [r[2] for r in out["tables"][0]["rows"]] == ["HB-1", "HB-2"]
    assert out["warnings"] == []


def test_items_under_the_total_are_reported_and_not_lost_in_silence():
    below = parse_csv("a", (HEAD + "5,EA,HB-1\nTotal,,5\n,,\nPlease also add\n7,EA,HB-2\n").encode())
    assert [r[2] for r in below["tables"][0]["rows"]] == ["HB-1"]
    assert below["warnings"] == ["There is more under the total in “CSV”, from row 6 on, that was not read"]
    # What a list ends with anyway is nothing to look at.
    usual = parse_csv("a", (HEAD + "5,EA,HB-1\nTotal,,5\nTax,8%,1.20\nFreight,,40\nGrand total,,46.20\nPrepared by Jo, 555-0100\n").encode())
    assert usual["warnings"] == []


def test_a_file_with_nothing_in_it_is_reported():
    assert parse_csv("a", b"")["warnings"] == ["There are no items in this file"]
    book = io.BytesIO()
    openpyxl.Workbook().save(book)
    assert parse_xlsx("a", book.getvalue())["warnings"] == ["There are no items in this file"]


def _peak_mb(work):
    import tracemalloc

    tracemalloc.start()
    try:
        out = work()
        return out, tracemalloc.get_traced_memory()[1] / 1024 / 1024
    finally:
        tracemalloc.stop()


def test_a_csv_with_one_very_wide_row_stays_small():
    data = ("Item,Qty\n" + "a,1\n" * 20_000 + "," * 100_000 + "x\n").encode()
    out, peak = _peak_mb(lambda: parse_csv("a", data))
    assert peak < 200
    assert len(out["tables"][0]["rows"]) == 20_000
    assert len(out["tables"][0]["headers"]) <= 256


def test_columns_that_were_not_read_are_reported():
    data = ("Item,Qty\nBolt,5\n" + "a," * 400 + "x\n").encode()
    assert any("columns" in w for w in parse_csv("a", data)["warnings"])


def test_a_pdf_page_the_size_of_a_wall_is_rendered_at_the_size_we_use():
    from app.parsers.pdf_parser import render_pdf_page_png

    doc = fitz.open()
    doc.new_page(width=14_000, height=14_000)
    from PIL import Image

    png = render_pdf_page_png(doc.tobytes(), 1)
    assert max(Image.open(io.BytesIO(png)).size) <= 2000


def test_a_picture_that_unpacks_to_far_more_than_it_weighs_is_refused():
    import pytest
    from PIL import Image

    from app.parsers.pdf_parser import normalise_image_to_png, render_pdf_page_png

    buf = io.BytesIO()
    Image.new("1", (30_000, 30_000)).save(buf, format="PNG")
    with pytest.raises(ValueError):
        normalise_image_to_png(buf.getvalue())

    doc = fitz.open()
    page = doc.new_page()
    page.insert_image(page.rect, stream=buf.getvalue())
    with pytest.raises(ValueError):
        render_pdf_page_png(doc.tobytes(), 1)


def test_a_large_photo_is_still_read():
    from PIL import Image

    from app.parsers.pdf_parser import normalise_image_to_png

    buf = io.BytesIO()
    Image.new("RGB", (8_000, 6_000), "white").save(buf, format="JPEG")
    assert Image.open(io.BytesIO(normalise_image_to_png(buf.getvalue()))).size == (2000, 1500)


def test_a_page_that_cannot_be_rendered_is_the_files_fault(monkeypatch):
    from app import main

    async def fetched(_url):
        return b"%PDF-broken"

    monkeypatch.setattr(main, "_fetch_bytes", fetched)
    r = TestClient(app).post(
        "/v1/render-pages", json={"url": "http://x", "pages": [1]}, headers={"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}
    )
    assert r.status_code == 422


def test_what_stands_above_the_table_of_a_sheet_is_kept():
    text = "PURCHASE ORDER,,\nPO # 88123,,Date: 1/5/2027\n,,\nItem,Description,Qty\n1,8 x 6 MJ,5\n2,8 x 8 MJ,7\n"
    table = parse_csv(ID, text.encode())["tables"][0]
    assert table["above"] == "PURCHASE ORDER\nPO # 88123   Date: 1/5/2027"
    assert len(table["rows"]) == 2


def test_a_merged_heading_above_the_table_is_said_once():
    wb = openpyxl.Workbook()
    ws = wb.active
    ws["A1"] = "Ship to: 9 Mill St"
    ws.merge_cells("A1:C1")
    for row in (["Item", "Description", "Qty"], [1, "8 x 6 MJ", 5], [2, "8 x 8 MJ", 7]):
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    assert parse_xlsx(ID, buf.getvalue())["tables"][0]["above"] == "Ship to: 9 Mill St"

def test_stops_reading_a_file_that_is_too_large(monkeypatch):
    import asyncio

    import httpx
    import pytest
    from fastapi import HTTPException

    import app.main as main

    read = 0

    async def body():
        nonlocal read
        for _ in range(100):
            read += 1
            yield b"x" * 1000

    client = httpx.AsyncClient
    transport = httpx.MockTransport(lambda _req: httpx.Response(200, content=body()))
    monkeypatch.setattr(main.httpx, "AsyncClient", lambda **kw: client(transport=transport, **kw))
    monkeypatch.setattr(main, "MAX_FILE_BYTES", 5000)
    with pytest.raises(HTTPException) as err:
        asyncio.run(main._fetch_bytes("http://files.test/a"))
    assert err.value.status_code == 413
    assert read < 10
    monkeypatch.setattr(main, "MAX_FILE_BYTES", 200_000)
    assert len(asyncio.run(main._fetch_bytes("http://files.test/a"))) == 100_000
