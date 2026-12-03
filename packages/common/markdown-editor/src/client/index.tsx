import type { Context, FileEditorPresentation, FileViewerDescriptor } from 'dsh-better-sidebar'
import { CrepeEditor } from '../CrepeEditor.tsx'

export const markdownEditor: FileEditorPresentation = {
  language: codeMirror => codeMirror.markdownLanguage(),
  labels: t => ({ preview: t('changesHtmlRender'), edit: t('changesMdRaw') }),
  surface: props => <CrepeEditor {...props} />,
}

export const markdownViewer: FileViewerDescriptor = {
  id: 'markdown',
  title: 'Markdown',
  icon: size => (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M4 10.5V5.5l2 2.5 2-2.5v5M9.5 10.5v-5l2 2.5 2-2.5v5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  exts: ['md', 'markdown'],
  fetchStrategy: 'fsRead',
  textEditor: markdownEditor,
}

export const inject = ['betterSidebar']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.betterSidebar.registerFileViewer(markdownViewer))
}
