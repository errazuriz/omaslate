import { describe, expect, test } from "bun:test";
import { parseOmarchyColorsToml } from "../src/bridge/omarchy-theme.ts";
import { DEFAULT_DARK_THEME } from "../src/shared/types.ts";

const HEX_RE = /^#[0-9a-f]{6}$/;

const REAL_DARK_OMARCHY_TOML = `
accent = "#7d82d9"
cursor = "#ffcead"
foreground = "#ffcead"
background = "#060B1E"
selection_foreground = "#060B1E"
selection_background = "#ffcead"

color0 = "#3C486D"
color1 = "#ED5B5A"
color2 = "#92a593"
color3 = "#E9BB4F"
color4 = "#7d82d9"
color5 = "#c89dc1"
color6 = "#a3bfd1"
color7 = "#F99957"
color8 = "#6d7db6"
color9 = "#faaaa9"
color10 = "#c4cfc4"
color11 = "#f7dc9c"
color12 = "#c2c4f0"
color13 = "#ead7e7"
color14 = "#dfeaf0"
color15 = "#ffcead"
`;

const REAL_LIGHT_OMARCHY_TOML = `
accent = "#205EA6"
cursor = "#100F0F"
foreground = "#100F0F"
background = "#FFFCF0"
selection_foreground = "#100F0F"
selection_background = "#CECDC3"

color0 = "#DAD8CE"
color1 = "#D14D41"
color2 = "#879A39"
color3 = "#D0A215"
color4 = "#205EA6"
color5 = "#CE5D97"
color6 = "#3AA99F"
color7 = "#B7B5AC"
color8 = "#100F0F"
color9 = "#D14D41"
color10 = "#879A39"
color11 = "#D0A215"
color12 = "#4385BE"
color13 = "#CE5D97"
color14 = "#3AA99F"
color15 = "#CECDC3"
`;

describe("parseOmarchyColorsToml", () => {
  test("derives semantic UI tokens and ANSI palette from a real dark 16-color Omarchy theme", () => {
    const theme = parseOmarchyColorsToml(REAL_DARK_OMARCHY_TOML, "ethereal");

    expect(theme.name).toBe("ethereal");
    expect(theme.isFallback).toBe(false);
    expect(theme.tokens.bg).toBe("#060b1e");
    expect(theme.tokens.fg).toBe("#ffcead");
    expect(theme.tokens.accent).toBe("#7d82d9");

    for (const token of Object.values(theme.tokens)) {
      expect(token).toMatch(HEX_RE);
    }

    // Surface and border should be subtly distinct from bg and from each other
    expect(theme.tokens.surface).not.toBe(theme.tokens.bg);
    expect(theme.tokens.border).not.toBe(theme.tokens.surface);
    expect(theme.tokens.muted).not.toBe(theme.tokens.fg);
    expect(theme.tokens.muted).not.toBe(theme.tokens.bg);

    // Full 16-color ANSI map preserved
    expect(theme.ansi?.color0).toBe("#3c486d");
    expect(theme.ansi?.color15).toBe("#ffcead");
    expect(Object.keys(theme.ansi ?? {})).toHaveLength(16);
  });

  test("derives legible muted/surface/border tokens for light Omarchy themes", () => {
    const theme = parseOmarchyColorsToml(
      REAL_LIGHT_OMARCHY_TOML,
      "flexoki-light",
    );

    expect(theme.name).toBe("flexoki-light");
    expect(theme.isFallback).toBe(false);
    expect(theme.tokens.bg).toBe("#fffcf0");
    expect(theme.tokens.fg).toBe("#100f0f");
    expect(theme.tokens.accent).toBe("#205ea6");

    // Even when color8 equals foreground (#100f0f), muted stays softer than fg and distinct from bg
    expect(theme.tokens.muted).toMatch(HEX_RE);
    expect(theme.tokens.muted).not.toBe(theme.tokens.fg);
    expect(theme.tokens.muted).not.toBe(theme.tokens.bg);
    expect(theme.tokens.surface).not.toBe(theme.tokens.bg);
    expect(theme.tokens.border).not.toBe(theme.tokens.surface);
  });

  test("falls back cleanly to DEFAULT_DARK_THEME on empty, malformed, or incomplete TOML", () => {
    expect(parseOmarchyColorsToml("")).toEqual(DEFAULT_DARK_THEME);
    expect(parseOmarchyColorsToml("background = [unterminated")).toEqual(
      DEFAULT_DARK_THEME,
    );
    expect(
      parseOmarchyColorsToml('background = "not-a-hex"\nforeground = "#fff"'),
    ).toEqual(DEFAULT_DARK_THEME);
    expect(parseOmarchyColorsToml('accent = "#7aa2f7"')).toEqual(
      DEFAULT_DARK_THEME,
    );
  });
});
