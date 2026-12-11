"use client";

import { copyToClipboard } from "@/lib/clipboard";
import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import { Loader2, AlertTriangle, ClipboardCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/messenger";
import CodeMirror, { type ReactCodeMirrorRef } from "@uiw/react-codemirror";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import {
  LanguageSupport,
  StreamLanguage,
  type StreamParser,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { createTheme } from "@uiw/codemirror-themes";
import "./surface-terminal.css";
import { Card } from "@/components/ui/card";
import { EnvMultilineAdd } from "@/components/env-multiline-add";
import { useCan } from "@/components/capabilities-provider";
import { DeployVarsCard } from "@/components/deploy-vars-card";
import { parseEnvToMap } from "@/lib/env/parse-env";

const clipboardIcon = <ClipboardCheck className="size-4" />;

async function copyToast(value: string) {
  if (!(await copyToClipboard(value))) return;
  toast.success("Copied to clipboard", {
    icon: clipboardIcon,
    description: value,
    classNames: { description: "font-mono" },
  });
}

const envParser: StreamParser<{ inValue: boolean; inBlock: boolean }> = {
  startState: () => ({ inValue: false, inBlock: false }),
  token(stream, state) {
    if (stream.sol()) {
      state.inValue = false;
      // A double-quoted value spanning lines runs to its closing quote.
      if (state.inBlock) state.inValue = true;
      else if (stream.match(/^#.*/)) return "comment";
    }

    // Key before =
    if (!state.inValue) {
      if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) return "propertyName";
      if (stream.eat("=")) {
        state.inValue = true;
        if (stream.match(/^"(?:\\.|[^"\\])*\\?$/, false)) {
          stream.next();
          state.inBlock = true;
        }
        return "operator";
      }
      stream.next();
      return null;
    }

    // Value side — highlight ${...} refs
    if (stream.match(/^\$\{[^}]*\}/)) return "variableName";
    if (state.inBlock) {
      if (stream.peek() === "\\") stream.next();
      else if (stream.peek() === '"') state.inBlock = false;
    }
    stream.next();
    return "string";
  },
};

const envLang = new LanguageSupport(StreamLanguage.define(envParser));

// Reads the surface-terminal scope on the container.

const envTheme = createTheme({
  theme: "dark",
  settings: {
    background: "var(--background)",
    foreground: "var(--foreground)",
    caret: "var(--foreground)",
    selection: "color-mix(in oklch, var(--accent) 50%, transparent)",
    selectionMatch: "color-mix(in oklch, var(--accent) 30%, transparent)",
    lineHighlight: "color-mix(in oklch, var(--muted) 50%, transparent)",
    gutterBackground: "transparent",
    gutterForeground: "var(--muted-foreground)",
  },
  styles: [
    { tag: tags.comment, color: "var(--muted-foreground)" },
    { tag: tags.propertyName, color: "var(--terminal-key)" },
    { tag: tags.operator, color: "var(--muted-foreground)" },
    { tag: tags.string, color: "var(--foreground)" },
    { tag: tags.variableName, color: "var(--terminal-variable)" },
  ],
});

type EnvEditorProps = {
  appId: string;
  appName: string;
  orgId: string;
  /** A non-default environment whose own env this edits. */
  environment?: { id: string; name: string };
  allAppNames?: string[];
  orgVarKeys?: string[];
} | {
  standalone: true;
  initialContent?: string;
  onChange: (content: string) => void;
  allAppNames?: string[];
  orgVarKeys?: string[];
  showReferences?: boolean;
};

import { isSecretKey } from "@/lib/env/is-secret-key";

/** Keeps a blank last line to type a new variable into. */
const trailingBlankLine = EditorState.transactionFilter.of((tr) => {
  const doc = tr.newDoc;
  if (!tr.docChanged || doc.length === 0 || doc.sliceString(doc.length - 1) === "\n") return tr;
  return [tr, { changes: { from: doc.length, insert: "\n" }, sequential: true }];
});

function withTrailingBlankLine(value: string) {
  return !value || value.endsWith("\n") ? value : `${value}\n`;
}

/** Unsaved edits, kept when the editor unmounts. */
const drafts = new Map<string, string>();

const baseExtensions = [
  envLang,
  envTheme,
  EditorView.lineWrapping,
  EditorState.tabSize.of(2),
  trailingBlankLine,
];

export function EnvEditor(props: EnvEditorProps) {
  const isStandalone = "standalone" in props && props.standalone;
  const appId = isStandalone ? "" : (props as Exclude<EnvEditorProps, { standalone: true }>).appId;
  const appName = isStandalone ? "" : (props as Exclude<EnvEditorProps, { standalone: true }>).appName;
  const orgId = isStandalone ? "" : (props as Exclude<EnvEditorProps, { standalone: true }>).orgId;
  const environment = isStandalone ? undefined : (props as Exclude<EnvEditorProps, { standalone: true }>).environment;
  const environmentId = environment?.id;
  const draftKey = `${appId}:${environmentId ?? ""}`;
  const [inherited, setInherited] = useState(false);
  const canReveal = useCan()("env.reveal");

  const router = useRouter();
  const [content, setContentState] = useState(isStandalone ? (props.initialContent || "") : "");
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(isStandalone);
  const [modified, setModified] = useState(false);
  const [needsRedeploy, setNeedsRedeploy] = useState(false);
  const [passwordWarning, setPasswordWarning] = useState<string | null>(null);
  const [initialContent, setInitialContent] = useState(isStandalone ? (props.initialContent || "") : "");

  // Copy chips state
  const [hoveredLine, setHoveredLine] = useState<number>(-1);
  const [selectedLineSet, setSelectedLineSet] = useState<Set<number>>(new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const cmRef = useRef<ReactCodeMirrorRef>(null);
  const [editorView, setEditorView] = useState<EditorView | null>(null);

  // Track CodeMirror selection to detect multi-line selections
  const updateSelectionFromView = useCallback((view: EditorView) => {
    const { from, to } = view.state.selection.main;
    if (from === to) {
      setSelectedLineSet(new Set());
      return;
    }
    const startLine = view.state.doc.lineAt(from).number - 1; // 0-indexed
    const endLine = view.state.doc.lineAt(to).number - 1;
    if (startLine === endLine) {
      setSelectedLineSet(new Set());
      return;
    }
    const lines = new Set<number>();
    for (let i = startLine; i <= endLine; i++) lines.add(i);
    setSelectedLineSet(lines);
  }, []);

  const extensions = useMemo(
    () => [
      ...baseExtensions,
      EditorView.updateListener.of((update) => {
        if (update.selectionSet) {
          updateSelectionFromView(update.view);
        }
      }),
    ],
    [updateSelectionFromView]
  );

  function setContent(value: string) {
    setContentState(value);
    if (isStandalone) {
      props.onChange(value);
    }
  }

  // Standalone mode follows initialContent on template switch.
  const standaloneInitial = isStandalone ? props.initialContent : undefined;
  const prevInitialRef = useRef(standaloneInitial || "");
  useEffect(() => {
    if (!isStandalone) return;
    const newInitial = standaloneInitial || "";
    if (newInitial !== prevInitialRef.current) {
      prevInitialRef.current = newInitial;
      setContentState(newInitial);
      setInitialContent(newInitial);
    }
  }, [isStandalone, standaloneInitial]);

  useEffect(() => {
    if (isStandalone) return;
    async function load() {
      try {
        const query = new URLSearchParams();
        if (canReveal) query.set("reveal", "true");
        if (environmentId) query.set("environmentId", environmentId);
        const res = await fetch(`/api/v1/organizations/${orgId}/apps/${appId}/env-vars?${query}`);
        if (res.ok) {
          const data = await res.json();
          const saved = withTrailingBlankLine(data.content || "");
          const draft = drafts.get(draftKey);
          setContentState(draft ?? saved);
          setInitialContent(saved);
          setInherited(!!data.inherited);
          setModified(draft !== undefined && draft !== saved);
        }
      } catch {
        // Start empty
      }
      setLoaded(true);
    }
    load();
  }, [orgId, appId, isStandalone, environmentId, canReveal, draftKey]);

  function handleChange(value: string) {
    setContent(value);
    setModified(true);
    if (!isStandalone) drafts.set(draftKey, value);

    // Check for password changes on persistent services
    const changedLines = value.split("\n").filter((line) => {
      if (!line.includes("=") || line.startsWith("#")) return false;
      const key = line.split("=")[0].trim();
      if (!isSecretKey(key)) return false;
      const initialLine = initialContent.split("\n").find((l) => l.startsWith(`${key}=`));
      return initialLine !== line;
    });
    setPasswordWarning(
      changedLines.length > 0
        ? `Changing ${changedLines.map((l) => l.split("=")[0]).join(", ")} won't update existing data in persistent volumes. You may need to manually update the service.`
        : null
    );
  }

  function appendEntry(entry: string) {
    const separator = content && !content.endsWith("\n") ? "\n" : "";
    handleChange(`${content}${separator}${entry}\n`);
  }

  async function doSave(): Promise<boolean> {
    setSaving(true);
    try {
      const res = await fetch(
        `/api/v1/organizations/${orgId}/apps/${appId}/env-vars`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(environmentId ? { content, environmentId } : { content }),
        }
      );
      if (!res.ok) {
        const data = await res.json();
        toast.error(data.error || "Couldn't save");
        return false;
      }
      toast.success("Variables saved");
      drafts.delete(draftKey);
      setModified(false);
      setNeedsRedeploy(true);
      setInitialContent(content);
      setPasswordWarning(null);
      setInherited(false);
      return true;
    } catch {
      toast.error("Couldn't save");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleSave() {
    const saved = await doSave();
    if (saved) router.refresh();
  }

  // Mouse tracking for copy chips — only update state when line changes
  const hoveredLineRef = useRef(-1);
  function handleMouseMove(e: React.MouseEvent) {
    const view = cmRef.current?.view;
    if (!view) return;
    const rect = view.dom.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const block = view.lineBlockAtHeight(y + view.scrollDOM.scrollTop);
    const lineNum = view.state.doc.lineAt(block.from).number - 1;
    if (lineNum !== hoveredLineRef.current) {
      hoveredLineRef.current = lineNum;
      setHoveredLine(lineNum);
    }
  }

  // Memoized so mousemove renders don't re-split.
  const lines = useMemo(() => content.split("\n"), [content]);
  const savedKeys = useMemo(() => new Set(Object.keys(parseEnvToMap(initialContent))), [initialContent]);

  if (!loaded) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  const btnClass = "px-2 py-1 rounded border border-accent bg-muted/80 text-xs leading-none font-mono text-muted-foreground hover:text-foreground hover:border-ring hover:bg-accent transition-colors";

  function renderCopyChips() {
    // Multi-line selection mode
    if (selectedLineSet.size > 1) {
      const indices = Array.from(selectedLineSet).sort((a, b) => a - b);
      const selected = indices
        .filter((i) => i < lines.length)
        .map((i) => lines[i])
        .filter((l) => l.includes("=") && !l.startsWith("#") && l.trim());
      if (selected.length === 0) return null;

      const keys = selected.map((l) => l.slice(0, l.indexOf("=")).trim());
      const values = selected.map((l) => l.slice(l.indexOf("=") + 1));
      const count = selected.length;

      // Position at first selected line
      const view = editorView;
      if (!view) return null;
      const firstLine = view.state.doc.line(indices[0] + 1);
      const block = view.lineBlockAt(firstLine.from);
      const top = block.top;

      return (
        <div
          className="absolute right-3 flex items-center gap-1.5 h-6 pointer-events-auto z-10"
          style={{ top }}
        >
          <span className="text-xs font-mono text-muted-foreground">copy {count} vars</span>
          <button type="button" className={btnClass} onClick={() => copyToast(keys.join("\n"))}>keys</button>
          <button type="button" className={btnClass} onClick={() => copyToast(values.join("\n"))}>values</button>
          <button type="button" className={btnClass} onClick={() => copyToast(selected.join("\n"))}>pairs</button>
          {appName && (
            <button type="button" className={btnClass} onClick={() => {
              copyToast(keys.map((k) => `\${${appName}.${k}}`).join("\n"));
            }}>$&#123;vars&#125;</button>
          )}
        </div>
      );
    }

    // Single line hover mode
    if (hoveredLine < 0 || hoveredLine >= lines.length) return null;
    const line = lines[hoveredLine];
    const eqIdx = line.indexOf("=");
    if (!line.trim() || line.startsWith("#") || eqIdx === -1) return null;
    const key = line.slice(0, eqIdx).trim();
    const value = line.slice(eqIdx + 1);
    const varRef = appName ? `\${${appName}.${key}}` : null;

    // Get pixel position from CodeMirror
    const view = editorView;
    if (!view) return null;
    const cmLine = view.state.doc.line(hoveredLine + 1);
    const block = view.lineBlockAt(cmLine.from);
    const top = block.top;

    return (
      <div
        className="absolute right-3 flex items-center gap-1.5 h-6 pointer-events-auto z-10"
        style={{ top }}
      >
        <span className="text-xs font-mono text-muted-foreground">copy</span>
        <button type="button" className={btnClass} onClick={() => copyToast(line)}>pair</button>
        <button type="button" className={btnClass} onClick={() => copyToast(key)}>key</button>
        <button type="button" className={btnClass} onClick={() => copyToast(value)}>value</button>
        {varRef && (
          <button type="button" className={btnClass} onClick={() => copyToast(varRef)}>$&#123;var&#125;</button>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {/* Restart keeps the old environment; only a deploy replaces it. */}
      {!isStandalone && needsRedeploy && !modified && (
        <Card variant="warning" className="flex items-center gap-2 px-4 py-3">
          <AlertTriangle className="size-4 text-status-warning shrink-0" />
          <p className="text-sm text-status-warning">
            Variables saved. Deploy the app to apply them.
          </p>
        </Card>
      )}

      {!isStandalone && environment && (
        <p className="text-sm text-muted-foreground">
          {inherited ? (
            <>
              <span className="font-medium text-foreground">{environment.name}</span> has no variables of its own and deploys with production&apos;s, shown here. Saving gives it its own copy.
            </>
          ) : (
            <>
              Variables for the <span className="font-medium text-foreground">{environment.name}</span> environment. Production&apos;s are unaffected.
            </>
          )}
        </p>
      )}

      {!isStandalone && !canReveal && (
        <p className="text-sm text-muted-foreground">
          Values are hidden. Leave a hidden value as is to keep it.
        </p>
      )}

      {/* Password change warning */}
      {!isStandalone && passwordWarning && (
        <Card variant="warning" className="flex items-start gap-2 px-4 py-3">
          <AlertTriangle className="size-4 text-status-warning shrink-0 mt-0.5" />
          <p className="text-xs text-status-warning">{passwordWarning}</p>
        </Card>
      )}

      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">
          KEY=value format. <kbd className="bg-muted px-1 py-0.5 rounded font-mono text-xs">Cmd+D</kbd> select next occurrence. <kbd className="bg-muted px-1 py-0.5 rounded font-mono text-xs">Alt+↑↓</kbd> move lines.
        </p>
        {!isStandalone && (
          <Button
            size="sm"
            onClick={handleSave}
            disabled={saving || !modified}
          >
            {saving ? (
              <><Loader2 className="mr-1.5 size-4 animate-spin" />Saving...</>
            ) : (
              "Save"
            )}
          </Button>
        )}
      </div>

      <EnvMultilineAdd onAdd={appendEntry} />

      <Card
        variant="plain"
        ref={containerRef}
        className="surface-terminal relative border bg-background overflow-hidden"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => { hoveredLineRef.current = -1; setHoveredLine(-1); }}
      >
        <CodeMirror
          ref={cmRef}
          onCreateEditor={setEditorView}
          value={content}
          onChange={handleChange}
          extensions={extensions}
          placeholder="DATABASE_URL=postgres://localhost:5432/mydb"
          basicSetup={{
            lineNumbers: false,
            foldGutter: false,
            highlightActiveLine: true,
            highlightSelectionMatches: true,
            bracketMatching: false,
            closeBrackets: false,
            autocompletion: false,
            indentOnInput: false,
          }}
          minHeight="400px"
          className="[&_.cm-editor]:!bg-transparent [&_.cm-gutters]:!bg-transparent [&_.cm-gutters]:!border-0 [&_.cm-focused]:!outline-none [&_.cm-scroller]:!font-mono [&_.cm-content]:!py-0"
        />

        {/* Copy chips overlay */}
        {content && renderCopyChips()}
      </Card>

      {!isStandalone && <DeployVarsCard orgId={orgId} appId={appId} environmentId={environmentId} ownKeys={savedKeys} />}
    </div>
  );
}
