/**
 * Center-column protection: an open panel must leave the conversation column
 * its axis reserve (x: width − 320, y: height − 280). Only the right (x) and
 * bottom (y) edges dock, so each axis holds at most one panel.
 *
 * - `fitPanelSizes` (static layout): an open panel is drawn at its requested
 *   size capped to the axis space; a closed panel takes no space and reports
 *   its single-panel cap for its slide-in.
 * - `panelSizeLimit` + `clampPanelSize(…, limit)` (drag): a drag stops where
 *   the column would drop under its reserve, never under the panel's minSize.
 * - `panelPushSizes`: an open panel pushes its fitted size, a closed one 0.
 */
import { describe, expect, it } from 'vitest'
import {
  PANEL_AXES,
  PANEL_SIDES,
  PANEL_SIDE_META,
  axisAvailable,
  bySide,
  clampPanelSize,
  fitPanelSizes,
  panelSizeLimit,
  type PanelSide,
  type PanelSizeInput,
} from '../src/client/dock/panel-state.ts'
import { panelPushSizes } from '../src/client/layout-push.ts'

const viewport = { width: 1200, height: 800 }
const xAvailable = viewport.width - PANEL_AXES.x.reserve // 880
const yAvailable = viewport.height - PANEL_AXES.y.reserve // 520

function panels(open: Partial<Record<PanelSide, number>>, closed: Partial<Record<PanelSide, number>> = {}): Record<PanelSide, PanelSizeInput> {
  return bySide((side) => {
    if (open[side] !== undefined) return { open: true, size: open[side]! }
    return { open: false, size: closed[side] ?? PANEL_SIDE_META[side].defaultSize }
  })
}

describe('docking sides', () => {
  it('docks only the right and bottom edges, one per axis', () => {
    expect([...PANEL_SIDES]).toEqual(['right', 'bottom'])
    expect(PANEL_SIDES.map(side => PANEL_SIDE_META[side].axis)).toEqual(['x', 'y'])
  })
})

describe('axisAvailable', () => {
  it('is the viewport extent minus the axis reserve, never negative', () => {
    expect(axisAvailable('x', viewport)).toBe(xAvailable)
    expect(axisAvailable('y', viewport)).toBe(yAvailable)
    expect(axisAvailable('x', { width: 100, height: 800 })).toBe(0)
    expect(axisAvailable('y', { width: 1200, height: Number.NaN })).toBe(0)
  })
})

describe('fitPanelSizes (static layout)', () => {
  it('passes sizes through when they fit', () => {
    expect(fitPanelSizes(panels({ right: 440, bottom: 220 }), viewport)).toEqual({ right: 440, bottom: 220 })
  })

  it('caps an oversize panel so the column keeps its reserve', () => {
    const fitted = fitPanelSizes(panels({ right: 10_000, bottom: 10_000 }), viewport)
    expect(fitted.right).toBe(xAvailable)
    expect(fitted.bottom).toBe(yAvailable)
  })

  it('a closed panel reports its single-panel cap for its slide-in', () => {
    expect(fitPanelSizes(panels({}, { right: 600 }), viewport).right).toBe(600)
  })

  it('treats non-finite sizes as nothing', () => {
    expect(fitPanelSizes(panels({ right: Number.NaN }), viewport).right).toBe(0)
  })

  it.each([
    { width: 1920, height: 1080 },
    { width: 1024, height: 700 },
    { width: 500, height: 400 },
  ])('never leaves the column under its reserve at $width×$height', (box) => {
    for (const size of [200, 600, 5000]) {
      const fitted = fitPanelSizes(panels({ right: size, bottom: size }), box)
      expect(fitted.right).toBeLessThanOrEqual(axisAvailable('x', box))
      expect(fitted.bottom).toBeLessThanOrEqual(axisAvailable('y', box))
    }
  })
})

describe('panelSizeLimit + clampPanelSize limit (drag)', () => {
  it('lets a panel reach the axis cap and no further', () => {
    const state = panels({ right: 440, bottom: 220 })
    const fitted = fitPanelSizes(state, viewport)
    expect(panelSizeLimit('right', state, fitted, viewport)).toBe(xAvailable)
    expect(panelSizeLimit('bottom', state, fitted, viewport)).toBe(yAvailable)
    expect(clampPanelSize('right', 10_000, viewport, xAvailable)).toBe(xAvailable)
  })

  it('never clamps under minSize, and an absent limit uses the single-panel cap', () => {
    expect(clampPanelSize('right', 500, viewport, 50)).toBe(PANEL_SIDE_META.right.minSize)
    expect(clampPanelSize('right', 10_000, viewport)).toBe(xAvailable)
    expect(clampPanelSize('right', 10_000, viewport, Number.POSITIVE_INFINITY)).toBe(xAvailable)
  })
})

describe('panelPushSizes', () => {
  it('pushes the fitted size for an open panel and 0 for a closed one', () => {
    const pushes = panelPushSizes(panels({ right: 10_000 }, { bottom: 220 }), viewport)
    expect(pushes.right).toBe(xAvailable)
    expect(pushes.bottom).toBe(0)
  })
})
