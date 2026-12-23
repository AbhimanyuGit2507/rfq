from __future__ import annotations

import hashlib
import re
from typing import Any

from jinja2 import Environment, select_autoescape
import fitz
from weasyprint import HTML, default_url_fetcher

TEMPLATE_VERSION = "v2"

_HEX_COLOR = re.compile(r"#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?")

QUOTE_HTML_TEMPLATE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @page {
    size: letter;
    margin: 0.65in 0.55in 0.75in 0.55in;
    @bottom-right {
      content: "Page " counter(page) " of " counter(pages);
      font-family: 'Liberation Sans', Arial, sans-serif;
      font-size: 9pt;
      color: #64748b;
    }
    @bottom-left {
      content: "{{ footer_note | e }}";
      font-family: 'Liberation Sans', Arial, sans-serif;
      font-size: 8pt;
      color: #64748b;
    }
  }
  body {
    font-family: 'Liberation Sans', Arial, sans-serif;
    font-size: 9.5pt;
    color: #0f172a;
    line-height: 1.4;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    border-bottom: 2px solid {{ accent_color }};
    padding-bottom: 12px;
    margin-bottom: 16px;
  }
  .draft {
    position: fixed;
    top: 3.6in;
    left: 0;
    right: 0;
    text-align: center;
    font-size: 96pt;
    font-weight: 700;
    color: #e2e8f0;
    transform: rotate(-24deg);
    z-index: -1;
  }
  .company-name { font-size: 16pt; font-weight: 700; color: {{ primary_color }}; }
  .quote-title { text-align: right; }
  .quote-title h1 { margin: 0; font-size: 16pt; color: {{ primary_color }}; }
  .meta-grid {
    display: flex;
    justify-content: space-between;
    margin-bottom: 16px;
    gap: 24px;
  }
  .box {
    flex: 1;
    border: 1px solid #cbd5e1;
    border-radius: 4px;
    padding: 8px 10px;
    background: #f8fafc;
  }
  .box h3 {
    margin: 0 0 4px 0;
    font-size: 8.5pt;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: #475569;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin-top: 8px;
  }
  thead { display: table-header-group; }
  tr { page-break-inside: avoid; }
  th {
    background: {{ primary_color }};
    color: #ffffff;
    text-align: left;
    padding: 6px 8px;
    font-size: 8.5pt;
  }
  th.num, td.num { text-align: right; }
  td {
    border-bottom: 1px solid #e2e8f0;
    padding: 6px 8px;
    vertical-align: top;
  }
  .totals {
    margin-top: 14px;
    margin-left: auto;
    width: 260px;
  }
  .totals-row {
    display: flex;
    justify-content: space-between;
    padding: 4px 0;
  }
  .totals-row.grand {
    font-weight: 700;
    font-size: 11pt;
    border-top: 2px solid {{ primary_color }};
    padding-top: 6px;
    margin-top: 4px;
  }
  .terms {
    margin-top: 20px;
    border-top: 1px solid #cbd5e1;
    padding-top: 10px;
    font-size: 8.5pt;
    color: #334155;
  }
</style>
</head>
<body>
  {% if draft %}<div class="draft">DRAFT</div>{% endif %}
  <div class="header">
    <div>
      {% if logo_url %}
      <img src="{{ logo_url }}" alt="Logo" style="max-height: 44px; margin-bottom: 4px;" /><br/>
      {% endif %}
      <div class="company-name">{{ company_name }}</div>
      {% if company_address %}<div>{{ company_address }}</div>{% endif %}
    </div>
    <div class="quote-title">
      <h1>QUOTATION</h1>
      <div><strong>Quote #:</strong> {{ quote_number }} (v{{ version }})</div>
      <div><strong>Date:</strong> {{ quote_date }}</div>
      <div><strong>Valid Until:</strong> {{ valid_until }}</div>
      {% if buyer_reference %}<div><strong>Your Ref:</strong> {{ buyer_reference }}</div>{% endif %}
    </div>
  </div>

  <div class="meta-grid">
    <div class="box">
      <h3>Bill To / Customer</h3>
      <div><strong>{{ customer_name }}</strong></div>
      {% if contact_name %}<div>Attn: {{ contact_name }}</div>{% endif %}
      {% if contact_email %}<div>{{ contact_email }}</div>{% endif %}
      {% if terms %}<div>Terms: {{ terms }}</div>{% endif %}
    </div>
    <div class="box">
      <h3>Ship To</h3>
      <div>{{ ship_to or "Standard / TBD" }}</div>
      {% if requested_date %}<div>Requested Delivery: {{ requested_date }}</div>{% endif %}
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th style="width: 36px;">#</th>
        <th style="width: 120px;">SKU</th>
        <th>Description</th>
        <th class="num" style="width: 60px;">Qty</th>
        <th style="width: 50px;">UOM</th>
        <th class="num" style="width: 85px;">Unit Price</th>
        <th class="num" style="width: 90px;">Extended</th>
      </tr>
    </thead>
    <tbody>
      {% for line in lines %}
      <tr>
        <td>{{ line.line_no }}</td>
        <td>{{ line.sku }}</td>
        <td>
          {{ line.description }}
          {% if line.note %}<div style="font-size:8pt; color:#475569;">{{ line.note }}</div>{% endif %}
        </td>
        <td class="num">{{ line.qty }}</td>
        <td>{{ line.uom }}</td>
        <td class="num">{{ line.unit_price }}</td>
        <td class="num">{{ line.extended_price }}</td>
      </tr>
      {% endfor %}
    </tbody>
  </table>

  <div class="totals">
    <div class="totals-row"><span>Subtotal</span><span>{{ subtotal }}</span></div>
    <div class="totals-row"><span>Freight</span><span>{{ freight_amount }}</span></div>
    <div class="totals-row grand"><span>Total ({{ currency }})</span><span>{{ total }}</span></div>
    <div style="font-size: 8pt; color: #64748b; text-align: right; margin-top: 4px;">
      Tax not included
    </div>
  </div>

  {% if notes or terms_text %}
  <div class="terms">
    {% if notes %}<div><strong>Notes:</strong> {{ notes }}</div>{% endif %}
    {% if terms_text %}<div style="margin-top: 6px;"><strong>Terms &amp; Conditions:</strong> {{ terms_text }}</div>{% endif %}
  </div>
  {% endif %}
</body>
</html>
"""

_env = Environment(autoescape=select_autoescape(["html", "xml"], default_for_string=True, default=True))


def _color(value: Any, default: str) -> str:
    # Goes into CSS, where anything but a plain colour could load a URL.
    return value if isinstance(value, str) and _HEX_COLOR.fullmatch(value) else default


def _inline_only(url: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
    # A quote needs no network. Logos are embedded as data: URLs.
    if not url.startswith("data:"):
        raise ValueError("External resources are not allowed in quote PDFs")
    return default_url_fetcher(url, *args, **kwargs)


def render_quote_pdf_bytes(model: dict[str, Any]) -> tuple[bytes, str, int, str]:
    template = _env.from_string(QUOTE_HTML_TEMPLATE)
    html_str = template.render(
        company_name=model.get("companyName", "Distributor"),
        company_address=model.get("companyAddress", ""),
        logo_url=model.get("logoUrl", ""),
        draft=bool(model.get("draft", False)),
        primary_color=_color(model.get("primaryColor"), "#0f172a"),
        accent_color=_color(model.get("accentColor"), "#2563eb"),
        footer_note=model.get("footerNote", "Thank you for your business."),
        quote_number=model["quoteNumber"],
        version=model.get("version", 1),
        quote_date=model["quoteDate"],
        valid_until=model["validUntil"],
        buyer_reference=model.get("buyerReference", ""),
        customer_name=model["customerName"],
        contact_name=model.get("contactName", ""),
        contact_email=model.get("contactEmail", ""),
        terms=model.get("terms", ""),
        ship_to=model.get("shipTo", ""),
        requested_date=model.get("requestedDate", ""),
        lines=model["lines"],
        subtotal=model["subtotal"],
        freight_amount=model["freightAmount"],
        total=model["total"],
        currency=model.get("currency", "USD"),
        notes=model.get("notes", ""),
        terms_text=model.get("termsText", ""),
    )
    pdf_bytes = HTML(string=html_str, url_fetcher=_inline_only).write_pdf()
    sha256 = hashlib.sha256(pdf_bytes).hexdigest()
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        pages = len(doc)
    finally:
        doc.close()
    return pdf_bytes, sha256, pages, TEMPLATE_VERSION
