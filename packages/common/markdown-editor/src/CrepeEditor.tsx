/// <reference path="./css.d.ts" />
import { useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import DOMPurify from 'dompurify'
import { oneDark } from '@codemirror/theme-one-dark'
import { CrepeBuilder } from '@milkdown/crepe/builder'
import { blockEdit } from '@milkdown/crepe/feature/block-edit'
import { codeMirror } from '@milkdown/crepe/feature/code-mirror'
import { cursor } from '@milkdown/crepe/feature/cursor'
import { imageBlock } from '@milkdown/crepe/feature/image-block'
import { latex } from '@milkdown/crepe/feature/latex'
import { linkTooltip } from '@milkdown/crepe/feature/link-tooltip'
import { listItem } from '@milkdown/crepe/feature/list-item'
import { placeholder } from '@milkdown/crepe/feature/placeholder'
import { table } from '@milkdown/crepe/feature/table'
import { toolbar } from '@milkdown/crepe/feature/toolbar'
import '@milkdown/crepe/theme/common/style.css'
import frameLightCss from '@milkdown/crepe/theme/frame.css?inline'
import frameDarkCss from '@milkdown/crepe/theme/frame-dark.css?inline'
import { MarkdownDelegateProvider } from '@deepseek-ai/dsh-client-ui-primitives'
import type { FileEditorSurfaceProps } from 'dsh-better-sidebar'
import { CREPE_CODE_LANGUAGES } from './code-languages.ts'
import './heron-md-theme.css'

const SVG_FORBID_TAGS = ['script', 'foreignObject', 'iframe', 'object', 'embed']
const SVG_FORBID_ATTR = ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'href']

function sanitizeSvg(source: string): string | null {
  const clean = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: SVG_FORBID_TAGS,
    FORBID_ATTR: SVG_FORBID_ATTR,
  }).trim()
  return clean.includes('<svg') ? clean : null
}

function isExternalUrl(href: string): boolean {
  return /^https?:\/\//i.test(href) || /^mailto:/i.test(href)
}

export function CrepeEditor({ value, dark, copyLabel, rendering, onChange, onSave, onFind }: FileEditorSurfaceProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const onChangeRef = useRef(onChange)
  const onSaveRef = useRef(onSave)
  const renderingRef = useRef(rendering)
  onChangeRef.current = onChange
  onSaveRef.current = onSave
  renderingRef.current = rendering

  useEffect(() => {
    const el = hostRef.current
    if (el === null) return
    let disposed = false
    let ready = false
    let lastMarkdown = value
    const previewRoots = new Set<Root>()

    const crepe = new CrepeBuilder({
      root: el,
      defaultValue: value,
    })
      .addFeature(cursor)
      .addFeature(listItem)
      .addFeature(linkTooltip)
      .addFeature(blockEdit)
      .addFeature(placeholder)
      .addFeature(toolbar)
      .addFeature(table)
      .addFeature(imageBlock, {
        proxyDomURL: (url) => renderingRef.current.resolveMedia(url),
      })
      .addFeature(codeMirror, {
        languages: CREPE_CODE_LANGUAGES,
        copyText: copyLabel,
        theme: oneDark,
        previewOnlyByDefault: true,
        renderPreview: (language, content) => {
          const lang = language.trim().toLowerCase()
          const trimmed = content.trim()
          if (trimmed === '') return null
          if (lang === 'svg') {
            const clean = sanitizeSvg(trimmed)
            if (clean === null) return null
            const wrapper = el.ownerDocument.createElement('div')
            wrapper.className = 'heron-crepe-svg'
            wrapper.innerHTML = clean
            return wrapper
          }
          if (lang === 'mermaid') {
            const wrapper = el.ownerDocument.createElement('div')
            wrapper.className = 'heron-crepe-mermaid'
            const root = createRoot(wrapper)
            previewRoots.add(root)
            const current = renderingRef.current
            root.render(
              <MarkdownDelegateProvider openFile={current.openFile}>
                {current.renderMermaid(`\`\`\`mermaid\n${trimmed}\n\`\`\``)}
              </MarkdownDelegateProvider>,
            )
            return wrapper
          }
          return null
        },
      })
      .addFeature(latex)

    crepe.on((listener) => {
      listener.markdownUpdated((_ctx, markdown, prevMarkdown) => {
        if (!ready || disposed) return
        if (markdown === prevMarkdown || markdown === lastMarkdown) return
        lastMarkdown = markdown
        onChangeRef.current(markdown)
      })
    })

    void crepe.create().then(() => {
      if (disposed) {
        void crepe.destroy()
        return
      }
      ready = true
    })

    return () => {
      disposed = true
      for (const root of previewRoots) queueMicrotask(() => root.unmount())
      previewRoots.clear()
      void crepe.destroy()
    }
    // TextEditor keys this surface on `${path}:${revision}` whenever the document
    // reloads or switches back from source mode.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value])

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented || (!event.ctrlKey && !event.metaKey)) return
    const key = event.key.toLowerCase()
    if (key === 's') {
      event.preventDefault()
      onSaveRef.current()
    } else if (key === 'f' && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      onFind()
    }
  }

  const handleClick = (event: React.MouseEvent<HTMLDivElement>): void => {
    const target = event.target instanceof Element ? event.target.closest('a[href]') : null
    if (!(target instanceof HTMLAnchorElement)) return
    const href = target.getAttribute('href')
    if (!href) return
    if (isExternalUrl(href)) {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        window.open(href, '_blank', 'noopener,noreferrer')
      }
      return
    }
    if (event.ctrlKey || event.metaKey || /\.(?:md|markdown)(?:#.*)?$/i.test(href)) {
      event.preventDefault()
      renderingRef.current.openFile(href)
    }
  }

  return (
    <div
      className={`heron-crepe-host ${dark ? 'heron-crepe-dark' : 'heron-crepe-light'}`}
      onKeyDown={handleKeyDown}
      onClick={handleClick}
    >
      <style>{dark ? frameDarkCss : frameLightCss}</style>
      <div ref={hostRef} />
    </div>
  )
}
