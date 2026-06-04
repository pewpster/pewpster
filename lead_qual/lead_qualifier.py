#!/usr/bin/env python3
"""
lead_qualifier.py — Find local businesses with weak or missing websites.

Pipeline:
  1. Search Google Places (Text Search, New API) for businesses by niche + area.
  2. Pull website + phone + rating in the SAME search call (cheaper than Place Details).
  3. Analyze each website for "pain" signals: missing, dead, not-mobile, no-HTTPS,
     slow, stale, or just-a-Facebook-page.
  4. Score each prospect 0-100 by opportunity and write a ranked CSV.

Why this design:
  - The New Places Text Search returns websiteUri/phone/rating directly via a field
    mask, so you usually DON'T need a per-place Details call. That roughly halves
    your Google bill. Keep the field mask tight — you pay per field tier.
  - Website analysis is pure heuristics by default (only needs to fetch the page).
    Real Lighthouse scoring is opt-in via --pagespeed (free Google API, slower).

Setup:
  export GOOGLE_MAPS_API_KEY="..."          # required (Places API enabled)
  export PAGESPEED_API_KEY="..."            # optional, for --pagespeed
  pip install requests

Usage:
  python lead_qualifier.py \
      --niche "roofing contractors" "landscaping" "med spa" \
      --area "Howell, Michigan" \
      --out prospects.csv

  # add real mobile Lighthouse scores (slower, ~1 req/site):
  python lead_qualifier.py --niche "dentist" --area "Brighton, MI" --pagespeed

Cost note: Text Search (New) with the Pro field mask (websiteUri etc.) is the
priciest SKU tier. At ~$25–35 / 1000 searches you can scan thousands of leads for
a few dollars. Check current pricing — Google changes it.
"""

import argparse
import csv
import os
import re
import sys
import time
from dataclasses import dataclass, field, asdict
from datetime import datetime
from typing import Optional
from urllib.parse import urlparse

import requests

PLACES_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText"
PAGESPEED_URL = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed"

# Tight field mask = lower cost. Add fields only if you use them.
FIELD_MASK = ",".join([
    "places.id",
    "places.displayName",
    "places.formattedAddress",
    "places.websiteUri",
    "places.nationalPhoneNumber",
    "places.rating",
    "places.userRatingCount",
    "places.googleMapsUri",
    "places.businessStatus",
    "nextPageToken",
])

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")

# Domains that mean "no real website" even though a URL exists on the listing.
# Note: real Wix-hosted sites resolve to *.wixsite.com (or a custom domain), not
# "wix.com/website", so match the host that actually shows up in listings.
SOCIAL_ONLY = ("facebook.com", "instagram.com", "linktr.ee", "linktree",
               "yelp.com", "business.site", "wixsite.com", "godaddysites.com")

PARKED_TELLS = ("domain is for sale", "buy this domain", "under construction",
                "coming soon", "default web page", "godaddy", "parked free")


@dataclass
class Prospect:
    name: str
    phone: str
    address: str
    maps_url: str
    rating: Optional[float]
    review_count: Optional[int]
    website: str
    # analysis
    site_status: str = ""          # none / dead / social_only / parked / live / error
    has_viewport: Optional[bool] = None
    is_https: Optional[bool] = None
    load_seconds: Optional[float] = None
    copyright_year: Optional[int] = None
    stale_years: Optional[int] = None
    psi_mobile: Optional[int] = None
    opportunity: int = 0
    reasons: list = field(default_factory=list)


def places_text_search(query: str, api_key: str, max_results: int = 60) -> list[dict]:
    """Text Search (New). Paginates up to 60 results (3 pages of 20)."""
    headers = {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": api_key,
        "X-Goog-FieldMask": FIELD_MASK,
    }
    results, page_token = [], None
    while len(results) < max_results:
        body = {"textQuery": query}
        if page_token:
            body["pageToken"] = page_token
        try:
            r = requests.post(PLACES_SEARCH_URL, headers=headers, json=body, timeout=20)
        except requests.RequestException as e:
            print(f"  ! places request failed for '{query}': {e}", file=sys.stderr)
            break
        if r.status_code != 200:
            print(f"  ! Places API {r.status_code} for '{query}': {r.text[:200]}",
                  file=sys.stderr)
            break
        data = r.json()
        results.extend(data.get("places", []))
        page_token = data.get("nextPageToken")
        if not page_token:
            break
        time.sleep(2)  # nextPageToken needs a moment to become valid
    return results[:max_results]


def to_prospect(p: dict) -> Prospect:
    return Prospect(
        name=(p.get("displayName") or {}).get("text", ""),
        phone=p.get("nationalPhoneNumber", ""),
        address=p.get("formattedAddress", ""),
        maps_url=p.get("googleMapsUri", ""),
        rating=p.get("rating"),
        review_count=p.get("userRatingCount"),
        website=p.get("websiteUri", ""),
    )


def analyze_website(pros: Prospect, do_psi: bool, psi_key: Optional[str]) -> None:
    """Fill in site_status, signals, and reasons for a single prospect."""
    url = pros.website.strip()

    if not url:
        pros.site_status = "none"
        pros.reasons.append("No website on Google listing")
        return

    host = (urlparse(url).netloc or url).lower()
    if any(s in url.lower() for s in SOCIAL_ONLY):
        pros.site_status = "social_only"
        pros.reasons.append(f"Web presence is just {host} — no real site")
        return

    try:
        t0 = time.time()
        r = requests.get(url, headers={"User-Agent": UA}, timeout=15,
                         allow_redirects=True)
        pros.load_seconds = round(time.time() - t0, 2)
    except requests.RequestException:
        pros.site_status = "dead"
        pros.reasons.append("Website doesn't load (broken/dead)")
        return

    if r.status_code >= 400:
        pros.site_status = "dead"
        pros.reasons.append(f"Website returns {r.status_code}")
        return

    # Judge HTTPS from where the request actually LANDED, not the URL Google has
    # on file. Many listings store an old http:// address that now redirects to
    # https://, which would otherwise read as a false "No HTTPS".
    pros.is_https = r.url.lower().startswith("https://")
    if not pros.is_https:
        pros.reasons.append("No HTTPS")

    html = r.text or ""
    low = html.lower()

    if any(t in low for t in PARKED_TELLS) and len(html) < 6000:
        pros.site_status = "parked"
        pros.reasons.append("Parked / placeholder page")
        return

    pros.site_status = "live"

    # Mobile readiness: the single biggest tell of an outdated site.
    pros.has_viewport = bool(re.search(r'<meta[^>]+name=["\']viewport["\']', low))
    if not pros.has_viewport:
        pros.reasons.append("Not mobile-responsive (no viewport tag)")

    if pros.load_seconds and pros.load_seconds > 3.0:
        pros.reasons.append(f"Slow load ({pros.load_seconds}s)")

    # Staleness: newest 4-digit year near a copyright mark.
    years = [int(y) for y in re.findall(r'(?:©|copyright|&copy;)[^0-9]{0,15}(20\d{2})',
                                        low)]
    if years:
        pros.copyright_year = max(years)
        gap = datetime.now().year - pros.copyright_year
        if gap >= 2:
            pros.stale_years = gap
            pros.reasons.append(f"Stale footer copyright ({pros.copyright_year})")

    if do_psi and pros.site_status == "live":
        pros.psi_mobile = pagespeed_mobile(url, psi_key)
        if pros.psi_mobile is not None and pros.psi_mobile < 50:
            pros.reasons.append(f"Poor mobile performance (Lighthouse {pros.psi_mobile})")


def pagespeed_mobile(url: str, key: Optional[str]) -> Optional[int]:
    params = {"url": url, "strategy": "mobile", "category": "performance"}
    if key:
        params["key"] = key
    try:
        r = requests.get(PAGESPEED_URL, params=params, timeout=60)
        if r.status_code != 200:
            return None
        score = (r.json().get("lighthouseResult", {})
                 .get("categories", {}).get("performance", {}).get("score"))
        return round(score * 100) if score is not None else None
    except (requests.RequestException, ValueError):
        return None


def score(pros: Prospect) -> None:
    """Opportunity 0-100. Higher = more pain = better pitch hook."""
    s = 0
    status_base = {
        "none": 80,          # no site at all — clean pitch
        "dead": 95,          # they think they have a site; it's broken — best hook
        "parked": 85,
        "social_only": 70,   # only a FB page
        "live": 15,          # has a real site; needs specific faults to be worth it
        "error": 0,
    }
    s += status_base.get(pros.site_status, 0)

    if pros.has_viewport is False:
        s += 30
    if pros.is_https is False:
        s += 12
    if pros.stale_years:
        s += min(pros.stale_years * 5, 20)
    if pros.load_seconds and pros.load_seconds > 3.0:
        s += 12
    if pros.psi_mobile is not None:
        s += max(0, (60 - pros.psi_mobile)) // 3  # worse score -> more points

    # Light fit signal: a business with zero reviews may be too new/unserious to pay;
    # one with a few hundred is established and can afford you. Not a hard filter.
    if pros.review_count is not None and pros.review_count < 5:
        s -= 5

    pros.opportunity = max(0, min(100, s))


def run(niches: list[str], area: str, out_path: str, do_psi: bool,
        per_niche: int) -> None:
    api_key = os.environ.get("GOOGLE_MAPS_API_KEY")
    if not api_key:
        sys.exit("ERROR: set GOOGLE_MAPS_API_KEY environment variable.")
    psi_key = os.environ.get("PAGESPEED_API_KEY")

    seen: set[str] = set()
    prospects: list[Prospect] = []

    for niche in niches:
        query = f"{niche} in {area}"
        print(f"Searching: {query}")
        places = places_text_search(query, api_key, max_results=per_niche)
        print(f"  found {len(places)} places")
        for p in places:
            # Skip non-operational businesses before doing any more work.
            if p.get("businessStatus") and p["businessStatus"] != "OPERATIONAL":
                continue
            # Dedupe by place id, but only when an id is actually present —
            # an id-less place must not collapse into a single None bucket.
            pid = p.get("id")
            if pid:
                if pid in seen:
                    continue
                seen.add(pid)
            prospects.append(to_prospect(p))

    print(f"\nAnalyzing {len(prospects)} unique websites"
          f"{' + Lighthouse' if do_psi else ''}...")
    for i, pros in enumerate(prospects, 1):
        analyze_website(pros, do_psi, psi_key)
        score(pros)
        print(f"  [{i}/{len(prospects)}] {pros.name[:40]:40} "
              f"{pros.site_status:12} score={pros.opportunity}")

    prospects.sort(key=lambda x: x.opportunity, reverse=True)
    write_csv(prospects, out_path)

    hot = [p for p in prospects if p.opportunity >= 70]
    print(f"\nDone. {len(prospects)} prospects, {len(hot)} hot (score >= 70).")
    print(f"Ranked CSV written to: {out_path}")
    print("\nTop 10 to call first:")
    for p in prospects[:10]:
        print(f"  {p.opportunity:3}  {p.name[:38]:38}  {p.phone:16}  "
              f"{'; '.join(p.reasons[:2])}")


def write_csv(prospects: list[Prospect], out_path: str) -> None:
    cols = ["opportunity", "name", "phone", "site_status", "website",
            "has_viewport", "is_https", "load_seconds", "copyright_year",
            "stale_years", "psi_mobile", "rating", "review_count",
            "reasons", "address", "maps_url"]
    with open(out_path, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        for p in prospects:
            row = asdict(p)
            row["reasons"] = " | ".join(p.reasons)
            w.writerow({c: row.get(c, "") for c in cols})


def parse_args():
    ap = argparse.ArgumentParser(description="Qualify local-business web leads.")
    ap.add_argument("--niche", nargs="+", required=True,
                    help='One or more niches, e.g. --niche "roofing" "med spa"')
    ap.add_argument("--area", required=True,
                    help='Area string, e.g. "Howell, Michigan"')
    ap.add_argument("--out", default="prospects.csv", help="Output CSV path")
    ap.add_argument("--pagespeed", action="store_true",
                    help="Add real mobile Lighthouse scores (slower)")
    ap.add_argument("--per-niche", type=int, default=60,
                    help="Max places per niche (20/40/60)")
    return ap.parse_args()


if __name__ == "__main__":
    a = parse_args()
    run(a.niche, a.area, a.out, a.pagespeed, a.per_niche)
