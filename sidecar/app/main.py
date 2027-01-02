from __future__ import annotations

import base64
import logging
from pathlib import Path
from typing import Annotated, Any

import httpx
from fastapi import Depends, FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from . import likeness, meaning
from .auth import verify_internal_key
from .parsers.pdf_parser import (
    extract_ocr_layout_boxes,
    normalise_image_to_png,
    parse_pdf,
    render_pdf_page_png,
)
from .parsers.spreadsheet import parse_csv, parse_xls, parse_xlsx
from .pdf.renderer import render_quote_pdf_bytes

MAX_FILE_BYTES = 40 * 1024 * 1024  # 40 MB (§12.1)

logger = logging.getLogger("sidecar")

app = FastAPI(title="cd-sidecar", version="0.1.0")


class ParseRequest(BaseModel):
    attachmentId: str
    url: str
    filename: str
    mimeType: str


class RenderPagesRequest(BaseModel):
    url: str
    pages: list[int]
    dpi: int = 200
    uploadUrls: dict[str, str] | None = None


class OcrRequest(BaseModel):
    url: str
    pages: list[int] = [1]


class RenderQuotePdfRequest(BaseModel):
    model: dict[str, Any]
    uploadUrl: str | None = None


class LikenessLine(BaseModel):
    text: str = Field(max_length=2000)
    items: list[str] = Field(max_length=50)


class LikenessRequest(BaseModel):
    lines: list[LikenessLine] = Field(max_length=50)


class MeaningRequest(BaseModel):
    kind: meaning.Kind
    texts: list[Annotated[str, Field(max_length=2000)]] = Field(max_length=128)


@app.get("/healthz")
def healthz() -> dict[str, str]:
    return {"status": "ok", "service": "sidecar", "version": "0.1.0"}


async def _fetch_bytes(url: str) -> bytes:
    data = bytearray()
    async with httpx.AsyncClient(timeout=60.0) as client, client.stream("GET", url) as resp:
        resp.raise_for_status()
        async for chunk in resp.aiter_bytes():
            data += chunk
            if len(data) > MAX_FILE_BYTES:
                raise HTTPException(status_code=413, detail="Attachment exceeds 40 MB limit")
    return bytes(data)


@app.post("/v1/parse", dependencies=[Depends(verify_internal_key)])
async def parse_attachment(req: ParseRequest) -> dict[str, Any]:
    data = await _fetch_bytes(req.url)
    try:
        return await _parse(req, data)
    except Exception as err:  # noqa: BLE001 - whatever a parser trips over, the file is the reason
        logger.warning("Could not read an attachment: %s", type(err).__name__)
        raise HTTPException(status_code=422, detail="The file could not be read") from err


async def _parse(req: ParseRequest, data: bytes) -> dict[str, Any]:
    ext = Path(req.filename).suffix.lower()
    mime = req.mimeType.lower()

    if ext == ".xlsx" or "spreadsheetml" in mime:
        return await run_in_threadpool(parse_xlsx, req.attachmentId, data)
    if ext == ".xls" or mime == "application/vnd.ms-excel":
        return await run_in_threadpool(parse_xls, req.attachmentId, data)
    if ext == ".csv" or "csv" in mime:
        return await run_in_threadpool(parse_csv, req.attachmentId, data)
    if ext == ".pdf" or mime == "application/pdf":
        return await run_in_threadpool(parse_pdf, req.attachmentId, data)
    if ext in {".png", ".jpg", ".jpeg", ".tiff", ".tif", ".webp", ".bmp"} or mime.startswith("image/"):
        return {
            "attachmentId": req.attachmentId,
            "kind": "image",
            "tables": [],
            "textBlocks": [],
            "scanPages": [{"page": 1, "imageKey": ""}],
            "warnings": [],
        }

    return {
        "attachmentId": req.attachmentId,
        "kind": "other",
        "tables": [],
        "textBlocks": [],
        "scanPages": [],
        "warnings": [f"Unsupported attachment type: {req.mimeType}"],
    }


@app.post("/v1/render-pages", dependencies=[Depends(verify_internal_key)])
async def render_pages(req: RenderPagesRequest) -> list[dict[str, Any]]:
    data = await _fetch_bytes(req.url)
    is_pdf = data[:4] == b"%PDF"
    results: list[dict[str, Any]] = []
    async with httpx.AsyncClient(timeout=60.0) as client:
        for p in req.pages:
            try:
                png = await (
                    run_in_threadpool(render_pdf_page_png, data, p, req.dpi)
                    if is_pdf
                    else run_in_threadpool(normalise_image_to_png, data)
                )
            except Exception as err:  # noqa: BLE001 - as in parse_attachment
                logger.warning("Could not render a page: %s", type(err).__name__)
                raise HTTPException(status_code=422, detail="The page could not be read") from err
            upload_url = (req.uploadUrls or {}).get(str(p))
            if upload_url:
                put_resp = await client.put(upload_url, content=png, headers={"Content-Type": "image/png"})
                put_resp.raise_for_status()
                results.append({"page": p, "bytes": len(png)})
            else:
                results.append({"page": p, "bytes": len(png), "pngBase64": base64.b64encode(png).decode("ascii")})
    return results


@app.post("/v1/ocr", dependencies=[Depends(verify_internal_key)])
async def ocr_layout(req: OcrRequest) -> dict[str, Any]:
    data = await _fetch_bytes(req.url)
    return {"blocks": await run_in_threadpool(extract_ocr_layout_boxes, data, req.pages)}


@app.post("/v1/render/quote-pdf", dependencies=[Depends(verify_internal_key)])
async def render_quote_pdf(req: RenderQuotePdfRequest) -> dict[str, Any]:
    pdf_bytes, sha256, pages, template_ver = await run_in_threadpool(render_quote_pdf_bytes, req.model)
    if req.uploadUrl:
        async with httpx.AsyncClient(timeout=60.0) as client:
            put_resp = await client.put(
                req.uploadUrl, content=pdf_bytes, headers={"Content-Type": "application/pdf"}
            )
            put_resp.raise_for_status()
        return {"sha256": sha256, "bytes": len(pdf_bytes), "pages": pages, "templateVersion": template_ver}
    return {
        "sha256": sha256,
        "bytes": len(pdf_bytes),
        "pages": pages,
        "templateVersion": template_ver,
        "pdfBase64": base64.b64encode(pdf_bytes).decode("ascii"),
    }


@app.post("/v1/likeness", dependencies=[Depends(verify_internal_key)])
def score_likeness(req: LikenessRequest) -> dict[str, list[list[float]]]:
    if not likeness.available():
        raise HTTPException(status_code=503, detail="The model is not installed")
    return {"scores": likeness.likeness([(line.text, line.items) for line in req.lines])}


@app.post("/v1/meaning", dependencies=[Depends(verify_internal_key)])
def read_meaning(req: MeaningRequest) -> dict[str, Any]:
    if not meaning.available():
        raise HTTPException(status_code=503, detail="The model is not installed")
    return {"model": meaning.MODEL, "vectors": meaning.meaning(req.kind, req.texts)}
