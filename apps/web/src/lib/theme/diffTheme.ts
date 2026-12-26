// Adapted from T3 Code's apps/web/src/lib/diffRendering.ts.
// GitGui maps Pierre's body, selection and separators to its palette. Both
// viewers omit file headers and use the visible line count for expansion.
export const DIFF_THEME_NAMES = {
  light: "pierre-light",
  dark: "pierre-dark",
} as const;

// Pierre delegates clicks on data-unmodified-lines, but renders a span and
// duplicates it in the hidden content column. Upgrade only new gutter labels
// so virtualized repaints preserve focus and native Enter/Space activation.
export function enableDiffExpansion(node: HTMLElement): void {
  const labels = node.shadowRoot?.querySelectorAll("[data-gutter] [data-expand-index] span[data-unmodified-lines]");
  for (const label of labels ?? []) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.unmodifiedLines = "";
    button.textContent = label.textContent;
    button.setAttribute("aria-label", `Expand context (${label.textContent})`);
    label.replaceWith(button);
  }
}

export const DIFF_SURFACE_THEME_UNSAFE_CSS = `
:host,
[data-diff],
[data-file],
[data-error-wrapper],
[data-virtualizer-buffer] {
  --diffs-header-font-family: var(--font-sans, system-ui, sans-serif) !important;
  --diffs-font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace) !important;
  --diffs-bg: var(--app-theme-code-background) !important;
  --diffs-light-bg: var(--app-theme-code-background) !important;
  --diffs-dark-bg: var(--app-theme-code-background) !important;
  --diffs-light: var(--app-theme-code-foreground);
  --diffs-dark: var(--app-theme-code-foreground);
  --diffs-addition-color-override: var(--app-theme-diff-addition);
  --diffs-deletion-color-override: var(--app-theme-diff-deletion);
  --diffs-modified-color-override: var(--app-theme-accent);
  --diffs-token-light-bg: transparent;
  --diffs-token-dark-bg: transparent;

  /* Gutter, context, and row tints all derive from the code surface the diff
     body sits on — mixing from the canvas leaves the gutter looking unthemed
     when a palette separates the two. */
  --diffs-fg-number-override: color-mix(in srgb, var(--app-theme-code-foreground) 68%, var(--app-theme-code-background));
  --diffs-fg-number-addition-override: color-mix(in srgb, var(--app-theme-code-foreground) 80%, var(--diffs-addition-base));
  --diffs-fg-number-deletion-override: color-mix(in srgb, var(--app-theme-code-foreground) 80%, var(--app-theme-diff-deletion));
  --diffs-bg-context-override: color-mix(in srgb, var(--app-theme-code-background) 97%, var(--app-theme-code-foreground));
  --diffs-bg-hover-override: color-mix(in srgb, var(--app-theme-code-background) 94%, var(--app-theme-code-foreground));
  --diffs-bg-separator-override: color-mix(
    in srgb,
    var(--app-theme-code-background) 95%,
    var(--app-theme-code-foreground)
  );
  --diffs-bg-buffer-override: color-mix(in srgb, var(--app-theme-code-background) 90%, var(--app-theme-code-foreground));

  /* Keep additions/deletions independent of the notification accent. */
  --diffs-bg-addition-override: light-dark(
    color-mix(in srgb, var(--app-theme-code-background) 75%, var(--diffs-addition-base)),
    color-mix(in srgb, var(--app-theme-code-background) 65%, var(--diffs-addition-base))
  );
  --diffs-bg-addition-number-override: light-dark(
    color-mix(in srgb, var(--app-theme-code-background) 60%, var(--diffs-addition-base)),
    color-mix(in srgb, var(--app-theme-code-background) 50%, var(--diffs-addition-base))
  );
  --diffs-bg-addition-emphasis-override: color-mix(
    in srgb,
    var(--app-theme-code-background) 80%,
    var(--diffs-addition-base)
  );

  --diffs-bg-deletion-override: light-dark(
    color-mix(in srgb, var(--app-theme-code-background) 75%, var(--app-theme-diff-deletion)),
    color-mix(in srgb, var(--app-theme-code-background) 65%, var(--app-theme-diff-deletion))
  );
  --diffs-bg-deletion-number-override: light-dark(
    color-mix(in srgb, var(--app-theme-code-background) 60%, var(--app-theme-diff-deletion)),
    color-mix(in srgb, var(--app-theme-code-background) 50%, var(--app-theme-diff-deletion))
  );
  --diffs-bg-deletion-emphasis-override: color-mix(
    in srgb,
    var(--app-theme-code-background) 80%,
    var(--app-theme-diff-deletion)
  );

  background-color: var(--diffs-bg) !important;
  color: var(--app-theme-code-foreground) !important;
}
`;

// T3's selection and separator treatments need matching virtualizer metrics.
export const DIFF_VIEW_UNSAFE_CSS = `${DIFF_SURFACE_THEME_UNSAFE_CSS}
:is(
  [data-line],
  [data-line-annotation],
  [data-merge-conflict],
  [data-merge-conflict-actions],
  [data-no-newline]
)[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(
      in lab,
      var(--app-theme-code-background) 88%,
      color-mix(in srgb, var(--app-theme-code-background) 50%, var(--diffs-modified-base))
    ),
    color-mix(
      in lab,
      var(--app-theme-code-background) 80%,
      color-mix(in srgb, var(--app-theme-code-background) 70%, var(--diffs-modified-base))
    )
  ) !important;
}

:is([data-gutter-buffer], [data-column-number])[data-selected-line] {
  --diffs-line-bg: light-dark(
    color-mix(
      in lab,
      var(--app-theme-code-background) 91%,
      color-mix(in srgb, var(--app-theme-code-background) 35%, var(--diffs-modified-base))
    ),
    color-mix(
      in lab,
      var(--app-theme-code-background) 85%,
      color-mix(in srgb, var(--app-theme-code-background) 60%, var(--diffs-modified-base))
    )
  ) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"]) {
  height: 24px !important;
  margin-block: 0 !important;
  background-color: var(--app-theme-code-background) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])
  [data-separator-wrapper] {
  padding-inline: 8px 12px !important;
  background-color: transparent !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])
  [data-separator-content] {
  gap: 8px;
  padding-inline: 0 !important;
  background-color: transparent !important;
  color: color-mix(in srgb, var(--app-theme-code-foreground) 68%, var(--app-theme-code-background)) !important;
  font-family: var(--font-sans, system-ui, sans-serif) !important;
  font-size: 11px !important;
  text-decoration: none !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])
  [data-unmodified-lines] {
  display: flex !important;
  min-width: 0;
  flex: 1 1 auto;
  align-items: center;
  gap: 8px;
}

button[data-unmodified-lines] {
  height: 100%;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  cursor: pointer;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])
  [data-unmodified-lines]::before,
:is([data-separator="line-info"], [data-separator="line-info-basic"])
  [data-unmodified-lines]::after {
  width: auto;
  height: 1px;
  flex: 1 1 auto;
  content: "";
  background-color: color-mix(in srgb, var(--app-theme-code-background) 92%, var(--app-theme-code-foreground));
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])[data-expand-index]
  [data-separator-wrapper] {
  grid-template-columns: 0 minmax(0, 1fr) !important;
}

:is([data-separator="line-info"], [data-separator="line-info-basic"])[data-expand-index]
  [data-separator-content] {
  grid-column: 2 !important;
}

/* The visible line count is the expansion button for both pointer and keyboard. */
:is([data-separator="line-info"], [data-separator="line-info-basic"])
  [data-expand-button] {
  display: none !important;
}

[data-separator][data-expand-index]:is(:hover, :focus-within)
  [data-separator-content] {
  color: color-mix(in srgb, var(--app-theme-code-foreground) 90%, var(--app-theme-code-background)) !important;
}

[data-separator][data-expand-index]:is(:hover, :focus-within)
  [data-unmodified-lines]::before,
[data-separator][data-expand-index]:is(:hover, :focus-within)
  [data-unmodified-lines]::after {
  background-color: color-mix(in srgb, var(--app-theme-code-background) 84%, var(--app-theme-code-foreground));
}

button[data-unmodified-lines]:focus-visible {
  outline: 2px solid var(--app-theme-focus);
  outline-offset: -2px;
}

[data-diff-type="split"][data-overflow="scroll"] [data-additions],
[data-diff-type="split"][data-overflow="wrap"] [data-additions] [data-gutter] {
  border-left-color: var(--app-theme-border) !important;
}

[data-diff-type="split"][data-overflow="scroll"] [data-deletions],
[data-diff-type="split"][data-overflow="wrap"] [data-deletions] [data-content] {
  border-right-color: var(--app-theme-border) !important;
}

[data-no-newline] span {
  opacity: 1;
  color: var(--diffs-fg-number);
}

[data-error-message] {
  color: var(--app-theme-error-foreground) !important;
  font-size: 13px !important;
  line-height: 20px;
}

::selection {
  background: color-mix(in srgb, var(--app-theme-accent) 24%, var(--app-theme-code-background));
  color: var(--app-theme-code-foreground);
}

/* Overflow within the shadow root uses the same scrollbar as the outer view. */
* {
  scrollbar-color: var(--app-scrollbar-thumb, var(--app-theme-terminal-scrollbar)) transparent;
  scrollbar-width: thin;
}

[data-code]::-webkit-scrollbar-thumb {
  background-color: var(--app-scrollbar-thumb, var(--app-theme-terminal-scrollbar));
}

[data-code]::-webkit-scrollbar-thumb:hover {
  background-color: var(--app-scrollbar-thumb-hover, var(--app-theme-terminal-scrollbar-hover));
}
`;
