# SPDX-License-Identifier: GPL-3.0-or-later
"""Width of block letters as game/src/business-signs.js draws them. Apart, so a recipe needs no more of the signs."""

GLYPH_W = {"M": 5, "W": 5, "N": 4, " ": 1}


def letters_width(text, height):
    return sum(GLYPH_W.get(c, 3) + 1 for c in text) * height / 5
