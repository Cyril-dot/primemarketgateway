#!/usr/bin/env python3
"""Generate the downloadable PrimeMarket Pay integration guide.

Single source of truth: docs/integration-guide.md at the repo root
(content mirrors the audited /docs/integration page). This script
copies it to apps/web/public/primemarket-pay-integration-guide.md and
renders primemarket-pay-integration-guide.pdf from the SAME markdown,
so the PDF and Markdown downloads can never drift.

Usage:
    python3 apps/web/scripts/generate-integration-guide.py

PDF rendering uses Playwright Chromium (pip install playwright &&
playwright install chromium). The Markdown copy is written even if
Playwright is missing; the script then exits non-zero saying so.
"""
import html
import pathlib
import re
import shutil
import sys

ROOT = pathlib.Path(__file__).resolve().parents[3]
SRC = ROOT / "docs" / "integration-guide.md"
PUBLIC = ROOT / "apps" / "web" / "public"
MD_OUT = PUBLIC / "primemarket-pay-integration-guide.md"
# Binary PDF lives in docs/ for reference; the live download is
# served by the Next route rendering the same markdown.
PDF_OUT = ROOT / "docs" / "primemarket-pay-integration-guide.pdf"


def inline(text: str) -> str:
    text = html.escape(text)
    text = re.sub(r"`([^`]+)`", r"<code>\1</code>", text)
    text = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", text)
    text = re.sub(r"(https://[^\s<]+)", r'<a href="\1">\1</a>', text)
    return text


def md_to_html(md: str) -> str:
    lines = md.splitlines()
    out, i = [], 0
    in_code = False
    code_buf: list[str] = []
    list_tag = None

    def close_list():
        nonlocal list_tag
        if list_tag:
            out.append(f"</{list_tag}>")
            list_tag = None

    while i < len(lines):
        line = lines[i]
        if line.startswith("```"):
            if in_code:
                out.append("<pre>" + html.escape("\n".join(code_buf)) + "</pre>")
                code_buf, in_code = [], False
            else:
                close_list()
                in_code = True
            i += 1
            continue
        if in_code:
            code_buf.append(line)
            i += 1
            continue
        if line.startswith("|") and i + 1 < len(lines) and re.match(r"^\|[\s:|-]+\|$", lines[i + 1]):
            close_list()
            head = [c.strip() for c in line.strip("|").split("|")]
            out.append("<table><thead><tr>" + "".join(f"<th>{inline(c)}</th>" for c in head) + "</tr></thead><tbody>")
            i += 2
            while i < len(lines) and lines[i].startswith("|"):
                cells = [c.strip() for c in lines[i].strip("|").split("|")]
                out.append("<tr>" + "".join(f"<td>{inline(c)}</td>" for c in cells) + "</tr>")
                i += 1
            out.append("</tbody></table>")
            continue
        m = re.match(r"^(#{1,3})\s+(.*)$", line)
        if m:
            close_list()
            level = len(m.group(1))
            cls = ' class="otp"' if "First-time payment OTP" in m.group(2) else ""
            out.append(f"<h{level}{cls}>{inline(m.group(2))}</h{level}>")
            i += 1
            continue
        if line.startswith("> "):
            close_list()
            buf = []
            while i < len(lines) and lines[i].startswith("> "):
                buf.append(lines[i][2:])
                i += 1
            out.append(f'<div class="note">{inline(" ".join(buf))}</div>')
            continue
        m = re.match(r"^(\d+)\.\s+(.*)$", line)
        if m:
            if list_tag != "ol":
                close_list()
                out.append("<ol>")
                list_tag = "ol"
            out.append(f"<li>{inline(m.group(2))}</li>")
            i += 1
            continue
        if line.startswith("- "):
            if list_tag != "ul":
                close_list()
                out.append("<ul>")
                list_tag = "ul"
            out.append(f"<li>{inline(line[2:])}</li>")
            i += 1
            continue
        if not line.strip():
            close_list()
            i += 1
            continue
        close_list()
        buf = [line]
        i += 1
        while i < len(lines) and lines[i].strip() and not re.match(r"^(#{1,3}\s|```|> |\d+\.\s|- |\||\d+\.)", lines[i]):
            buf.append(lines[i])
            i += 1
        out.append(f"<p>{inline(' '.join(buf))}</p>")
    close_list()
    return "\n".join(out)


CSS = """
@page { size: A4; margin: 18mm 16mm 20mm;
  @bottom-center { content: "PrimeMarket Pay — Integration Guide · page " counter(page) " of " counter(pages);
    font: 9px Helvetica, Arial, sans-serif; color: #5B6B61; } }
* { box-sizing: border-box; }
body { font: 11.5pt/1.55 Helvetica, Arial, sans-serif; color: #0C1210; margin: 0; }
.cover { background: #052E22; color: #fff; border-radius: 18px; padding: 44px 40px; margin-bottom: 34px; }
.cover .eyebrow { color: #6CE9A6; font-size: 10pt; font-weight: bold; letter-spacing: 2.5px; text-transform: uppercase; }
.cover .bar { width: 44px; height: 4px; background: #D92D20; border-radius: 2px; margin: 16px 0; }
.cover h1 { font-size: 32pt; line-height: 1.08; margin: 0 0 14px; }
.cover p { color: rgba(255,255,255,.82); font-size: 12.5pt; margin: 0 0 8px; }
.cover .urls { font-family: monospace; font-size: 10pt; color: #6CE9A6; }
h1 { display: none; }
h2 { font-size: 17pt; color: #052E22; border-bottom: 3px solid #0A7C42; padding-bottom: 6px;
     margin: 30px 0 12px; page-break-after: avoid; }
h2.otp { color: #D92D20; border-bottom-color: #D92D20; }
h3 { font-size: 13pt; color: #052E22; margin: 20px 0 8px; page-break-after: avoid; }
p { margin: 8px 0; }
code { font-family: monospace; font-size: 10pt; background: #EEF3F0; padding: 1px 5px; border-radius: 4px; }
pre { background: #052E22; color: #D7EBDF; font: 8.6pt/1.5 monospace; padding: 14px 16px;
      border-radius: 12px; white-space: pre-wrap; word-break: break-word; page-break-inside: avoid; }
pre code { background: none; color: inherit; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 10.5pt; }
th { background: #052E22; color: #fff; text-align: left; padding: 8px 10px; }
td { border-bottom: 1px solid #DCE5DF; padding: 7px 10px; vertical-align: top; }
.note { background: #FFF4F2; border-left: 5px solid #D92D20; border-radius: 8px;
        padding: 12px 16px; margin: 14px 0; page-break-inside: avoid; }
ol, ul { margin: 8px 0 8px 20px; padding: 0; }
li { margin: 6px 0; }
a { color: #0A7C42; text-decoration: none; word-break: break-all; }
"""


def main() -> int:
    md = SRC.read_text(encoding="utf-8")
    PUBLIC.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(SRC, MD_OUT)
    print(f"markdown -> {MD_OUT}")
    # The live PDF download is served by a Next route rendering this
    # same markdown (binary PDFs cannot ride the GitHub snapshot push),
    # so embed the source as a TS module the route imports.
    import json as _json
    content_ts = ROOT / "apps" / "web" / "src" / "lib" / "integration-guide-content.ts"
    content_ts.write_text(
        "// Generated by scripts/generate-integration-guide.py from\n"
        "// docs/integration-guide.md — do not edit by hand.\n"
        f"export const INTEGRATION_GUIDE_MD = {_json.dumps(md)};\n",
        encoding="utf-8",
    )
    print(f"content module -> {content_ts}")

    cover = """
<div class="cover">
  <div class="eyebrow">PrimeMarket Pay · Developer documentation · API v1</div>
  <div class="bar"></div>
  <h1 style="display:block">Integration Guide</h1>
  <p>Accept mobile money, card and bank payments in Ghana through one
  integration — test your key, create a payment intent, send the direct
  MoMo prompt, handle the first-time SMS OTP, confirm by webhook or
  polling. Payouts next day, admin authorized.</p>
  <p class="urls">API https://primemarketgateway.onrender.com/v1<br>
  Docs https://primemarketgateway-murex.vercel.app/docs/integration<br>
  Live preview https://primemarketgateway-murex.vercel.app/preview</p>
</div>
"""
    doc = f"<!doctype html><html><head><meta charset='utf-8'><style>{CSS}</style></head><body>{cover}{md_to_html(md)}</body></html>"

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        print("playwright not installed — PDF not generated. "
              "pip install playwright && playwright install chromium", file=sys.stderr)
        return 1
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page()
        page.set_content(doc, wait_until="load")
        page.pdf(path=str(PDF_OUT), format="A4", print_background=True,
                 margin={"top": "18mm", "bottom": "20mm", "left": "16mm", "right": "16mm"})
        browser.close()
    print(f"pdf -> {PDF_OUT} ({PDF_OUT.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
