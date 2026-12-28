'use strict';

const { AppError } = require('./errors');

const PALETTE = Object.freeze([
  '#1D4ED8',
  '#B91C1C',
  '#047857',
  '#A16207',
  '#6D28D9',
  '#BE185D',
  '#0E7490',
  '#4D7C0F',
  '#C2410C',
  '#4338CA',
  '#0F766E',
  '#9F1239',
]);

function hslToHex(hue, saturation, lightness) {
  const s = saturation / 100;
  const l = lightness / 100;
  const chroma = (1 - Math.abs(2 * l - 1)) * s;
  const segment = ((hue % 360) + 360) % 360 / 60;
  const x = chroma * (1 - Math.abs((segment % 2) - 1));
  const [r1, g1, b1] = segment < 1
    ? [chroma, x, 0]
    : segment < 2
      ? [x, chroma, 0]
      : segment < 3
        ? [0, chroma, x]
        : segment < 4
          ? [0, x, chroma]
          : segment < 5
            ? [x, 0, chroma]
            : [chroma, 0, x];
  const match = l - chroma / 2;

  return `#${[r1, g1, b1]
    .map((channel) => Math.round((channel + match) * 255).toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;
}

function colorForIndex(index) {
  if (index < PALETTE.length) {
    return PALETTE[index];
  }

  return hslToHex(index * 137.508, 68, 32);
}

function luminance(hexColor) {
  const channels = hexColor.match(/[a-f\d]{2}/gi).map((channel) => parseInt(channel, 16) / 255);
  const [red, green, blue] = channels.map((channel) => (
    channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  ));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastText(hexColor) {
  const background = luminance(hexColor);
  const whiteContrast = 1.05 / (background + 0.05);
  const darkLuminance = luminance('#172033');
  const darkContrast = (background + 0.05) / (darkLuminance + 0.05);
  return whiteContrast >= darkContrast ? '#FFFFFF' : '#172033';
}

function initialFor(name) {
  return Array.from(name.trim())[0]?.toLocaleUpperCase('fr') || '?';
}

function normalizeColor(value) {
  if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value.trim())) {
    throw new AppError(400, 'La couleur doit être au format hexadécimal #RRGGBB.', 'validation_error');
  }
  return value.trim().toUpperCase();
}

module.exports = { PALETTE, colorForIndex, contrastText, initialFor, normalizeColor };
