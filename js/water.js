// water.js — lakes and major rivers from IGN's hydrography map.
//
// The mesh already finds lakes by their perfectly level surface, but a river
// slopes downstream, so that trick misses every river. IGN's hydrography WMS
// (IGNF_HYDROGRAPHY.HYDROGRAPHY) fills water SURFACES — lakes, reservoirs and
// the wide rivers — in one flat light blue and draws small streams as outlines
// only. Keeping just the fill colour gives exactly "lakes and major rivers".
// Same server and tile caching (service worker) as the elevation.
//
// One tile size only: 0.16 deg at 512 px, ~35 m a pixel. Each tile keeps a
// small pyramid of water FRACTIONS so a far, coarse mesh ring still gets a
// continuous (paler) river instead of an aliased dotted line.

const WMS = 'https://data.geopf.fr/wms-r/wms';
const LAYER = 'IGNF_HYDROGRAPHY.HYDROGRAPHY';
const TD = 0.16;                 // tile size, degrees
const PX = 512;                  // tile pixels per side
const RADIUS_KM = 30;            // fetch around the aircraft
const MAX_INFLIGHT = 1;          // the elevation comes first: see busy()
const FILL = [171, 226, 239];    // IGN's water-surface fill colour

export class WaterCache {
  constructor() {
    this.tiles = new Map();      // "tx,ty" -> {state, mips:[Float32Array...]}
    this.queue = [];
    this.inflight = 0;
    this.onTile = null;
    this.enabled = true;
    this.stats = { loaded: 0, failed: 0 };
    // Set by the app: true while elevation tiles are loading or the server is
    // throttling. Water waits, so it never costs the terrain a 429.
    this.busy = () => false;
    this._wake = null;
  }

  /** Queue the tiles around (lat, lon), nearest first. */
  request(lat, lon) {
    if (!this.enabled) return;
    const dLat = RADIUS_KM / 111.1, dLon = dLat / Math.max(Math.cos(lat * Math.PI / 180), 0.2);
    const tx0 = Math.floor((lon - dLon) / TD), tx1 = Math.floor((lon + dLon) / TD);
    const ty0 = Math.floor((lat - dLat) / TD), ty1 = Math.floor((lat + dLat) / TD);
    let added = false;
    for (let ty = ty0; ty <= ty1; ty++)
      for (let tx = tx0; tx <= tx1; tx++) {
        const key = tx + ',' + ty;
        if (this.tiles.has(key)) continue;
        this.tiles.set(key, { state: 'queued', mips: null });
        this.queue.push({ key, tx, ty });
        added = true;
      }
    if (added) {
      const cx = lon / TD, cy = lat / TD;
      this.queue.sort((a, b) => ((a.tx + .5 - cx) ** 2 + (a.ty + .5 - cy) ** 2) -
                                ((b.tx + .5 - cx) ** 2 + (b.ty + .5 - cy) ** 2));
    }
    this._pump();
  }

  _pump() {
    if (this.queue.length && this.busy()) {
      if (!this._wake) this._wake = setTimeout(() => { this._wake = null; this._pump(); }, 700);
      return;
    }
    while (this.inflight < MAX_INFLIGHT && this.queue.length) {
      const q = this.queue.shift();
      this.inflight++;
      this._load(q).finally(() => { this.inflight--; this._pump(); });
    }
  }

  async _load({ key, tx, ty }) {
    const t = this.tiles.get(key);
    const la0 = ty * TD, lo0 = tx * TD;
    const url = `${WMS}?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&STYLES=&LAYERS=${LAYER}` +
      `&CRS=EPSG:4326&FORMAT=image/png&TRANSPARENT=true&WIDTH=${PX}&HEIGHT=${PX}` +
      `&BBOX=${la0.toFixed(4)},${lo0.toFixed(4)},${(la0 + TD).toFixed(4)},${(lo0 + TD).toFixed(4)}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url);
        if (res.status === 429 || res.status >= 500) throw new Error('busy ' + res.status);
        if (!res.ok) break;                         // outside France etc.: no water
        const bmp = await createImageBitmap(await res.blob());
        const cv = typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(PX, PX) : Object.assign(document.createElement('canvas'), { width: PX, height: PX });
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0, PX, PX);
        const d = ctx.getImageData(0, 0, PX, PX).data;
        const m0 = new Float32Array(PX * PX);
        let any = 0;
        for (let i = 0, p = 0; i < m0.length; i++, p += 4) {
          if (d[p + 3] > 200 && Math.abs(d[p] - FILL[0]) < 16 &&
              Math.abs(d[p + 1] - FILL[1]) < 16 && Math.abs(d[p + 2] - FILL[2]) < 16) { m0[i] = 1; any = 1; }
        }
        t.mips = any ? pyramid(m0) : null;          // null = dry tile, nothing to sample
        t.state = 'ok';
        this.stats.loaded++;
        if (any && this.onTile) this.onTile();
        return;
      } catch (e) {
        await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      }
    }
    t.state = 'failed';
    this.stats.failed++;
  }

  /**
   * Water fraction 0..1 at (lat, lon), averaged over about `cellM` metres —
   * the mesh cell size there. 0 where unknown.
   */
  sample(lat, lon, cellM) {
    const tx = Math.floor(lon / TD), ty = Math.floor(lat / TD);
    const t = this.tiles.get(tx + ',' + ty);
    if (!t || !t.mips) return 0;
    // pixel size ~ 35 m north-south; pick the pyramid level nearest the cell
    const pxM = TD * 111100 / PX;
    let lv = Math.round(Math.log2(Math.max(cellM / pxM, 1)));
    if (lv >= t.mips.length) lv = t.mips.length - 1;
    const n = PX >> lv, M = t.mips[lv];
    // pixel-area registered, row 0 = north
    let u = (lon / TD - tx) * n - 0.5, v = (1 - (lat / TD - ty)) * n - 0.5;
    u = Math.min(Math.max(u, 0), n - 1); v = Math.min(Math.max(v, 0), n - 1);
    const i0 = u | 0, j0 = v | 0, i1 = Math.min(i0 + 1, n - 1), j1 = Math.min(j0 + 1, n - 1);
    const fu = u - i0, fv = v - j0;
    const a = M[j0 * n + i0], b = M[j0 * n + i1], c = M[j1 * n + i0], e = M[j1 * n + i1];
    return (a + (b - a) * fu) * (1 - fv) + (c + (e - c) * fu) * fv;
  }
}

// 2x2 averages down to 8 px: fractions, so a river stays visible (paler) in
// coarse cells instead of vanishing or turning into dots.
function pyramid(m0) {
  const out = [m0];
  let n = PX, cur = m0;
  while (n > 8) {
    const h = n >> 1, nx = new Float32Array(h * h);
    for (let j = 0; j < h; j++)
      for (let i = 0; i < h; i++) {
        const o = 2 * j * n + 2 * i;
        nx[j * h + i] = 0.25 * (cur[o] + cur[o + 1] + cur[o + n] + cur[o + n + 1]);
      }
    out.push(nx); cur = nx; n = h;
  }
  return out;
}
