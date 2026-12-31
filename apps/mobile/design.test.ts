import assert from 'node:assert/strict';
import test from 'node:test';
import { colors, hasRoomForRecorder, styles } from './design.ts';

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((offset) => {
    const v = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('normal text stays readable on the light surfaces and every action gradient stop', () => {
  function readable(ink: string, surface: string, minimum = 4.5) {
    const a = luminance(ink);
    const b = luminance(surface);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    assert.ok(ratio >= minimum, ink + ' on ' + surface + ' measured ' + ratio.toFixed(2));
  }
  for (const action of [styles.record, styles.stop, styles.save, styles.transcribe]) {
    readable(styles.inverse.color, action.backgroundColor);
  }
  for (const decoration of [styles.recordDecoration, styles.stopDecoration]) {
    const stops = decoration.backgroundImage.match(/#[a-f0-9]{6}/gi) ?? [];
    assert.equal(stops.length, 2);
    for (const stop of stops) readable(styles.inverse.color, stop);
  }
  for (const ink of [
    styles.heading.color,
    styles.text.color,
    styles.label.color,
    styles.meta.color,
    styles.muted.color,
    styles.liveText.color,
  ]) {
    for (const surface of [colors.panel, colors.report, colors.field]) readable(ink, surface);
  }
  for (const surface of [colors.panel, colors.top, colors.bottom, colors.track, colors.report]) {
    readable(styles.focused.outlineColor, surface, 3);
  }
  readable(styles.disabledText.color, styles.disabled.backgroundColor);
  readable(styles.tabText.color, styles.tabs.backgroundColor);
  readable(styles.warning.color, styles.warning.backgroundColor);
});

test('touch controls allow a minimum 48-unit target and extra height for wrapped text', () => {
  for (const control of [styles.button, styles.input, styles.tab]) {
    assert.ok(control.minHeight >= 48);
    assert.ok(!('height' in control));
  }
});

test('the side recorder needs space for both columns, including at enlarged text sizes', () => {
  assert.equal(hasRoomForRecorder(390, 844, 1), false);
  assert.equal(hasRoomForRecorder(760, 900, 0.85), false);
  assert.equal(hasRoomForRecorder(800, 1340, 1), true);
  assert.equal(hasRoomForRecorder(800, 1340, 1.3), false);
  assert.equal(hasRoomForRecorder(844, 390, 1), false);
  assert.equal(hasRoomForRecorder(1200, 960, 1.25), true);
});

test('focus chrome stays separate from the native input and its fixed insets', () => {
  assert.equal(styles.input.paddingHorizontal, 12);
  assert.equal(styles.searchInput.paddingHorizontal, 14);
  assert.ok(!('borderWidth' in styles.input));
  assert.ok(!('paddingHorizontal' in styles.fieldFocused));
  assert.equal(styles.field.borderWidth, 1);
  assert.ok(styles.fieldFocused.boxShadow);
});

test('recording controls mount complete decoration only while enabled', () => {
  for (const surface of [styles.record, styles.stop, styles.disabled]) {
    assert.ok(!('backgroundImage' in surface));
    assert.ok(!('boxShadow' in surface));
  }
  for (const decoration of [styles.recordDecoration, styles.stopDecoration]) {
    assert.match(decoration.backgroundImage, /^linear-gradient/);
    assert.ok(decoration.boxShadow);
  }
});
