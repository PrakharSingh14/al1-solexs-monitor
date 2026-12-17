#!/usr/bin/env python3
"""Preprocess Aditya-L1 SoLEXS Level-1 zip archives into web-ready JSON files.

Outputs inside --out-dir (default: Portal/data):
  - coverage.json          Daily catalog & GTI coverage metrics across all dates
  - 1m/YYYYMMDD.json       1-minute binned lightcurves + GTI / gap intervals
  - 1s/YYYYMMDD.json       Compact 1-second cadence lightcurves (lazy-loaded on zoom)
  - goes/YYYYMMDD.json     Optional GOES XRS 1-min flux (populated when --fetch-goes is used)
"""

from __future__ import annotations

import argparse
import concurrent.futures
import csv
import ctypes
import datetime as dt
import gzip
import io
import json
import os
import re
import tempfile
import threading
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

import numpy as np

FITS_DTYPES = {
    "D": ">f8",
    "E": ">f4",
    "J": ">i4",
    "I": ">i2",
    "K": ">i8",
    "B": "u1",
}

ISSDC_L1_BASE_URL = "https://data.issdc.gov.in/al1/data/solexs/level1/"
SWPC_XRAYS_7D_URL = "https://services.swpc.noaa.gov/json/goes/primary/xrays-7-day.json"
NCEI_GOES_BASE = "https://data.ngdc.noaa.gov/platforms/solar-space-observing-satellites/goes"
NCEI_HAPI_BASE = "https://www.ncei.noaa.gov/cloud-access/space-weather-portal/api/v1/hapi"
CDAWEB_HAPI_BASE = "https://cdaweb.gsfc.nasa.gov/hapi"
J2000_UNIX_OFFSET = 946728000.0  # 2000-01-01T12:00:00Z


def parse_fits_hdus(raw_bytes: bytes) -> list[tuple[dict[str, str], bytes]]:
    """Parse FITS headers and binary data blocks without external dependencies."""
    pos = 0
    hdus: list[tuple[dict[str, str], bytes]] = []
    n_total = len(raw_bytes)
    while pos < n_total:
        hdr: dict[str, str] = {}
        while pos < n_total:
            block = raw_bytes[pos : pos + 2880].decode("ascii", errors="replace")
            pos += 2880
            found_end = False
            for i in range(0, 2880, 80):
                card = block[i : i + 80]
                if card.startswith("END     "):
                    found_end = True
                    break
                if "=" in card[:10]:
                    key = card[:8].strip()
                    val = card[10:].split("/")[0].strip().strip("'").strip()
                    hdr[key] = val
            if found_end:
                break

        naxis = int(hdr.get("NAXIS", 0))
        bitpix = int(hdr.get("BITPIX", 8))
        data = b""
        if naxis > 0:
            dims = [int(hdr.get(f"NAXIS{i}", 0)) for i in range(1, naxis + 1)]
            nbytes = abs(bitpix) // 8
            for dim in dims:
                nbytes *= dim
            nbytes = (nbytes + int(hdr.get("PCOUNT", 0))) * int(hdr.get("GCOUNT", 1))
            data = raw_bytes[pos : pos + nbytes]
            pos += ((nbytes + 2879) // 2880) * 2880
        hdus.append((hdr, data))
    return hdus


def read_bintable_cols(hdr: dict[str, str], data: bytes) -> dict[str, np.ndarray]:
    """Read scalar columns from a FITS BINTABLE extension using vectorized numpy."""
    nrows = int(hdr.get("NAXIS2", 0))
    tfields = int(hdr.get("TFIELDS", 0))
    fields = []
    for i in range(1, tfields + 1):
        name = hdr.get(f"TTYPE{i}", f"COL{i}")
        tform = hdr.get(f"TFORM{i}", "D").strip()
        if tform not in FITS_DTYPES:
            raise ValueError(f"Unsupported FITS TFORM {tform!r} for column {name!r}")
        fields.append((name, FITS_DTYPES[tform]))

    if nrows == 0:
        return {name: np.empty(0, dtype=np.float64) for name, _ in fields}

    rec_dtype = np.dtype(fields)
    arr = np.frombuffer(data, dtype=rec_dtype, count=nrows)
    return {name: arr[name].astype(np.float64) for name, _ in fields}


def compute_in_gti_mask(t: np.ndarray, gs: np.ndarray, ge: np.ndarray) -> np.ndarray:
    """Return boolean mask of timestamps falling inside any [start, stop] GTI."""
    in_gti = np.zeros(len(t), dtype=bool)
    for s, e in zip(gs, ge):
        in_gti |= (t >= s) & (t <= e)
    return in_gti


def compute_out_of_gti_intervals(
    day_start: float, day_end: float, gs: np.ndarray, ge: np.ndarray
) -> list[list[float]]:
    """Compute complement intervals within [day_start, day_end] outside all GTIs."""
    if len(gs) == 0:
        return [[day_start, day_end]]

    intervals = sorted((max(day_start, float(s)), min(day_end, float(e))) for s, e in zip(gs, ge))
    merged: list[tuple[float, float]] = []
    for s, e in intervals:
        if e <= s:
            continue
        if not merged or s > merged[-1][1]:
            merged.append((s, e))
        else:
            merged[-1] = (merged[-1][0], max(merged[-1][1], e))

    gaps: list[list[float]] = []
    cursor = day_start
    for s, e in merged:
        if s > cursor:
            gaps.append([round(cursor, 3), round(s, 3)])
        cursor = max(cursor, e)
    if cursor < day_end:
        gaps.append([round(cursor, 3), round(day_end, 3)])
    return gaps


def rebin_1min(
    day_start: float, t: np.ndarray, counts: np.ndarray, in_gti: np.ndarray
) -> dict[str, Any]:
    """Bin 1-s counts into fixed 1440 1-minute UTC bins across the day."""
    n_bins = 1440
    bin_centers = [int(day_start + i * 60 + 30) for i in range(n_bins)]
    mean_cps: list[float | None] = [None] * n_bins
    max_cps: list[float | None] = [None] * n_bins
    valid_sec: list[int] = [0] * n_bins

    idx = np.floor((t - day_start) / 60.0).astype(int)
    valid = in_gti & np.isfinite(counts) & (idx >= 0) & (idx < n_bins)

    if np.any(valid):
        v_idx = idx[valid]
        v_cnt = counts[valid]
        sums = np.bincount(v_idx, weights=v_cnt, minlength=n_bins)
        cnts = np.bincount(v_idx, minlength=n_bins)
        # Compute per-minute max using ufunc.at
        max_arr = np.full(n_bins, -np.inf, dtype=np.float64)
        np.maximum.at(max_arr, v_idx, v_cnt)

        for i in range(n_bins):
            n_v = int(cnts[i])
            valid_sec[i] = n_v
            if n_v > 0:
                mean_cps[i] = round(float(sums[i] / n_v), 2)
                max_cps[i] = round(float(max_arr[i]), 2)

    return {
        "t": bin_centers,
        "mean": mean_cps,
        "max": max_cps,
        "valid_s": valid_sec,
    }


def extract_detector_data(
    zf: zipfile.ZipFile, names: list[str], det: str, day_start: float, day_end: float
) -> dict[str, Any]:
    """Extract lightcurve + GTI metadata for one detector (SDD1 or SDD2)."""
    lc_matches = [n for n in names if f"/{det}/" in n and n.endswith(".lc.gz")]
    gti_matches = [n for n in names if f"/{det}/" in n and n.endswith(".gti.gz")]

    if not gti_matches and not lc_matches:
        return {"available": False, "exposure_s": 0.0}

    gti_hdr: dict[str, str] = {}
    gs = np.empty(0, dtype=np.float64)
    ge = np.empty(0, dtype=np.float64)
    if gti_matches:
        gti_hdr, gti_data = parse_fits_hdus(gzip.decompress(zf.read(gti_matches[0])))[1]
        gti_cols = read_bintable_cols(gti_hdr, gti_data)
        gs = gti_cols.get("START", np.empty(0, dtype=np.float64))
        ge = gti_cols.get("STOP", np.empty(0, dtype=np.float64))

    exposure_s = float(gti_hdr.get("EXPOSURE", 0.0))
    if not lc_matches:
        return {
            "available": False,
            "exposure_s": round(exposure_s, 2),
            "gti_intervals": len(gs),
        }

    lc_hdr, lc_data = parse_fits_hdus(gzip.decompress(zf.read(lc_matches[0])))[1]
    lc_cols = read_bintable_cols(lc_hdr, lc_data)
    t = lc_cols["TIME"]
    c = lc_cols["COUNTS"]

    in_gti = compute_in_gti_mask(t, gs, ge)
    binned_1m = rebin_1min(day_start, t, c, in_gti)
    gaps = compute_out_of_gti_intervals(day_start, day_end, gs, ge)

    valid_vals = c[in_gti & np.isfinite(c)]
    max_1s = float(np.max(valid_vals)) if len(valid_vals) else 0.0
    max_1s_idx = int(np.argmax(np.where(in_gti & np.isfinite(c), c, -1.0))) if len(valid_vals) else 0
    max_1s_t = float(t[max_1s_idx]) if len(valid_vals) else day_start

    valid_1m = [(i, v) for i, v in enumerate(binned_1m["mean"]) if v is not None]
    if valid_1m:
        best_1m_i, max_1m = max(valid_1m, key=lambda kv: kv[1])
        max_1m_t = binned_1m["t"][best_1m_i]
    else:
        max_1m = 0.0
        max_1m_t = int(day_start)

    # Compact 1-s representation on uniform 1-s grid
    n_sec = 86400
    counts_1s: list[float | int | None] = [None] * n_sec
    sec_idx = np.round(t - day_start).astype(int)
    good_1s = (sec_idx >= 0) & (sec_idx < n_sec) & in_gti & np.isfinite(c)
    for si, val in zip(sec_idx[good_1s], c[good_1s]):
        ival = int(round(float(val)))
        counts_1s[int(si)] = ival if abs(float(val) - ival) < 1e-6 else round(float(val), 2)

    total_samples = len(t)
    in_gti_samples = int(np.sum(in_gti))
    gti_pct = round(100.0 * in_gti_samples / 86400.0, 3)

    return {
        "available": True,
        "exposure_s": round(exposure_s, 2),
        "gti_intervals": len(gs),
        "total_samples": total_samples,
        "in_gti_samples": in_gti_samples,
        "out_gti_samples": max(0, 86400 - in_gti_samples),
        "gti_pct": gti_pct,
        "max_1m_cps": round(float(max_1m), 2),
        "max_1m_t": int(max_1m_t),
        "max_1s_cps": round(max_1s, 2),
        "max_1s_t": int(round(max_1s_t)),
        "gti": [[round(float(s), 2), round(float(e), 2)] for s, e in zip(gs, ge)],
        "gaps": gaps,
        "series_1m": binned_1m,
        "series_1s": {
            "t0": int(day_start),
            "dt": 1,
            "counts": counts_1s,
        },
    }


def process_zip_file(
    zf: zipfile.ZipFile, zip_name: str, issdc_url: str, out_dir: Path
) -> dict[str, Any]:
    """Process an opened SoLEXS Level-1 ZipFile into 1m + 1s JSON outputs."""
    m = re.search(r"AL1_SLX_L1_(\d{8})_(v[\d.]+)\.zip$", zip_name)
    if not m:
        raise ValueError(f"Unexpected SoLEXS zip filename: {zip_name}")
    date_str, version = m.group(1), m.group(2)
    day_dt = dt.datetime.strptime(date_str, "%Y%m%d").replace(tzinfo=dt.timezone.utc)
    day_start = day_dt.timestamp()
    day_end = day_start + 86400.0

    names = zf.namelist()
    det_results = {
        det: extract_detector_data(zf, names, det, day_start, day_end)
        for det in ("SDD2", "SDD1")
    }

    active_dets = [d for d, r in det_results.items() if r.get("available")]
    primary_det = "SDD2" if det_results["SDD2"].get("available") else (active_dets[0] if active_dets else None)

    payload_1m: dict[str, Any] = {
        "date": day_dt.strftime("%Y-%m-%d"),
        "date_compact": date_str,
        "version": version,
        "source_zip": zip_name,
        "issdc_url": issdc_url,
        "day_start": int(day_start),
        "active_detectors": active_dets,
        "detectors": {},
    }
    payload_1s: dict[str, Any] = {
        "date": day_dt.strftime("%Y-%m-%d"),
        "date_compact": date_str,
        "day_start": int(day_start),
        "detectors": {},
    }

    for det, res in det_results.items():
        if res.get("available"):
            payload_1m["detectors"][det] = {
                "available": True,
                "exposure_s": res["exposure_s"],
                "gti_intervals": res["gti_intervals"],
                "in_gti_samples": res["in_gti_samples"],
                "out_gti_samples": res["out_gti_samples"],
                "gti_pct": res["gti_pct"],
                "max_1m_cps": res["max_1m_cps"],
                "max_1m_t": res["max_1m_t"],
                "max_1s_cps": res["max_1s_cps"],
                "max_1s_t": res["max_1s_t"],
                "gti": res["gti"],
                "gaps": res["gaps"],
                "series": res["series_1m"],
            }
            payload_1s["detectors"][det] = res["series_1s"]
        else:
            payload_1m["detectors"][det] = {
                "available": False,
                "exposure_s": res.get("exposure_s", 0.0),
                "gti_intervals": res.get("gti_intervals", 0),
            }

    dir_1m = out_dir / "1m"
    dir_1s = out_dir / "1s"
    dir_1m.mkdir(parents=True, exist_ok=True)
    dir_1s.mkdir(parents=True, exist_ok=True)

    with open(dir_1m / f"{date_str}.json", "w", encoding="utf-8") as f:
        json.dump(payload_1m, f, separators=(",", ":"))
    with open(dir_1s / f"{date_str}.json", "w", encoding="utf-8") as f:
        json.dump(payload_1s, f, separators=(",", ":"))

    primary_info = det_results[primary_det] if primary_det else {}
    return {
        "date": day_dt.strftime("%Y-%m-%d"),
        "date_compact": date_str,
        "version": version,
        "source_zip": zip_name,
        "issdc_url": issdc_url,
        "active_detectors": active_dets,
        "primary_detector": primary_det,
        "sdd2_exposure_s": det_results["SDD2"].get("exposure_s", 0.0),
        "sdd1_exposure_s": det_results["SDD1"].get("exposure_s", 0.0),
        "gti_pct": primary_info.get("gti_pct", 0.0),
        "gti_intervals": primary_info.get("gti_intervals", 0),
        "out_gti_samples": primary_info.get("out_gti_samples", 86400),
        "max_1m_cps": primary_info.get("max_1m_cps"),
        "max_1m_t": primary_info.get("max_1m_t"),
        "max_1s_cps": primary_info.get("max_1s_cps"),
        "max_1s_t": primary_info.get("max_1s_t"),
    }


def process_zip_archive(zip_path: Path, out_dir: Path) -> dict[str, Any]:
    """Process one local AL1_SLX_L1_YYYYMMDD_v*.zip archive into 1m + 1s JSON outputs."""
    yr, mo = zip_path.name[11:15], zip_path.name[15:17]
    guess_url = f"{ISSDC_L1_BASE_URL}{yr}/{mo}/N00_0000/{zip_path.name}"
    with zipfile.ZipFile(zip_path) as zf:
        return process_zip_file(zf, zip_path.name, guess_url, out_dir)


class HttpRangeFile(io.RawIOBase):
    """Seekable file-like wrapper over HTTP Range requests so zipfile reads only .lc/.gti entries."""

    def __init__(self, url: str, timeout: int = 25) -> None:
        self.url = url
        self.timeout = timeout
        head_req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "SoLEXS-Quicklook/0.1"})
        with urllib.request.urlopen(head_req, timeout=timeout) as resp:
            self.size = int(resp.headers["Content-Length"])
            self.accept_ranges = resp.headers.get("Accept-Ranges", "").lower() == "bytes"
        if not self.accept_ranges:
            raise RuntimeError(f"Server does not advertise Accept-Ranges: bytes for {url}")
        self.pos = 0
        self.bytes_fetched = 0
        # Pre-fetch last 64 KB (End-of-Central-Directory + Central Directory)
        self.tail_start = max(0, self.size - 65536)
        self._tail = self._fetch_range(self.tail_start, self.size - 1)

    def _fetch_range(self, start: int, end: int) -> bytes:
        req = urllib.request.Request(
            self.url,
            headers={
                "User-Agent": "SoLEXS-Quicklook/0.1",
                "Range": f"bytes={start}-{end}",
            },
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            chunk = resp.read()
        self.bytes_fetched += len(chunk)
        return chunk

    def seekable(self) -> bool:
        return True

    def readable(self) -> bool:
        return True

    def tell(self) -> int:
        return self.pos

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        if whence == io.SEEK_SET:
            self.pos = offset
        elif whence == io.SEEK_CUR:
            self.pos += offset
        elif whence == io.SEEK_END:
            self.pos = self.size + offset
        else:
            raise ValueError(f"Unsupported whence: {whence}")
        self.pos = max(0, min(self.size, self.pos))
        return self.pos

    def read(self, size: int = -1) -> bytes:
        if self.pos >= self.size:
            return b""
        n = (self.size - self.pos) if size is None or size < 0 else min(size, self.size - self.pos)
        if n <= 0:
            return b""
        end = self.pos + n - 1
        if self.pos >= self.tail_start:
            s0 = self.pos - self.tail_start
            data = self._tail[s0 : s0 + n]
        else:
            data = self._fetch_range(self.pos, end)
        self.pos += len(data)
        return data


def _extract_dir_links(html: str) -> list[str]:
    return [
        x
        for x in re.findall(r'href="([^"]+)"', html)
        if not x.startswith("..") and not x.startswith("/") and not x.startswith("?") and not x.startswith("#")
    ]


def discover_issdc_zips(
    years: set[str] | None = None, months: set[str] | None = None
) -> tuple[list[tuple[str, str, str]], list[str]]:
    """Crawl ISSDC SoLEXS L1 year/month directories and return (latest zips per date, crawled YYYY-MMs)."""
    root_html = _http_get_text(ISSDC_L1_BASE_URL, timeout=20)
    year_dirs = [d for d in _extract_dir_links(root_html) if re.fullmatch(r"\d{4}/", d)]
    if years:
        year_dirs = [d for d in year_dirs if d.rstrip("/") in years]
    if months:
        want_years = {m[:4] for m in months}
        year_dirs = [d for d in year_dirs if d.rstrip("/") in want_years]

    by_date: dict[str, tuple[tuple[int, ...], str, str]] = {}
    crawled_months: list[str] = []

    for yr_dir in sorted(year_dirs):
        yr = yr_dir.rstrip("/")
        yr_html = _http_get_text(ISSDC_L1_BASE_URL + yr_dir, timeout=20)
        mo_dirs = [d for d in _extract_dir_links(yr_html) if re.fullmatch(r"\d{2}/", d)]
        for mo_dir in sorted(mo_dirs):
            ym = f"{yr}-{mo_dir.rstrip('/')}"
            if months and ym not in months:
                continue
            crawled_months.append(ym)
            mo_url = ISSDC_L1_BASE_URL + yr_dir + mo_dir
            mo_html = _http_get_text(mo_url, timeout=20)
            links = _extract_dir_links(mo_html)

            # Collect zip URLs either directly or inside one level of subdirs (e.g. N00_0000/)
            zip_urls: list[tuple[str, str]] = []
            for lk in links:
                if lk.endswith(".zip"):
                    zip_urls.append((lk, mo_url + lk))
                elif lk.endswith("/"):
                    sub_url = mo_url + lk
                    sub_html = _http_get_text(sub_url, timeout=20)
                    for zname in _extract_dir_links(sub_html):
                        if zname.endswith(".zip"):
                            zip_urls.append((zname, sub_url + zname))

            for zname, zurl in zip_urls:
                m = re.search(r"AL1_SLX_L1_(\d{8})_v([\d.]+)\.zip$", zname)
                if not m:
                    continue
                dc = m.group(1)
                ver_tuple = tuple(int(p) for p in m.group(2).split(".") if p.isdigit())
                if dc not in by_date or ver_tuple >= by_date[dc][0]:
                    by_date[dc] = (ver_tuple, zname, zurl)

    ordered = [(dc, info[1], info[2]) for dc, info in sorted(by_date.items())]
    return ordered, sorted(set(crawled_months))


def process_remote_issdc_zip(url: str, zip_name: str, out_dir: Path) -> dict[str, Any]:
    """Stream only .lc.gz and .gti.gz from a remote ISSDC zip using HTTP Range requests."""
    try:
        rf = HttpRangeFile(url)
        with zipfile.ZipFile(rf) as zf:
            summary = process_zip_file(zf, zip_name, url, out_dir)
        summary["fetched_kb"] = round(rf.bytes_fetched / 1024.0, 1)
        summary["zip_mb"] = round(rf.size / (1024.0 * 1024.0), 2)
        return summary
    except Exception:
        # Fallback: full download in memory if Range fails
        req = urllib.request.Request(url, headers={"User-Agent": "SoLEXS-Quicklook/0.1"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read()
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            summary = process_zip_file(zf, zip_name, url, out_dir)
        summary["fetched_kb"] = round(len(raw) / 1024.0, 1)
        summary["zip_mb"] = round(len(raw) / (1024.0 * 1024.0), 2)
        return summary


def _http_get_text(url: str, timeout: int = 20) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": "SoLEXS-Quicklook/0.1"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8")


def try_fetch_swpc_goes(out_dir: Path, target_dates: set[str] | None = None) -> set[str]:
    """Fetch recent 7-day GOES XRS flux from NOAA SWPC when network is available."""
    try:
        rows = json.loads(_http_get_text(SWPC_XRAYS_7D_URL, timeout=15))
    except Exception as exc:
        print(f"[goes] Skipping SWPC GOES fetch ({exc})")
        return set()

    by_day: dict[str, dict[str, dict[str, float]]] = {}
    for r in rows:
        ts_str = r.get("time_tag", "")
        energy = r.get("energy", "")
        flux = r.get("flux")
        if not ts_str or flux is None:
            continue
        day_compact = ts_str[:10].replace("-", "")
        if target_dates is not None and day_compact not in target_dates:
            continue
        epoch = int(dt.datetime.fromisoformat(ts_str.replace("Z", "+00:00")).timestamp())
        bucket = by_day.setdefault(day_compact, {"short": {}, "long": {}})
        if "0.05-0.4" in energy:
            bucket["short"][str(epoch)] = float(flux)
        elif "0.1-0.8" in energy:
            bucket["long"][str(epoch)] = float(flux)

    goes_dir = out_dir / "goes"
    goes_dir.mkdir(parents=True, exist_ok=True)
    saved: set[str] = set()
    for day_compact, bands in by_day.items():
        epochs = sorted({int(k) for k in bands["long"]} | {int(k) for k in bands["short"]})
        payload = {
            "date_compact": day_compact,
            "source": "NOAA SWPC primary GOES XRS (1-min)",
            "t": epochs,
            "xrs_b": [bands["long"].get(str(e)) for e in epochs],
            "xrs_a": [bands["short"].get(str(e)) for e in epochs],
        }
        with open(goes_dir / f"{day_compact}.json", "w", encoding="utf-8") as f:
            json.dump(payload, f, separators=(",", ":"))
        saved.add(day_compact)
    return saved


def _discover_hapi_goes_datasets(base_url: str, id_param: str = "dataset") -> list[dict[str, Any]]:
    """Query a HAPI server catalog for 1-min GOES XRS datasets."""
    cat = json.loads(_http_get_text(f"{base_url}/catalog", timeout=45))
    candidates = [
        item["id"]
        for item in cat.get("catalog", [])
        if "XRS" in item.get("id", "").upper()
        and ("GOES" in item.get("id", "").upper() or "_G1" in item.get("id", "").upper() or "G1" in item.get("id", "").upper())
    ]

    def score(ds_id: str) -> tuple[int, str]:
        u = ds_id.upper()
        s = 0
        if "1M" in u or "AVG" in u:
            s += 20
        if "1S" in u or "FLX1S" in u:
            s -= 20
        if "19" in u:
            s += 10
        elif "18" in u:
            s += 8
        elif "16" in u:
            s += 6
        return (-s, ds_id)

    datasets = []
    for ds_id in sorted(candidates, key=score)[:14]:
        info = None
        for key in (id_param, "id", "dataset"):
            try:
                info = json.loads(
                    _http_get_text(f"{base_url}/info?{key}={urllib.parse.quote(ds_id)}", timeout=20)
                )
                id_param_used = key
                break
            except Exception:
                continue
        if not info:
            continue

        params = info.get("parameters", [])
        short_p = None
        long_p = None
        for p in params[1:]:
            pname = p.get("name", "")
            pdesc = (p.get("description") or "").lower()
            plower = pname.lower()
            if long_p is None and ("xrsb" in plower or "b_flux" in plower or "0.1-0.8" in pdesc or "long" in pdesc):
                long_p = pname
            if short_p is None and ("xrsa" in plower or "a_flux" in plower or "0.05-0.4" in pdesc or "short" in pdesc):
                short_p = pname
        if long_p:
            datasets.append(
                {
                    "base": base_url,
                    "id_param": id_param_used,
                    "id": ds_id,
                    "short": short_p,
                    "long": long_p,
                    "start": info.get("startDate", ""),
                    "stop": info.get("stopDate", ""),
                }
            )
    return datasets


def try_fetch_hapi_goes_for_dates(out_dir: Path, date_compacts: list[str]) -> set[str]:
    """Fetch historical 1-min GOES XRS data via NOAA NCEI HAPI (with CDAWeb HAPI fallback)."""
    if not date_compacts:
        return set()

    datasets: list[dict[str, Any]] = []
    for base, id_param in ((NCEI_HAPI_BASE, "dataset"), (CDAWEB_HAPI_BASE, "id")):
        try:
            found = _discover_hapi_goes_datasets(base, id_param=id_param)
            if found:
                datasets.extend(found)
                print(f"[goes] Discovered {len(found)} GOES XRS dataset(s) on {base}")
                break
        except Exception as exc:
            print(f"[goes] Catalog check failed on {base} ({exc})")

    if not datasets:
        print("[goes] No matching GOES XRS datasets discovered.")
        return set()

    goes_dir = out_dir / "goes"
    goes_dir.mkdir(parents=True, exist_ok=True)
    saved: set[str] = set()

    for dc in date_compacts:
        iso_day = f"{dc[:4]}-{dc[4:6]}-{dc[6:8]}"
        t_min = f"{iso_day}T00:00:00Z"
        t_max = f"{iso_day}T23:59:59Z"

        for ds in datasets:
            if ds["start"] and ds["start"][:10] > iso_day:
                continue
            if ds["stop"] and ds["stop"][:10] < iso_day:
                continue
            plist = [ds["long"]] + ([ds["short"]] if ds["short"] else [])
            for time_keys in (("start", "stop"), ("time.min", "time.max")):
                url = (
                    f"{ds['base']}/data?{ds['id_param']}={urllib.parse.quote(ds['id'])}"
                    f"&parameters={urllib.parse.quote(','.join(plist))}"
                    f"&{time_keys[0]}={t_min}&{time_keys[1]}={t_max}&format=csv"
                )
                try:
                    text = _http_get_text(url, timeout=30)
                    break
                except Exception:
                    text = ""
            if not text:
                continue

            epochs: list[int] = []
            xrs_b: list[float | None] = []
            xrs_a: list[float | None] = []
            reader = csv.reader(io.StringIO(text))
            for row in reader:
                if not row or row[0].startswith("#"):
                    continue
                try:
                    t_epoch = int(dt.datetime.fromisoformat(row[0].replace("Z", "+00:00")).timestamp())
                    b_val = float(row[1])
                    a_val = float(row[2]) if len(row) > 2 else None
                except (ValueError, IndexError):
                    continue
                b_clean = b_val if (0 < b_val < 1.0) else None
                a_clean = a_val if (a_val is not None and 0 < a_val < 1.0) else None
                if b_clean is None and a_clean is None:
                    continue
                epochs.append(t_epoch)
                xrs_b.append(b_clean)
                xrs_a.append(a_clean)

            if epochs:
                payload = {
                    "date_compact": dc,
                    "source": f"HAPI ({ds['id']})",
                    "t": epochs,
                    "xrs_b": xrs_b,
                    "xrs_a": xrs_a,
                }
                with open(goes_dir / f"{dc}.json", "w", encoding="utf-8") as f:
                    json.dump(payload, f, separators=(",", ":"))
                saved.add(dc)
                print(f"[goes] {iso_day} <- {ds['id']} ({len(epochs)} pts)")
                break
    return saved


def _load_libnetcdf() -> ctypes.CDLL | None:
    """Locate system libnetcdf shared library for zero-dependency NetCDF-4 reading."""
    for name in ("libnetcdf.so.19", "libnetcdf.so"):
        try:
            return ctypes.CDLL(name)
        except OSError:
            continue
    return None


def _read_ncei_xrs_nc(
    nc_bytes: bytes, libnc: ctypes.CDLL | None = None, nc_mod: Any = None
) -> tuple[list[int], list[float | None], list[float | None]]:
    """Extract (epochs, xrs_b, xrs_a) from a GOES-R xrsf-l2-avg1m NetCDF file."""
    if nc_mod is not None:
        with nc_mod.Dataset("inmemory.nc", memory=nc_bytes) as ds:
            t_j2000 = np.asarray(ds.variables["time"][:], dtype=np.float64)
            xrs_b_arr = np.asarray(ds.variables["xrsb_flux"][:], dtype=np.float32)
            xrs_a_arr = np.asarray(ds.variables["xrsa_flux"][:], dtype=np.float32)
    else:
        with tempfile.NamedTemporaryFile(suffix=".nc") as tf:
            tf.write(nc_bytes)
            tf.flush()
            ncid = ctypes.c_int()
            if libnc.nc_open(tf.name.encode(), 0, ctypes.byref(ncid)) != 0:
                raise RuntimeError("nc_open failed")
            try:
                def read_1d(var_name: bytes, as_double: bool) -> np.ndarray:
                    vid = ctypes.c_int()
                    if libnc.nc_inq_varid(ncid, var_name, ctypes.byref(vid)) != 0:
                        raise KeyError(var_name.decode())
                    vtype = ctypes.c_int()
                    ndims = ctypes.c_int()
                    dimids = (ctypes.c_int * 4)()
                    libnc.nc_inq_var(ncid, vid, None, ctypes.byref(vtype), ctypes.byref(ndims), dimids, None)
                    dlen = ctypes.c_size_t()
                    libnc.nc_inq_dimlen(ncid, dimids[0], ctypes.byref(dlen))
                    n = int(dlen.value)
                    if as_double:
                        arr = np.empty(n, dtype=np.float64)
                        libnc.nc_get_var_double(ncid, vid, arr.ctypes.data_as(ctypes.POINTER(ctypes.c_double)))
                    else:
                        arr = np.empty(n, dtype=np.float32)
                        libnc.nc_get_var_float(ncid, vid, arr.ctypes.data_as(ctypes.POINTER(ctypes.c_float)))
                    return arr

                t_j2000 = read_1d(b"time", as_double=True)
                xrs_b_arr = read_1d(b"xrsb_flux", as_double=False)
                xrs_a_arr = read_1d(b"xrsa_flux", as_double=False)
            finally:
                libnc.nc_close(ncid)

    epochs: list[int] = []
    xrs_b: list[float | None] = []
    xrs_a: list[float | None] = []
    for t_val, b_val, a_val in zip(t_j2000, xrs_b_arr, xrs_a_arr):
        if not np.isfinite(t_val):
            continue
        b_clean = float(b_val) if (np.isfinite(b_val) and 0.0 < float(b_val) < 1.0) else None
        a_clean = float(a_val) if (np.isfinite(a_val) and 0.0 < float(a_val) < 1.0) else None
        if b_clean is None and a_clean is None:
            continue
        epochs.append(int(round(float(t_val) + J2000_UNIX_OFFSET)))
        xrs_b.append(b_clean)
        xrs_a.append(a_clean)
    return epochs, xrs_b, xrs_a


def try_fetch_ncei_goes_for_dates(
    out_dir: Path, date_compacts: list[str], workers: int = 6
) -> set[str]:
    """Fetch daily 1-min GOES XRS NetCDF files directly from NOAA NCEI archive (parallel HTTP)."""
    if not date_compacts:
        return set()
    try:
        import netCDF4 as nc_mod
    except ImportError:
        nc_mod = None
    libnc = None if nc_mod is not None else _load_libnetcdf()
    if nc_mod is None and libnc is None:
        print("[goes] Neither netCDF4 nor libnetcdf.so found; skipping direct NCEI NetCDF fetch.")
        return set()

    goes_dir = out_dir / "goes"
    goes_dir.mkdir(parents=True, exist_ok=True)
    dir_cache: dict[tuple[str, str], list[str]] = {}
    dir_lock = threading.Lock()
    nc_lock = threading.Lock()
    saved: set[str] = set()

    # Pre-warm directory listings per unique (sat, YYYY/MM)
    unique_yms = sorted({f"{dc[:4]}/{dc[4:6]}" for dc in date_compacts})
    for ym in unique_yms:
        for sat in ("goes18", "goes19", "goes16"):
            key = (sat, ym)
            dir_url = f"{NCEI_GOES_BASE}/{sat}/l2/data/xrsf-l2-avg1m_science/{ym}/"
            try:
                html = _http_get_text(dir_url, timeout=15)
                dir_cache[key] = re.findall(r'href="([^"]+\.nc)"', html)
            except Exception:
                dir_cache[key] = []

    def fetch_one(dc: str) -> str | None:
        ym = f"{dc[:4]}/{dc[4:6]}"
        iso_day = f"{dc[:4]}-{dc[4:6]}-{dc[6:8]}"
        for sat in ("goes18", "goes19", "goes16"):
            key = (sat, ym)
            dir_url = f"{NCEI_GOES_BASE}/{sat}/l2/data/xrsf-l2-avg1m_science/{ym}/"
            with dir_lock:
                matches = [fn for fn in dir_cache.get(key, []) if f"_d{dc}_" in fn]
            if not matches:
                continue
            nc_url = dir_url + matches[-1]
            try:
                req = urllib.request.Request(nc_url, headers={"User-Agent": "SoLEXS-Quicklook/0.1"})
                with urllib.request.urlopen(req, timeout=25) as resp:
                    nc_bytes = resp.read()
                with nc_lock:
                    epochs, xrs_b, xrs_a = _read_ncei_xrs_nc(nc_bytes, libnc=libnc, nc_mod=nc_mod)
            except Exception as exc:
                print(f"[goes] Failed reading {nc_url} ({exc})")
                continue
            if epochs:
                payload = {
                    "date_compact": dc,
                    "source": f"NOAA NCEI {sat.upper()} XRS L2 1-min ({matches[-1]})",
                    "t": epochs,
                    "xrs_b": xrs_b,
                    "xrs_a": xrs_a,
                }
                with open(goes_dir / f"{dc}.json", "w", encoding="utf-8") as f:
                    json.dump(payload, f, separators=(",", ":"))
                print(f"[goes] {iso_day} <- {sat.upper()} ({len(epochs)} pts)")
                return dc
        return None

    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for res in pool.map(fetch_one, date_compacts):
            if res:
                saved.add(res)
    return saved


def _write_coverage_json(
    cov_path: Path, days: list[dict[str, Any]], crawled_months: set[str], goes_dir: Path
) -> None:
    available_goes = {p.stem for p in goes_dir.glob("*.json")} if goes_dir.exists() else set()
    for d in days:
        d["has_goes"] = d["date_compact"] in available_goes
    coverage_payload = {
        "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "instrument": "Aditya-L1 SoLEXS Level-1",
        "issdc_base_url": ISSDC_L1_BASE_URL,
        "pradan_url": "https://pradan.issdc.gov.in/al1",
        "crawled_months": sorted(crawled_months),
        "total_days": len(days),
        "days": days,
    }
    tmp_path = cov_path.with_suffix(".json.tmp")
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(coverage_payload, f, indent=2)
    tmp_path.replace(cov_path)


def main() -> None:
    parser = argparse.ArgumentParser(description="Build SoLEXS Quicklook Portal JSON dataset.")
    default_out = str(Path(__file__).resolve().parent / "data")
    parser.add_argument("--data-dir", default="Data", help="Local directory containing AL1_SLX_L1_*.zip files")
    parser.add_argument("--out-dir", default=default_out, help="Output directory for JSON assets")
    parser.add_argument(
        "--from-issdc",
        action="store_true",
        help="Fetch directly from data.issdc.gov.in using HTTP Range requests (no local zip storage)",
    )
    parser.add_argument("--years", default="", help="Comma-separated years for --from-issdc (e.g. 2025,2026)")
    parser.add_argument("--months", default="", help="Comma-separated YYYY-MM months for --from-issdc (e.g. 2025-02)")
    parser.add_argument("--only-new", action="store_true", help="Skip dates already present in coverage.json")
    parser.add_argument("--limit", type=int, default=0, help="Optional max number of new days to process")
    parser.add_argument("--workers", type=int, default=6, help="Parallel download threads (default: 6)")
    parser.add_argument(
        "--fetch-goes",
        action="store_true",
        help="Fetch matching GOES XRS data (NOAA SWPC + NOAA NCEI + NASA CDAWeb HAPI fallback)",
    )
    parser.add_argument(
        "--goes-only",
        action="store_true",
        help="Only fetch GOES XRS data for dates already in coverage.json",
    )
    parser.add_argument(
        "--flares-only",
        action="store_true",
        help="Rebuild flares.json from existing GOES and SoLEXS caches",
    )
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    cov_path = out_dir / "coverage.json"
    goes_dir = out_dir / "goes"

    existing_by_date: dict[str, dict[str, Any]] = {}
    crawled_months: set[str] = set()
    if cov_path.exists():
        cov_existing = json.loads(cov_path.read_text(encoding="utf-8"))
        for d in cov_existing.get("days", []):
            existing_by_date[d["date_compact"]] = d
        crawled_months.update(cov_existing.get("crawled_months", []))

    if (args.goes_only or args.flares_only) and existing_by_date:
        days = sorted(existing_by_date.values(), key=lambda d: d["date_compact"])
    elif args.from_issdc:
        want_years = {y.strip() for y in args.years.split(",") if y.strip()} or None
        want_months = {m.strip() for m in args.months.split(",") if m.strip()} or None
        remote_zips, new_months = discover_issdc_zips(years=want_years, months=want_months)
        crawled_months.update(new_months)
        print(f"[issdc] Found {len(remote_zips)} daily archives across {len(new_months)} month(s)")

        # Update issdc_url on any already-existing dates too
        for dc, _zname, zurl in remote_zips:
            if dc in existing_by_date:
                existing_by_date[dc]["issdc_url"] = zurl

        to_process = [
            (dc, zname, zurl)
            for dc, zname, zurl in remote_zips
            if not (args.only_new and dc in existing_by_date)
        ]
        if args.limit > 0:
            to_process = to_process[: args.limit]

        if to_process:
            done_count = 0
            with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
                fut_map = {
                    pool.submit(process_remote_issdc_zip, zurl, zname, out_dir): (dc, zname)
                    for dc, zname, zurl in to_process
                }
                for fut in concurrent.futures.as_completed(fut_map):
                    dc, zname = fut_map[fut]
                    try:
                        summary = fut.result()
                    except Exception as exc:
                        print(f"[issdc-err] {zname}: {exc}")
                        continue
                    existing_by_date[dc] = summary
                    done_count += 1
                    print(
                        f"[issdc-ok {done_count}/{len(to_process)}] {summary['date']} | "
                        f"{summary.get('fetched_kb')} KB / {summary.get('zip_mb')} MB | "
                        f"GTI={summary['gti_pct']:.2f}% ({summary['gti_intervals']} int) | "
                        f"peak1m={summary['max_1m_cps']} cps"
                    )
                    if done_count % 25 == 0:
                        _write_coverage_json(
                            cov_path,
                            sorted(existing_by_date.values(), key=lambda d: d["date_compact"]),
                            crawled_months,
                            goes_dir,
                        )
        days = sorted(existing_by_date.values(), key=lambda d: d["date_compact"])
    else:
        zips = sorted(data_dir.glob("AL1_SLX_L1_*.zip"))
        if not zips:
            raise SystemExit(f"No AL1_SLX_L1_*.zip files found in {data_dir}")

        days_map = dict(existing_by_date) if args.only_new else {}
        for zp in zips:
            summary = process_zip_archive(zp, out_dir)
            days_map[summary["date_compact"]] = summary
            print(
                f"[ok] {summary['date']} | det={summary['primary_detector']} | "
                f"GTI={summary['gti_pct']:.2f}% ({summary['gti_intervals']} intervals) | "
                f"peak1m={summary['max_1m_cps']} cps | peak1s={summary['max_1s_cps']} cps"
            )
        days = sorted(days_map.values(), key=lambda d: d["date_compact"])

    goes_dir = out_dir / "goes"
    if args.fetch_goes:
        target_dates = [d["date_compact"] for d in days]
        got_swpc = try_fetch_swpc_goes(out_dir, set(target_dates))
        remaining = [
            dc for dc in target_dates if dc not in got_swpc and not (goes_dir / f"{dc}.json").exists()
        ]
        got_ncei = try_fetch_ncei_goes_for_dates(out_dir, remaining, workers=args.workers)
        still_remaining = [dc for dc in remaining if dc not in got_ncei]
        got_hapi = try_fetch_hapi_goes_for_dates(out_dir, still_remaining) if still_remaining else set()
        print(f"[goes] Saved {len(got_swpc)} SWPC, {len(got_ncei)} NCEI NetCDF, {len(got_hapi)} HAPI")

    _write_coverage_json(cov_path, days, crawled_months, goes_dir)

    print(f"\nWrote {len(days)} days to {cov_path}")
    build_goes_flare_catalog(out_dir, days)


def _flux_to_goes_class(flux: float) -> str:
    for thresh, letter in ((1e-4, "X"), (1e-5, "M"), (1e-6, "C"), (1e-7, "B"), (1e-8, "A")):
        if flux >= thresh:
            return f"{letter}{flux / thresh:.1f}"
    return "<A1.0"


def build_goes_flare_catalog(out_dir: Path, days: list[dict[str, Any]], min_flux: float = 1e-6) -> list[dict[str, Any]]:
    """Detect GOES XRS-B (1-8 A) C1.0+ flare peaks across all cached GOES days."""
    goes_dir = out_dir / "goes"
    dir_1m = out_dir / "1m"
    day_lookup = {d["date_compact"]: d for d in days}
    flares: list[dict[str, Any]] = []

    for gp in sorted(goes_dir.glob("*.json")):
        dc = gp.stem
        g = json.loads(gp.read_text(encoding="utf-8"))
        ts = g.get("t", [])
        xb = g.get("xrs_b", [])
        if len(ts) < 5:
            continue

        # Build clean arrays of valid points
        pts = [(int(t), float(b)) for t, b in zip(ts, xb) if b is not None and b > 0]
        if len(pts) < 5:
            continue

        # Find local maxima >= min_flux with +/- 12 min neighborhood dominance
        raw_peaks: list[tuple[int, float]] = []
        for i, (ti, bi) in enumerate(pts):
            if bi < min_flux:
                continue
            win = [bj for tj, bj in pts if abs(tj - ti) <= 720]
            if bi < max(win):
                continue
            # Require at least 1.35x rise above local minimum in +/- 30 min window
            bg_win = [bj for tj, bj in pts if abs(tj - ti) <= 1800]
            if bg_win and bi < min(bg_win) * 1.35:
                continue
            if raw_peaks and (ti - raw_peaks[-1][0]) < 1200:
                if bi > raw_peaks[-1][1]:
                    raw_peaks[-1] = (ti, bi)
            else:
                raw_peaks.append((ti, bi))

        if not raw_peaks:
            continue

        # Load matching SoLEXS GTI intervals to check flare coverage
        gti_intervals: list[tuple[float, float]] = []
        p1m_path = dir_1m / f"{dc}.json"
        if p1m_path.exists():
            p1m = json.loads(p1m_path.read_text(encoding="utf-8"))
            det = day_lookup.get(dc, {}).get("primary_detector") or "SDD2"
            gti_intervals = [
                (float(s), float(e))
                for s, e in p1m.get("detectors", {}).get(det, {}).get("gti", [])
            ]

        idx_by_t = {ti: i for i, (ti, _) in enumerate(pts)}
        day_meta = day_lookup.get(dc, {})
        for pt, pflux in raw_peaks:
            pi = idx_by_t[pt]
            # Estimate pre-flare background from preceding 30 min
            pre_vals = [bj for tj, bj in pts if pt - 1800 <= tj < pt]
            bg = min(pre_vals) if pre_vals else pflux * 0.5

            # Start time: walk back up to 45 min until flux <= bg + 10% of rise (or local min)
            start_thresh = bg + 0.10 * max(0.0, pflux - bg)
            start_t = pt
            for j in range(pi - 1, -1, -1):
                tj, bj = pts[j]
                if pt - tj > 2700:
                    break
                start_t = tj
                if bj <= start_thresh:
                    break

            # End time: walk forward up to 90 min until flux decays halfway back to background (GOES rule)
            end_thresh = bg + 0.50 * max(0.0, pflux - bg)
            end_t = pt
            for j in range(pi + 1, len(pts)):
                tj, bj = pts[j]
                if tj - pt > 5400:
                    break
                end_t = tj
                if bj <= end_thresh:
                    break
                if j + 1 < len(pts) and pts[j + 1][1] > bj * 1.35 and (tj - pt) > 300:
                    break

            # Check SoLEXS GTI coverage over [start_t, max(end_t, start_t + 60)]
            cov_end = max(end_t, start_t + 60)
            dur = float(cov_end - start_t)
            in_gti_s = 0.0
            for gs, ge in gti_intervals:
                ov = min(float(cov_end), ge) - max(float(start_t), gs)
                if ov > 0:
                    in_gti_s += ov
            cov_pct = min(100.0, 100.0 * in_gti_s / dur) if gti_intervals else 0.0
            if cov_pct >= 95.0:
                slx_obs = "Yes"
            elif cov_pct > 0.0:
                slx_obs = f"Partial ({cov_pct:.0f}%)"
            else:
                slx_obs = "No"

            sdt = dt.datetime.fromtimestamp(start_t, tz=dt.timezone.utc)
            pdt = dt.datetime.fromtimestamp(pt, tz=dt.timezone.utc)
            edt = dt.datetime.fromtimestamp(end_t, tz=dt.timezone.utc)
            flares.append(
                {
                    "date": pdt.strftime("%Y-%m-%d"),
                    "date_compact": dc,
                    "start_t": start_t,
                    "start_ut": sdt.strftime("%H:%M"),
                    "peak_t": pt,
                    "peak_ut": pdt.strftime("%H:%M"),
                    "end_t": end_t,
                    "end_ut": edt.strftime("%H:%M"),
                    "goes_flux": float(f"{pflux:.3e}"),
                    "goes_class": _flux_to_goes_class(pflux),
                    "solexs_observed": slx_obs,
                    "solexs_gti_pct": round(cov_pct, 1),
                    "detector": day_meta.get("primary_detector"),
                }
            )

    flares.sort(key=lambda f: f["peak_t"], reverse=True)
    with open(out_dir / "flares.json", "w", encoding="utf-8") as f:
        json.dump(
            {
                "generated_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "min_class": "C1.0",
                "total_flares": len(flares),
                "flares": flares,
            },
            f,
            indent=2,
        )
    print(f"Wrote {len(flares)} GOES C1.0+ flare peaks to {out_dir / 'flares.json'}")
    return flares


if __name__ == "__main__":
    main()
