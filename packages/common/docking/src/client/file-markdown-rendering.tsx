import { useMemo } from 'react'
import type { MarkdownPathImages } from '@deepseek-ai/dsh-client-ui-primitives'
import { hostHttpBase } from './desktop-env.ts'
import type { FileMarkdownRendering, MarkdownFenceSyntax } from './file-editor-presentation.ts'
import { t } from './locales.ts'
import { createMarkdownPathImages, resolveLocalMediaDest } from './markdown-images.ts'
import { markdownTextProps, type MarkdownCopyLabels } from './markdown-labels.tsx'
import { rewriteLocalMarkdownLinks } from './markdown-navigation.ts'
import { LazyMermaidMarkdown } from './mermaid-lazy.tsx'
import { CLOSE_FENCE_RE, OPEN_FENCE_RE, fenceInfo, splitMermaidBlocks } from './mermaid-blocks.ts'
import type { FileViewerProps } from './service.ts'
import { useMarkdownSurface } from './use-markdown-surface.ts'

export const markdownFences: MarkdownFenceSyntax = { open: OPEN_FENCE_RE, close: CLOSE_FENCE_RE, info: fenceInfo }

interface FileMedia {
  scope: FileViewerProps['scope']
  path: string
  baseUrl: string
  pathImages?: MarkdownPathImages
}

export function fileMarkdownRendering(
  { scope, path, baseUrl, pathImages }: FileMedia,
  codeLabels: MarkdownCopyLabels,
): Omit<FileMarkdownRendering, 'openFile'> {
  return {
    rewriteLinks: text => rewriteLocalMarkdownLinks(text, path, scope.cwd),
    resolveMedia: src => resolveLocalMediaDest(src, scope, path, baseUrl),
    textProps: text => markdownTextProps(text, codeLabels, pathImages),
    renderMermaid: text => <LazyMermaidMarkdown text={text} codeLabels={codeLabels} pathImages={pathImages} />,
    hasMermaid: text => splitMermaidBlocks(text).some(block => block.kind === 'mermaid'),
    fences: markdownFences,
  }
}

/** Keeps document links and media on the same routes as the other Docking readers. */
export function useFileMarkdownRendering(
  { ctx, scope: { sessionId, cwd }, path }: FileViewerProps,
  localeSignature: string,
  enabled: boolean,
): FileMarkdownRendering | undefined {
  const { openFile } = useMarkdownSurface({ ctx, sessionId, cwd, path })
  return useMemo(() => {
    if (!enabled) return undefined
    const baseUrl = hostHttpBase()
    const scope = { sessionId, cwd }
    const pathImages = createMarkdownPathImages(scope, path, baseUrl)
    const media = { scope, path, baseUrl, pathImages }
    const codeLabels = {
      copyLabel: t('copy'),
      copiedLabel: t('copied'),
      codeLabel: t('codeBlockTitle'),
      wrapLabel: t('codeBlockWrap'),
      unwrapLabel: t('codeBlockUnwrap'),
    }
    return { ...fileMarkdownRendering(media, codeLabels), openFile }
    // The locale signature invalidates the labels embedded in editor widgets.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, cwd, path, openFile, localeSignature, enabled])
}
