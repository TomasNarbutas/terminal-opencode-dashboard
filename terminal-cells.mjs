// Terminal cells, not UTF-16 code units. Ambiguous symbols (including the
// dashboard's status dot) occupy one cell in the default terminal locale.
export function cellWidth(char) {
  const cp = char.codePointAt(0);
  if (cp < 128) return 1;
  if (/[\p{Mark}\p{Cf}]/u.test(char)) return 0;
  if (/\p{Emoji_Presentation}/u.test(char) ||
      (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) || (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

export function displayWidth(text) {
  let width = 0;
  for (const char of text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')) width += cellWidth(char);
  return width;
}
