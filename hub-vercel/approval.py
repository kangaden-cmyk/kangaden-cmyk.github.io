#!/usr/bin/env python3
"""Pusat tap approval armada lewat hub Muse Switcher (stdlib saja).

Token TIDAK di-hardcode. Sumber token sama seperti file-transfer.py:
env HUB_TOKEN, atau ~/.config/muse-switcher-hub.json, atau ~/.muse-hub-token.
URL hub: env HUB_URL atau config, default hub Kangaden.

Perintah:
  approval.py add <agent> <title> [detail] [--kind jenis]
  approval.py list
  approval.py done <id> [--by nama]

Ingat jujur: ini daftar antrean terpusat. Kartu approval Muse per akun,
tap tetap di slot agent yang bersangkutan, tidak bisa ditap dari hub.
Agent yang kena kartu approval WAJIB add saat itu juga dengan judul jelas.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_URL = "https://muse-switcher-hub.vercel.app"


def load_config():
    url = os.environ.get("HUB_URL", "").strip()
    token = os.environ.get("HUB_TOKEN", "").strip()
    cfg_path = os.environ.get("HUB_CONFIG", "").strip() or os.path.expanduser(
        "~/.config/muse-switcher-hub.json"
    )
    if (not url or not token) and os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            url = url or str(cfg.get("url", "")).strip()
            token = token or str(cfg.get("token", "")).strip()
        except (OSError, ValueError) as e:
            sys.exit(f"Config hub tidak terbaca ({cfg_path}): {e}")
    if not token:
        token_file = os.path.expanduser("~/.muse-hub-token")
        if os.path.isfile(token_file):
            with open(token_file, "r", encoding="utf-8") as f:
                token = f.read().strip()
    if not token:
        sys.exit(
            "Token hub belum ada. Set env HUB_TOKEN, atau buat "
            "~/.config/muse-switcher-hub.json, atau file ~/.muse-hub-token. "
            "Jangan tulis token di skrip/chat."
        )
    return (url or DEFAULT_URL).rstrip("/"), token


def api(method, path, body=None):
    url, token = load_config()
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read().decode()).get("error", "")
        except Exception:
            detail = ""
        sys.exit(f"Hub menolak ({e.code}): {detail or e.reason}")
    except urllib.error.URLError as e:
        sys.exit(f"Hub tidak terjangkau: {e.reason}")


def main():
    p = argparse.ArgumentParser(description="Pusat tap approval armada")
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("add")
    a.add_argument("agent")
    a.add_argument("title")
    a.add_argument("detail", nargs="?", default="")
    a.add_argument("--kind", default="")
    sub.add_parser("list")
    d = sub.add_parser("done")
    d.add_argument("id")
    d.add_argument("--by", default="Kangaden")
    args = p.parse_args()

    if args.cmd == "add":
        r = api("POST", "/api/approvals", {
            "agent": args.agent, "title": args.title,
            "detail": args.detail, "kind": args.kind,
        })
        e = r["approval"]
        print(("SUDAH ADA (dedupe)" if r.get("deduped") else "TERDAFTAR")
              + f": {e['agent']}: {e['title']}")
        print("id:", e["id"])
    elif args.cmd == "list":
        r = api("GET", "/api/approvals")
        if not r["pending"]:
            print("Tidak ada approval menunggu.")
        for e in r["pending"]:
            print(f"PENDING {e['id']}  {e['agent']}: {e['title']}"
                  + (f"  ({e['detail']})" if e.get("detail") else ""))
        for e in r["done"]:
            print(f"SELESAI {e['id']}  {e['agent']}: {e['title']}")
    elif args.cmd == "done":
        r = api("POST", "/api/approvals/done", {"id": args.id, "by": args.by})
        e = r["approval"]
        print(("SUDAH SELESAI" if r.get("alreadyDone") else "SELESAI")
              + f": {e['agent']}: {e['title']}")


if __name__ == "__main__":
    main()
