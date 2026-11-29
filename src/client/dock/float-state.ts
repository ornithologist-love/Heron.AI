/**
 * Pure floating-window workbench state & cross-container (Panel <-> Float)
 * DockTree operations.
 *
 * A floating window is a full workbench container with its own recursive
 * `DockTreeNode` (`Pane` / `Split`), viewport bounds `{ x, y, width, height }`,
 * and stacking `zIndex`. Panel containers (`PANEL_SIDES`) and floating windows
 * share the exact same tree surgery primitives (`dock-tree.ts`) and unified
 * cross-container tab moves so moving a tab across Panel <-> Float <-> Float
 * preserves its `TabLifecycleHost` portal without ever unmounting it.
 */
import type { SidebarTab } from '../state.ts'
import {
  allPanes,
  findPane,
  firstPane,
  insertPaneAt,
  mapPane,
  paneWithTab,
  removePaneAt,
  uid,
  type DockPaneNode,
  type DockTreeNode,
  type DropZone,
  type SplitDirection,
} from './dock-tree.ts'
import {
  PANEL_SIDES,
  mapPanels,
  type PanelSide,
  type PanelViewport,
  type PanelsMap,
} from './panel-state.ts'

/** A free-floating workbench window hosting its own recursive DockTree. */
export interface FloatingWindowState {
  id: string
  x: number
  y: number
  width: number
  height: number
  zIndex: number
  tree: DockTreeNode
}

/** Identifies whichever container owns a pane or tab: a docked Panel or a Float. */
export type DockContainerRef =
  | { kind: 'panel'; side: PanelSide }
  | { kind: 'float'; floatId: string }

/** Where a tab move lands: a concrete pane (in any panel or float), or a side's root pane. */
export type UnifiedMoveTarget = string | { side: PanelSide } | { floatId: string }

export const FLOAT_DEFAULT_WIDTH = 560
export const FLOAT_DEFAULT_HEIGHT = 420
export const FLOAT_MIN_WIDTH = 300
export const FLOAT_MIN_HEIGHT = 220
export const FLOAT_KEEP_ON_SCREEN = 56
export const FLOAT_VIEWPORT_MARGIN = 8
export const FLOAT_BASE_Z_INDEX = 50

/** Clamp a floating window's bounds so its title bar stays reachable inside `viewport`. */
export function clampFloatBounds(
  bounds: { x: number; y: number; width: number; height: number },
  viewport: PanelViewport,
  minTop = FLOAT_VIEWPORT_MARGIN,
): { x: number; y: number; width: number; height: number } {
  const maxWidth = Number.isFinite(viewport.width)
    ? Math.max(FLOAT_MIN_WIDTH, Math.round(viewport.width - FLOAT_VIEWPORT_MARGIN * 2))
    : Infinity
  const maxHeight = Number.isFinite(viewport.height)
    ? Math.max(FLOAT_MIN_HEIGHT, Math.round(viewport.height - minTop - FLOAT_VIEWPORT_MARGIN))
    : Infinity
  const width = Math.round(Math.min(maxWidth, Math.max(FLOAT_MIN_WIDTH, Number.isFinite(bounds.width) ? bounds.width : FLOAT_DEFAULT_WIDTH)))
  const height = Math.round(Math.min(maxHeight, Math.max(FLOAT_MIN_HEIGHT, Number.isFinite(bounds.height) ? bounds.height : FLOAT_DEFAULT_HEIGHT)))

  const clampAxis = (start: number, size: number, extent: number, floor: number): number => {
    const raw = Number.isFinite(start) ? start : floor
    if (!Number.isFinite(extent)) return Math.round(raw)
    const fullyInside = extent - size - FLOAT_VIEWPORT_MARGIN
    if (fullyInside >= floor) {
      return Math.round(Math.min(fullyInside, Math.max(floor, raw)))
    }
    const min = Math.min(floor, FLOAT_KEEP_ON_SCREEN - size)
    const max = Math.max(floor, extent - FLOAT_KEEP_ON_SCREEN)
    return Math.round(Math.min(max, Math.max(min, raw)))
  }

  return {
    x: clampAxis(bounds.x, width, viewport.width, FLOAT_VIEWPORT_MARGIN),
    y: clampAxis(bounds.y, height, viewport.height, minTop),
    width,
    height,
  }
}

/** Next z-index strictly above every existing floating window. */
export function nextFloatZIndex(floats: readonly FloatingWindowState[]): number {
  let max = FLOAT_BASE_Z_INDEX - 1
  for (const win of floats) {
    if (win.zIndex > max) max = win.zIndex
  }
  return max + 1
}

/** Whether a floating window holds no tabs at all (eligible for auto-removal). */
export function floatIsEmpty(win: FloatingWindowState): boolean {
  return allPanes(win.tree).every(pane => pane.tabs.length === 0)
}

/** Find which container (panel or float) owns `paneId`. */
export function findContainerOfPane(
  panels: PanelsMap,
  floats: readonly FloatingWindowState[],
  paneId: string,
): DockContainerRef | undefined {
  for (const side of PANEL_SIDES) {
    if (findPane(panels[side].tree, paneId) !== undefined) {
      return { kind: 'panel', side }
    }
  }
  for (const win of floats) {
    if (findPane(win.tree, paneId) !== undefined) {
      return { kind: 'float', floatId: win.id }
    }
  }
  return undefined
}

/** Find which container and leaf pane own `tabId`. */
export function findTabAcrossContainers(
  panels: PanelsMap,
  floats: readonly FloatingWindowState[],
  tabId: string,
): { container: DockContainerRef; pane: DockPaneNode; tab: SidebarTab } | undefined {
  for (const side of PANEL_SIDES) {
    const pane = paneWithTab(panels[side].tree, tabId)
    if (pane !== undefined) {
      const tab = pane.tabs.find(t => t.id === tabId)!
      return { container: { kind: 'panel', side }, pane, tab }
    }
  }
  for (const win of floats) {
    const pane = paneWithTab(win.tree, tabId)
    if (pane !== undefined) {
      const tab = pane.tabs.find(t => t.id === tabId)!
      return { container: { kind: 'float', floatId: win.id }, pane, tab }
    }
  }
  return undefined
}

/** All leaf panes across all docked panels and floating windows. */
export function allPanesAcrossContainers(
  panels: PanelsMap,
  floats: readonly FloatingWindowState[],
): DockPaneNode[] {
  return [
    ...PANEL_SIDES.flatMap(side => allPanes(panels[side].tree)),
    ...floats.flatMap(win => allPanes(win.tree)),
  ]
}

const EDGE_SPLITS: Readonly<Record<Exclude<DropZone, 'center'>, { dir: SplitDirection; front: boolean }>> = {
  left: { dir: 'row', front: true },
  right: { dir: 'row', front: false },
  up: { dir: 'col', front: true },
  down: { dir: 'col', front: false },
}

/** Remove `tabId` from `paneId`; an emptied pane is reclaimed (root keeps an empty leaf). */
function detachTab(tree: DockTreeNode, paneId: string, tabId: string): DockTreeNode {
  let emptied = false
  const next = mapPane(tree, paneId, (leaf) => {
    leaf.tabs = leaf.tabs.filter(candidate => candidate.id !== tabId)
    if (leaf.active === tabId) leaf.active = leaf.tabs[leaf.tabs.length - 1]?.id ?? null
    if (leaf.tabs.length === 0) emptied = true
  })
  return emptied ? removePaneAt(next, paneId) : next
}

/**
 * Move a tab across any two containers (docked Panel or FloatingWindow),
 * either merging at an index / `'center'` or splitting an edge
 * (`'left' | 'right' | 'up' | 'down'`).
 *
 * - Landing in a docked panel opens that panel.
 * - Landing in a floating window raises it to the front.
 * - Emptying a floating window automatically removes it from `floats`.
 */
export function moveTabAcrossContainers(
  panels: PanelsMap,
  floats: readonly FloatingWindowState[],
  fromPaneId: string,
  tabId: string,
  target: UnifiedMoveTarget,
  zoneOrIndex: DropZone | number,
): { panels: PanelsMap; floats: FloatingWindowState[]; activePane: string } | undefined {
  const fromLoc = findTabAcrossContainers(panels, floats, tabId)
  if (fromLoc === undefined) return undefined
  const { container: fromContainer, pane: sourcePane, tab } = fromLoc

  let toContainer: DockContainerRef | undefined
  let toPaneId: string | undefined
  if (typeof target === 'string') {
    toContainer = findContainerOfPane(panels, floats, target)
    toPaneId = target
  } else if ('side' in target) {
    toContainer = { kind: 'panel', side: target.side }
    toPaneId = firstPane(panels[target.side].tree).id
  } else {
    const win = floats.find(w => w.id === target.floatId)
    if (win === undefined) return undefined
    toContainer = { kind: 'float', floatId: win.id }
    toPaneId = firstPane(win.tree).id
  }
  if (toContainer === undefined || toPaneId === undefined) return undefined

  const panelTrees = mapPanels(panels, panel => panel.tree)
  const floatTrees = new Map(floats.map(win => [win.id, win.tree]))

  const getTree = (ref: DockContainerRef): DockTreeNode =>
    ref.kind === 'panel' ? panelTrees[ref.side] : floatTrees.get(ref.floatId)!
  const setTree = (ref: DockContainerRef, tree: DockTreeNode): void => {
    if (ref.kind === 'panel') panelTrees[ref.side] = tree
    else floatTrees.set(ref.floatId, tree)
  }

  let activePane = toPaneId
  const merge = typeof zoneOrIndex === 'number' || zoneOrIndex === 'center'

  if (merge && sourcePane.id === toPaneId) {
    if (sourcePane.id !== fromPaneId) return undefined
    const index = typeof zoneOrIndex === 'number' ? zoneOrIndex : -1
    const sourceIndex = sourcePane.tabs.findIndex(t => t.id === tabId)
    const tabs = sourcePane.tabs.filter(t => t.id !== tabId)
    const insertAt = index < 0 || index > sourcePane.tabs.length
      ? tabs.length
      : sourceIndex < index ? index - 1 : index
    tabs.splice(insertAt, 0, tab)
    setTree(fromContainer, mapPane(getTree(fromContainer), sourcePane.id, (leaf) => {
      leaf.tabs = tabs
      leaf.active = tabId
    }))
  } else if (merge) {
    const index = typeof zoneOrIndex === 'number' ? zoneOrIndex : -1
    setTree(fromContainer, detachTab(getTree(fromContainer), sourcePane.id, tabId))
    setTree(toContainer, mapPane(getTree(toContainer), toPaneId, (leaf) => {
      const insertAt = index >= 0 && index <= leaf.tabs.length ? index : leaf.tabs.length
      leaf.tabs = [...leaf.tabs.slice(0, insertAt), tab, ...leaf.tabs.slice(insertAt)]
      leaf.active = tab.id
    }))
  } else {
    // Split target first, then detach from source so splitting a single-tab pane keeps it intact.
    const { dir, front } = EDGE_SPLITS[zoneOrIndex as Exclude<DropZone, 'center'>]
    const inserted = insertPaneAt(getTree(toContainer), toPaneId, dir, tab, front)
    setTree(toContainer, inserted.node)
    setTree(fromContainer, detachTab(getTree(fromContainer), sourcePane.id, tabId))
    activePane = inserted.leafId
  }

  const toSide = toContainer.kind === 'panel' ? toContainer.side : undefined
  const toFloatId = toContainer.kind === 'float' ? toContainer.floatId : undefined

  const nextPanels = { ...panels }
  for (const side of PANEL_SIDES) {
    if (panelTrees[side] !== panels[side].tree || side === toSide) {
      nextPanels[side] = { ...panels[side], tree: panelTrees[side], ...(side === toSide ? { open: true } : {}) }
    }
  }

  const raisedZ = toFloatId !== undefined ? nextFloatZIndex(floats) : undefined
  const nextFloats: FloatingWindowState[] = []
  for (const win of floats) {
    const nextTree = floatTrees.get(win.id)!
    const updated: FloatingWindowState = nextTree !== win.tree || win.id === toFloatId
      ? {
          ...win,
          tree: nextTree,
          ...(win.id === toFloatId && raisedZ !== undefined ? { zIndex: raisedZ } : {}),
        }
      : win
    if (!floatIsEmpty(updated)) nextFloats.push(updated)
  }

  return { panels: nextPanels, floats: nextFloats, activePane }
}

/**
 * Tear a tab out of its current container (docked Panel or another Float)
 * into a brand-new FloatingWindow positioned near `(x, y)`.
 *
 * Returns `undefined` when `tabId` is unknown. If the source was a float
 * holding only that single tab, the old float is replaced by the newly
 * positioned one (preserving the tab without duplicating containers).
 */
export function detachTabToFloat(
  panels: PanelsMap,
  floats: readonly FloatingWindowState[],
  tabId: string,
  bounds: { x: number; y: number; width?: number; height?: number },
  viewport: PanelViewport,
): { panels: PanelsMap; floats: FloatingWindowState[]; floatId: string; activePane: string } | undefined {
  const fromLoc = findTabAcrossContainers(panels, floats, tabId)
  if (fromLoc === undefined) return undefined
  const { container: fromContainer, pane: sourcePane, tab } = fromLoc

  const clamped = clampFloatBounds({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width ?? FLOAT_DEFAULT_WIDTH,
    height: bounds.height ?? FLOAT_DEFAULT_HEIGHT,
  }, viewport)

  const newPaneId = uid('pane')
  const newFloatId = uid('float')
  const newFloat: FloatingWindowState = {
    id: newFloatId,
    ...clamped,
    zIndex: nextFloatZIndex(floats),
    tree: {
      kind: 'leaf',
      id: newPaneId,
      tabs: [tab],
      active: tab.id,
    },
  }

  const nextPanels = { ...panels }
  let nextFloats: FloatingWindowState[]
  if (fromContainer.kind === 'panel') {
    const side = fromContainer.side
    nextPanels[side] = {
      ...panels[side],
      tree: detachTab(panels[side].tree, sourcePane.id, tabId),
    }
    nextFloats = [...floats, newFloat]
  } else {
    nextFloats = []
    for (const win of floats) {
      if (win.id !== fromContainer.floatId) {
        nextFloats.push(win)
        continue
      }
      const nextTree = detachTab(win.tree, sourcePane.id, tabId)
      const updated = { ...win, tree: nextTree }
      if (!floatIsEmpty(updated)) nextFloats.push(updated)
    }
    nextFloats.push(newFloat)
  }

  return { panels: nextPanels, floats: nextFloats, floatId: newFloatId, activePane: newPaneId }
}

/**
 * Redock EVERY tab in a floating window into a docked panel's root pane,
 * closing the floating window cleanly. Preserves tab order across all panes
 * of the floating window and focuses the active tab of the first pane.
 */
export function dockFloatToPanel(
  panels: PanelsMap,
  floats: readonly FloatingWindowState[],
  floatId: string,
  side: PanelSide,
): { panels: PanelsMap; floats: FloatingWindowState[]; activePane: string } | undefined {
  const win = floats.find(w => w.id === floatId)
  if (win === undefined) return undefined
  const tabs = allPanes(win.tree).flatMap(pane => pane.tabs)
  const nextFloats = floats.filter(w => w.id !== floatId)
  if (tabs.length === 0) {
    return { panels, floats: nextFloats, activePane: firstPane(panels[side].tree).id }
  }
  const targetPaneId = firstPane(panels[side].tree).id
  const firstActive = firstPane(win.tree).active ?? tabs[tabs.length - 1]!.id
  const nextTree = mapPane(panels[side].tree, targetPaneId, (leaf) => {
    leaf.tabs = [...leaf.tabs, ...tabs]
    leaf.active = tabs.some(t => t.id === firstActive) ? firstActive : tabs[tabs.length - 1]!.id
  })
  const nextPanels: PanelsMap = {
    ...panels,
    [side]: { ...panels[side], open: true, tree: nextTree },
  }
  return { panels: nextPanels, floats: nextFloats, activePane: targetPaneId }
}
