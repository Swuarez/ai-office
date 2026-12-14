import bpy
import numpy as np

UV_MODE = 'box'  # 'box' or 'smart'

tgt = bpy.data.objects['SM_AgentBot']
me = tgt.data
co = np.empty(len(me.vertices) * 3, dtype=np.float32)
me.vertices.foreach_get('co', co)
co = co.reshape(-1, 3)
mn = co.min(axis=0)
mx = co.max(axis=0)
SX, SY, SZ = [float(v) for v in (mx - mn)]

CELLKEYS = [('X', -1), ('X', 1), ('Y', -1), ('Y', 1), ('Z', -1), ('Z', 1)]
rows = [
    [('X', -1, SY, SZ), ('X', 1, SY, SZ), ('Y', -1, SX, SZ)],
    [('Y', 1, SX, SZ), ('Z', -1, SX, SY), ('Z', 1, SX, SY)],
]
scale = min(
    1.0 / max(sum(c[2] for c in r) for r in rows),
    1.0 / sum(max(c[3] for c in r) for r in rows),
)
cells = {}
y = 0.0
for r in rows:
    x = 0.0
    for ax, sgn, w, hh in r:
        cells[(ax, sgn)] = (x * scale, y, w * scale, hh * scale)
        x += w
    y += max(c[3] for c in r) * scale

me.calc_loop_triangles()
nl = len(me.loops)
uv = np.zeros((nl, 2), dtype=np.float32)
RES = 2048
guard_px = 2.5

pn = np.empty(len(me.polygons) * 3, dtype=np.float32)
me.polygons.foreach_get('normal', pn)
pn = pn.reshape(-1, 3)
pc = np.empty(len(me.polygons) * 3, dtype=np.float32)
me.polygons.foreach_get('center', pc)
pc = pc.reshape(-1, 3)

if UV_MODE == 'smart':
    # Distortion-minimizing charts, one surface per texel: no projection
    # ambiguity anywhere on the model.
    for ob in bpy.context.selected_objects:
        ob.select_set(False)
    bpy.context.view_layer.objects.active = tgt
    tgt.select_set(True)
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(
        angle_limit=1.5533,
        island_margin=0.002,
        area_weight=0.0,
        correct_aspect=True,
        scale_to_bounds=False,
    )
    bpy.ops.object.mode_set(mode='OBJECT')
    uv = np.empty((nl, 2), dtype=np.float32)
    me.uv_layers[0].data.foreach_get('uv', uv.ravel())
else:
    # --- per-face projection cell ---
    # The shoulder cap wraps under the head, so a top-down cell bakes the head's
    # white over it. Project the whole shoulder region from +/-X instead, where
    # nothing occludes it, and the shelf under the head with it.
    pax = np.argmax(np.abs(pn), axis=1)
    psgn = np.sign(pn[np.arange(len(pn)), pax]).astype(np.int32)
    psgn[psgn == 0] = 1
    cx, cy, cz = pc[:, 0], pc[:, 1], pc[:, 2]
    # The cap is a band in |x| and z that wraps front-to-back around the
    # shoulder lobe. Selecting only the outer half (|cx| > 0.235) left the
    # back-facing cap in the +Y cell, where the torso back occluded it and
    # painted white bites into it. Take the whole painted band plus a white
    # margin, and project it from +/-X where nothing occludes it.
    zone = (
        (np.abs(cx) > 0.12)
        & (np.abs(cx) < 0.33)
        & (cz > 0.37)
        & (cz < 0.515)
    )
    shelf = (pn[:, 2] > 0.5) & (cz > 0.36) & (cz < 0.52) & (np.abs(cx) > 0.14)
    ov = zone | shelf
    # Dedicated shoulder cells: the cap mask is a rounded rect in |x|,z, so
    # project each shoulder along Y. That turns the paint boundary into a
    # straight line in UV instead of a curve squeezed by the +/-X projection,
    # which produced comb-like texel stripes. Front and back can share one
    # cell because the mask does not depend on y.
    pax[ov] = 1
    psgn[ov] = 1

    # Soles get their own cell too: in the -Z cell the sole is the frontmost
    # surface, so it used to overwrite the shoulder and head undersides.
    sole = (pn[:, 2] < -0.5) & (cz < 0.10)
    sole_cell = (0.02, 0.93, 0.07, 0.06)

    def sel_verts(sel):
        return np.concatenate(
            [co[list(me.polygons[int(i)].vertices)] for i in np.nonzero(sel)[0]], axis=0
        )

    so_v = sel_verts(sole)
    so_x0 = float(so_v[:, 0].min()); so_x1 = float(so_v[:, 0].max())
    so_y0 = float(so_v[:, 1].min()); so_y1 = float(so_v[:, 1].max())
    so_sx = so_x1 - so_x0; so_sy = so_y1 - so_y0
    mnSO = np.array([so_x0, so_y0, 0.0], dtype=np.float32)

    # Dedicated shoulder cells: only the shoulder surface bakes there, so the
    # arm below it cannot fight it for texels along the projection axis.
    # Bounds come from vertices, not face centers: edge vertices must stay
    # inside the cell or filtering samples the neighbouring atlas cell.
    SX0 = float(max(c[0] + c[2] for (ax, sgn), c in cells.items() if sgn == -1 and ax == 'Y')) + 0.012
    SY0 = 0.02
    row0_end = max(c[1] + c[3] for c in cells.values() if c[1] == 0.0)
    shcells = {}
    shmaps = {}
    for side, ssel in ((0, ov & (cx < 0)), (1, ov & (cx >= 0))):
        sv_v = sel_verts(ssel)
        sx0w = float(sv_v[:, 0].min()); sx1w = float(sv_v[:, 0].max())
        sz0w = float(sv_v[:, 2].min()); sz1w = float(sv_v[:, 2].max())
        sw = sx1w - sx0w
        sh = sz1w - sz0w
        cw = sh * scale
        ch = sw * scale
        x0 = SX0 + side * (cw + 0.012)
        if x0 + cw > 1.0 or SY0 + ch > row0_end:
            raise RuntimeError('shoulder cells do not fit: %.5f %.5f' % (cw, ch))
        shcells[side] = (x0, SY0, cw, ch)
        shmaps[side] = (
            np.array([sx0w, 0.0, sz0w], dtype=np.float32),
            (sh, sw),
            (2, 0),
        )

    for p in me.polygons:
        if sole[p.index]:
            x0, y0, cw, ch = sole_cell
            u, v = 0, 1
            sv = (so_sx, so_sy)
            mnv = mnSO
        elif ov[p.index]:
            side = 0 if cx[p.index] < 0 else 1
            x0, y0, cw, ch = shcells[side]
            mnv, sv, (u, v) = shmaps[side]
        else:
            a = int(pax[p.index])
            ax = 'XYZ'[a]
            sgn = int(psgn[p.index])
            x0, y0, cw, ch = cells[(ax, sgn)]
            mnv = mn
            if ax == 'X':
                u, v = 1, 2
                sv = (SY, SZ)
            elif ax == 'Y':
                u, v = 0, 2
                sv = (SX, SZ)
            else:
                u, v = 0, 1
                sv = (SX, SY)
        for li in p.loop_indices:
            p3 = co[me.loops[li].vertex_index]
            iu = guard_px / (cw * RES)
            iv = guard_px / (ch * RES)
            uv[li] = (
                x0 + (iu + (p3[u] - mnv[u]) / sv[0] * (1 - 2 * iu)) * cw,
                y0 + (iv + (p3[v] - mnv[v]) / sv[1] * (1 - 2 * iv)) * ch,
            )
    me.uv_layers[0].data.foreach_set('uv', uv.ravel())

ntri = len(me.loop_triangles)
tl = np.empty(ntri * 3, dtype=np.int32)
me.loop_triangles.foreach_get('loops', tl)
tl = tl.reshape(-1, 3)
lt = np.empty(ntri, dtype=np.int32)
me.loop_triangles.foreach_get('polygon_index', lt)
if UV_MODE == 'smart':
    pax = np.argmax(np.abs(pn), axis=1)
    psgn = np.sign(pn[np.arange(len(pn)), pax]).astype(np.int32)
    psgn[psgn == 0] = 1
taxis = pax[lt].astype(np.int8)
tsgn = psgn[lt].astype(np.int8)
lv = np.empty(nl, dtype=np.int32)
me.loops.foreach_get('vertex_index', lv)
lp = co[lv]

SC = 2.0


def rr(x, z, cx, cz, hw, hh, r):
    dx = np.abs(x - cx)
    dz = np.abs(z - cz)
    inside = (dx <= hw) & (dz <= hh)
    corner = (dx > hw - r) & (dz > hh - r)
    return inside & (~corner | (np.hypot(dx - (hw - r), dz - (hh - r)) <= r))


ECX, ECZ, ER = 0.248, 1.352, 0.168


def masks(x, y, z):
    X = x * SC
    Y = y * SC
    Z = z * SC
    idx = np.zeros(len(X), dtype=np.int8)
    idx[Z < 0.128] = 3
    visor = (Y < -0.335) & rr(X, Z, 0, 1.492, 0.483, 0.286, 0.18)
    chest = rr(X, Z, 0, 0.733, 0.253, 0.292, 0.10) & (Y < -0.07) & (np.abs(X) < 0.30)
    idx[chest] = 2
    idx[visor] = 1
    idx[rr(np.abs(X), Z, 0.455, 0.892, 0.156, 0.096, 0.055)] = 2
    d = np.hypot(np.abs(X) - ECX, Z - ECZ)
    ang = np.degrees(np.arctan2(Z - ECZ, np.abs(X) - ECX))
    eye = (np.abs(d - ER) < 0.0195) & (ang > -8) & (ang < 188) & visor
    return idx, eye


COL = np.array(
    [
        [0.888, 0.888, 0.9216],
        [0.00213, 0.00213, 0.0029],
        [0.00577, 0.00577, 0.0065],
        [0.00364, 0.00364, 0.0042],
    ],
    dtype=np.float32,
)
ROUGH = np.array([0.34, 0.10, 0.12, 0.62], dtype=np.float32)

RES = 2048
accC = np.zeros((RES, RES, 3), dtype=np.float32)
accR = np.zeros((RES, RES), dtype=np.float32)
accE = np.zeros((RES, RES), dtype=np.float32)
accN = np.zeros((RES, RES), dtype=np.float32)

for oy in (0.25, 0.75):
    for ox in (0.25, 0.75):
        dep = np.full((RES, RES), -1e9, dtype=np.float32)
        for t in range(ntri):
            l0, l1, l2 = int(tl[t][0]), int(tl[t][1]), int(tl[t][2])
            p0 = uv[l0] * RES + (ox - 0.5, oy - 0.5)
            p1 = uv[l1] * RES + (ox - 0.5, oy - 0.5)
            p2 = uv[l2] * RES + (ox - 0.5, oy - 0.5)
            xmin = max(int(min(p0[0], p1[0], p2[0])) - 1, 0)
            xmax = min(int(max(p0[0], p1[0], p2[0])) + 1, RES - 1)
            ymin = max(int(min(p0[1], p1[1], p2[1])) - 1, 0)
            ymax = min(int(max(p0[1], p1[1], p2[1])) + 1, RES - 1)
            if xmax < xmin or ymax < ymin:
                continue
            gx, gy = np.meshgrid(
                np.arange(xmin, xmax + 1) + 0.5, np.arange(ymin, ymax + 1) + 0.5
            )
            det = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p1[1] - p0[1]) * (p2[0] - p0[0])
            if abs(det) < 1e-12:
                continue
            w1 = ((gx - p0[0]) * (p2[1] - p0[1]) - (gy - p0[1]) * (p2[0] - p0[0])) / det
            w2 = ((p1[0] - p0[0]) * (gy - p0[1]) - (p1[1] - p0[1]) * (gx - p0[0])) / det
            w0 = 1 - w1 - w2
            ins = (w0 >= 0) & (w1 >= 0) & (w2 >= 0)
            if not ins.any():
                continue
            a = lp[l0]
            b = lp[l1]
            c = lp[l2]
            px = w0 * a[0] + w1 * b[0] + w2 * c[0]
            py = w0 * a[1] + w1 * b[1] + w2 * c[1]
            pz = w0 * a[2] + w1 * b[2] + w2 * c[2]
            yi, xi = np.nonzero(ins)
            yy = yi + ymin
            xx = xi + xmin
            ax = int(taxis[t])
            sg = float(tsgn[t])
            if ax == 0:
                cur = px * sg
            elif ax == 1:
                cur = py * sg
            else:
                cur = pz * sg
            cur_in = cur[ins]
            take = cur_in > dep[yy, xx]
            if not take.any():
                continue
            yy2 = yy[take]
            xx2 = xx[take]
            dep[yy2, xx2] = cur_in[take]
            idxs, eyes = masks(px[ins][take], py[ins][take], pz[ins][take])
            accC[yy2, xx2] += COL[idxs]
            accR[yy2, xx2] += ROUGH[idxs]
            accE[yy2, xx2] = np.maximum(accE[yy2, xx2], np.where(eyes, 1.0, 0.0))
            accN[yy2, xx2] += 1.0

cov = accN > 0
img = np.zeros((RES, RES, 3), dtype=np.float32)
rgh = np.zeros((RES, RES), dtype=np.float32)
emi = np.zeros((RES, RES), dtype=np.float32)
img[cov] = accC[cov] / accN[cov][:, None]
rgh[cov] = accR[cov] / accN[cov]
emi[cov] = accE[cov]
filled = cov.copy()
for _ in range(16):
    for axis, step in ((0, 1), (0, -1), (1, 1), (1, -1)):
        sel = np.roll(filled, step, axis) & ~filled
        if sel.any():
            img[sel] = np.roll(img, step, axis)[sel]
            rgh[sel] = np.roll(rgh, step, axis)[sel]
            emi[sel] = np.roll(emi, step, axis)[sel]
            filled |= sel


def save(name, arr, path, srgb):
    old = bpy.data.images.get(name)
    if old:
        bpy.data.images.remove(old)
    im = bpy.data.images.new(name, RES, RES, alpha=False)
    im.colorspace_settings.name = 'sRGB' if srgb else 'Non-Color'
    p4 = np.ones((RES, RES, 4), dtype=np.float32)
    if arr.ndim == 3:
        p4[:, :, :3] = arr
    else:
        p4[:, :, 0] = arr
        p4[:, :, 1] = arr
        p4[:, :, 2] = arr
    im.pixels.foreach_set(p4.ravel())
    im.filepath_raw = path
    im.file_format = 'PNG'
    im.save()


save('TEX_BaseColor', img, r'D:\AI APP\assets\3d\agentbot_basecolor.png', True)
save('TEX_Rough', rgh, r'D:\AI APP\assets\3d\agentbot_roughness.png', False)
save('TEX_Emit', emi, r'D:\AI APP\assets\3d\agentbot_emissive.png', False)

RESULT = {
    'layout': UV_MODE,
    'coverage_pct': round(100 * float(cov.mean()), 1),
    'scale': round(scale, 4),
    'texels_per_mm': round(RES * scale / 1000, 3),
}
