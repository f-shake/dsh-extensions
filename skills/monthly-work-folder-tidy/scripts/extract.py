#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""抽取文件正文开头，用来给“项目总结报告”“report-final”这类无意义文件名按内容取名。

用法:
    python extract.py <文件> [<文件> ...] [-n 400]

支持: .docx .pdf .doc .xlsx .xlsm .md .sql .txt .zip .rar(仅列目录)
      其他类型只报大小。

依赖: python-docx、PyMuPDF(fitz)、openpyxl；.doc 需要本机装 Word（win32com）。
"""
import argparse
import os
import re
import sys
import zipfile

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass


def _flat(s, n):
    return re.sub(r"\s+", " ", s).strip()[:n]


def docx_text(path, n):
    import docx
    d = docx.Document(path)
    parts = [p.text for p in d.paragraphs if p.text.strip()]
    for tbl in d.tables:
        for row in tbl.rows:
            for cell in row.cells:
                if cell.text.strip():
                    parts.append(cell.text)
    return _flat("\n".join(parts), n)


def pdf_text(path, n):
    import fitz
    doc = fitz.open(path)
    try:
        parts = [doc[i].get_text() for i in range(min(3, len(doc)))]
        head = _flat("\n".join(parts), n)
        return "%s  [pages=%d]" % (head, len(doc))
    finally:
        doc.close()


def doc_text(path, n):
    import win32com.client as win32
    word = win32.Dispatch("Word.Application")
    word.Visible = False
    word.DisplayAlerts = 0
    try:
        doc = word.Documents.Open(path, ReadOnly=True)
        try:
            return _flat(doc.Content.Text, n)
        finally:
            doc.Close(False)
    finally:
        word.Quit()


def xlsx_text(path, n):
    import openpyxl
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    try:
        lines = []
        for ws in wb.worksheets:
            lines.append("[sheet] %s %sx%s" % (ws.title, ws.max_row, ws.max_column))
            for row in ws.iter_rows(min_row=1, max_row=3, values_only=True):
                cells = ["" if v is None else str(v) for v in row]
                if any(cells):
                    lines.append("   " + " | ".join(cells))
        return _flat("\n".join(lines), n)
    finally:
        wb.close()


def zip_text(path, n):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
    return _flat("entries=%d  %s" % (len(names), " ; ".join(names[:20])), n)


def plain_text(path, n):
    for enc in ("utf-8", "gbk", "utf-16"):
        try:
            with open(path, "r", encoding=enc) as f:
                return _flat(f.read(), n)
        except UnicodeDecodeError:
            continue
    return "[无法按文本解码]"


def extract(path, n):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".docx", ".docm"):
        return docx_text(path, n)
    if ext == ".pdf":
        return pdf_text(path, n)
    if ext in (".doc", ".wps"):
        return doc_text(path, n)
    if ext in (".xlsx", ".xlsm"):
        return xlsx_text(path, n)
    if ext == ".zip":
        return zip_text(path, n)
    if ext in (".md", ".sql", ".txt", ".csv", ".json", ".yml", ".yaml"):
        return plain_text(path, n)
    try:
        return "[无正文抽取] %d 字节" % os.path.getsize(path)
    except OSError as e:
        return "[读取失败] %s" % e


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("files", nargs="+")
    ap.add_argument("-n", "--chars", type=int, default=400)
    args = ap.parse_args()

    for p in args.files:
        print("### %s" % p)
        if not os.path.exists(p):
            print("MISSING")
            continue
        try:
            print(extract(p, args.chars))
        except Exception as e:  # 单个文件失败不影响其余
            print("[ERROR] %s: %s" % (type(e).__name__, e))
        print()


if __name__ == "__main__":
    main()
