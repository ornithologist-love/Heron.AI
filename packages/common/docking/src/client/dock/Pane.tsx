/**
 * Leaf Pane component (`PaneView`): renders the TabBar, 5-zone VSCode-style
 * drag-and-drop overlay (`left` / `right` / `up` / `down` / `center`),
 * empty-pane welcome cards, and the tab content slots (backed by
 * `TabPortalSlot` for zero-unmount cross-pane / cross-panel persistence).
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import clsx from 'clsx'
import type { DockPaneNode, DropZone, SidebarTab } from '../state.ts'
import { TAB_DRAG_TYPE, TabBar, type NewTabOption, parseDrag, type TabDragPayload } from '../TabBar.tsx'
import { DockCompass, compassZoneAtPoint } from './DockCompass.tsx'
import { TabPortalSlot } from './TabLifecycleHost.tsx'
import css from '../sidebar.module.css'

/** Actions a pane or split tree needs (bound to the store by the sidebar shell). */
export interface WorkbenchActions {
  closeTab: (paneId: string, tabId: string) => void
  activateTab: (paneId: string, tabId: string) => void
  /** Make a pane the target of newly opened tabs (click focus). */
  focusPane: (paneId: string) => void
  /** AvalonDock / VSCode drag gesture: edge → split the target pane, center → merge. */
  moveTabToEdge: (payload: TabDragPayload, toPane: string, zone: DropZone) => void
  /** Reorder within a pane (drop onto another tab inserts before it). */
  moveTabBefore: (payload: TabDragPayload, toPane: string, beforeTabId: string) => void
  /** Detach a tab into its own floating workbench window. */
  floatTab?: (tabId: string, point?: { x: number; y: number }) => void
  resizeSplit: (splitId: string, index: number, deltaFrac: number) => void
}

/** Map a pointer position inside a pane to the VSCode drop zone (25% edges). */
export function zoneAt(event: Pick<DragEvent, 'clientX' | 'clientY'>, pane: HTMLElement): DropZone {
  const rect = pane.getBoundingClientRect()
  if (rect.width === 0 || rect.height === 0) return 'center'
  const x = (event.clientX - rect.left) / rect.width
  const y = (event.clientY - rect.top) / rect.height
  if (x < 0.25) return 'left'
  if (x > 0.75) return 'right'
  if (y < 0.25) return 'up'
  if (y > 0.75) return 'down'
  return 'center'
}

/** An empty pane's welcome cards: the openable types as cards, clicked to open. */
export function PaneEmptyCards(props: {
  newTabOptions: NewTabOption[]
  onNewTab: (optionId: string) => void
}) {
  const { newTabOptions, onNewTab } = props
  return (
    <div className={css.paneEmptyCards}>
      {newTabOptions.map(option => {
        const card = (
          <button
            type="button"
            className={css.paneCard}
            disabled={option.disabled === true}
            onClick={() => { onNewTab(option.id) }}
          >
            {option.icon ?? null}
            <span>{option.label}</span>
          </button>
        )
        return (
          <Tooltip key={option.id} label={option.description ?? option.label} side="bottom" delayMs={350}>
            {card}
          </Tooltip>
        )
      })}
    </div>
  )
}

export interface PaneViewProps {
  leaf: DockPaneNode
  newTabOptions: NewTabOption[]
  actions: WorkbenchActions
  onNewTab: (optionId: string, paneId: string) => void
  renderTab: (tab: SidebarTab, active: boolean, paneId: string) => ReactNode
  getTabIcon?: (tab: SidebarTab) => ReactNode
  getTabBadge?: (tab: SidebarTab) => ReactNode
  isTabUnread?: (tab: SidebarTab) => boolean
  getTabRightActions?: (tab: SidebarTab, paneId: string) => ReactNode
  onRevealInFileManager?: (path: string) => void
}

/** A leaf pane: tab strip + active content slot + 5-zone drop target for tabs. */
export function PaneView(props: PaneViewProps) {
  const {
    leaf, newTabOptions, actions, onNewTab, renderTab,
    getTabIcon, getTabBadge, getTabRightActions, onRevealInFileManager, isTabUnread,
  } = props
  const [dropZone, setDropZone] = useState<DropZone | null>(null)
  const activeTab = leaf.tabs.find(tab => tab.id === leaf.active) ?? leaf.tabs[leaf.tabs.length - 1]
  const paneRef = useRef<HTMLDivElement | null>(null)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const dropZoneRef = useRef(dropZone)
  dropZoneRef.current = dropZone

  useEffect(() => {
    const clear = (): void => { setDropZone(null) }
    window.addEventListener('dragend', clear, true)
    window.addEventListener('drop', clear, true)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('dragend', clear, true)
      window.removeEventListener('drop', clear, true)
      window.removeEventListener('blur', clear)
    }
  }, [])

  // Native DOM listeners on the pane root: tab contents are rendered via
  // out-of-band React portals (TabLifecycleHost), so React synthetic events
  // inside TabContent bubble to TabLifecycleHost and SKIP PaneView's React
  // handlers. Native DOM events follow the actual DOM tree (hostEl -> slot ->
  // paneEl), keeping click-to-focus and 5-zone tab drag-drop working over live
  // editors, file trees, and terminals.
  useEffect(() => {
    const paneEl = paneRef.current
    if (paneEl === null) return
    const isTabBarTarget = (target: EventTarget | null): boolean =>
      target instanceof Element && target.closest('[data-dsh-tabbar]') !== null
    const isTabDrag = (event: DragEvent): boolean =>
      event.dataTransfer?.types.includes(TAB_DRAG_TYPE) === true

    const resolveZone = (event: DragEvent): DropZone =>
      compassZoneAtPoint(event.clientX, event.clientY, paneEl) ?? zoneAt(event, paneEl)

    const onPointerDown = (): void => {
      actionsRef.current.focusPane(leaf.id)
    }
    const onDragOver = (event: DragEvent): void => {
      if (isTabBarTarget(event.target)) {
        if (dropZoneRef.current !== null) setDropZone(null)
        return
      }
      if (!isTabDrag(event)) return
      event.preventDefault()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
      const zone = resolveZone(event)
      if (dropZoneRef.current !== zone) setDropZone(zone)
    }
    const onDragLeave = (event: DragEvent): void => {
      if (!paneEl.contains(event.relatedTarget as Node | null)) {
        setDropZone(null)
      }
    }
    const onDrop = (event: DragEvent): void => {
      if (isTabBarTarget(event.target)) {
        setDropZone(null)
        return
      }
      const raw = event.dataTransfer?.getData(TAB_DRAG_TYPE) ?? ''
      const payload = parseDrag(raw)
      if (payload === null) return
      event.preventDefault()
      event.stopPropagation()
      const zone = compassZoneAtPoint(event.clientX, event.clientY, paneEl) ?? dropZoneRef.current ?? zoneAt(event, paneEl)
      setDropZone(null)
      actionsRef.current.moveTabToEdge(payload, leaf.id, zone)
    }

    paneEl.addEventListener('pointerdown', onPointerDown, true)
    paneEl.addEventListener('dragover', onDragOver)
    paneEl.addEventListener('dragleave', onDragLeave)
    paneEl.addEventListener('drop', onDrop)
    return () => {
      paneEl.removeEventListener('pointerdown', onPointerDown, true)
      paneEl.removeEventListener('dragover', onDragOver)
      paneEl.removeEventListener('dragleave', onDragLeave)
      paneEl.removeEventListener('drop', onDrop)
    }
  }, [leaf.id])

  return (
    <div
      ref={paneRef}
      className={clsx(css.pane, dropZone !== null && css.paneDrop)}
      data-dsh-pane={leaf.id}
      tabIndex={-1}
    >
      {dropZone !== null && (
        <>
          <div className={clsx(css.dropOverlay, css[`drop${dropZone[0]!.toUpperCase()}${dropZone.slice(1)}`])} data-dsh-drop-preview={dropZone} />
          <DockCompass activeZone={dropZone} />
        </>
      )}
      <TabBar
        paneId={leaf.id}
        tabs={leaf.tabs}
        active={leaf.active}
        onActivate={(tabId) => { actions.activateTab(leaf.id, tabId) }}
        onClose={(tabId) => { actions.closeTab(leaf.id, tabId) }}
        onFloatTab={actions.floatTab === undefined ? undefined : (tabId, point) => { actions.floatTab?.(tabId, point) }}
        onNewTab={(optionId) => { onNewTab(optionId, leaf.id) }}
        newTabOptions={newTabOptions}
        getTabIcon={getTabIcon}
        getTabBadge={getTabBadge}
        isTabUnread={isTabUnread}
        getTabRightActions={getTabRightActions}
        onRevealInFileManager={onRevealInFileManager}
        onDropTab={(payload, before) => {
          if (before === null) actions.moveTabToEdge(payload, leaf.id, 'center')
          else actions.moveTabBefore(payload, leaf.id, before)
        }}
      />
      {leaf.tabs.length > 0 ? (
        <div className={css.paneContent} data-dsh-pane-slot={leaf.id}>
          {leaf.tabs.map(tab => (
            <TabPortalSlot
              key={tab.id}
              tabId={tab.id}
              active={tab.id === activeTab?.id}
              fallback={() => renderTab(tab, tab.id === activeTab?.id, leaf.id)}
            />
          ))}
        </div>
      ) : (
        <PaneEmptyCards
          newTabOptions={newTabOptions}
          onNewTab={(optionId) => { onNewTab(optionId, leaf.id) }}
        />
      )}
    </div>
  )
}
