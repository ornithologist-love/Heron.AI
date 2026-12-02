# Markdown Editor

Registers the `markdown` file viewer for `.md` and `.markdown` in Docking. Rendered and source modes share a document, selection, and undo history. The viewer uses Docking's editor for file loading, saving and draft recovery. Docking supplies the live editor's CodeMirror runtime, so the Markdown extension registers against the same instance.
