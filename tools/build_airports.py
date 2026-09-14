#!/usr/bin/env python3
"""Regenerate js/airports.js from real runway data.

Sources (both free, no key):
  * OpenStreetMap aeroway=runway ways, via Overpass — surveyed geometry: the
    true end points (so true length, true heading, parallel runways offset
    correctly) and usually a width tag.            (c) OSM contributors, ODbL
  * OurAirports airports.csv + runways.csv — ICAO codes and names, designators,
    widths and displaced thresholds where OSM is silent.     public domain

Every runway is written as its two physical ends plus width, surface and the
designator/displaced-threshold of each end; the renderer derives length and
heading from the ends, so there is nothing "nominal" left in the table.

    python3 tools/build_airports.py            # fetch + build
    python3 tools/build_airports.py --cache    # reuse downloads in tools/.cache
"""
import csv, io, json, math, os, re, sys, urllib.parse, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, '.cache')
OUT = os.path.join(HERE, '..', 'js', 'airports.js')

# France + Corsica with a margin, so border fields (Geneva, Basel, Monaco,
# Andorra side of the Pyrenees...) are in the scene too.
BBOX = (41.2, -5.3, 51.2, 9.7)          # S, W, N, E
OVERPASS = ['https://overpass.kumi.systems/api/interpreter',
            'https://overpass-api.de/api/interpreter']
OA = 'https://davidmegginson.github.io/ourairports-data/'

MIN_LEN = 200            # m; shorter are winch strips / mapping noise
LABEL_R = 3500           # m; runway belongs to an airport within this
FT = 0.3048


def fetch(name, url, data=None):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, name)
    if '--cache' in sys.argv and os.path.exists(path):
        return open(path, 'rb').read()
    req = urllib.request.Request(url, data=data, headers={'User-Agent': 'synthvis-build/1'})
    body = urllib.request.urlopen(req, timeout=300).read()
    open(path, 'wb').write(body)
    return body


def osm_runways():
    q = '[out:json][timeout:240];way["aeroway"="runway"](%g,%g,%g,%g);out tags geom;' % BBOX
    err = None
    for url in OVERPASS:
        try:
            body = fetch('osm_runways.json', url, urllib.parse.urlencode({'data': q}).encode())
            return json.loads(body)['elements']
        except Exception as e:           # 406/429/504 from a busy mirror: try the next
            err = e
    raise SystemExit('Overpass failed: %s' % err)


# --- small local-plane geometry --------------------------------------------

def mlat(lat): return 111132.92 - 559.82 * math.cos(2 * math.radians(lat))
def mlon(lat): return 111412.84 * math.cos(math.radians(lat))


def bearing(a, b):
    lat = (a[0] + b[0]) / 2
    dx = (b[1] - a[1]) * mlon(lat); dy = (b[0] - a[0]) * mlat(lat)
    return math.degrees(math.atan2(dx, dy)) % 360, math.hypot(dx, dy)


def angdiff(a, b):
    return abs((a - b + 180) % 360 - 180)


def polygon_axis(pts):
    """Runway nodes -> (end1, end2, width) along their principal axis. Used for
    centreline ways too: their first/last node is not always an end (Annecy's
    9-node way starts 500 m in), the two extremes along the axis are."""
    if pts[0] == pts[-1]: pts = pts[:-1]
    lat0 = sum(p[0] for p in pts) / len(pts); lon0 = sum(p[1] for p in pts) / len(pts)
    xy = [((p[1] - lon0) * mlon(lat0), (p[0] - lat0) * mlat(lat0)) for p in pts]
    sxx = sum(x * x for x, _ in xy); syy = sum(y * y for _, y in xy); sxy = sum(x * y for x, y in xy)
    th = 0.5 * math.atan2(2 * sxy, sxx - syy)
    ux, uy = math.cos(th), math.sin(th)
    along = [x * ux + y * uy for x, y in xy]
    across = [-x * uy + y * ux for x, y in xy]
    a0, a1 = min(along), max(along)
    back = lambda s: (lat0 + s * uy / mlat(lat0), lon0 + s * ux / mlon(lat0))
    return back(a0), back(a1), max(across) - min(across)


def merge_collinear(lines):
    """OSM often splits one runway into several ways (Marseille 13L/31R is three
    of them) and tags overruns / grass safety areas as runways too. Segments
    that are parallel, share a centreline and touch or overlap are merged into
    one when they are the same kind of surface; a soft segment lying on a paved
    runway's centreline is dropped instead, so it can't stretch the runway."""
    def klass(l): return 0 if surface_class(l['t'].get('surface')) == 0 else 1
    grid = {}
    for i, l in enumerate(lines):
        grid.setdefault((round(l['a'][0] * 20), round(l['a'][1] * 20)), []).append(i)
    alive = [True] * len(lines)
    for i, p in enumerate(lines):
        if not alive[i]: continue
        again = True
        while again:
            again = False
            hp, lp = bearing(p['a'], p['b'])
            ux, uy = math.sin(math.radians(hp)), math.cos(math.radians(hp))
            lat0 = p['a'][0]
            xy = lambda q: ((q[1] - p['a'][1]) * mlon(lat0), (q[0] - p['a'][0]) * mlat(lat0))
            gy, gx = round(p['a'][0] * 20), round(p['a'][1] * 20)
            for j in {j for dy in (-1, 0, 1) for dx in (-1, 0, 1) for j in grid.get((gy + dy, gx + dx), [])}:
                if j == i or not alive[j]: continue
                q = lines[j]
                hq, lq = bearing(q['a'], q['b'])
                if min(angdiff(hp, hq), angdiff(hp, hq + 180)) > 3: continue
                ends = [xy(q['a']), xy(q['b'])]
                lat = [abs(-x * uy + y * ux) for x, y in ends]
                hw = max(p['w'] or 20, q['w'] or 20) / 2
                if max(lat) > max(hw, 12): continue
                s = sorted(x * ux + y * uy for x, y in ends)
                if s[0] > lp + 150 or s[1] < -150: continue      # not touching
                if klass(p) != klass(q):
                    if klass(q) == 1: alive[j] = False
                    else: alive[i] = False; break
                    continue
                # Same surface: stretch p over q, keep whichever tags are richer.
                lo, hi = min(0, s[0]), max(lp, s[1])
                back = lambda d: (p['a'][0] + d * uy / mlat(lat0), p['a'][1] + d * ux / mlon(lat0))
                if ('ref' in p['t']) != ('ref' in q['t']):
                    tags = p['t'] if 'ref' in p['t'] else q['t']
                else:
                    tags = p['t'] if len(p['t']) >= len(q['t']) else q['t']
                p = lines[i] = dict(a=back(lo), b=back(hi), w=p['w'] or q['w'], t=tags)
                alive[j] = False
                again = True
                break
    return [l for l, ok in zip(lines, alive) if ok]


def parse_width(v):
    if not v: return None
    m = re.match(r'\s*([\d.]+)\s*(ft|\')?', v)
    if not m: return None
    w = float(m.group(1)) * (FT if m.group(2) else 1)
    return w if 5 <= w <= 100 else None


def surface_class(s):
    s = (s or '').lower()
    if any(k in s for k in ('asp', 'con', 'paved', 'bit', 'tar', 'pem', 'mac', 'hard', 'metal')) \
            and 'unpaved' not in s:
        return 0          # paved: full ICAO markings
    if any(k in s for k in ('snow', 'sno', 'ice')):
        return 2
    return 1              # grass / earth / gravel / unknown-soft


def ident_code(s):
    """'04L' -> 4*4+1 ; suffix 0 none, 1 L, 2 C, 3 R ; -1 = not a designator."""
    m = re.fullmatch(r'0?(\d{1,2})([LCR]?)', (s or '').strip().upper())
    if not m or not 1 <= int(m.group(1)) <= 36: return -1
    return int(m.group(1)) * 4 + ' LCR'.index(m.group(2) or ' ')


def main():
    airports = {r['ident']: r for r in csv.DictReader(io.StringIO(
        fetch('airports.csv', OA + 'airports.csv').decode('utf-8')))}
    oa_rwys = list(csv.DictReader(io.StringIO(fetch('runways.csv', OA + 'runways.csv').decode('utf-8'))))

    S, W, N, E = BBOX
    fields = {k: a for k, a in airports.items()
              if a['type'] in ('large_airport', 'medium_airport', 'small_airport')
              and S <= float(a['latitude_deg']) <= N and W <= float(a['longitude_deg']) <= E}
    by_field = {}
    for r in oa_rwys:
        if r['airport_ident'] in fields and r['closed'] != '1':
            by_field.setdefault(r['airport_ident'], []).append(r)

    def nearest_field(lat, lon):
        best, bd = None, LABEL_R
        for k, a in fields.items():
            if abs(float(a['latitude_deg']) - lat) > 0.05: continue
            _, d = bearing((lat, lon), (float(a['latitude_deg']), float(a['longitude_deg'])))
            if d < bd: best, bd = k, d
        return best

    runways = []            # dicts with ends a, b (a = the lower-numbered end)

    # --- 1. OSM geometry --------------------------------------------------
    lines, polys = [], []
    for e in osm_runways():
        t = e.get('tags', {}); g = [(p['lat'], p['lon']) for p in e.get('geometry', [])]
        if len(g) < 2 or t.get('disused') or t.get('abandoned') or t.get('surface') == 'water':
            continue
        if g[0] == g[-1] and len(g) >= 4:
            a, b, w = polygon_axis(g)
            polys.append(dict(a=a, b=b, w=parse_width(t.get('width')) or w, t=t))
        else:
            a, b, _ = polygon_axis(g) if len(g) > 2 else (g[0], g[-1], 0)
            lines.append(dict(a=a, b=b, w=parse_width(t.get('width')), t=t))
    # An area runway usually duplicates a centreline way: keep the line, but let
    # it borrow the polygon's measured width.
    for p in polys:
        mid = ((p['a'][0] + p['b'][0]) / 2, (p['a'][1] + p['b'][1]) / 2)
        hp, _ = bearing(p['a'], p['b'])
        dup = None
        for l in lines:
            hl, _ = bearing(l['a'], l['b'])
            m2 = ((l['a'][0] + l['b'][0]) / 2, (l['a'][1] + l['b'][1]) / 2)
            if bearing(mid, m2)[1] < 150 and min(angdiff(hp, hl), angdiff(hp, hl + 180)) < 5:
                dup = l; break
        if dup:
            dup['w'] = dup['w'] or p['w']
        else:
            lines.append(p)

    lines = merge_collinear(lines)

    used_oa = set()
    for l in lines:
        hdg, length = bearing(l['a'], l['b'])
        if length < MIN_LEN: continue
        t = l['t']
        ref = (t.get('ref') or '').upper().replace(' ', '')
        ids = ref.split('/') if '/' in ref else ['', '']
        a, b = l['a'], l['b']
        # Orient so `a` is the threshold of the first designator (landing on
        # "04" you fly ~040, i.e. from a toward b).
        n0 = ident_code(ids[0])
        if n0 >= 0 and angdiff(hdg, (n0 // 4) * 10) > 90: a, b = b, a
        elif n0 < 0 and hdg >= 180: a, b = b, a
        mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
        fk = nearest_field(*mid)
        # Match the OurAirports record for widths / displaced thresholds.
        oa = None
        for r in by_field.get(fk, []):
            if id(r) in used_oa: continue
            if ids[0] and r['le_ident'].upper() in (ids[0], ids[1]):
                oa = r; break
        if oa is None:      # no ref in OSM: pick the OA runway with the closest heading
            h = bearing(a, b)[0]; bd = 12
            for r in by_field.get(fk, []):
                c = ident_code(r['le_ident'])
                if id(r) in used_oa or c < 0: continue
                d = min(angdiff(h, c // 4 * 10), angdiff(h, c // 4 * 10 + 180))
                if d < bd: oa, bd = r, d
        if oa is not None:
            used_oa.add(id(oa))
            if not ids[0]:
                ids = [oa['le_ident'].upper(), oa['he_ident'].upper()]
                c = ident_code(ids[0])
                if c >= 0 and angdiff(bearing(a, b)[0], c // 4 * 10) > 90: a, b = b, a
        flip = oa is not None and ids[0] != oa['le_ident'].upper()
        # OSM sometimes maps only part of the strip (Annecy: 1131 m of 1630 m).
        # When OurAirports has surveyed ends that agree with its own published
        # length, and OSM falls well short of it, trust OurAirports' ends.
        if oa is not None and oa['le_latitude_deg'] and oa['he_latitude_deg'] and oa['length_ft']:
            pub = float(oa['length_ft']) * FT
            le = (float(oa['le_latitude_deg']), float(oa['le_longitude_deg']))
            he = (float(oa['he_latitude_deg']), float(oa['he_longitude_deg']))
            _, oal = bearing(le, he)
            if bearing(a, b)[1] < 0.92 * pub and abs(oal - pub) < 0.05 * pub:
                a, b = (he, le) if flip else (le, he)
        disp = lambda k: float(oa[k] or 0) * FT if oa else 0
        runways.append(dict(
            f=fk, a=a, b=b, ia=ids[0], ib=ids[1],
            w=l['w'] or (float(oa['width_ft']) * FT if oa and oa['width_ft'] else None),
            s=surface_class(t.get('surface') or (oa['surface'] if oa else '')),
            da=disp('he_displaced_threshold_ft' if flip else 'le_displaced_threshold_ft'),
            db=disp('le_displaced_threshold_ft' if flip else 'he_displaced_threshold_ft'),
            src='osm'))

    # --- 2. OurAirports runways OSM doesn't have -------------------------
    for fk, rs in by_field.items():
        for r in rs:
            if id(r) in used_oa or not r['length_ft']: continue
            length = float(r['length_ft']) * FT
            if length < MIN_LEN or r['le_ident'].upper().startswith('H'): continue
            c = ident_code(r['le_ident'])
            if r['le_latitude_deg'] and r['he_latitude_deg']:
                a = (float(r['le_latitude_deg']), float(r['le_longitude_deg']))
                b = (float(r['he_latitude_deg']), float(r['he_longitude_deg']))
            else:
                h = float(r['le_heading_degT']) if r['le_heading_degT'] else \
                    (c // 4 * 10 + 1.5 if c >= 0 else None)       # ~1.5 deg E declination
                if h is None: continue
                ap = fields[fk]; lat, lon = float(ap['latitude_deg']), float(ap['longitude_deg'])
                dx = math.sin(math.radians(h)) * length / 2; dy = math.cos(math.radians(h)) * length / 2
                a = (lat - dy / mlat(lat), lon - dx / mlon(lat))
                b = (lat + dy / mlat(lat), lon + dx / mlon(lat))
            # Skip if OSM already drew a runway here (unmatched designators).
            mid = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
            if any(bearing(mid, ((q['a'][0] + q['b'][0]) / 2, (q['a'][1] + q['b'][1]) / 2))[1] < 300
                   for q in runways if q['f'] == fk):
                continue
            runways.append(dict(
                f=fk, a=a, b=b, ia=r['le_ident'].upper(), ib=r['he_ident'].upper(),
                w=float(r['width_ft']) * FT if r['width_ft'] else None,
                s=surface_class(r['surface']),
                da=float(r['le_displaced_threshold_ft'] or 0) * FT,
                db=float(r['he_displaced_threshold_ft'] or 0) * FT, src='oa'))

    # --- 3. drop soft "runways" that are really a paved runway's strip -----
    # CDG's grass safety area is mapped as a 4 km grass runway "08L/26R" 35 m
    # off the real one. A soft strip parallel to, and within 120 m of, a paved
    # runway is kept only if it has its own designator (Annecy's 04R/22L grass).
    def centre_xy(r, o):
        m = ((r['a'][0] + r['b'][0]) / 2, (r['a'][1] + r['b'][1]) / 2)
        return ((m[1] - o[1]) * mlon(o[0]), (m[0] - o[0]) * mlat(o[0]))
    keep = []
    for r in runways:
        drop = False
        if r['s'] != 0:
            hr, lr = bearing(r['a'], r['b'])
            for p in runways:
                if p['s'] != 0 or p['f'] != r['f']: continue
                hp, lp = bearing(p['a'], p['b'])
                if min(angdiff(hr, hp), angdiff(hr, hp + 180)) > 4: continue
                x, y = centre_xy(r, p['a'])
                ux, uy = math.sin(math.radians(hp)), math.cos(math.radians(hp))
                lateral, along = abs(-x * uy + y * ux), x * ux + y * uy
                if lateral < 120 and -lp * 0.1 < along < lp * 1.1 and \
                        (not r['ia'] or {r['ia'], r['ib']} == {p['ia'], p['ib']}):
                    drop = True; break
        if not drop: keep.append(r)
    runways = keep

    # --- 4. emit ------------------------------------------------------------
    ap_rows, rw_rows = {}, []
    for r in runways:
        hdg, length = bearing(r['a'], r['b'])
        # Final guard: whatever source the ends came from, A must be the end
        # you land on for designator A (some OurAirports le/he pairs are swapped).
        c = ident_code(r['ia'])
        if c >= 0 and angdiff(hdg, c // 4 * 10) > 90:
            r['a'], r['b'] = r['b'], r['a']
        w = r['w'] or (45 if length > 2400 else 30 if length > 1200 else 20 if r['s'] == 0 else 30)
        w = min(w, length / 4)
        if r['da'] + r['db'] > length * 0.8: r['da'] = r['db'] = 0
        rw_rows.append('[%.6f,%.6f,%.6f,%.6f,%g,%d,%s,%s,%d,%d]' % (
            r['a'][0], r['a'][1], r['b'][0], r['b'][1], round(w, 1), r['s'],
            json.dumps(r['ia']), json.dumps(r['ib']), round(r['da']), round(r['db'])))
        if r['f']:
            ap = fields[r['f']]
            code = ap['icao_code'] or ap['gps_code'] or ap['ident']
            ap_rows.setdefault(r['f'], '[%s,%s,%.5f,%.5f]' % (
                json.dumps(code), json.dumps(ap['name'], ensure_ascii=False),
                float(ap['latitude_deg']), float(ap['longitude_deg'])))

    js = HEADER + 'const AP = [\n' + ',\n'.join(sorted(ap_rows.values())) + '\n];\n\n' + \
        'const RW = [\n' + ',\n'.join(rw_rows) + '\n];\n' + FOOTER
    open(OUT, 'w').write(js)
    osm = sum(r['src'] == 'osm' for r in runways)
    print('%d airports, %d runways (%d OSM geometry, %d OurAirports) -> %s, %.0f kB' % (
        len(ap_rows), len(runways), osm, len(runways) - osm, os.path.relpath(OUT), len(js) / 1024))


HEADER = '''// airports.js — GENERATED by tools/build_airports.py, do not edit by hand.
//
// Real runway geometry for France and its borders: surveyed end points from
// OpenStreetMap (aeroway=runway, (c) OSM contributors, ODbL), with ICAO codes,
// designators, widths and displaced thresholds from OurAirports (public
// domain). Display only — NOT for navigation.
//
// AP: [code, name, lat, lon]
// RW: [latA, lonA, latB, lonB, width m, surface (0 paved, 1 soft, 2 snow),
//      designator at A, designator at B, displaced threshold at A m, at B m]
//      A is the threshold you land on for designator A (you fly from A to B).

'''

FOOTER = '''
export const AIRPORTS = AP.map(([c, n, la, lo]) => ({ c, n, la, lo }));

export const RUNWAYS = RW.map(([la1, lo1, la2, lo2, w, s, i1, i2, d1, d2]) => ({
  la1, lo1, la2, lo2, w, s, i1, i2, d1, d2,
  la: (la1 + la2) / 2, lo: (lo1 + lo2) / 2,
}));

function near(list, lat, lon, maxM) {
  const cl = Math.cos(lat * Math.PI / 180);
  const out = [];
  for (const a of list) {
    const dy = (a.la - lat) * 111320;
    const dx = (a.lo - lon) * 111320 * cl;
    const d = Math.hypot(dx, dy);
    if (d <= maxM) out.push({ a, d });
  }
  out.sort((p, q) => p.d - q.d);
  return out;
}

/** Airfields within `maxM` metres of (lat, lon), nearest first. */
export function nearbyAirports(lat, lon, maxM = 40000) { return near(AIRPORTS, lat, lon, maxM); }

/** Runways (by midpoint) within `maxM` metres of (lat, lon), nearest first. */
export function nearbyRunways(lat, lon, maxM = 40000) { return near(RUNWAYS, lat, lon, maxM); }
'''

if __name__ == '__main__':
    main()
