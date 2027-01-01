import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sliderPercent, sliderValue } from './view-slider.ts'

test('a slider without a step keeps fractional values across its range', () => {
  assert.equal(sliderValue(0, 0, 0.25), 0)
  assert.equal(sliderValue(50, 0, 0.25), 0.125)
  assert.equal(sliderValue(60, 0, 0.25), 0.15)
  assert.equal(sliderValue(100, 0, 0.25), 0.25)
})

test('a slider with a step quantizes the offset from min, never from zero', () => {
  assert.equal(sliderValue(0, 5, 25, 10), 5)
  assert.equal(sliderValue(50, 5, 25, 10), 15)
  assert.equal(sliderValue(100, 5, 25, 10), 25)
  assert.equal(sliderValue(0, 0, 0.25, 0.05), 0)
  assert.equal(sliderValue(100, 0, 0.25, 0.05), 0.25)
  assert.equal(sliderValue(50, 0, 0.5, 0.1), 0.3)
})

test('a stepped value is rounded to the decimals the range declares, not to a fixed precision', () => {
  assert.equal(sliderValue(60, 0, 0.5, 0.05), 0.3)
  assert.equal(sliderValue(50, 0.15, 1.15, 0.05), 0.65)
  assert.equal(sliderValue(30, 0.1, 0.2, 0.1), 0.1)
})

test('a large integer base keeps every percent position distinct', () => {
  const base = 1_700_000_000_000
  const max = base + 100
  assert.equal(sliderValue(54, base, max, 1), base + 54)
  assert.equal(sliderValue(54, base, max), base + 54)
  const stepped = new Set(Array.from({ length: 101 }, (_, percent) => sliderValue(percent, base, max, 1)))
  assert.equal(stepped.size, 101)
  for (const percent of [0, 23, 77, 100]) {
    assert.equal(sliderValue(percent, base, max, 1), base + percent)
    assert.ok(Math.abs(sliderValue(percent, base, max) - (base + percent)) < 1e-6)
  }
})

test('a scientific-notation range keeps its own decimals instead of collapsing to min', () => {
  const min = 1.66e-27
  const max = 1.66e-26
  const step = 1.66e-27
  const half = sliderValue(50, min, max, step)
  assert.notEqual(half, min)
  assert.ok(Math.abs(half / 9.96e-27 - 1) < 1e-9, `expected 9.96e-27, got ${half}`)
  const stepped = new Set(Array.from({ length: 101 }, (_, percent) => sliderValue(percent, min, max, step)))
  assert.equal(stepped.size, 10)
})

test('a drag outside the track stays inside the declared range', () => {
  assert.equal(sliderValue(-20, 0, 10, 2), 0)
  assert.equal(sliderValue(140, 0, 10, 2), 10)
  assert.equal(sliderValue(-20, 0, 1), 0)
  assert.equal(sliderValue(140, 0, 1), 1)
  assert.equal(sliderValue(-20, 1_700_000_000_000, 1_700_000_000_100, 1), 1_700_000_000_000)
  assert.equal(sliderValue(140, 1_700_000_000_000, 1_700_000_000_100, 1), 1_700_000_000_100)
})

test('sliderPercent preserves thumb position on tiny scientific-notation ranges and handles degenerate bounds', () => {
  const min = 1.66e-27
  const max = 1.66e-26
  const mid = min + (max - min) / 2
  assert.ok(Math.abs(sliderPercent(min, min, max) - 0) < 1e-9)
  assert.ok(Math.abs(sliderPercent(mid, min, max) - 50) < 1e-9)
  assert.ok(Math.abs(sliderPercent(max, min, max) - 100) < 1e-9)
  assert.equal(sliderPercent(5, 5, 5), 0)
  assert.equal(sliderPercent(5, 10, 5), 0)
})
