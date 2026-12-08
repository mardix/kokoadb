import { useEffect, useMemo, useRef } from 'react';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { json } from '@codemirror/lang-json';
import { yaml } from '@codemirror/lang-yaml';
import { HighlightStyle, foldable, foldGutter, foldKeymap, indentUnit, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Annotation, Compartment, EditorState, Transaction } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, keymap } from '@codemirror/view';
import { tags } from '@lezer/highlight';

const externalChange = Annotation.define();
const collections = new Set(['Object', 'Array', 'BlockMapping', 'BlockSequence', 'FlowMapping', 'FlowSequence']);
const depthMarks = [1, 2, 3, 4].map((level) => Decoration.line({ class: `structured-depth-${level}` }));
const blockHeader = Decoration.line({ class: 'structured-node-start' });
const tokenStyle = HighlightStyle.define([
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], class: 'structured-key' },
  { tag: [tags.number, tags.bool, tags.null], class: 'structured-scalar' },
  { tag: [tags.punctuation, tags.comment], class: 'structured-muted-token' }
]);

function depthDecorations(view) {
  const marks = [];
  const tree = syntaxTree(view.state);
  const { doc } = view.state;
  let lastLine = 0;
  for (const range of view.visibleRanges) {
    for (let line = doc.lineAt(range.from); line.from <= range.to; line = doc.line(line.number + 1)) {
      if (line.number > lastLine && line.text.trim()) {
        let depth = 0;
        const from = line.from + line.text.search(/\S/);
        for (let node = tree.resolveInner(from, 1); node; node = node.parent) {
          if (collections.has(node.name)) depth += 1;
        }
        if (depth > 1) marks.push(depthMarks[(depth - 2) % depthMarks.length].range(line.from));
        if (foldable(view.state, line.from, line.to)) marks.push(blockHeader.range(line.from));
      }
      lastLine = line.number;
      if (line.number === doc.lines) break;
    }
  }
  return Decoration.set(marks);
}

const nesting = ViewPlugin.fromClass(class {
  constructor(view) {
    this.decorations = depthDecorations(view);
  }

  update(update) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = depthDecorations(update.view);
    }
  }
}, { decorations: (plugin) => plugin.decorations });

const folding = foldGutter({
  markerDOM(open) {
    const marker = document.createElement('span');
    marker.className = `structured-fold-marker${open ? '' : ' structured-fold-marker-closed'}`;
    marker.title = open ? 'Collapse node' : 'Expand node';
    return marker;
  }
});

function languageFor(format) {
  return format === 'yaml' ? yaml() : json();
}

function inputMode(readOnly, label) {
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({
      'aria-label': label,
      'aria-multiline': 'true',
      'aria-readonly': String(readOnly),
      role: 'textbox',
      tabindex: '0',
      spellcheck: 'false',
      autocapitalize: 'off'
    })
  ];
}

export default function StructuredCodeEditor({ label, format, value, onChange, readOnly, minHeight }) {
  const host = useRef(null);
  const viewRef = useRef(null);
  const propsRef = useRef(null);
  const configRef = useRef(null);
  const config = useMemo(() => ({ language: new Compartment(), input: new Compartment() }), []);
  propsRef.current = { label, format, value, onChange, readOnly };

  useEffect(() => {
    const props = propsRef.current;
    const view = new EditorView({
      parent: host.current,
      doc: props.value,
      extensions: [
        config.language.of(languageFor(props.format)),
        config.input.of(inputMode(props.readOnly, props.label)),
        indentUnit.of('  '),
        history(),
        keymap.of([...foldKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        folding,
        nesting,
        syntaxHighlighting(tokenStyle),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((transaction) => transaction.annotation(externalChange))) {
            propsRef.current.onChange(update.state.doc.toString());
          }
        })
      ]
    });
    viewRef.current = view;
    configRef.current = props;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [config]);

  useEffect(() => {
    const view = viewRef.current;
    const previous = configRef.current;
    if (!view || !previous) return;
    const effects = [];
    if (previous.format !== format) effects.push(config.language.reconfigure(languageFor(format)));
    if (previous.readOnly !== readOnly || previous.label !== label) effects.push(config.input.reconfigure(inputMode(readOnly, label)));
    const changes = view.state.doc.toString() === value ? undefined : { from: 0, to: view.state.doc.length, insert: value };
    if (changes || effects.length) view.dispatch({
      changes,
      effects,
      annotations: [externalChange.of(true), Transaction.addToHistory.of(false)]
    });
    configRef.current = propsRef.current;
  }, [config, format, label, readOnly, value]);

  return <div ref={host} className="structured-code-editor" style={{ minHeight }} />;
}
