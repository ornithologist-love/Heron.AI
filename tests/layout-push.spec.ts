/**
 * The layout push of every docked panel is capped so the conversation column
 * keeps its axis reserve (`PANEL_AXES[axis].reserve`, read through
 * `PANEL_SIDE_META`) after the panel claims its size. A stale persisted size
 * (or a cap at the full viewport) would squeeze the column to nothing, and a
 * closed panel pushes 0. `panelPlacement` puts each panel against the column's
 * live geometry: own edge on the margin edge, corners owned by the x axis.
 */
import { describe, expect, it } from 'vitest'
import { PANEL_AXES, PANEL_SIDES, PANEL_SIDE_META } from '../src/client/dock/panel-state.ts'
import { panelPlacement, panelPushSize, type ColumnGeometry } from '../src/client/layout-push.ts'

const viewport = { width: 1200, height: 800 }

describe('panelPushSize', () => {
  it.each(PANEL_SIDES)('pushes nothing while the %s panel is collapsed', (side) => {
    expect(panelPushSize({ side, open: false, size: 400, viewport })).toBe(0)
  })

  it.each(PANEL_SIDES)('caps an oversize %s panel so the column keeps its axis reserve', (side) => {
    const axis = PANEL_AXES[PANEL_SIDE_META[side].axis]
    const push = panelPushSize({ side, open: true, size: 10_000, viewport })
    expect(push).toBe(viewport[axis.viewport] - axis.reserve)
  })

  it('passes a size that fits through unchanged', () => {
    expect(panelPushSize({ side: 'bottom', open: true, size: 220, viewport })).toBe(220)
    expect(panelPushSize({ side: 'left', open: true, size: 300, viewport })).toBe(300)
  })

  it('pushes 0 when the viewport is already smaller than the reserve', () => {
    expect(panelPushSize({ side: 'top', open: true, size: 220, viewport: { width: 1200, height: 200 } })).toBe(0)
    expect(panelPushSize({ side: 'right', open: true, size: 220, viewport: { width: 200, height: 800 } })).toBe(0)
  })

  it('treats non-finite input as nothing to push', () => {
    expect(panelPushSize({ side: 'bottom', open: true, size: Number.POSITIVE_INFINITY, viewport: { width: 1, height: Number.NaN } })).toBe(0)
    expect(panelPushSize({ side: 'bottom', open: true, size: Number.NaN, viewport })).toBe(0)
  })
})

describe('panelPlacement', () => {
  // A column pushed 300 from the left and 200 from the bottom, inside an app
  // frame whose own chrome leaves 60px on the left.
  const column: ColumnGeometry = {
    box: { left: 360, right: 0, top: 0, bottom: 200 },
    margin: { left: 300, right: 0, top: 0, bottom: 200 },
  }

  it('anchors a panel\'s own edge on the column margin edge', () => {
    expect(panelPlacement('left', column, 0)).toEqual({ left: 60 })
    expect(panelPlacement('right', column, 0)).toEqual({ right: 0 })
  })

  it('spans top / bottom only between the corner-owning left / right panels', () => {
    expect(panelPlacement('bottom', column, 0)).toEqual({ bottom: 0, left: 360, right: 0 })
    expect(panelPlacement('top', column, 0)).toEqual({ top: 0, left: 360, right: 0 })
  })

  it('lifts only the keyboard-following side above the software keyboard', () => {
    expect(panelPlacement('bottom', column, 30).bottom).toBe(30)
    expect(panelPlacement('top', column, 30).top).toBe(0)
  })
})
