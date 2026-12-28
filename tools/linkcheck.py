#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
kalds.org 내부 링크·앵커·이미지 검사기.

빌드 결과(dist/)를 훑어서 다음을 잡는다.
  1. 내부 링크가 가리키는 페이지가 없는 경우
  2. #앵커가 대상 페이지에 없는 경우
  3. <img src>·<source srcset> 파일이 없는 경우
  4. 한쪽 언어에만 있는 페이지 (한/영 짝 확인)

바깥 링크(http/https/mailto/tel)는 건드리지 않는다 — 네트워크를 쓰지 않는다.

쓰는 법:
    npm run build
    python -I tools/linkcheck.py

문제가 있으면 종료코드 1.
"""

import html.parser
import os
import sys
import urllib.parse

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

ROOT = os.path.dirname(os.path.abspath(os.path.dirname(__file__)))
DIST = os.path.join(ROOT, "dist")

SKIP_SCHEMES = ("http://", "https://", "mailto:", "tel:", "javascript:", "data:")

# 한/영 짝을 따지지 않는 페이지 (내부용·운영용)
NO_PAIR = {"admin"}


class Page(html.parser.HTMLParser):
    """한 HTML 파일에서 링크·이미지·id를 모은다."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links = []      # (href, line)
        self.assets = []     # (src, line)
        self.ids = set()

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        line = self.getpos()[0]

        if a.get("id"):
            self.ids.add(a["id"])
        # 마크다운 제목에 붙는 자동 앵커도 id로 잡힌다.

        if tag == "a" and a.get("href"):
            self.links.append((a["href"], line))
        elif tag in ("img", "source", "script") and a.get("src"):
            self.assets.append((a["src"], line))
        elif tag == "link" and a.get("href") and "stylesheet" in (a.get("rel") or ""):
            self.assets.append((a["href"], line))
        elif tag == "source" and a.get("srcset"):
            for part in a["srcset"].split(","):
                url = part.strip().split(" ")[0]
                if url:
                    self.assets.append((url, line))


def read_pages():
    """dist 안의 모든 html을 읽어 {경로: Page} 로 돌려준다."""
    pages = {}
    for dirpath, _dirnames, filenames in os.walk(DIST):
        for name in filenames:
            if not name.endswith(".html"):
                continue
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, DIST).replace(os.sep, "/")
            p = Page()
            with open(full, encoding="utf-8") as fh:
                p.feed(fh.read())
            pages[rel] = p
    return pages


def resolve(href, from_rel):
    """링크를 dist 기준 상대경로로 바꾼다. 바깥 링크면 None."""
    if href.startswith(SKIP_SCHEMES) or href.startswith("#"):
        return None, href[1:] if href.startswith("#") else ""

    parsed = urllib.parse.urlsplit(href)
    path, frag = parsed.path, parsed.fragment
    if not path:
        return None, frag

    if path.startswith("/"):
        target = path.lstrip("/")
    else:
        base = os.path.dirname(from_rel)
        target = os.path.normpath(os.path.join(base, path)).replace(os.sep, "/")

    target = urllib.parse.unquote(target)
    if target in ('', '/'):
        target = 'index.html'
    return target, urllib.parse.unquote(frag)


def exists(target):
    """dist 안에 있는지 보고, 실제로 읽힌 html 경로를 돌려준다."""
    direct = os.path.join(DIST, target.replace("/", os.sep))
    if os.path.isfile(direct):
        return target
    # /treatment  → /treatment/index.html
    for cand in (target.rstrip("/") + "/index.html", target.rstrip("/") + ".html"):
        if os.path.isfile(os.path.join(DIST, cand.replace("/", os.sep))):
            return cand
    if os.path.isdir(direct):
        return None
    return None


def check_language_pairs(pages):
    """한/영 짝이 맞는지 본다. 한쪽에만 있는 페이지를 돌려준다."""
    ko, en = set(), set()
    for rel in pages:
        if not rel.endswith("/index.html") and rel != "index.html":
            continue
        slug = rel[: -len("index.html")].strip("/")
        if slug.startswith("en"):
            en.add(slug[2:].strip("/"))
        else:
            ko.add(slug)
    return sorted(ko - en - NO_PAIR), sorted(en - ko - NO_PAIR)


def main():
    if not os.path.isdir(DIST):
        print("dist/ 가 없습니다. 먼저 `npm run build` 를 돌리십시오.")
        return 1

    pages = read_pages()
    print("검사한 페이지: %d" % len(pages))

    problems = []

    for rel, page in sorted(pages.items()):
        for href, line in page.links:
            target, frag = resolve(href, rel)
            if target is None:
                # 같은 페이지 안의 #앵커
                if frag and frag not in page.ids:
                    problems.append("%s:%d  앵커 없음  #%s" % (rel, line, frag))
                continue
            found = exists(target)
            if found is None:
                problems.append("%s:%d  링크 끊김  %s" % (rel, line, href))
            elif frag:
                dest = pages.get(found)
                if dest is not None and frag not in dest.ids:
                    problems.append("%s:%d  앵커 없음  %s" % (rel, line, href))

        for src, line in page.assets:
            target, _frag = resolve(src, rel)
            if target is None:
                continue
            if not os.path.isfile(os.path.join(DIST, target.replace("/", os.sep))):
                problems.append("%s:%d  파일 없음  %s" % (rel, line, src))

    ko_only, en_only = check_language_pairs(pages)
    for slug in ko_only:
        problems.append("짝 없음  /%s  — 영문판이 없습니다" % slug)
    for slug in en_only:
        problems.append("짝 없음  /en/%s  — 한국어판이 없습니다" % slug)

    if not problems:
        print("문제 없음.")
        return 0

    print("\n문제 %d건\n" % len(problems))
    for line in problems:
        print("  " + line)
    return 1


if __name__ == "__main__":
    sys.exit(main())
