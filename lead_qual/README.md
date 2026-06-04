# lead_qual

Find local businesses with weak or missing websites, score them by "opportunity,"
and write a ranked CSV you can work top-down as a call list.

It searches Google Places (Text Search, New API) for businesses by niche + area,
then fetches each site and looks for pain signals: no site at all, dead/broken,
just-a-Facebook-page, parked placeholder, no HTTPS, not mobile-responsive, slow,
or a stale copyright footer. Optionally adds a real mobile Lighthouse score.

## Setup

```bash
pip install -r requirements.txt
```

Set your API key. It must be the **Places API (New)**, enabled in a Google Cloud
project with billing attached.

**macOS / Linux (current shell only):**
```bash
export GOOGLE_MAPS_API_KEY="..."   # required
export PAGESPEED_API_KEY="..."     # optional — only for --pagespeed
```

**Windows PowerShell (current window only):**
```powershell
$env:GOOGLE_MAPS_API_KEY="..."
```

**Windows — save it permanently** (so you don't re-set it every window; reopen the
terminal afterward for it to take effect):
```powershell
setx GOOGLE_MAPS_API_KEY "your-key-here"
```

## Usage

```bash
# basic scan, one or more niches in one area
python lead_qualifier.py \
    --niche "roofing contractors" "landscaping" "med spa" \
    --area "Howell, Michigan" \
    --out prospects.csv

# add real mobile Lighthouse scores (slower, ~1 request per site)
python lead_qualifier.py --niche "dentist" --area "Brighton, MI" --pagespeed
```

> **Tip — softer niches score higher.** Trades that are less web-savvy tend to
> have weaker or missing sites, so they fill the "hot" bucket faster than, say,
> roofers. Good ones to try: `"landscaping" "tree service" "house cleaning"
> "auto repair" "junk removal" "pressure washing" "handyman"`.
>
> Each run overwrites `--out`, so use a distinct name per run (e.g.
> `roofing-howell.csv`) if you want to keep results.

### Options

| Flag | Default | Meaning |
|------|---------|---------|
| `--niche` | (required) | One or more search niches |
| `--area` | (required) | Area string, e.g. `"Howell, Michigan"` |
| `--out` | `prospects.csv` | Output CSV path |
| `--pagespeed` | off | Add mobile Lighthouse scores via PageSpeed Insights |
| `--per-niche` | 60 | Max places per niche (20 / 40 / 60) |

## Scoring

Each prospect gets an `opportunity` score 0–100 — higher means more pain, which
means a better pitch hook. A broken/dead site scores highest (they think they
have a site and it's failing them); a clean modern site scores lowest. The script
prints the top 10 to call first and flags everything ≥ 70 as "hot."

## Cost note

Text Search (New) with this field mask returns `websiteUri`/phone/rating in the
search call, so it avoids a separate Place Details request per business — roughly
half the bill. It's still the priciest SKU tier (~$25–35 / 1000 searches). Keep
the field mask tight and check current Google pricing, which changes.
