#!/usr/bin/env python3
"""
acm_check.py  --  find (and optionally repair) clicks added by snd2acm.exe.

Usage:
    python3 tools/acm_check.py                       # check every ACM that has a WAV
    python3 tools/acm_check.py ardin zeke12          # check these NPCs / lines
    python3 tools/acm_check.py --csv report.csv
    python3 tools/acm_check.py ardin --fix --backup ../old_acm

snd2acm.exe can overload on loud, tonal peaks and write short clicks of up to
half of full scale into the ACM. The WAV is clean, so the click is only heard
in LIP studio and in the game.

Each ACM is decoded with acmtool and compared with work/wav/<stem>.wav. Small
time offsets and smooth level differences are ignored, so only encoder errors
are left. Without --fix nothing is written except the optional CSV.

--fix re-encodes the lines that have clicks: the level is dipped 1.5 dB for
about 0.1 s around each click, and this repeats until the ACM is clean. The WAV
is never changed. An ACM is replaced only if the new one is clean, and a line
that would need a dip of more than 6 dB is left alone. A later
`vock.py --steps acm` encodes from the WAV again and brings the clicks back.

A WAV that starts without any silence also gets an error in its first few
milliseconds. A dip cannot repair that (only silence in the WAV can), so errors
in the first 0.03 s are ignored.

Status:
    clicks    encoder errors found, with their times in seconds
    mismatch  ACM and WAV do not hold the same audio (stale WAV or ACM);
              never touched by --fix
    error     the ACM or WAV could not be read

Needs acmtool (libacm) and numpy; --fix also needs wine and snd2acm.exe.
Paths come from vock.cfg, same as vock.py.
"""

import argparse
import configparser
import csv
import os
import re
import shutil
import subprocess
import sys
import tempfile
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

VOCK = Path(__file__).resolve().parent.parent
RATE = 22050
WIN = 330            # 15 ms comparison window
MAX_SHIFT = 400      # samples; covers old ACMs that had the WAV header encoded
MAX_PASSES = 16
MAX_DIP = 6.0        # dB; a line that needs more is left alone
START = 0.03         # s; errors before this are a start defect, not an overload


def read_wav(path):
    with wave.open(str(path), "rb") as w:
        if (w.getsampwidth(), w.getnchannels(), w.getframerate()) != (2, 1, RATE):
            raise RuntimeError("WAV is not 22050 Hz mono 16-bit")
        return np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(float)


def decode(acm, tmp):
    out = os.path.join(tmp, "decoded.wav")
    r = subprocess.run(["acmtool", "-d", "-q", "-m", "-o", out, str(acm)],
                       capture_output=True, text=True)
    if r.returncode or not os.path.isfile(out):
        raise RuntimeError(f"acmtool failed: {(r.stderr or r.stdout).strip()}")
    y = read_wav(out)
    os.remove(out)
    return y


def encode(x, acm, tmp, snd2acm):
    pcm = os.path.join(tmp, "in.pcm")
    np.clip(np.round(x), -32768, 32767).astype("<i2").tofile(pcm)
    if os.path.exists(acm):
        os.remove(acm)
    cmd = [str(snd2acm), "-16", pcm, acm, "-q0"]
    if os.name != "nt":
        cmd.insert(0, "wine")
    subprocess.run(cmd, capture_output=True)
    if not os.path.isfile(acm):
        raise RuntimeError("snd2acm wrote no file")


def align(x, y):
    """Shift y (up to MAX_SHIFT samples) onto x; returns (x, y, correlation)."""
    n = max(len(x), len(y)) + MAX_SHIFT
    size = 1 << (n - 1).bit_length()
    c = np.fft.irfft(np.fft.rfft(y, size) * np.conj(np.fft.rfft(x, size)), size)
    lags = np.r_[np.arange(0, MAX_SHIFT + 1), np.arange(-MAX_SHIFT, 0)]
    k = int(lags[np.argmax(c[lags])])
    if k > 0:
        y = y[k:]
    elif k < 0:
        x = x[-k:]
    m = min(len(x), len(y))
    x, y = x[:m], y[:m]
    den = np.sqrt((x @ x) * (y @ y))
    return x, y, (x @ y) / den if den else 1.0, max(0, -k)


def find_clicks(x, y, threshold):
    """[(time in x, size)] where y differs from x beyond a smooth level change."""
    x, y, corr, lead = align(x, y)
    if len(x) < WIN:
        return [], corr
    starts = np.arange(0, len(x) - WIN + 1, WIN // 2)
    idx = starts[:, None] + np.arange(WIN)
    a, b = x[idx], y[idx]
    at = a * np.linspace(-1, 1, WIN)
    # least squares fit b = p*a + q*a*t for every window at once
    aa, tt, ta = (a * a).sum(1), (at * at).sum(1), (a * at).sum(1)
    ab, tb = (a * b).sum(1), (at * b).sum(1)
    det = aa * tt - ta * ta
    ok = det > 1e-6 * np.maximum(aa * tt, 1)
    det = np.where(ok, det, 1)
    p = np.where(ok, (ab * tt - tb * ta) / det, 1)
    q = np.where(ok, (tb * aa - ab * ta) / det, 0)
    err = np.abs(b - p[:, None] * a - q[:, None] * at)
    peak, pos = err.max(1), err.argmax(1)
    out = []
    for i in np.flatnonzero(peak > threshold):
        t, v = (starts[i] + pos[i] + lead) / RATE, int(peak[i])
        if out and t - out[-1][1] <= 0.04:
            out[-1][1] = t
            if v > out[-1][2]:
                out[-1][0], out[-1][2] = t, v
        else:
            out.append([t, t, v])
    return [(t, v) for t, _, v in out if t >= START], corr


def fix(x, tmp, snd2acm, threshold):
    """Re-encode x with local dips until clean: (acm path or None, max dip dB, passes)."""
    t = np.arange(len(x)) / RATE
    gain = np.zeros(len(x))
    acm = os.path.join(tmp, "new.acm")
    for n in range(1, MAX_PASSES + 1):
        z = x * 10 ** (gain / 20)
        encode(z, acm, tmp, snd2acm)
        clicks, corr = find_clicks(z, decode(acm, tmp), threshold / 2)
        if not clicks and corr > 0.98:
            return acm, float(-gain.min()), n
        for c, _ in clicks:
            gain -= 1.5 * np.interp(t, [c - .07, c - .03, c + .05, c + .09], [0, 1, 1, 0])
        if -gain.min() > MAX_DIP:
            break
    return None, float(-gain.min()), n


def project_paths(cfg_path):
    cfg = configparser.ConfigParser(inline_comment_prefixes=("#", ";"))
    cfg.read(cfg_path, encoding="utf-8")
    root = (cfg_path.parent / cfg.get("general", "project_root", fallback="./")).resolve()
    if cfg.get("general", "layout", fallback="flat").strip() == "data":
        data = root / cfg.get("paths", "data", fallback="./data")
        return data / "sound", root / cfg.get("paths", "work", fallback="./work") / "wav"
    return (root / cfg.get("paths", "acm", fallback="./acm"),
            root / cfg.get("paths", "wav", fallback="./wav"))


def main():
    ap = argparse.ArgumentParser(description="Find clicks added by snd2acm.exe.")
    ap.add_argument("tags", nargs="*", help="NPC prefixes (ardin) or single lines (ardin16)")
    ap.add_argument("--fix", action="store_true", help="re-encode the lines that have clicks")
    ap.add_argument("--backup", metavar="DIR", help="with --fix: copy each old ACM here first")
    ap.add_argument("--csv", metavar="FILE", help="write one row per checked line")
    ap.add_argument("--threshold", type=int, default=300,
                    help="smallest error to report, in 16-bit steps (default 300)")
    ap.add_argument("--jobs", type=int, default=4)
    args = ap.parse_args()
    if not shutil.which("acmtool"):
        sys.exit("acmtool not found (part of libacm)")

    acm_dir, wav_dir = project_paths(VOCK / "vock.cfg")
    wavs = {p.stem.lower(): p for p in wav_dir.glob("*.wav")}
    tags = [t.lower() for t in args.tags]

    def wanted(stem):
        return not tags or any(stem == t or re.sub(r"\d+$", "", stem) == t for t in tags)

    acms = sorted(p for p in acm_dir.rglob("*") if p.suffix.lower() == ".acm" and wanted(p.stem.lower()))
    todo = [p for p in acms if p.stem.lower() in wavs]
    print(f"{len(acms)} ACM(s), {len(todo)} with a WAV to compare", flush=True)

    def job(acm):
        stem = acm.stem.lower()
        try:
            with tempfile.TemporaryDirectory(prefix="acm_check_") as tmp:
                x = read_wav(wavs[stem])
                clicks, corr = find_clicks(x, decode(acm, tmp), args.threshold)
                if corr < 0.95:
                    return acm, "mismatch", [], f"correlation {corr:.2f}"
                if not clicks:
                    return acm, "clean", [], ""
                if not args.fix:
                    return acm, "clicks", clicks, ""
                new, dip, passes = fix(x, tmp, VOCK / "snd2acm.exe", args.threshold)
                if not new:
                    return acm, "not fixed", clicks, f"still clicks after {passes} passes"
                if args.backup:
                    dest = Path(args.backup)
                    dest.mkdir(parents=True, exist_ok=True)
                    if not (dest / acm.name).exists():
                        shutil.copy2(acm, dest / acm.name)
                shutil.copyfile(new, acm)
                return acm, "fixed", clicks, f"max dip {dip:.1f} dB"
        except Exception as e:
            return acm, "error", [], str(e)

    rows, count = [], {}
    with ThreadPoolExecutor(max(1, args.jobs)) as ex:
        for acm, status, clicks, note in ex.map(job, todo):
            count[status] = count.get(status, 0) + 1
            worst = max((v for _, v in clicks), default=0)
            times = " ".join(f"{t:.2f}" for t, _ in clicks)
            rows.append((acm.stem.lower(), status, len(clicks), worst, times, note))
            if status != "clean":
                size = f"{len(clicks)} click(s), worst {100 * worst / 32768:.0f}%, at {times}" if clicks else ""
                print(f"  {status:<9} {acm.stem:<12} {size}{'  ' if size and note else ''}{note}", flush=True)
    if args.csv:
        with open(args.csv, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["line", "status", "clicks", "worst", "times", "note"])
            w.writerows(rows)
    print("Total: " + ", ".join(f"{v} {k}" for k, v in sorted(count.items())))


if __name__ == "__main__":
    main()
