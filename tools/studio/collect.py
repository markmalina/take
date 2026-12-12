"""Private, read-only local collector. Does not fetch, push or call models."""

import argparse
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

MSK = ZoneInfo("Europe/Moscow")
restricted = re.compile(
    r"ребён|дет[ие]|семь[яие]|мам[ауе]|пап[ауе]|банк|карт[аыу]|телефон|адрес|переписк|паспорт|личн|болез|диагноз|интим|секс|врач|лекарств|парол|секрет|@|https?://|\d{7}",
    re.IGNORECASE,
)


def key(s):
    return hashlib.sha256(s.encode()).hexdigest()[:24]


def event(day, src, title, detail, kind, **kw):
    return dict(
        id=key(day + kind + title),
        date=day,
        time=None,
        kind=kind,
        title=title,
        detail=detail,
        source=src,
        refs=[src],
        privacy="private",
        public=False,
        confidence="recorded",
        sensitive=bool(restricted.search(detail + title)),
        projects=[],
        assets=[],
        usedIn=[],
        **kw,
    )


def meals(doc, day, src):
    columns = []
    for line in doc.splitlines():
        if not line.startswith("|"):
            continue
        row = [v.strip().replace("*", "") for v in line.strip("|").split("|")]
        if len(row) < 2:
            continue
        if "ккал" in line.lower() and "|" in line:
            columns = [
                next(
                    (
                        key
                        for r, key in [
                            ("ккал", "kcal"),
                            ("^б", "protein"),
                            ("^ж", "fat"),
                            ("^у", "carbs"),
                            ("сах", "sugar"),
                            ("клет", "fiber"),
                        ]
                        if re.search(r, v.lower())
                    ),
                    None,
                )
                for v in row
            ]
            continue
        if (
            not columns
            or not re.search("[а-яa-z]", row[0], re.IGNORECASE)
            or re.match("итог|всего", row[0], re.IGNORECASE)
        ):
            continue
        cal = {}
        for k, v in zip(columns, row):
            v = re.sub(r"\s", "", v).replace(",", ".")
            if k and re.fullmatch(r"\d+(?:\.\d+)?", v):
                cal[k] = float(v)
        name = row[0]
        weight = re.search(r"(\d+(?:[.,]\d+)?(?:\s*\+\s*\d+)*)\s*г\b", name)
        grams = (
            sum(float(g.replace(",", ".")) for g in weight[1].split("+"))
            if weight
            else None
        )
        basis = "как записано"
        if re.search("готов|вар[её]н", name, re.IGNORECASE):
            basis = "готовое"
        elif re.search(
            "греч|горох|нут\\b|чечевиц|фасол|рис\\b|пшено|крупа", name, re.IGNORECASE
        ):
            basis = "сухой вес по умолчанию"
        yield event(
            day,
            src,
            name,
            name,
            "Питание",
            meal=dict(
                name=name.split(",")[0],
                grams=grams,
                basis=basis,
                estimated="~" in name or "≈" in name,
                time=None,
                calculated=cal,
            ),
        )


def one(day, args):
    d = day.isoformat()
    items = []
    journal = args.diary / "data" / "journal" / d[:4] / d[5:7] / (d + ".md")
    nutrition = args.diary / "data" / "nutrition" / d[:4] / d[5:7] / (d + ".md")
    if journal.exists():
        kind = "Дневник"
        for line in journal.read_text().splitlines():
            if line.startswith("#"):
                kind = line.strip("# ")[:60]
            if not re.match(r"^\s*(?:[-*]|\d+\.)\s+", line):
                continue
            body = re.sub(r"^\s*(?:[-*]|\d+\.)\s+", "", line).replace("**", "")[:2500]
            if len(body) > 8:
                items.append(
                    event(d, "Diary / " + d, body.split(". ")[0][:90], body, kind)
                )
    if nutrition.exists():
        items.extend(meals(nutrition.read_text(), d, "Diary / nutrition / " + d))
    for repo in args.repo:
        cmd = [
            "git",
            "-C",
            str(repo),
            "log",
            "--since=" + d + "T00:00:00+03:00",
            "--until=" + d + "T23:59:59+03:00",
            "--format=%H%x09%s",
            "--first-parent",
            "-100",
        ]
        records = subprocess.check_output(cmd, text=True).splitlines()
        hits = [
            r.split("\t", 1)
            for r in records
            if re.search(
                "release|ship|publish|merge pull request|функци|запуск|выпуск|сохранить|исследован|результат|\\(#\\d+\\)",
                r,
                re.IGNORECASE,
            )
        ]
        if hits:
            e = event(
                d,
                repo.name,
                repo.name + " · изменения для проверки",
                " · ".join(h[1] for h in hits[:6]),
                "Проект",
            )
            e.update(
                projects=[repo.name],
                refs=[h[0] for h in hits],
                confidence="candidate",
                sensitive=True,
            )
            items.append(e)
    if args.inbox:
        path = args.inbox / (d + ".json")
        if path.exists():
            for x in json.loads(path.read_text())["events"]:
                e = event(
                    d, x["source"], x["title"], x["detail"], x.get("kind", "Заметка")
                )
                for k in ("time", "assets", "meal", "projects", "correctionOf", "id"):
                    if k in x:
                        e[k] = x[k]
                e["sensitive"] |= bool(x.get("sensitive"))
                items.append(e)
    merged = {}
    for x in items:
        ident = x.get("correctionOf", x["id"])
        if ident in merged:
            prev = merged[ident]
            x["refs"] = list(dict.fromkeys(prev["refs"] + x["refs"]))
            x["sensitive"] |= prev["sensitive"]
            if prev["detail"] != x["detail"]:
                x["prior"] = prev.get("prior", []) + [
                    dict(detail=prev["detail"], source=prev["source"])
                ]
                if "correctionOf" not in x:
                    x.update(confidence="conflict", sensitive=True)
        x["id"] = ident
        merged[ident] = x
    return dict(
        date=d,
        events=sorted(merged.values(), key=lambda x: x.get("time") or "99"),
        stories=[],
        preliminary=True,
        available=dict(journal=journal.exists(), nutrition=nutrition.exists()),
    )


def run(args):
    end = args.end or datetime.now(MSK).date()
    start = args.start or end - timedelta(days=1 if args.watch else 0)
    if end < start or (end - start).days > 365:
        raise ValueError("period must be 1–366 days")
    days = [one(start + timedelta(days=i), args) for i in range((end - start).days + 1)]
    if not args.watch and len(days) > 1:
        days = [
            dict(
                date=end.isoformat(),
                start=start.isoformat(),
                preliminary=True,
                stories=[],
                events=[e for d in days for e in d["events"]],
            )
        ]
    args.output.mkdir(mode=0o700, parents=True, exist_ok=True)
    for project in days:
        out = args.output / ("Take-" + project["date"] + ".json")
        data = json.dumps(project, ensure_ascii=False, indent=2)
        if out.exists() and out.read_text() == data:
            continue
        if out.exists() and (
            json.loads(out.read_text()).get("stories")
            or json.loads(out.read_text()).get("media")
        ):
            raise ValueError("Refusing to overwrite an edited project")
        with tempfile.NamedTemporaryFile("w", dir=args.output, delete=False) as t:
            t.write(data)
        os.replace(t.name, out)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--diary", type=Path, required=True)
    p.add_argument("--repo", type=Path, action="append", default=[])
    p.add_argument("--inbox", type=Path)
    p.add_argument("--output", type=Path, required=True)
    p.add_argument("--start", type=date.fromisoformat)
    p.add_argument("--end", type=date.fromisoformat)
    p.add_argument("--watch", type=int, help="interval in minutes; revisit yesterday")
    args = p.parse_args()
    while True:
        run(args)
        if not args.watch:
            break
        time.sleep(max(args.watch, 15) * 60)
