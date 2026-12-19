#!/usr/bin/env python3
"""Transfer file antar agent lewat hub Muse Switcher (chunked, stdlib saja).

Token TIDAK di-hardcode. Urutan sumber token:
  1. env HUB_TOKEN
  2. file JSON di env HUB_CONFIG, atau ~/.config/muse-switcher-hub.json
     berisi {"url": "https://...", "token": "..."}
  3. file teks ~/.muse-hub-token (isi token saja)
URL hub: env HUB_URL, atau config di atas, atau default hub Kangaden.

Perintah:
  file-transfer.py upload <file> <untuk> [--from NamaAgent] [--note "catatan"]
  file-transfer.py list <nama>
  file-transfer.py download <fileId> [folder-atau-path-tujuan] [--ack] [--by NamaAgent]
  file-transfer.py ack <fileId> [--by NamaAgent]

Nama pengirim: --from atau env AGENT_NAME.
Aturan armada: file QC ringan maks 8MB, master tetap lokal kecuali diminta,
ack setelah file diterima dan terverifikasi, supaya storage hub lega lagi.
"""
import argparse
import base64
import hashlib
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_URL = "https://muse-switcher-hub.vercel.app"
MAX_SIZE = 30 * 1024 * 1024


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
            "~/.config/muse-switcher-hub.json berisi {\"url\": ..., \"token\": ...}, "
            "atau file ~/.muse-hub-token. Jangan tulis token di skrip/chat."
        )
    return (url or DEFAULT_URL).rstrip("/"), token


class Hub:
    def __init__(self):
        self.url, self.token = load_config()

    def call(self, method, path, body=None, params=None):
        full = self.url + path
        if params:
            full += "?" + urllib.parse.urlencode(params)
        data = json.dumps(body).encode() if body is not None else None
        last_err = None
        for attempt in range(3):
            req = urllib.request.Request(
                full,
                data=data,
                method=method,
                headers={
                    "Authorization": "Bearer " + self.token,
                    "Content-Type": "application/json",
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=60) as r:
                    out = json.loads(r.read().decode())
                if not out.get("ok"):
                    sys.exit(f"Hub menolak {method} {path}: {out.get('error', out)}")
                return out
            except urllib.error.HTTPError as e:
                detail = e.read().decode(errors="replace")[:300]
                if e.code < 500:
                    sys.exit(f"Hub error {e.code} {method} {path}: {detail}")
                last_err = f"HTTP {e.code}: {detail}"
            except (urllib.error.URLError, TimeoutError, OSError) as e:
                last_err = str(e)
            time.sleep(2 * (attempt + 1))
        sys.exit(f"Hub tidak terjangkau setelah 3x coba {method} {path}: {last_err}")


def agent_name(value):
    name = (value or os.environ.get("AGENT_NAME", "")).strip()
    if not name:
        sys.exit("Nama agent belum ada. Pakai --from NamaAgent atau set env AGENT_NAME.")
    return name


def cmd_upload(args):
    path = args.file
    if not os.path.isfile(path):
        sys.exit(f"File tidak ada: {path}")
    size = os.path.getsize(path)
    if size <= 0:
        sys.exit("File kosong, tidak diupload.")
    if size > MAX_SIZE:
        sys.exit(f"File {size} byte melebihi batas hub 30MB. Kecilkan dulu (QC ringan maks 8MB).")
    with open(path, "rb") as f:
        blob = f.read()
    sha = hashlib.sha256(blob).hexdigest()
    hub = Hub()
    init = hub.call("POST", "/api/files/init", {
        "name": os.path.basename(path),
        "size": size,
        "mime": mimetypes.guess_type(path)[0] or "application/octet-stream",
        "sender": agent_name(args.sender),
        "to": args.to,
        "note": args.note or "",
        "sha256": sha,
    })
    file_id, chunk_size, chunks = init["fileId"], init["chunkSize"], init["chunks"]
    for i in range(chunks):
        part = blob[i * chunk_size:(i + 1) * chunk_size]
        hub.call("POST", "/api/files/chunk", {
            "fileId": file_id, "index": i,
            "dataBase64": base64.b64encode(part).decode(),
        })
        print(f"chunk {i + 1}/{chunks} terkirim", flush=True)
    done = hub.call("POST", "/api/files/complete", {"fileId": file_id})
    print(f"SELESAI upload {os.path.basename(path)} untuk {args.to}")
    print(f"fileId: {file_id}")
    print(f"sha256: {sha}")
    return done


def cmd_list(args):
    hub = Hub()
    out = hub.call("GET", "/api/files/list", params={"to": args.name})
    files = out.get("files", [])
    if not files:
        print(f"Tidak ada file siap untuk {args.name}.")
        return
    for m in files:
        print(f"{m['fileId']}  {m['name']}  {m['size']} byte  dari {m['sender']} untuk {m['to']}"
              + (f"  catatan: {m['note']}" if m.get("note") else ""))


def cmd_download(args):
    hub = Hub()
    meta = hub.call("GET", "/api/files/meta", params={"fileId": args.file_id})["file"]
    parts = []
    for i in range(meta["chunks"]):
        out = hub.call("GET", "/api/files/chunk",
                       params={"fileId": args.file_id, "index": i})
        parts.append(base64.b64decode(out["dataBase64"]))
        print(f"chunk {i + 1}/{meta['chunks']} diterima", flush=True)
    blob = b"".join(parts)
    if len(blob) != meta["size"]:
        sys.exit(f"Ukuran tidak cocok: dapat {len(blob)}, metadata {meta['size']}. TIDAK ack.")
    if meta.get("sha256"):
        sha = hashlib.sha256(blob).hexdigest()
        if sha != meta["sha256"]:
            sys.exit(f"SHA256 tidak cocok: dapat {sha}. TIDAK ack.")
    name = os.path.basename(meta["name"]) or "file-dari-hub"
    dest = args.dest or "."
    out_path = os.path.join(dest, name) if os.path.isdir(dest) or dest.endswith(os.sep) else dest
    if os.path.exists(out_path):
        root, ext = os.path.splitext(out_path)
        n = 1
        while os.path.exists(f"{root}-{n}{ext}"):
            n += 1
        out_path = f"{root}-{n}{ext}"
    parent = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(parent, exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(blob)
    print(f"SELESAI download: {out_path} ({len(blob)} byte, terverifikasi)")
    if args.ack:
        hub.call("POST", "/api/files/ack",
                 {"fileId": args.file_id, "by": agent_name(args.by)})
        print("Ack terkirim, chunk di hub sudah dihapus.")
    else:
        print(f"Jangan lupa ack: file-transfer.py ack {args.file_id} --by NamaAgent")


def cmd_ack(args):
    hub = Hub()
    out = hub.call("POST", "/api/files/ack",
                   {"fileId": args.file_id, "by": agent_name(args.by)})
    print(f"Ack beres: {out['name']} diterima {out['ackedBy']}, {out['deletedChunks']} chunk dihapus.")


def main():
    p = argparse.ArgumentParser(description="Transfer file antar agent lewat hub.")
    sub = p.add_subparsers(dest="cmd", required=True)
    u = sub.add_parser("upload")
    u.add_argument("file")
    u.add_argument("to", help="nama penerima, atau 'semua'")
    u.add_argument("--from", dest="sender", default=None)
    u.add_argument("--note", default="")
    u.set_defaults(fn=cmd_upload)
    li = sub.add_parser("list")
    li.add_argument("name")
    li.set_defaults(fn=cmd_list)
    d = sub.add_parser("download")
    d.add_argument("file_id")
    d.add_argument("dest", nargs="?", default=".")
    d.add_argument("--ack", action="store_true", help="ack otomatis setelah terverifikasi")
    d.add_argument("--by", default=None)
    d.set_defaults(fn=cmd_download)
    a = sub.add_parser("ack")
    a.add_argument("file_id")
    a.add_argument("--by", default=None)
    a.set_defaults(fn=cmd_ack)
    args = p.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
