export interface ContextMenuItem<T extends string = string> {
  id: T;
  label: string;
  destructive?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  header?: boolean;
  icon?: string;
  separatorBefore?: boolean;
  children?: readonly ContextMenuItem<T>[];
}

const SVG_NS = "http://www.w3.org/2000/svg";

// Inline Lucide-style icon paths (stroke-based, viewBox 0 0 24 24, strokeWidth 2).
const ICON_PATHS: Record<string, ReadonlyArray<{ tag: string; attrs: Record<string, string> }>> = {
  "chevron-right": [{ tag: "path", attrs: { d: "m9 19 7-7-7-7" } }],
  pencil: [
    {
      tag: "path",
      attrs: {
        d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
      },
    },
    { tag: "path", attrs: { d: "m15 5 4 4" } },
  ],
  copy: [
    { tag: "rect", attrs: { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" } },
    { tag: "path", attrs: { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" } },
  ],
  folder: [
    {
      tag: "path",
      attrs: {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    },
  ],
  "git-branch": [
    { tag: "line", attrs: { x1: "6", x2: "6", y1: "3", y2: "15" } },
    { tag: "circle", attrs: { cx: "18", cy: "6", r: "3" } },
    { tag: "circle", attrs: { cx: "6", cy: "18", r: "3" } },
    { tag: "path", attrs: { d: "M18 9a9 9 0 0 1-9 9" } },
  ],
  tag: [
    { tag: "path", attrs: { d: "M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8Z" } },
    { tag: "circle", attrs: { cx: "7", cy: "7", r: "1" } },
  ],
  upload: [
    { tag: "path", attrs: { d: "M12 16V3m-5 5 5-5 5 5M3 16v4a1 1 0 0 0 1 1h16a1 1 0 0 0 1-1v-4" } },
  ],
  "arrow-down-to-line": [
    { tag: "path", attrs: { d: "M12 3v14m-6-6 6 6 6-6M5 21h14" } },
  ],
  trash: [
    { tag: "path", attrs: { d: "M3 6h18" } },
    { tag: "path", attrs: { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" } },
    { tag: "path", attrs: { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" } },
    { tag: "line", attrs: { x1: "10", x2: "10", y1: "11", y2: "17" } },
    { tag: "line", attrs: { x1: "14", x2: "14", y1: "11", y2: "17" } },
  ],
};

function createIconElement(name: string, tone: "neutral" | "destructive"): SVGSVGElement | HTMLImageElement | null {
  if (name === "vscode" || name === "file-explorer") {
    const image = document.createElement("img");
    image.src = name === "vscode" ? "/visual-studio-code.svg" : "/file-explorer.png";
    image.alt = "";
    image.setAttribute("aria-hidden", "true");
    image.style.cssText = "width:16px;height:16px;flex-shrink:0;object-fit:contain;";
    return image;
  }
  const paths = ICON_PATHS[name];
  if (!paths || typeof document.createElementNS !== "function") {
    return null;
  }
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("xmlns", SVG_NS);
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("style", `width:16px;height:16px;flex-shrink:0;color:${tone === "destructive" ? "var(--app-theme-error)" : "var(--app-theme-muted-foreground)"};`);
  for (const node of paths) {
    const child = document.createElementNS(SVG_NS, node.tag);
    for (const [key, value] of Object.entries(node.attrs)) {
      child.setAttribute(key, value);
    }
    svg.appendChild(child);
  }
  return svg;
}

function clampMenuPosition(menu: HTMLDivElement, preferredLeft: number, preferredTop: number) {
  const rect = menu.getBoundingClientRect();
  const left = Math.min(
    Math.max(4, preferredLeft),
    Math.max(4, window.innerWidth - rect.width - 4),
  );
  const top = Math.min(
    Math.max(4, preferredTop),
    Math.max(4, window.innerHeight - rect.height - 4),
  );
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/** Use columns first, then scroll if the actions cannot fit at a readable size. */
function fitMenuToViewport(menu: HTMLDivElement, inner: HTMLDivElement) {
  const availableHeight = Math.max(1, window.innerHeight - 16);
  const availableWidth = Math.max(1, window.innerWidth - 16);
  const rect = menu.getBoundingClientRect();
  if (rect.height <= availableHeight) return;

  const entries = [...inner.children] as HTMLElement[];
  const rowsAtNormalHeight = Math.max(1, Math.floor((availableHeight - 10) / 28));
  const maximumColumns = Math.max(1, Math.floor(availableWidth / 140));
  const columns = Math.min(maximumColumns, Math.ceil(entries.length / rowsAtNormalHeight));
  const rows = Math.ceil(entries.length / columns);
  const rowHeight = Math.min(28, Math.max(24, (availableHeight - 10) / rows));
  const columnWidth = Math.max(140, rect.width || 206);

  menu.style.width = `${Math.min(availableWidth, columnWidth * columns)}px`;
  menu.style.maxWidth = `${availableWidth}px`;
  inner.style.display = "grid";
  inner.style.gridAutoFlow = "column";
  inner.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  inner.style.gridTemplateRows = `repeat(${rows}, ${rowHeight}px)`;
  if (rows * rowHeight > availableHeight - 10) {
    inner.style.maxHeight = `${Math.max(1, availableHeight - 2)}px`;
    inner.style.overflowY = "auto";
    inner.style.overflowX = "hidden";
    inner.style.overscrollBehavior = "contain";
  }
  for (const entry of entries) {
    entry.style.minWidth = "0";
    if (entry.dataset.contextMenuSeparator === "true") {
      entry.style.alignSelf = "center";
      entry.style.margin = "0 8px";
    } else {
      const button = entry instanceof HTMLButtonElement ? entry : entry.querySelector<HTMLButtonElement>("button");
      if (button) {
        button.style.minHeight = "0";
        button.style.height = `${rowHeight}px`;
        button.style.paddingBlock = "0";
      } else {
        entry.style.paddingBlock = "0";
        entry.style.overflow = "hidden";
      }
    }
  }
}

function isNodeWithinMenuStack(target: EventTarget | null, menuStack: readonly HTMLDivElement[]) {
  return target instanceof Node && menuStack.some((menu) => menu.contains(target));
}

// Switching repositories should dismiss only the menu belonging to the old view.
let activeContextMenuDismiss: (() => void) | null = null;
let activeContextMenuOwner: object | null = null;

export function isContextMenuOpen(): boolean {
  return activeContextMenuDismiss !== null;
}

/** Dismiss the active menu with the same null result as Escape. */
export function dismissContextMenu(owner?: object): void {
  if (owner && activeContextMenuOwner !== owner) {
    return;
  }
  activeContextMenuDismiss?.();
}

/** Shared desktop and web menu. Resolves with the selected leaf ID or null. */
export function showContextMenu<T extends string>(
  items: readonly ContextMenuItem<T>[],
  position?: { x: number; y: number },
  owner?: object,
  options?: { width: number },
): Promise<T | null> {
  dismissContextMenu();
  return new Promise<T | null>((resolve) => {
    // Tree rows live inside shadow roots; restore their focus, not the host.
    let focusedElement = document.activeElement;
    while (focusedElement?.shadowRoot?.activeElement) focusedElement = focusedElement.shadowRoot.activeElement;
    const previouslyFocusedElement = focusedElement instanceof HTMLElement ? focusedElement : null;
    const menuStack: HTMLDivElement[] = [];
    const submenuTriggerStack: Array<HTMLButtonElement | undefined> = [];
    // Intercept hit testing as well as clicks so CSS hover and tree pointer
    // tracking cannot move to another app element while the menu is open.
    const backdrop = document.createElement("div");
    backdrop.className = "gitgui-context-menu-backdrop";
    backdrop.style.cssText = "position:fixed;inset:0;z-index:9999;background:transparent;pointer-events:auto;";
    backdrop.addEventListener("wheel", (event) => event.preventDefault(), { passive: false });
    let isDisposed = false;
    let canDismissFromPointer = false;

    const dismiss = () => cleanup(null);

    const cleanup = (result: T | null) => {
      if (isDisposed) {
        return;
      }
      isDisposed = true;
      if (activeContextMenuDismiss === dismiss) {
        activeContextMenuDismiss = null;
        activeContextMenuOwner = null;
      }
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onOutsidePointer, true);
      document.removeEventListener("contextmenu", onOutsidePointer, true);
      window.removeEventListener("resize", dismiss);
      const shouldRestoreFocus = isNodeWithinMenuStack(document.activeElement, menuStack);
      for (const menu of menuStack) {
        menu.remove();
      }
      backdrop.remove();
      if (shouldRestoreFocus && previouslyFocusedElement?.isConnected) {
        previouslyFocusedElement.focus({ preventScroll: true });
      }
      resolve(result);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!["ArrowUp", "ArrowDown", "Home", "End", "ArrowLeft", "ArrowRight", "Escape", "Enter", " ", "Tab"].includes(event.key)) return;
      // Capture before the invoking graph/tree row can navigate behind us.
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape" || event.key === "Tab") {
        cleanup(null);
        return;
      }
      const focused = document.activeElement;
      const level = menuStack.findIndex((menu) => menu.contains(focused));
      const menu = menuStack[level < 0 ? menuStack.length - 1 : level];
      if (!menu) return;
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const index = buttons.findIndex((button) => button === focused);
      if (event.key === "ArrowLeft") {
        if (level > 0) {
          const trigger = submenuTriggerStack[level];
          closeMenusFromLevel(level);
          trigger?.focus();
        }
      } else if (event.key === "Enter" || event.key === " " || event.key === "ArrowRight") {
        const button = buttons[index];
        if (button && (event.key !== "ArrowRight" || button.getAttribute("aria-haspopup") === "menu")) button.click();
      } else if (buttons.length) {
        closeMenusFromLevel(menuStack.indexOf(menu) + 1);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
          : event.key === "ArrowDown" ? (index + 1) % buttons.length
          : (index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length);
        // Let the browser reveal the focused action within a scrolling menu.
        buttons[next].focus();
      }
    };

    const onOutsidePointer = (event: Event) => {
      if (!canDismissFromPointer || isNodeWithinMenuStack(event.target, menuStack)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      cleanup(null);
    };

    const closeMenusFromLevel = (level: number) => {
      while (menuStack.length > level) {
        submenuTriggerStack.pop()?.setAttribute("aria-expanded", "false");
        menuStack.pop()?.remove();
      }
    };

    const openMenu = (
      entries: readonly ContextMenuItem<T>[],
      preferredLeft: number,
      preferredTop: number,
      level: number,
      parentTrigger?: HTMLButtonElement,
    ) => {
      closeMenusFromLevel(level);

      const menu = document.createElement("div");
      menu.className =
        "gitgui-context-menu fixed z-[10000] overflow-hidden rounded-lg bg-clip-padding outline-none";
      menu.style.cssText =
        "position:fixed;z-index:10000;width:max-content;overflow:hidden;border-radius:8px;background:var(--app-theme-surface-overlay);border:1px solid var(--app-theme-border);box-shadow:var(--app-theme-dialog-shadow);color:var(--app-theme-text);outline:none;pointer-events:auto;";
      menu.style.left = `${preferredLeft}px`;
      menu.style.top = `${preferredTop}px`;
      const availableWidth = Math.max(0, window.innerWidth - 16);
      if (options) {
        const width = `${Math.min(Math.max(206, options.width), availableWidth)}px`;
        menu.style.width = width;
        menu.style.minWidth = width;
        menu.style.maxWidth = width;
      } else {
        menu.style.minWidth = `${Math.min(206, availableWidth)}px`;
        menu.style.maxWidth = `${Math.min(320, availableWidth)}px`;
      }
      menu.dataset.level = String(level);
      menu.setAttribute("role", "menu");
      menu.tabIndex = -1;

      const inner = document.createElement("div");
      inner.style.cssText =
        "min-width:0;max-width:100%;padding:4px;";

      const hasIconColumn = entries.some((item) => !item.header && typeof item.icon === "string" && (item.icon === "vscode" || item.icon === "file-explorer" || item.icon in ICON_PATHS));

      for (const item of entries) {
        if (item.separatorBefore === true && inner.children.length > 0) {
          const separator = document.createElement("div");
          separator.style.cssText =
            "height:1px;margin:4px 8px;background:var(--app-theme-border);";
          separator.dataset.contextMenuSeparator = "true";
          separator.setAttribute("role", "separator");
          inner.appendChild(separator);
        }

        if (item.header === true) {
          const header = document.createElement("div");
          header.style.cssText = "padding:6px 8px;color:var(--app-theme-muted-foreground);font-size:12px;font-weight:500;";
          header.textContent = item.label;
          inner.appendChild(header);
          continue;
        }

        const hasChildren = Array.isArray(item.children) && item.children.length > 0;
        const isLeafDestructive = !hasChildren && item.destructive === true;

        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("role", "menuitem");
        button.tabIndex = -1;
        const isDisabled = item.disabled === true;
        button.disabled = isDisabled;
        if (isDisabled) button.setAttribute("aria-disabled", "true");
        button.className = "select-none outline-none transition-colors";
        button.style.cssText =
          "display:flex;width:100%;min-height:28px;align-items:center;gap:8px;border:0;border-radius:4px;background-color:transparent;padding:4px 8px;color:var(--app-theme-text);font-family:inherit;font-size:14px;font-weight:400;line-height:20px;text-align:left;cursor:default;";
        if (isLeafDestructive) {
          button.style.color = "var(--app-theme-error)";
        }
        if (isDisabled) {
          button.style.color = "var(--app-theme-muted-foreground)";
          button.style.opacity = "0.64";
          button.style.pointerEvents = "none";
        }

        const icon = typeof item.icon === "string"
          ? createIconElement(item.icon, isLeafDestructive && !isDisabled ? "destructive" : "neutral")
          : null;
        if (icon) {
          button.appendChild(icon);
        } else if (hasIconColumn) {
          const spacer = document.createElement("span");
          spacer.setAttribute("aria-hidden", "true");
          spacer.style.cssText = "width:16px;height:16px;flex-shrink:0;";
          button.appendChild(spacer);
        }

        const label = document.createElement("span");
        label.style.cssText = "min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        label.textContent = item.label;
        button.appendChild(label);

        if (hasChildren) {
          button.setAttribute("aria-haspopup", "menu");
          button.setAttribute("aria-expanded", "false");
          const chevron = createIconElement("chevron-right", "neutral");
          if (chevron) {
            chevron.setAttribute("class", "-me-0.5 ms-auto opacity-80");
            chevron.style.width = "14px";
            chevron.style.height = "14px";
            button.appendChild(chevron);
          }
        }

        if (!isDisabled) {
          const updateHighlight = (isHighlighted: boolean) => {
            button.style.backgroundColor = isHighlighted
              ? isLeafDestructive
                ? "color-mix(in srgb, var(--app-theme-error) 10%, transparent)"
                : "var(--app-theme-accent-surface)"
              : "transparent";
            button.style.color = isLeafDestructive
              ? "var(--app-theme-error)"
              : isHighlighted ? "var(--app-theme-accent-surface-foreground)" : "var(--app-theme-text)";
          };
          button.addEventListener("mouseenter", () => button.focus({ preventScroll: true }));
          button.addEventListener("focus", () => updateHighlight(true));
          button.addEventListener("blur", () => updateHighlight(false));

          if (hasChildren) {
            const openSubmenu = (focusFirstItem = false) => {
              const rect = button.getBoundingClientRect();
              const nextLeft = rect.right + 4;
              const nextTop = rect.top;
              openMenu(item.children!, nextLeft, nextTop, level + 1, button);
              button.setAttribute("aria-expanded", "true");

              const childMenu = menuStack[level + 1];
              const childRect = childMenu.getBoundingClientRect();
              if (rect.right + 4 + childRect.width > window.innerWidth) {
                clampMenuPosition(childMenu, rect.left - childRect.width - 4, rect.top);
              }
              if (focusFirstItem) {
                [...childMenu.querySelectorAll<HTMLButtonElement>("button")]
                  .find((childButton) => !childButton.disabled)
                  ?.focus();
              }
            };
            button.addEventListener("mouseenter", () => {
              openSubmenu();
            });
            button.addEventListener("click", (event) => {
              event.preventDefault();
              openSubmenu(true);
            });
          } else {
            button.addEventListener("mouseenter", () => {
              closeMenusFromLevel(level + 1);
            });
            button.addEventListener("click", (event) => {
              if (canDismissFromPointer || event.detail === 0) cleanup(item.id);
            });
          }
        }

        if (isDisabled && item.disabledReason) {
          // Disabled buttons do not reliably receive pointer events, so the wrapper owns the tooltip.
          const wrapper = document.createElement("div");
          wrapper.title = item.disabledReason;
          wrapper.setAttribute("role", "none");
          wrapper.appendChild(button);
          inner.appendChild(wrapper);
        } else {
          inner.appendChild(button);
        }
      }

      menu.appendChild(inner);

      menu.addEventListener("mouseenter", () => {
        closeMenusFromLevel(level + 1);
      });

      document.body.appendChild(menu);
      menuStack[level] = menu;
      submenuTriggerStack[level] = parentTrigger;
      fitMenuToViewport(menu, inner);
      clampMenuPosition(menu, preferredLeft, preferredTop);

    };

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onOutsidePointer, true);
    document.addEventListener("contextmenu", onOutsidePointer, true);
    window.addEventListener("resize", dismiss);
    document.body.appendChild(backdrop);
    openMenu(items, position?.x ?? 0, position?.y ?? 0, 0);
    activeContextMenuDismiss = dismiss;
    activeContextMenuOwner = owner ?? null;
    const rootMenu = menuStack[0];
    (rootMenu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? rootMenu).focus();

    requestAnimationFrame(() => {
      canDismissFromPointer = true;
    });
  });
}
