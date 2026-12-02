import { markdownEditor } from '../../markdown-editor/src/client/index.tsx'
import { TextEditor as DockingTextEditor } from '../src/client/TextEditor.tsx'
import type { FileViewerProps } from '../src/client/service.ts'

export function TextEditor(props: FileViewerProps) {
  return <DockingTextEditor {...props} textEditor={props.viewerId === 'markdown' ? markdownEditor : undefined} />
}
