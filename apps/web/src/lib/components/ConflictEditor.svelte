<script lang="ts">
  import { Check, ChevronDown, ChevronUp, GitMerge, Undo2, X } from "@lucide/svelte";
  import { tick } from "svelte";
  import type { GitConflictReview } from "@gitgui/contracts";
  import PierreConflict from "./PierreConflict.svelte";
  import { parseConflictMarkers, restoreLineEndings, textareaValue } from "./conflict-markers";

  type Side = "ours" | "theirs";
  type FileChoice = Side | "delete";
  type View = "conflict" | "files" | "base" | "result";

  let { review, filePath, operation, value, onChange, onResolve, disabled, onClose }: {
    review: GitConflictReview;
    filePath: string;
    operation?: string;
    value: string;
    onChange: (next: string) => void;
    onResolve: (choice: "edited" | FileChoice, content?: string) => void;
    disabled: boolean;
    onClose: () => void;
  } = $props();

  let root: HTMLElement;
  let editor: HTMLTextAreaElement | undefined = $state();
  let view = $state<View>("conflict");
  let position = $state(0);
  let wholeBase = $state(false);
  let fileChoice = $state<FileChoice | null>(null);
  let undo = $state.raw<{ value: string; next: string; index: number; reset?: boolean }[]>([]);
  const markers = $derived(parseConflictMarkers(value, review.markerSize));
  const count = $derived(markers.blocks.length);
  const index = $derived(Math.min(position, Math.max(0, count - 1)));
  const block = $derived(markers.blocks[index]);
  const activeView = $derived(view === "conflict" && !block ? "files" : view);
  const showingBlock = $derived(activeView === "conflict");
  const blockBase = $derived(!wholeBase && block?.base != null);
  const base = $derived(blockBase ? block.base : review.base);
  const edited = $derived(value !== (review.worktree ?? ""));
  const canStage = $derived(!disabled && !review.binary && !markers.malformed && !count &&
    (review.worktree !== null || edited));
  const labels = $derived(operation === "rebase"
    ? { ours: "Rebased so far", theirs: "Replayed commit" }
    : { ours: "Current", theirs: operation === "cherryPick" ? "Picked commit" : operation === "revert" ? "Reverted change" : "Incoming" });
  const sides = ["ours", "theirs"] as const;

  function followCaret() {
    if (!editor || count < 2) return;
    const cursor = editor.value.slice(0, editor.selectionStart);
    const line = 1 + (cursor.match(/\n/g)?.length ?? 0);
    const at = markers.blocks.findIndex((entry) => line >= entry.line && line <= entry.lastLine);
    if (at >= 0) position = at;
  }

  async function showConflict(next: number, select = false) {
    if (!count) return;
    position = (next + count) % count;
    view = select ? "result" : "conflict";
    fileChoice = null;
    if (!select) return;
    await tick();
    const target = markers.blocks[position];
    if (!editor || !target) return;
    // Selection offsets in a textarea always count a CRLF pair as one character.
    const offset = (end: number) => textareaValue(value.slice(0, end)).length;
    editor.scrollTop = Math.max(0, (target.line - 3) * 20);
    editor.scrollLeft = 0;
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(offset(target.start), offset(target.end));
  }

  function changeView(next: View) {
    fileChoice = null;
    if (next === "base") wholeBase = activeView === "files" && review.base !== null;
    if (next === "conflict") showConflict(index);
    else view = next;
  }

  async function accept(next: string, resolved: number) {
    if (disabled) return;
    undo = [...undo.slice(-9), { value, next, index: resolved }];
    position = resolved;
    onChange(next);
    await tick();
    if (value === next) {
      if (count) showConflict(index);
      else view = "result";
    }
  }

  async function resetDraft() {
    const next = review.worktree ?? "";
    undo = [...undo.slice(-9), { value, next, index, reset: true }];
    onChange(next);
    await tick();
    if (value === next) showConflict(0);
  }

  async function undoChoice() {
    const last = undo.at(-1);
    if (!last || disabled || last.next !== value) return;
    undo = undo.slice(0, -1);
    onChange(last.value);
    await tick();
    if (value === last.value) showConflict(last.index);
  }

  function edit(next: string) {
    undo = [];
    onChange(restoreLineEndings(next, value, review.worktree));
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== "F7" || !(event.target instanceof Node) || !root.contains(event.target) || !count ||
        disabled || event.defaultPrevented || event.isComposing || fileChoice) return;
    event.preventDefault();
    showConflict(index + (event.shiftKey ? -1 : 1), event.target === editor);
  }
</script>

<svelte:window onkeydown={keydown} />
<section bind:this={root} class="conflict-editor" aria-label="Conflict editor">
  <header class="toolbar">
    <GitMerge size={17} aria-hidden="true" />
    <strong class="path" title={filePath}>{filePath}</strong>
    <div class="group" role="group" aria-label="Compare versions">
      {#if block}
        <button aria-pressed={showingBlock} onclick={() => changeView("conflict")}>Conflict</button>
      {/if}
      <button aria-pressed={activeView === "files"} onclick={() => changeView("files")}>Whole file</button>
      {#if review.base !== null || block?.base != null}
        <button aria-pressed={activeView === "base"} onclick={() => changeView("base")}>Base</button>
      {/if}
      {#if !review.binary}
        <button aria-pressed={activeView === "result"} onclick={() => changeView("result")}>Result</button>
      {/if}
    </div>
    <button class="icon" aria-label="Close conflict editor" title="Close conflict editor" onclick={onClose}><X size={15} /></button>
  </header>

  {#if block}
    <div class="navigation">
      <button class="icon" aria-label="Previous conflict" title="Previous conflict (Shift+F7)" onclick={() => showConflict(index - 1)}>
        <ChevronUp size={15} />
      </button>
      <button class="icon" aria-label="Next conflict" title="Next conflict (F7)" onclick={() => showConflict(index + 1)}>
        <ChevronDown size={15} />
      </button>
      <span role="status">Conflict {index + 1} of {count} · Line {block.line}</span>
      {#if showingBlock}
        <button class="push" disabled={disabled} onclick={() => showConflict(index, true)}>Edit block</button>
        {#if operation === "rebase"}<span>Current = rebased so far · Incoming = replayed commit</span>{/if}
      {/if}
    </div>
  {:else if review.binary}
    <p class="notice">This file is binary or too large for text editing. Choose a whole file to stage.</p>
  {:else if markers.malformed}
    <p class="notice" role="alert">Incomplete or nested conflict markers. Edit the result below or choose a whole file.</p>
  {/if}

  {#if showingBlock}
    <PierreConflict {filePath} {value} blocks={markers.blocks} markerSize={review.markerSize}
      {index} {disabled} onAccept={accept} onEdit={() => showConflict(index, true)} />
  {:else if view === "base" && base !== null}
    <div class="comparison">
      <div class="source">
        <div class="source-heading">
          <h3>Common ancestor · {blockBase ? "Conflict" : "Whole file"}</h3>
          {#if block?.base != null && review.base !== null}
            <button onclick={() => wholeBase = !wholeBase}>{blockBase ? "Show whole base" : "Show conflict base"}</button>
          {/if}
        </div>
        {#key base}<pre>{base || "Empty"}</pre>{/key}
      </div>
    </div>
  {:else if activeView !== "result"}
    <div class="comparison" class:binary={review.binary}>
      {#each sides as side}
        {@const exists = side === "ours" ? review.hasOurs : review.hasTheirs}
        {@const content = review[side]}
        {@const choice = exists ? side : "delete"}
        <div class="source" data-side={side} class:chosen={fileChoice === choice}>
          <div class="source-heading">
            <h3>{labels[side]}</h3>
            <button disabled={disabled} aria-pressed={fileChoice === choice}
              aria-label={exists ? `Choose ${labels[side]} file` : "Choose deletion"}
              onclick={() => fileChoice = choice}>{exists ? "Use file" : "Delete"}</button>
          </div>
          {#key content}
            {#if !exists}<p class="empty">File deleted</p>
            {:else if review.binary}<p class="empty">Preview unavailable</p>
            {:else if !content}<p class="empty">Empty file</p>
            {:else}<pre>{content}</pre>{/if}
          {/key}
        </div>
      {/each}
    </div>
  {/if}

  {#if fileChoice}
    <div class="decision">
      <p role="status">{fileChoice === "delete"
        ? "Delete this file and stage the deletion?"
        : `Replace the entire file with ${labels[fileChoice]} and stage it?`}
        {#if edited}{" "}This discards your draft.{/if}</p>
      <button disabled={disabled} onclick={() => fileChoice = null}>Cancel</button>
      <button class="primary" class:destructive={fileChoice === "delete"} disabled={disabled}
        onclick={() => fileChoice && onResolve(fileChoice)}>
        {fileChoice === "delete" ? "Delete and stage" : "Replace and stage"}
      </button>
    </div>
  {:else if !review.binary}
    <div class="result" class:compact={showingBlock}>
      <div class="result-heading">
        {#if showingBlock}
          <span>{count} {count === 1 ? "conflict" : "conflicts"} remaining</span>
        {:else}
          <h3>Result</h3>
        {/if}
        {#if edited}
          <button disabled={disabled} title="Return to the file on disk" onclick={resetDraft}>Reset draft</button>
        {/if}
        {#if undo.at(-1)?.next === value}
          <button disabled={disabled} onclick={undoChoice}><Undo2 size={13} aria-hidden="true" />{undo.at(-1)?.reset ? "Undo reset" : "Undo choice"}</button>
        {/if}
        <button class="push primary" disabled={!canStage} onclick={() => onResolve("edited", value)}>
          <Check size={14} aria-hidden="true" />Stage resolution
        </button>
      </div>
      {#if !showingBlock}
        <textarea bind:this={editor} aria-label="Merged result" spellcheck="false" wrap="off"
          autocomplete="off" autocapitalize="off" readonly={disabled}
          onpointerup={followCaret} onkeyup={followCaret}
          class:highlight={!!block}
          style:--start={block ? `${(block.line - 1) * 20 + 9}px` : undefined}
          style:--end={block ? `${block.lastLine * 20 + 9}px` : undefined}
          placeholder={review.worktree === null ? "File missing. Choose a version above or enter the new contents." : "Empty file"}
          value={textareaValue(value)} oninput={(event) => edit(event.currentTarget.value)}></textarea>
      {/if}
    </div>
  {/if}
</section>

<style>
  .conflict-editor {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    min-width: 0;
    overflow: auto;
    font-size: 12px;
    color: var(--app-theme-text);
    background: var(--app-theme-code-background);
    --rule: 1px solid var(--app-theme-toolbar-border);
  }
  .toolbar, .navigation, .source-heading, .result-heading, .decision {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    flex-wrap: wrap;
    background: var(--app-theme-toolbar);
    border-bottom: var(--rule);
    flex-shrink: 0;
  }
  .toolbar { min-height: 45px; }
  .path { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .path { flex: 1 1 80px; font-size: 13px; }
  .group { display: flex; }
  .group button { border-radius: 0; }
  .group button:first-child { border-radius: 4px 0 0 4px; }
  .group button:last-child { border-radius: 0 4px 4px 0; }
  .group button:only-child { border-radius: 4px; }
  .group button + button { margin-left: -1px; }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-height: 26px;
    padding: 2px 8px;
    font-weight: 500;
    border-radius: 4px;
    border: var(--rule);
    cursor: pointer;
    background: var(--app-theme-toolbar);
    color: var(--app-theme-toolbar-control-foreground);
  }
  button.icon { padding: 3px; border-color: transparent; background: transparent; }
  button[aria-pressed="true"], button:hover:not(:disabled) { background: var(--app-theme-toolbar-control-hover); }
  button:focus-visible, textarea:focus-visible { outline: 2px solid var(--app-theme-focus); outline-offset: -2px; }
  button.primary { color: var(--app-theme-accent-foreground); background: var(--app-theme-accent); }
  button.primary:hover:not(:disabled) { background: var(--app-theme-accent); filter: brightness(1.09); }
  button.primary.destructive, button.primary.destructive:hover:not(:disabled) {
    color: var(--app-theme-error-foreground);
    background: var(--app-theme-error-surface);
  }
  button:disabled { opacity: .48; cursor: default; }
  .push { margin-left: auto; }
  .notice { padding: 8px 12px; background: var(--app-theme-warning-surface); border-bottom: var(--rule); }
  .navigation { background: var(--app-theme-surface); font-variant-numeric: tabular-nums; }
  .comparison { display: flex; flex: 1 1 40%; min-height: 112px; border-bottom: var(--rule); }
  .comparison.binary { flex: none; }
  .source {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    min-height: 0;
    --tint: var(--app-theme-accent);
    background: color-mix(in srgb, var(--tint) 5%, var(--app-theme-code-background));
  }
  .source[data-side="ours"] { --tint: var(--app-theme-diff-addition); }
  .source[data-side="theirs"] { --tint: var(--app-theme-status-renamed); }
  .source.chosen { box-shadow: inset 0 0 0 2px var(--tint); }
  .source + .source { border-left: var(--rule); }
  .source-heading { justify-content: space-between; background: color-mix(in srgb, var(--tint) 9%, transparent); }
  h3 { font-weight: 600; }
  .source-heading h3 { color: var(--tint); }
  .empty { color: var(--app-theme-text-muted); }
  .result.compact { flex: none; min-height: 0; border-top: var(--rule); }
  .empty { padding: 16px 12px; }
  pre, textarea {
    flex: 1;
    min-height: 0;
    min-width: 0;
    padding: 9px 12px;
    font: 12px/20px var(--font-mono, monospace);
    color: var(--app-theme-code-foreground);
    white-space: pre;
    tab-size: 4;
    overflow: auto;
    user-select: text;
  }
  .result { display: flex; flex-direction: column; flex: 1 1 55%; min-height: 140px; }
  .result-heading { gap: 10px; }
  textarea { resize: none; border: 0; width: 100%; background: var(--app-theme-code-background); }
  textarea.highlight {
    background-image: linear-gradient(transparent var(--start), var(--app-theme-warning-surface) var(--start),
      var(--app-theme-warning-surface) var(--end), transparent var(--end));
    background-attachment: local;
  }
  .decision { justify-content: end; padding: 12px; }
  .decision p { margin-right: auto; }
  @container (max-width: 455px) {
    .comparison { flex-direction: column; min-height: 205px; }
    .source + .source { border-left: 0; border-top: var(--rule); }
    .source-heading { padding-block: 4px; }
    .toolbar .group { order: 2; width: 100%; }
    .group button { flex: 1; }
  }
</style>
