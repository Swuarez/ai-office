"""Build the Flow identity kit: SVGs, PNGs, app icons, favicons, and a board.

Run: python assets/brand/flow/build_kit.py
Requires: shapely, skia-python, Pillow.
"""
from io import BytesIO
from pathlib import Path
import struct

import skia
from PIL import Image, ImageDraw, ImageFont
from shapely.geometry import LineString, Point, box
from shapely.ops import unary_union

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parents[2]
MASTER = ROOT / "master"
PNG = ROOT / "png"
WEB = ROOT / "web"
PUBLIC = REPO / "public"
TAURI_ICONS = REPO / "src-tauri" / "icons"

INK = "#0A0A0F"
MINT = "#8CE0BD"
WHITE = "#FFFFFF"
PAPER = "#F7F7F4"

FONT_DIR = Path(r"C:\Windows\Fonts")


# ---------------------------------------------------------------- geometry
def rounded_rect(x0: float, y0: float, x1: float, y1: float, r: float):
    return unary_union(
        [
            box(x0 + r, y0, x1 - r, y1),
            box(x0, y0 + r, x1, y1 - r),
            Point(x0 + r, y0 + r).buffer(r),
            Point(x1 - r, y0 + r).buffer(r),
            Point(x0 + r, y1 - r).buffer(r),
            Point(x1 - r, y1 - r).buffer(r),
        ]
    )


def capsule_h(x0: float, x1: float, y: float, r: float):
    return rounded_rect(x0, y - r, x1, y + r, r)


def symbol_pipe(small: bool = False):
    """F-shaped conduit. The stem meets the tile's straight bottom edge."""
    if small:
        # Thicker cut for 16-32 px.
        top = capsule_h(72, 191, 68, 17)
        stem = box(72, 68, 106, 240)
        mid = capsule_h(89, 153, 128, 17)
    else:
        top = capsule_h(72, 175, 68, 15)
        stem = box(72, 68, 102, 240)
        mid = capsule_h(87, 151, 128, 15)
    return unary_union([top, stem, mid]).simplify(0.08, preserve_topology=True)


def sample_quad(p0, p1, p2, steps=24):
    pts = []
    for i in range(steps + 1):
        t = i / steps
        u = 1 - t
        pts.append(
            (
                u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0],
                u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1],
            )
        )
    return pts


def wordmark_geom():
    stroke = 13.0  # 26-unit stroke
    # f: top hook + stem
    hook = [(116.0, 56.0), (98.0, 56.0)] + sample_quad((98, 56), (72, 56), (72, 82))[1:]
    f_stem = LineString(hook + [(72.0, 200.0)]).buffer(stroke, cap_style=1, join_style=1, resolution=16)
    crossbar = LineString([(44, 110), (104, 110)]).buffer(stroke, cap_style=1, join_style=1)
    # l
    l_stem = LineString([(152, 56), (152, 200)]).buffer(stroke, cap_style=1, join_style=1)
    # o
    o_ring = Point(240, 148).buffer(39 + stroke, resolution=32).difference(
        Point(240, 148).buffer(39 - stroke, resolution=32)
    )
    # w
    w = LineString([(330, 96), (357.9, 200), (378, 124.9), (398.1, 200), (426, 96)]).buffer(
        stroke, cap_style=1, join_style=1, resolution=16
    )
    return unary_union([f_stem, crossbar, l_stem, o_ring, w]).simplify(0.08, preserve_topology=True)


def to_path(geom) -> str:
    polys = list(geom.geoms) if geom.geom_type == "MultiPolygon" else [geom]

    def ring(coords):
        pts = " L".join(f"{x:.2f} {y:.2f}" for x, y in coords)
        return f"M{pts} Z"

    out = []
    for poly in polys:
        if poly.is_empty:
            continue
        out.append(ring(poly.exterior.coords))
        for interior in poly.interiors:
            out.append(ring(interior.coords))
    return " ".join(out)


PIPE = to_path(symbol_pipe(False))
PIPE_SMALL = to_path(symbol_pipe(True))
WORD = to_path(wordmark_geom())


# ---------------------------------------------------------------- svg files
def svg(viewbox: str, body: str, title: str) -> str:
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{viewbox}" role="img" '
        f'aria-labelledby="t"><title id="t">{title}</title>{body}</svg>\n'
    )


def tile_markup(pipe_color: str, small: bool = False, tile_color: str = INK) -> str:
    return (
        f'<rect x="16" y="16" width="224" height="224" rx="56" fill="{tile_color}"/>'
        f'<path d="{PIPE_SMALL if small else PIPE}" fill="{pipe_color}" fill-rule="evenodd"/>'
    )


def pipe_markup(color: str) -> str:
    return f'<path d="{PIPE}" fill="{color}" fill-rule="evenodd"/>'


def word_markup(color: str) -> str:
    return f'<path d="{WORD}" fill="{color}" fill-rule="evenodd"/>'


def write(name: str, content: str) -> None:
    MASTER.mkdir(parents=True, exist_ok=True)
    (MASTER / name).write_text(content, encoding="utf-8")


def build_svgs() -> None:
    write("flow-symbol.svg", svg("0 0 256 256", tile_markup(MINT), "Flow symbol"))
    write("flow-symbol-small.svg", svg("0 0 256 256", tile_markup(MINT, small=True), "Flow symbol, small size"))
    write("flow-symbol-mono.svg", svg("0 0 256 256", tile_markup(WHITE), "Flow symbol, one colour"))
    write("flow-symbol-reversed.svg", svg("0 0 256 256", tile_markup(INK, tile_color=WHITE), "Flow symbol, reversed"))
    write("flow-symbol-mint.svg", svg("0 0 256 256", pipe_markup(MINT), "Flow symbol, mint"))
    write("flow-symbol-black.svg", svg("0 0 256 256", pipe_markup(INK), "Flow symbol, black"))
    write("flow-symbol-white.svg", svg("0 0 256 256", pipe_markup(WHITE), "Flow symbol, white"))
    write("flow-favicon.svg", svg("0 0 256 256", tile_markup(MINT, small=True), "Flow favicon"))

    write("flow-wordmark.svg", svg("0 0 470 256", word_markup(INK), "Flow wordmark"))
    write("flow-wordmark-white.svg", svg("0 0 470 256", word_markup(WHITE), "Flow wordmark, reversed"))
    write("flow-wordmark-mint.svg", svg("0 0 470 256", word_markup(MINT), "Flow wordmark, mint"))

    # Cropped transparent mark for the app sidebar.
    (PUBLIC / "flow-mark.svg").write_text(
        svg("60 39 127 213", pipe_markup(MINT), "Flow"), encoding="utf-8"
    )

    # Horizontal lockup: tile + wordmark.
    horiz = tile_markup(MINT) + f'<g transform="translate(257,0)">{word_markup(INK)}</g>'
    write("flow-lockup-horizontal.svg", svg("0 0 712 256", horiz, "Flow horizontal lockup"))

    # Reversed horizontal: white tile, ink pipe, white wordmark on dark.
    rev = tile_markup(INK, tile_color=WHITE) + f'<g transform="translate(257,0)">{word_markup(WHITE)}</g>'
    write("flow-lockup-horizontal-reversed.svg", svg("0 0 712 256", rev, "Flow horizontal lockup, reversed"))

    # Stacked lockup.
    stacked = (
        f'<g transform="translate(82,34)">{tile_markup(MINT)}</g>'
        f'<g transform="translate(34,310) scale(0.75)">{word_markup(INK)}</g>'
    )
    write("flow-lockup-stacked.svg", svg("0 0 420 520", stacked, "Flow stacked lockup"))

    rev_stacked = (
        f'<g transform="translate(82,34)">{tile_markup(INK, tile_color=WHITE)}</g>'
        f'<g transform="translate(34,310) scale(0.75)">{word_markup(WHITE)}</g>'
    )
    write("flow-lockup-stacked-reversed.svg", svg("0 0 420 520", rev_stacked, "Flow stacked lockup, reversed"))


# ---------------------------------------------------------------- raster
def render(path: Path, width: int, height: int, bg=None) -> Image.Image:
    stream = skia.Stream.MakeFromFile(str(path))
    dom = skia.SVGDOM.MakeFromStream(stream)
    surface = skia.Surface(width, height)
    canvas = surface.getCanvas()
    canvas.clear(skia.Color(*(bg or (0, 0, 0, 0))))
    dom.setContainerSize(skia.Size.Make(width, height))
    dom.render(canvas)
    data = surface.makeImageSnapshot().encodeToData(skia.kPNG, 100)
    return Image.open(BytesIO(bytes(data))).convert("RGBA")


def save_ico(path: Path, entries) -> None:
    """Write a multi-size ICO with one PNG per size (mixed sources allowed)."""
    blobs = []
    for size, img in entries:
        buf = BytesIO()
        img.save(buf, format="PNG")
        blobs.append((size, buf.getvalue()))
    header = struct.pack("<HHH", 0, 1, len(blobs))
    offset = 6 + 16 * len(blobs)
    directory = b""
    for size, data in blobs:
        side = 0 if size >= 256 else size
        directory += struct.pack("<BBBBHHII", side, side, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    path.write_bytes(header + directory + b"".join(data for _, data in blobs))


def render_ico(path: Path, small_svg: Path, normal_svg: Path) -> None:
    entries = [(size, render(small_svg, size, size)) for size in (16, 24, 32)]
    entries += [(size, render(normal_svg, size, size)) for size in (48, 64, 128, 256)]
    save_ico(path, entries)


def build_pngs() -> None:
    PNG.mkdir(parents=True, exist_ok=True)
    WEB.mkdir(parents=True, exist_ok=True)

    # Symbol sizes for review and delivery.
    for size in (512, 256, 128, 64, 48, 32, 16):
        render(MASTER / "flow-symbol.svg", size, size).save(PNG / f"flow-symbol-{size}.png")
    for name in ("flow-symbol-mono", "flow-symbol-reversed", "flow-symbol-mint", "flow-symbol-black", "flow-symbol-white"):
        render(MASTER / f"{name}.svg", 256, 256).save(PNG / f"{name}-256.png")

    # App icon masters.
    render(MASTER / "flow-symbol.svg", 1024, 1024).save(PNG / "flow-app-icon-1024.png")
    render(MASTER / "flow-symbol-small.svg", 256, 256).save(PNG / "flow-app-icon-small-256.png")

    # Lockups.
    render(MASTER / "flow-lockup-horizontal.svg", 1440, 512, (247, 247, 244, 255)).save(
        PNG / "flow-lockup-horizontal.png"
    )
    render(MASTER / "flow-lockup-horizontal.svg", 720, 256).save(PNG / "flow-lockup-horizontal-transparent.png")
    render(MASTER / "flow-lockup-stacked.svg", 840, 1040, (247, 247, 244, 255)).save(PNG / "flow-lockup-stacked.png")
    render(MASTER / "flow-lockup-horizontal-reversed.svg", 1424, 512).save(
        PNG / "flow-lockup-horizontal-reversed.png"
    )
    render(MASTER / "flow-lockup-stacked-reversed.svg", 840, 1040).save(
        PNG / "flow-lockup-stacked-reversed.png"
    )

    # Web icon set: favicon.ico + PNGs + manifest.
    render_ico(PUBLIC / "favicon.ico", MASTER / "flow-symbol-small.svg", MASTER / "flow-symbol.svg")
    (PUBLIC / "favicon.svg").write_text((MASTER / "flow-favicon.svg").read_text(encoding="utf-8"), encoding="utf-8")
    for size in (192, 512):
        render(MASTER / "flow-symbol.svg", size, size).save(WEB / f"flow-icon-{size}.png")
    (WEB / "site.webmanifest").write_text(
        """{
  "name": "Flow",
  "short_name": "Flow",
  "description": "Local AI office",
  "theme_color": "#0A0A0F",
  "background_color": "#0A0A0F",
  "display": "standalone",
  "icons": [
    { "src": "flow-icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "flow-icon-512.png", "sizes": "512x512", "type": "image/png" }
  ]
}
""",
        encoding="utf-8",
    )
    (WEB / "head.html").write_text(
        """<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="apple-touch-icon" href="/web/flow-icon-192.png">
<link rel="manifest" href="/web/site.webmanifest">
<meta name="theme-color" content="#0A0A0F">
""",
        encoding="utf-8",
    )

    # Tauri desktop icons.
    TAURI_ICONS.mkdir(parents=True, exist_ok=True)
    render(MASTER / "flow-symbol-small.svg", 32, 32).save(TAURI_ICONS / "32x32.png")
    render(MASTER / "flow-symbol.svg", 128, 128).save(TAURI_ICONS / "128x128.png")
    render(MASTER / "flow-symbol.svg", 256, 256).save(TAURI_ICONS / "128x128@2x.png")
    render(MASTER / "flow-symbol.svg", 512, 512).save(TAURI_ICONS / "icon.png")
    render_ico(TAURI_ICONS / "icon.ico", MASTER / "flow-symbol-small.svg", MASTER / "flow-symbol.svg")


# ---------------------------------------------------------------- board
def font(name: str, size: int) -> ImageFont.FreeTypeFont:
    for candidate in (name, "segoeui.ttf"):
        path = FONT_DIR / candidate
        if path.exists():
            return ImageFont.truetype(str(path), size)
    return ImageFont.load_default()


def build_board() -> None:
    W, H = 1600, 1000
    board = Image.new("RGBA", (W, H), PAPER)
    d = ImageDraw.Draw(board)
    f_title = font("segoeuib.ttf", 44)
    f_sub = font("segoeui.ttf", 21)
    f_h2 = font("segoeuib.ttf", 24)
    f_body = font("segoeui.ttf", 17)
    f_small = font("segoeui.ttf", 13)
    f_mono = font("consola.ttf", 15)

    d.text((64, 48), "Flow — identity", font=f_title, fill=INK)
    d.text((64, 106), "Conduit: an F-shaped pipe in an ink tile. Work moves through the office.", font=f_sub, fill="#555555")

    # Hero card
    d.rounded_rectangle((64, 160, 880, 430), radius=20, fill="#FFFFFF", outline="#E4E4E0")
    hero = render(MASTER / "flow-lockup-horizontal.svg", 720, 256)
    hero = hero.resize((680, 242), Image.LANCZOS)
    board.alpha_composite(hero, (118, 200))

    # Symbol variants
    d.rounded_rectangle((920, 160, 1536, 430), radius=20, fill="#FFFFFF", outline="#E4E4E0")
    d.text((952, 184), "Symbol", font=f_h2, fill=INK)
    for i, (name, label) in enumerate(
        [("flow-symbol.svg", "Primary"), ("flow-symbol-mono.svg", "One colour"), ("flow-symbol-reversed.svg", "Reversed")]
    ):
        if name == "flow-symbol-reversed.svg":
            d.rounded_rectangle((952 + i * 190 - 12, 218, 952 + i * 190 + 132, 354), radius=20, fill=INK)
        art = render(MASTER / name, 256, 256)
        art = art.resize((120, 120), Image.LANCZOS)
        board.alpha_composite(art, (952 + i * 190, 230))
        d.text((952 + i * 190, 368), label, font=f_small, fill="#6B6B6B")

    # App icon sizes
    d.text((64, 468), "App icon", font=f_h2, fill=INK)
    x = 64
    for size in (128, 64, 48, 32, 16):
        name = "flow-symbol-small.svg" if size <= 32 else "flow-symbol.svg"
        art = render(MASTER / name, size, size)
        board.alpha_composite(art, (x, 508 + (128 - size) // 2))
        d.text((x, 648), f"{size}", font=f_small, fill="#6B6B6B")
        x += size + 34

    # Colour chips
    d.text((64, 700), "Colour", font=f_h2, fill=INK)
    chips = [(INK, "Ink", "#0A0A0F"), (MINT, "Flow Mint", "#8CE0BD"), (PAPER, "Paper", "#F7F7F4")]
    x = 64
    for color, name, hexv in chips:
        d.rounded_rectangle((x, 742, x + 220, 816), radius=12, fill=color, outline="#E4E4E0")
        label_color = "#FFFFFF" if color == INK else INK
        d.text((x + 16, 754), name, font=f_body, fill=label_color)
        d.text((x + 16, 778), hexv, font=f_mono, fill=label_color)
        x += 240

    # Dark UI mock: sidebar
    d.rounded_rectangle((880, 468, 1150, 900), radius=18, fill="#0A0A10", outline="#1A1A22")
    d.text((904, 492), "Sidebar", font=f_small, fill="#8B8B99")
    mark = render(MASTER / "flow-symbol-mint.svg", 256, 256).resize((30, 30), Image.LANCZOS)
    board.alpha_composite(mark, (904, 524))
    d.text((942, 528), "flow", font=font("segoeuib.ttf", 20), fill="#ECECF1")
    d.ellipse((946, 552, 952, 558), fill="#7EE2A8")
    d.text((958, 546), "Live", font=f_small, fill="#A6A6B4")
    for i, label in enumerate(["Office", "Rooms", "Brain", "Agents", "Approvals", "Customize"]):
        y = 596 + i * 40
        if i == 0:
            d.rounded_rectangle((900, y - 8, 1128, y + 26), radius=9, fill="#FFFFFF")
            d.text((916, y - 2), label, font=f_body, fill="#0A0A0F")
        else:
            d.text((916, y - 2), label, font=f_body, fill="#A6A6B4")

    # Window mock
    d.rounded_rectangle((1180, 468, 1536, 900), radius=18, fill="#0A0A10", outline="#1A1A22")
    d.text((1204, 492), "Window", font=f_small, fill="#8B8B99")
    d.rounded_rectangle((1204, 524, 1512, 876), radius=12, fill="#111119", outline="#262631")
    d.rounded_rectangle((1204, 524, 1512, 560), radius=12, fill="#17171F")
    icon = render(MASTER / "flow-symbol.svg", 24, 24)
    board.alpha_composite(icon, (1216, 530))
    d.text((1248, 531), "Flow", font=f_small, fill="#ECECF1")
    d.text((1224, 590), "Office", font=font("segoeuib.ttf", 26), fill="#ECECF1")
    d.text((1224, 630), "Coding · 2 active", font=f_body, fill="#A6A6B4")
    d.rounded_rectangle((1224, 680, 1492, 850), radius=10, fill="#16161E", outline="#262631")
    d.text((1244, 700), "Task", font=f_small, fill="#8B8B99")
    d.text((1244, 724), "Build the release notes", font=f_body, fill="#ECECF1")
    d.text((1244, 754), "Agent: Dev · working", font=f_small, fill="#8CE0BD")

    d.text((64, 944), "Flow identity · Conduit mark · Ink #0A0A0F · Flow Mint #8CE0BD", font=f_small, fill="#6B6B6B")
    board.convert("RGB").save(ROOT / "flow-brand-board.png", "PNG")
    print(f"wrote {ROOT / 'flow-brand-board.png'}")


if __name__ == "__main__":
    build_svgs()
    build_pngs()
    build_board()
    print("kit built")
