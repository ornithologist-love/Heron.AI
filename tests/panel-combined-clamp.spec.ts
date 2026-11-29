/**
 * Combined center-column protection: the OPEN panels of one axis together
 * must leave the conversation column its axis reserve (x: width − 320,
 * y: height − 280), not just each panel on its own.
 *
 * - `fitPanelSizes` (static layout): an overflowing axis shrinks its open
 *   panels proportionally, holding each at its `minSize` while the minimums
 *   still fit, and dropping the minimums (pure proportion) when they do not.
 *   Closed panels take no space.
 * - `panelSizeLimit` + `clampPanelSize(…, limit)` (drag): the dragged panel
 *   yields — it stops where the column would drop under its reserve, and the
 *   panel across the column keeps its drawn size.
 * - `panelPushSizes`: the pushes written to the layout variables follow the
 *   combined fit, and a closed panel pushes 0.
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

describe('axisAvailable', () => {
  it('is the viewport extent minus the axis reserve, never negative', () => {
    expect(axisAvailable('x', viewport)).toBe(xAvailable)
    expect(axisAvailable('y', viewport)).toBe(yAvailable)
    expect(axisAvailable('x', { width: 100, height: 800 })).toBe(0)
    expect(axisAvailable('y', { width: 1200, height: Number.NaN })).toBe(0)
  })
})

describe('fitPanelSizes (static layout)', () => {
  it('passes sizes through when the open panels of an axis fit together', () => {
    const fitted = fitPanelSizes(panels({ left: 300, right: 440, top: 200, bottom: 220 }), viewport)
    expect(fitted).toEqual({ left: 300, right: 440, top: 200, bottom: 220 })
  })

  it('shrinks left + right proportionally so the column keeps 320px', () => {
    // 600 + 600 = 1200 > 880: each gets half.
    const fitted = fitPanelSizes(panels({ left: 600, right: 600 }), viewport)
    expect(fitted.left + fitted.right).toBeLessThanOrEqual(xAvailable)
    expect(fitted.left).toBe(440)
    expect(fitted.right).toBe(440)
    expect(viewport.width - fitted.left - fitted.right).toBeGreaterThanOrEqual(PANEL_AXES.x.reserve)
  })

  it('keeps the requested ratio when shrinking', () => {
    // 400 : 800 → 880 split 1 : 2.
    const fitted = fitPanelSizes(panels({ left: 400, right: 800 }), viewport)
    expect(fitted.left).toBe(Math.floor(400 * 880 / 1200))
    expect(fitted.right).toBe(Math.floor(800 * 880 / 1200))
    expect(fitted.left + fitted.right).toBeLessThanOrEqual(xAvailable)
  })

  it('shrinks top + bottom so the column keeps 280px', () => {
    const fitted = fitPanelSizes(panels({ top: 400, bottom: 400 }), viewport)
    expect(fitted.top + fitted.bottom).toBeLessThanOrEqual(yAvailable)
    expect(viewport.height - fitted.top - fitted.bottom).toBeGreaterThanOrEqual(PANEL_AXES.y.reserve)
    expect(fitted.top).toBe(260)
    expect(fitted.bottom).toBe(260)
  })

  it('axes are independent: an overflowing y axis never touches x', () => {
    const fitted = fitPanelSizes(panels({ left: 300, right: 300, top: 500, bottom: 500 }), viewport)
    expect(fitted.left).toBe(300)
    expect(fitted.right).toBe(300)
    expect(fitted.top + fitted.bottom).toBeLessThanOrEqual(yAvailable)
  })

  it('holds a panel at its minSize while the minimums still fit', () => {
    // Proportional share of left would be 880 * 220 / 2220 ≈ 87 < 200 (min).
    const fitted = fitPanelSizes(panels({ left: 220, right: 2000 }), viewport)
    expect(fitted.left).toBe(PANEL_SIDE_META.left.minSize)
    expect(fitted.right).toBe(xAvailable - PANEL_SIDE_META.left.minSize)
    expect(fitted.left + fitted.right).toBeLessThanOrEqual(xAvailable)
  })

  it('drops the minimums on a viewport too small for them: the reserve wins', () => {
    // width 700 → 380 available, minimums 200 + 260 = 460 do not fit.
    const small = { width: 700, height: 800 }
    const fitted = fitPanelSizes(panels({ left: 300, right: 300 }), small)
    expect(fitted.left + fitted.right).toBeLessThanOrEqual(axisAvailable('x', small))
    expect(fitted.left).toBe(190)
    expect(fitted.right).toBe(190)
  })

  it('a closed panel takes no space from the open one on its axis', () => {
    const fitted = fitPanelSizes(panels({ right: 800 }, { left: 600 }), viewport)
    expect(fitted.right).toBe(800)
    // …and is reported at its single-panel cap for its slide-in.
    expect(fitted.left).toBe(600)
  })

  it('caps a single oversize panel at the axis space like the per-panel clamp', () => {
    const fitted = fitPanelSizes(panels({ bottom: 10_000 }), viewport)
    expect(fitted.bottom).toBe(yAvailable)
  })

  it('treats non-finite sizes as nothing', () => {
    const fitted = fitPanelSizes(panels({ left: Number.NaN, right: Number.POSITIVE_INFINITY }), viewport)
    expect(fitted.left).toBe(0)
    expect(fitted.left + fitted.right).toBeLessThanOrEqual(xAvailable)
  })

  it.each([
    { width: 1920, height: 1080 },
    { width: 1024, height: 700 },
    { width: 800, height: 600 },
    { width: 500, height: 400 },
  ])('never leaves the column under its reserve at $width×$height', (box) => {
    for (const sizes of [[200, 260], [600, 600], [300, 2000], [5000, 5000]] as const) {
      const fitted = fitPanelSizes(panels({ left: sizes[0], right: sizes[1], top: sizes[0], bottom: sizes[1] }), box)
      expect(fitted.left + fitted.right).toBeLessThanOrEqual(axisAvailable('x', box))
      expect(fitted.top + fitted.bottom).toBeLessThanOrEqual(axisAvailable('y', box))
    }
  })
})

describe('panelSizeLimit + clampPanelSize limit (drag)', () => {
  it('lets a lone panel reach the single-panel cap', () => {
    const state = panels({ right: 440 })
    const limit = panelSizeLimit('right', state, fitPanelSizes(state, viewport), viewport)
    expect(limit).toBe(xAvailable)
    expect(clampPanelSize('right', 10_000, viewport, limit)).toBe(xAvailable)
  })

  it('stops the dragged panel where the column would drop under its reserve; the other holds still', () => {
    const state = panels({ left: 300, right: 440 })
    const fitted = fitPanelSizes(state, viewport)
    const limit = panelSizeLimit('right', state, fitted, viewport)
    expect(limit).toBe(xAvailable - 300)
    const dragged = clampPanelSize('right', 10_000, viewport, limit)
    expect(dragged).toBe(580)
    expect(fitted.left + dragged).toBeLessThanOrEqual(xAvailable)
    // The left panel's drawn size is untouched by the drag.
    expect(fitPanelSizes({ ...state, right: { open: true, size: dragged } }, viewport).left).toBe(300)
  })

  it('a closed panel across the column does not limit the drag', () => {
    const state = panels({ top: 200 }, { bottom: 400 })
    expect(panelSizeLimit('top', state, fitPanelSizes(state, viewport), viewport)).toBe(yAvailable)
  })

  it('reads the OTHER panel at its drawn (fitted) size, not its stored size', () => {
    const state = panels({ top: 2000, bottom: 2000 })
    const fitted = fitPanelSizes(state, viewport)
    expect(panelSizeLimit('top', state, fitted, viewport)).toBe(yAvailable - fitted.bottom)
  })

  it('never clamps under minSize, and an absent limit keeps the old behavior', () => {
    expect(clampPanelSize('left', 500, viewport, 50)).toBe(PANEL_SIDE_META.left.minSize)
    expect(clampPanelSize('left', 10_000, viewport)).toBe(xAvailable)
    expect(clampPanelSize('left', 10_000, viewport, Number.POSITIVE_INFINITY)).toBe(xAvailable)
  })
})

describe('panelPushSizes', () => {
  it('pushes the combined fit for open panels and 0 for closed ones', () => {
    const pushes = panelPushSizes(panels({ left: 600, right: 600 }, { top: 220, bottom: 220 }), viewport)
    expect(pushes.left + pushes.right).toBeLessThanOrEqual(xAvailable)
    expect(pushes.top).toBe(0)
    expect(pushes.bottom).toBe(0)
    for (const side of PANEL_SIDES) expect(pushes[side]).toBeGreaterThanOrEqual(0)
  })
})
