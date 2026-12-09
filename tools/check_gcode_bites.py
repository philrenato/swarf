# Replays a ShopBot/G-code file against a block of wood (top at Z 0) and reports every move that bites
# deeper than the step-down into wood still standing, and every rapid that touches wood.
#   python3 tools/check_gcode_bites.py FILE.sbp --down 7 [--dia 6.35] [--ball] [--res 0.4] [--json] (needs numpy)
# The bite is the depth over at least 1 mm2 of the bit's middle 60%, against the wood as it stood when the move began:
# a pass beside a wall or a sliver where two grooves meet is not a bite; a link through standing wood is (12-08).
import re, sys, json, argparse
import numpy as np
ap = argparse.ArgumentParser(); ap.add_argument('file'); ap.add_argument('--down', type=float, required=True)
ap.add_argument('--dia', type=float, default=6.35); ap.add_argument('--ball', action='store_true')
ap.add_argument('--res', type=float, default=0.4); ap.add_argument('--tol', type=float, default=0.35); ap.add_argument('--json', action='store_true'); ap.add_argument('--upto', type=int, default=0); ap.add_argument('--at', default='')
a = ap.parse_args()
inch = False; x = y = z = 0.0; segs = []
for n, L in enumerate(open(a.file), 1):
    if L.startswith("'UNITS:IN") or L.startswith('G20'): inch = True
    m = re.match(r'(G0|G1|G00|G01|M3|J3|J2|JZ|MZ|M2)[\s,]*(.*)', L.strip())
    if not m: continue
    c = m.group(1); rest = m.group(2)
    if c in ('G0', 'G1', 'G00', 'G01'):
        d = dict((k, float(v)) for k, v in re.findall(r'([XYZ])\s*(-?[\d.]+)', rest))
        nx, ny, nz = d.get('X', x), d.get('Y', y), d.get('Z', z)
        rapid = c in ('G0', 'G00')
    else:  # ShopBot native: M3,x,y,z  J3,x,y,z  J2,x,y  JZ,z  MZ,z  M2,x,y
        v = [float(t) for t in rest.split(',') if t.strip() != '']
        rapid = c.startswith('J')
        if c in ('M3', 'J3'): nx, ny, nz = v[0], v[1], v[2]
        elif c in ('M2', 'J2'): nx, ny, nz = v[0], v[1], z
        else: nx, ny, nz = x, y, v[0]
    k = 25.4 if inch else 1.0
    segs.append((n, rapid, x*k, y*k, z*k, nx*k, ny*k, nz*k)); x, y, z = nx, ny, nz
S = np.array([s[2:] for s in segs]); R = a.dia / 2; G = a.res
xmin, ymin = S[:, [0, 3]].min() - R - 2, S[:, [1, 4]].min() - R - 2
W = int((S[:, [0, 3]].max() + R + 2 - xmin) / G) + 1; Hh = int((S[:, [1, 4]].max() + R + 2 - ymin) / G) + 1
top = 0.0; H = np.full((Hh, W), top)
r = int(R / G) + 1; yy, xx = np.mgrid[-r:r + 1, -r:r + 1]; d2 = (xx * xx + yy * yy) * G * G
disk = d2 <= R * R
core = d2 <= (0.6 * R) ** 2  # the bite is measured under the bit's middle: a wall shaved by its edge is a pass beside it
prof = np.where(disk, (R - np.sqrt(np.maximum(R * R - d2, 0))) if a.ball else 0.0, 1e9)  # bit surface above its tip
bad = []; worst = 0.0
for (n, rapid, x0, y0, z0, x1, y1, z1) in segs:
    if a.upto and n > a.upto: break
    if max(z0, z1) >= top and rapid: continue
    L = np.hypot(x1 - x0, y1 - y0); steps = max(1, int(L / G))
    eng = 0.0; pts = []
    # measured against the wood as it stood when the move began, then cut
    for t in np.linspace(0, 1, steps + 1):
        px, py, pz = x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t
        if pz >= top: continue
        i, j = int(round((py - ymin) / G)), int(round((px - xmin) / G))
        sl = H[i - r:i + r + 1, j - r:j + r + 1]
        if sl.shape != disk.shape: continue
        v = np.sort((sl - (pz + prof))[core])[::-1]; e = float(v[min(len(v) - 1, max(0, int(round(1 / (G * G))) - 1))])  # over at least 1 mm2: a sliver is not a wall
        if e > eng: eng = e
        pts.append((i, j, pz))
    for (i, j, pz) in pts:
        sl = H[i - r:i + r + 1, j - r:j + r + 1]
        np.minimum(sl, pz + prof, out=sl)
    # a straight plunge is a drill, not a bite sideways; a short ramp shorter than the bit is an entry
    sideways = L > a.dia * 0.5
    if rapid and eng > 0.05: bad.append(('rapid in wood', n, round(eng, 2), round(L, 1)))
    elif (not rapid) and sideways and eng > a.down + a.tol: bad.append(('bite', n, round(eng, 2), round(L, 1)))
    if not rapid and sideways: worst = max(worst, eng)
if a.at:
    for pt in a.at.split(';'):
        px, py = map(float, pt.split(',')); i, j = int(round((py - ymin) / G)), int(round((px - xmin) / G))
        print('wood top at', pt, '=', round(float(H[i, j]), 2))
out = {'file': a.file, 'moves': len(segs), 'down': a.down, 'worst_bite': round(worst, 2), 'bad': len(bad), 'first': bad[:5],
       'deepest': round(float(H.min()), 2)}
print(json.dumps(out) if a.json else out)
