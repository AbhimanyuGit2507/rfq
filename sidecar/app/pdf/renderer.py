from __future__ import annotations

import hashlib
import re
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

from jinja2 import Environment, select_autoescape
import fitz
from weasyprint import HTML, default_url_fetcher

TEMPLATE_VERSION = "v3"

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
      color: #59617a;
    }
    @bottom-left {
      content: "{{ footer_note | e }}";
      font-family: 'Liberation Sans', Arial, sans-serif;
      font-size: 8pt;
      color: #59617a;
    }
  }
  body {
    font-family: 'Liberation Sans', Arial, sans-serif;
    font-size: 9.5pt;
    color: #151a29;
    line-height: 1.45;
    font-variant-numeric: tabular-nums;
  }
  .draft {
    position: fixed;
    top: 3.6in;
    left: 0;
    right: 0;
    text-align: center;
    font-size: 96pt;
    font-weight: 700;
    color: #e6e9f2;
    transform: rotate(-24deg);
    z-index: -1;
  }
  .quiet { color: #59617a; }
  .lines { white-space: pre-line; }
  .columns { display: flex; justify-content: space-between; gap: 32px; }
  .letterhead { padding-bottom: 18px; border-bottom: 2.5pt solid {{ accent_color }}; }
  .letterhead img { max-height: 46px; max-width: 200px; margin-bottom: 8px; }
  .company { font-size: 14pt; font-weight: 700; color: {{ primary_color }}; line-height: 1.25; }
  h1 { margin: 0 0 6px; font-size: 14pt; line-height: 1.25; text-align: right; color: {{ primary_color }}; }
  .facts { border-collapse: collapse; margin-left: auto; }
  .facts td { padding: 0 0 1px 14px; text-align: right; }
  .parties { margin: 18px 0 20px; }
  .parties > div { flex: 1; }
  .items { width: 100%; border-collapse: collapse; }
  .items thead { display: table-header-group; }
  .items tr { page-break-inside: avoid; }
  .items th {
    padding: 0 0 6px 14px;
    text-align: right;
    font-size: 8.5pt;
    font-weight: 400;
    color: #59617a;
    border-bottom: 1pt solid {{ primary_color }};
  }
  .items td {
    padding: 8px 0 8px 14px;
    text-align: right;
    vertical-align: top;
    white-space: nowrap;
    border-bottom: 0.5pt solid #dde0ea;
  }
  .items .no { width: 18px; padding-left: 0; text-align: left; color: #59617a; }
  .items .item { padding-left: 6px; text-align: left; white-space: normal; }
  .totals { width: 250px; margin: 12px 0 0 auto; border-collapse: collapse; page-break-inside: avoid; }
  .totals td { padding: 3px 0; }
  .totals td + td { text-align: right; }
  .totals .grand td {
    padding-top: 8px;
    font-size: 13pt;
    font-weight: 700;
    color: {{ primary_color }};
    border-top: 1pt solid {{ primary_color }};
  }
  .totals .subtotal td { padding-top: 0; }
  .close { margin-top: 26px; padding-top: 12px; border-top: 0.5pt solid #bfc5d4; font-size: 8.5pt; }
  .close p { margin: 0 0 8px; }
</style>
</head>
<body>
  {% if draft %}<div class="draft">DRAFT</div>{% endif %}
  <div class="columns letterhead">
    <div>
      {% if logo_url %}<img src="{{ logo_url }}" alt="" />{% endif %}
      <div class="company">{{ company_name }}</div>
      {% if company_address %}<div class="quiet lines">{{ company_address }}</div>{% endif %}
      {% if reach %}<div class="quiet">{{ reach | join(", ") }}</div>{% endif %}
    </div>
    <div>
      <h1>Quote {{ quote_number }}</h1>
      <table class="facts">
        {% if version > 1 %}<tr><td class="quiet">Replaces earlier ones</td><td>version {{ version }}</td></tr>{% endif %}
        <tr><td class="quiet">Date</td><td>{{ quote_date }}</td></tr>
        {% if valid_until %}<tr><td class="quiet">Prices good until</td><td><strong>{{ valid_until }}</strong></td></tr>{% endif %}
        {% if buyer_reference %}<tr><td class="quiet">Your reference</td><td>{{ buyer_reference }}</td></tr>{% endif %}
        {% if terms %}<tr><td class="quiet">Payment terms</td><td>{{ terms }}</td></tr>{% endif %}
      </table>
    </div>
  </div>

  <div class="columns parties">
    <div>
      <div class="quiet">For</div>
      <strong>{{ customer_name }}</strong>
      {% if contact_name %}<div>{{ contact_name }}</div>{% endif %}
      {% if contact_email %}<div>{{ contact_email }}</div>{% endif %}
    </div>
    <div>
      <div class="quiet">Ship to</div>
      <div class="lines">{{ ship_to or "To be confirmed" }}</div>
      {% if requested_date %}<div>Wanted by {{ requested_date }}</div>{% endif %}
    </div>
  </div>

  <table class="items">
    <thead>
      <tr><th class="no"></th><th class="item">Item</th><th>Quantity</th><th>Unit price</th><th>Amount</th></tr>
    </thead>
    <tbody>
      {% for line in lines %}
      <tr>
        <td class="no">{{ line.line_no }}</td>
        <td class="item">
          <strong>{{ line.sku }}</strong>
          <div>{{ line.description }}</div>
          {% if line.note %}<div class="quiet">{{ line.note }}</div>{% endif %}
        </td>
        <td>{{ line.qty | count }} {{ line.uom }}</td>
        <td>{{ line.unit_price | money }}</td>
        <td>{{ line.extended_price | money }}</td>
      </tr>
      {% endfor %}
    </tbody>
  </table>

  <table class="totals">
    <tr class="subtotal"><td class="quiet">Subtotal</td><td>{{ subtotal | money }}</td></tr>
    <tr><td class="quiet">Freight</td><td>{{ freight_amount | money }}</td></tr>
    <tr class="grand"><td>Total {{ currency }}</td><td>{{ total | money }}</td></tr>
    <tr><td></td><td class="quiet">Tax not included</td></tr>
  </table>

  {% if notes or terms_text or prepared_by %}
  <div class="close">
    {% if notes %}<p class="lines">{{ notes }}</p>{% endif %}
    {% if prepared_by %}<p>Your contact is <strong>{{ prepared_by }}</strong>{% if reach %}, {{ reach | join(", ") }}{% endif %}.</p>{% endif %}
    {% if terms_text %}<p class="quiet lines">{{ terms_text }}</p>{% endif %}
  </div>
  {% endif %}
</body>
</html>
"""

_env = Environment(autoescape=select_autoescape(["html", "xml"], default_for_string=True, default=True))

_SIGNS = {"USD": "$", "CAD": "$", "GBP": "£"}


def _grouped(value: Any) -> str:
    """12000.50 as 12,000.50, with every decimal it came with: $0.0375 is not $0.04."""
    try:
        return f"{Decimal(str(value)):,f}"
    except InvalidOperation:
        return str(value)


def _long_date(iso: str) -> str:
    try:
        d = date.fromisoformat(iso[:10])
    except ValueError:
        return iso
    return f"{d:%B} {d.day}, {d.year}"


def _color(value: Any, default: str) -> str:
    # Goes into CSS, where anything but a plain colour could load a URL.
    return value if isinstance(value, str) and _HEX_COLOR.fullmatch(value) else default


def _inline_only(url: str, *args: Any, **kwargs: Any) -> dict[str, Any]:
    # A quote needs no network. Logos are embedded as data: URLs.
    if not url.startswith("data:"):
        raise ValueError("External resources are not allowed in quote PDFs")
    return default_url_fetcher(url, *args, **kwargs)


def render_quote_pdf_bytes(model: dict[str, Any]) -> tuple[bytes, str, int, str]:
    currency = model.get("currency", "USD")
    sign = _SIGNS.get(currency, "")
    env = _env.overlay()
    env.filters = {**_env.filters, "count": _grouped, "money": lambda v: f"{sign}{_grouped(v)}"}
    html_str = env.from_string(QUOTE_HTML_TEMPLATE).render(
        company_name=model.get("companyName", "Distributor"),
        company_address=model.get("companyAddress", ""),
        reach=[v for v in (model.get("companyPhone"), model.get("companyEmail")) if v],
        prepared_by=model.get("preparedBy", ""),
        logo_url=model.get("logoUrl", ""),
        draft=bool(model.get("draft", False)),
        primary_color=_color(model.get("primaryColor"), "#161f57"),
        accent_color=_color(model.get("accentColor"), "#2d3fb0"),
        footer_note=model.get("footerNote", "Thank you for your business."),
        quote_number=model["quoteNumber"],
        version=model.get("version", 1),
        quote_date=_long_date(model["quoteDate"]),
        valid_until=_long_date(model["validUntil"]),
        buyer_reference=model.get("buyerReference", ""),
        customer_name=model["customerName"],
        contact_name=model.get("contactName", ""),
        contact_email=model.get("contactEmail", ""),
        terms=model.get("terms", ""),
        ship_to=model.get("shipTo", ""),
        requested_date=_long_date(model.get("requestedDate", "")),
        lines=model["lines"],
        subtotal=model["subtotal"],
        freight_amount=model["freightAmount"],
        total=model["total"],
        currency=currency,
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
