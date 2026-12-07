import {
  EditorView,
  keymap,
  placeholder as cmPlaceholder,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  lineNumbers,
  tooltips,
  hoverTooltip,
} from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  StreamLanguage,
  syntaxHighlighting,
  HighlightStyle,
  bracketMatching,
  indentUnit,
} from "@codemirror/language";
import { tags, tagHighlighter, highlightCode } from "@lezer/highlight";
import {
  acceptCompletion,
  autocompletion,
  completionKeymap,
  closeBrackets,
  closeBracketsKeymap,
  startCompletion,
} from "@codemirror/autocomplete";

const redisMode = StreamLanguage.define({
  name: "redis",
  startState: () => ({ command: true }),
  token(stream, state) {
    if (stream.sol()) state.command = true;
    if (stream.eatSpace()) return null;
    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      const quote = stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const next = stream.next();
        if (escaped) escaped = false;
        else if (next === "\\") escaped = true;
        else if (next === quote) break;
      }
      return "string";
    }
    if (stream.match(/#.*/)) return "comment";
    if (stream.match(/\d+(?:\.\d+)?/)) return "number";
    if (state.command) {
      if (stream.match(/[A-Za-z][\w.]*/)) {
        state.command = false;
        return "keyword";
      }
    }
    if (stream.match(/[A-Za-z_][\w.:*-]*/)) return "variableName";
    stream.next();
    return null;
  },
});

const orbyHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--cyan)", fontWeight: "600" },
  { tag: tags.string, color: "var(--ok)" },
  { tag: tags.number, color: "var(--warn)" },
  { tag: tags.variableName, color: "var(--text)" },
  { tag: tags.comment, color: "var(--text-4)", fontStyle: "italic" },
  { tag: tags.punctuation, color: "var(--text-3)" },
]);

const orbyTheme = EditorView.theme(
  {
    "&": {
      color: "var(--text)",
      backgroundColor: "transparent",
      fontSize: "var(--fs-base)",
      height: "100%",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: "var(--mono)",
      lineHeight: "1.5",
      overflow: "auto",
      maxHeight: "160px",
    },
    ".cm-content": { padding: "0", caretColor: "var(--accent-2)" },
    ".cm-line": { padding: "0 1px" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent-2)" },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "var(--accent-soft)",
    },
    ".cm-activeLine": { backgroundColor: "transparent" },
    ".cm-tooltip": {
      backgroundColor: "var(--overlay)",
      border: "1px solid var(--line-strong)",
      borderRadius: "var(--r-md)",
      boxShadow: "var(--shadow-2)",
      color: "var(--text-2)",
      overflow: "hidden",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul": {
      fontFamily: "var(--mono)",
      fontSize: "var(--fs-sm)",
      maxHeight: "240px",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "5px 8px" },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "var(--accent-soft)",
      color: "var(--text)",
    },
    ".cm-completionDetail": { color: "var(--text-4)", fontStyle: "normal" },
    ".cm-completionMatchedText": { color: "var(--accent-2)", textDecoration: "none" },
    ".cm-placeholder": { color: "var(--text-4)" },
    ".cm-orby-doc": {
      padding: "7px 9px",
      fontFamily: "var(--mono)",
      fontSize: "var(--fs-sm)",
    },
    ".cm-orby-doc strong": { color: "var(--cyan)", letterSpacing: ".04em" },
    ".cm-orby-doc span": { color: "var(--text-3)" },
    ".cm-orby-doc small": { display: "block", marginTop: "3px", color: "var(--text-4)" },
  },
  { dark: true },
);

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

function tokenAt(text, pos) {
  let start = pos;
  let end = pos;
  while (start > 0 && /[\w.]/.test(text[start - 1])) start--;
  while (end < text.length && /[\w.]/.test(text[end])) end++;
  return { word: text.slice(start, end), start, end };
}

export function create({ parent, value = "", placeholder = "", commands = [], onRun, onChange }) {
  const commandList = () => (Array.isArray(commands) ? commands : []);
  const commandByName = (name) => commandList().find((c) => c.name === name);

  const completionSource = (ctx) => {
    const word = ctx.matchBefore(/[\w.]*/);
    if (!word) return null;
    const line = ctx.state.doc.lineAt(word.from);
    const atCommandPosition = /^\s*$/.test(line.text.slice(0, word.from - line.from));
    if (!atCommandPosition) return null;
    const prefix = word.text.toUpperCase();
    const options = commandList()
      .filter((c) => c.name.startsWith(prefix))
      .slice(0, 80)
      .map((c) => ({
        label: c.name,
        detail: c.args.join(" "),
        type: "keyword",
        apply: c.name + (c.args.length ? " " : ""),
      }));
    if (!options.length) return null;
    return { from: word.from, options, validFor: /^[\w.]*$/ };
  };

  const docHover = hoverTooltip((view, pos) => {
    const line = view.state.doc.lineAt(pos);
    const { word, start, end } = tokenAt(line.text, pos - line.from);
    if (!word) return null;
    const command = commandByName(word.toUpperCase());
    if (!command) return null;
    return {
      pos: line.from + start,
      end: line.from + end,
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "cm-orby-doc";
        dom.innerHTML = `<strong>${escapeHTML(command.name)}</strong> <span>${escapeHTML(
          command.args.join(" "),
        )}</span><small>read-only allow-list</small>`;
        return { dom };
      },
    };
  });

  const extensions = [
    history(),
    drawSelection(),
    highlightActiveLine(),
    bracketMatching(),
    closeBrackets(),
    EditorState.tabSize.of(2),
    EditorView.lineWrapping,
    redisMode,
    syntaxHighlighting(orbyHighlight),
    autocompletion({ override: [completionSource], activateOnTyping: true }),
    docHover,
    tooltips({ parent: document.body }),
    orbyTheme,
    cmPlaceholder(placeholder),
    keymap.of([
      { key: "Tab", run: (view) => { startCompletion(view); return true; } },
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...historyKeymap,
      ...defaultKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) onChange?.(update.state.doc.toString());
    }),
    EditorView.domEventHandlers({
      keydown: (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
          event.preventDefault();
          onRun?.();
          return true;
        }
        return false;
      },
    }),
  ];

  const view = new EditorView({
    state: EditorState.create({ doc: value, extensions }),
    parent,
  });

  return {
    getValue: () => view.state.doc.toString(),
    setValue: (next) => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}

const PY_KEYWORDS = new Set("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case".split(" "));
const PY_BUILTINS = new Set("abs all any bool bytes callable chr dict dir enumerate filter float format frozenset getattr hasattr hash help hex id input int isinstance issubclass iter len list map max memoryview min next object oct open ord pow print property range repr reversed round set setattr slice sorted str sum super tuple type vars zip __import__ self".split(" "));

const pythonMode = StreamLanguage.define({
  name: "python",
  tokenTable: {
    keyword: tags.keyword,
    string: tags.string,
    comment: tags.comment,
    number: tags.number,
    meta: tags.meta,
    variableName: tags.variableName,
    builtin: tags.typeName,
  },
  startState: () => ({ triple: null }),
  token(stream, state) {
    if (state.triple) {
      while (!stream.eol()) {
        if (stream.match(state.triple)) { state.triple = null; return "string"; }
        stream.next();
      }
      return "string";
    }
    if (stream.eatSpace()) return null;
    if (stream.peek() === "#") { stream.skipToEnd(); return "comment"; }
    if (stream.match('"""') || stream.match("'''")) {
      const quote = stream.current();
      while (!stream.eol()) {
        if (stream.match(quote)) return "string";
        stream.next();
      }
      state.triple = quote;
      return "string";
    }
    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      const quote = stream.next();
      let escaped = false;
      while (!stream.eol()) {
        const next = stream.next();
        if (escaped) escaped = false;
        else if (next === "\\") escaped = true;
        else if (next === quote) break;
      }
      return "string";
    }
    if (stream.sol() && stream.match(/@[A-Za-z_]\w*/)) return "meta";
    if (stream.match(/\d+(?:\.\d+)?/)) return "number";
    const word = stream.match(/[A-Za-z_]\w*/);
    if (word) {
      if (PY_KEYWORDS.has(word[0])) return "keyword";
      if (PY_BUILTINS.has(word[0])) return "builtin";
      return "variableName";
    }
    stream.next();
    return null;
  },
});

const ideHighlight = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--accent-2)", fontWeight: "600" },
  { tag: tags.string, color: "var(--ok)" },
  { tag: tags.number, color: "var(--warn)" },
  { tag: tags.comment, color: "var(--text-4)", fontStyle: "italic" },
  { tag: tags.meta, color: "var(--cyan)" },
  { tag: tags.standard(tags.variableName), color: "var(--cyan)" },
  { tag: tags.typeName, color: "var(--cyan)" },
  { tag: tags.variableName, color: "var(--text)" },
]);

const ideTheme = EditorView.theme({
  "&": { backgroundColor: "var(--panel)", color: "var(--text)", fontSize: "var(--fs-base)", height: "100%" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.6", overflow: "auto" },
  ".cm-content": { padding: "14px 16px 14px 10px", caretColor: "var(--accent-2)" },
  ".cm-line": { padding: "0 2px" },
  ".cm-gutters": {
    backgroundColor: "var(--panel)",
    color: "var(--text-4)",
    borderRight: "1px solid var(--line-soft)",
    fontFamily: "var(--mono)",
    fontSize: "var(--fs-sm)",
    userSelect: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 10px 0 12px",
    minWidth: "42px",
    textAlign: "right",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--panel-2)",
    color: "var(--text-2)",
  },
  ".cm-cursor": { borderLeftColor: "var(--accent-2)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": { backgroundColor: "var(--accent-soft)" },
  ".cm-activeLine": { backgroundColor: "var(--panel-2)" },
  ".cm-tooltip": { backgroundColor: "var(--overlay)", border: "1px solid var(--line-strong)", borderRadius: "var(--r-md)", boxShadow: "var(--shadow-2)", color: "var(--text-2)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "var(--fs-sm)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--text)" },
  ".cm-completionMatchedText": { color: "var(--accent-2)", textDecoration: "none" },
});

const pyClassHighlighter = tagHighlighter([
  { tag: tags.keyword, class: "tok-keyword" },
  { tag: tags.string, class: "tok-string" },
  { tag: tags.number, class: "tok-number" },
  { tag: tags.comment, class: "tok-comment" },
  { tag: tags.meta, class: "tok-decorator" },
  { tag: [tags.standard(tags.variableName), tags.typeName], class: "tok-builtin" },
]);

export function highlightPython(code = "") {
  const text = String(code ?? "");
  const tree = pythonMode.parser.parse(text);
  let html = "";
  highlightCode(
    text,
    tree,
    pyClassHighlighter,
    (chunk, classes) => {
      const safe = escapeHTML(chunk);
      html += classes ? `<span class="${classes}">${safe}</span>` : safe;
    },
    () => { html += "\n"; },
  );
  return html;
}

export function createPython({ parent, value = "", onRun, onChange }) {
  const pool = [
    ...[...PY_KEYWORDS].map((label) => ({ label, type: "keyword" })),
    ...[...PY_BUILTINS].map((label) => ({ label, type: "function" })),
    { label: "client", type: "function", detail: "orby client(preset_id)" },
    { label: "connections", type: "variable", detail: "orby connections" },
  ];
  const completionSource = (ctx) => {
    const word = ctx.matchBefore(/[A-Za-z_]\w*/);
    if (!word || (word.from === word.to && !ctx.explicit)) return null;
    const prefix = word.text;
    const options = pool.filter((item) => item.label.startsWith(prefix) && item.label !== prefix);
    if (!options.length) return null;
    return { from: word.from, options, validFor: /^[A-Za-z_]\w*$/ };
  };
  const view = new EditorView({
    state: EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        history(),
        drawSelection(),
        highlightActiveLine(),
        bracketMatching(),
        closeBrackets(),
        EditorState.tabSize.of(4),
        indentUnit.of("    "),
        pythonMode,
        syntaxHighlighting(ideHighlight),
        autocompletion({ override: [completionSource], activateOnTyping: true }),
        ideTheme,
        keymap.of([
          { key: "Tab", run: acceptCompletion },
          ...closeBracketsKeymap,
          ...completionKeymap,
          ...historyKeymap,
          ...defaultKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((u) => { if (u.docChanged) onChange?.(u.state.doc.toString()); }),
        EditorView.domEventHandlers({
          keydown: (event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") { event.preventDefault(); onRun?.(); return true; }
            return false;
          },
        }),
      ],
    }),
    parent,
  });
  return {
    getValue: () => view.state.doc.toString(),
    setValue: (next) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } }),
    insert: (text) => {
      const { from, to } = view.state.selection.main;
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
      view.focus();
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
