"""Render Flow logo concepts at review sizes and compose a concept board.

Usage: python assets/brand/flow/concepts/render_concepts.py
Requires: skia-python, Pillow.
"""
from pathlib import Path

import skia
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
CONCEPTS = [
    ("concept-a-v2.svg", "A · Current", "Letterform", "One continuous stroke: work flowing\nthrough the office."),
    ("concept-b.svg", "B · Trace", "Letterform", "A precise F with a cut corner\nand square terminals."),
    ("concept-c.svg", "C · Conduit", "Emblem", "An F-shaped pipe in an app tile:\ntasks moving through."),
]
SIZES = [64, 32, 16]
FONT_DIR = Path(r"C:\Windows\Fonts")
BG = (247, 247, 244, 255)
INK = (22, 22, 22, 255)
MUTED = (107, 107, 107, 255)
LINE = (228, 228, 224, 255)
CARD = (255, 255, 255, 255)
GREEN = (16, 122, 87, 255)


def load_font(name: str, size: int) -> ImageFont.FreeTypeFont:
    for candidate in (name, "segoeui.ttf"):
        path = FONT_DIR / candidate
        if path.exists():
            return ImageFont.truetype(str(path), size)
    return ImageFont.load_default()


def render_svg(path: Path, size: int, bg: tuple[int, int, int, int] | None = None) -> Image.Image:
    stream = skia.Stream.MakeFromFile(str(path))
    dom = skia.SVGDOM.MakeFromStream(stream)
    surface = skia.Surface(size, size)
    canvas = surface.getCanvas()
    canvas.clear(skia.Color(*(bg or (0, 0, 0, 0))))
    dom.setContainerSize(skia.Size.Make(size, size))
    dom.render(canvas)
    image = surface.makeImageSnapshot()
    png = image.encodeToData(skia.kPNG, 100)
    from io import BytesIO

    return Image.open(BytesIO(bytes(png))).convert("RGBA")


def main() -> None:
    width, height = 1520, 920
    board = Image.new("RGBA", (width, height), BG)
    draw = ImageDraw.Draw(board)
    title = load_font("segoeuib.ttf", 40)
    subtitle = load_font("segoeui.ttf", 20)
    name_font = load_font("segoeuib.ttf", 26)
    type_font = load_font("segoeui.ttf", 17)
    note_font = load_font("segoeui.ttf", 18)
    small_font = load_font("segoeui.ttf", 12)

    draw.text((60, 44), "Flow — logo concepts", font=title, fill=INK)
    draw.text(
        (60, 96),
        "Three directions, shown in one colour so the shape does the work. Pick one or mix.",
        font=subtitle,
        fill=MUTED,
    )

    card_w, card_h = 440, 720
    gap = 40
    left = 60
    top = 160
    for index, (filename, name, mark_type, note) in enumerate(CONCEPTS):
        x = left + index * (card_w + gap)
        draw.rounded_rectangle((x, top, x + card_w, top + card_h), radius=18, fill=CARD, outline=LINE, width=1)
        art = render_svg(HERE / filename, 512)
        art = art.resize((320, 320), Image.LANCZOS)
        board.alpha_composite(art, (x + (card_w - 320) // 2, top + 34))

        y = top + 390
        draw.text((x + 30, y), name, font=name_font, fill=INK)
        draw.text((x + 30, y + 36), mark_type, font=type_font, fill=MUTED)
        draw.multiline_text((x + 30, y + 70), note, font=note_font, fill=MUTED, spacing=6)

        # Actual-size checks: 64 / 32 / 16 px, plus a 4x pixel zoom of the 16 px mark.
        row_y = y + 132
        cursor = x + 30
        for size in SIZES:
            icon = render_svg(HERE / filename, size)
            board.alpha_composite(icon, (cursor, row_y + (64 - size) // 2))
            draw.text((cursor - 4, row_y + 70), f"{size}px", font=small_font, fill=MUTED)
            cursor += max(size, 48) + 18

        zoom = render_svg(HERE / filename, 16).resize((64, 64), Image.NEAREST)
        board.alpha_composite(zoom, (x + card_w - 94, row_y + 6))
        draw.text((x + card_w - 94, row_y + 74), "16px · 4×", font=small_font, fill=MUTED)

        if index == 2:
            draw.rounded_rectangle((x + card_w - 142, top + 18, x + card_w - 18, top + 50), radius=16, fill=(232, 246, 239, 255))
            draw.text((x + card_w - 128, top + 24), "RECOMMENDED", font=small_font, fill=GREEN)

    draw.text(
        (60, height - 46),
        "Checkpoint: pick a direction (or say what you like in each). The full kit comes after you choose.",
        font=subtitle,
        fill=MUTED,
    )

    out = HERE / "round1-board.png"
    board.convert("RGB").save(out, "PNG")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
