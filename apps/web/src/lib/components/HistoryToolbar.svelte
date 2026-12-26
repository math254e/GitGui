<script lang="ts" module>
  export type HistoryToolbarProps = {
    onFetch: () => void;
    onPull: () => void;
    onPush: () => void;
    onBranch: () => void;
    onStash: () => void;
    onPop: () => void;
    onOpenInVSCode: () => void | Promise<void>;
    onOpenInExplorer: () => void | Promise<void>;
    canOpenRepositoryLocally?: boolean;
    repositoryKey?: string;
    canPop?: boolean;
    pending?: boolean;
    pendingKind?: string | null;
  };
</script>

<script lang="ts">
  import {
    Archive,
    ArchiveRestore,
    ArrowDownToLine,
    Download,
    LoaderCircle,
    Upload,
    ChevronDown,
  } from "@lucide/svelte";
  import { BRANCH_ICON_PATH } from "$lib/icons/branch";
  import { dismissContextMenu, showContextMenu } from "$lib/contextMenu";
  import { onDestroy } from "svelte";

  let {
    onFetch,
    onPull,
    onPush,
    onBranch,
    onStash,
    onPop,
    onOpenInVSCode,
    onOpenInExplorer,
    canPop = false,
    pending = false,
    pendingKind = null,
    canOpenRepositoryLocally = false,
    repositoryKey = "",
  }: HistoryToolbarProps = $props();

  let openError = $state("");
  let lastUsedTarget = $state<"vscode" | "explorer">("vscode");
  const menuOwner = {};
  let menuOpen = $state(false);
  let destroyed = false;

  onDestroy(() => { destroyed = true; dismissContextMenu(menuOwner); });

  $effect(() => {
    const key = repositoryKey;
    dismissContextMenu(menuOwner);
    menuOpen = false;
    openError = "";
    lastUsedTarget = readLastUsedTarget(key);
  });

  async function chooseOpenTarget(event: MouseEvent) {
    const key = repositoryKey;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    menuOpen = true;
    const target = await showContextMenu<"vscode" | "explorer">([
      { id: "vscode", label: "Visual Studio Code", icon: "vscode" },
      { id: "explorer", label: "Explorer", icon: "file-explorer" },
    ], { x: rect.right - 206, y: rect.bottom + 4 }, menuOwner, { width: 206 });
    menuOpen = false;
    if (!destroyed && key === repositoryKey && target) {
      await runOpen(target, target === "vscode" ? onOpenInVSCode : onOpenInExplorer);
    }
  }

  async function runOpen(target: "vscode" | "explorer", action: () => void | Promise<void>) {
    const repositoryKeyAtOpen = repositoryKey;
    openError = "";
    try {
      await action();
      if (repositoryKey === repositoryKeyAtOpen) lastUsedTarget = target;
      if (repositoryKeyAtOpen) {
        try {
          localStorage.setItem(openTargetStorageKey(repositoryKeyAtOpen), target);
        } catch {
          // Opening the app should still work when browser storage is unavailable.
        }
      }
    } catch (error) {
      if (destroyed || repositoryKey !== repositoryKeyAtOpen) return;
      openError = error instanceof Error && error.message
        ? error.message.slice(0, 180)
        : target === "vscode"
          ? "Could not open this repository in Visual Studio Code."
          : "Could not open this repository in Explorer.";
    }
  }

  function readLastUsedTarget(key: string): "vscode" | "explorer" {
    if (!key) return "vscode";
    try {
      return localStorage.getItem(openTargetStorageKey(key)) === "explorer" ? "explorer" : "vscode";
    } catch {
      return "vscode";
    }
  }

  function openTargetStorageKey(key: string) {
    return `gitgui:last-open-target:${encodeURIComponent(key)}`;
  }
</script>

{#snippet gitAction(
  kind: "fetch" | "pull" | "push" | "stash" | "stashPop",
  Icon: typeof Download,
  label: string,
  name: string,
  title: string,
  action: () => void,
  available = true,
)}
  <button
    aria-label={name}
    aria-busy={pendingKind === kind}
    class="group inline-flex h-8 min-w-0 shrink-0 flex-row-reverse items-center justify-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium leading-4 text-[var(--app-theme-sidebar-foreground)] transition-colors hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-45"
    disabled={pending || !available}
    {title}
    type="button"
    onclick={action}
  >
    <span>{label}</span>
    {#if pendingKind === kind}
      <LoaderCircle aria-hidden="true" class="animate-spin" size={16} strokeWidth={1.75} />
    {:else}
      <Icon aria-hidden="true" size={16} strokeWidth={1.75} />
    {/if}
  </button>
{/snippet}

<div
  aria-busy={pending}
  aria-label="Git actions"
  class="relative flex h-[var(--app-repository-header-height)] min-h-[var(--app-repository-header-height)] shrink-0 justify-center overflow-visible border-b border-[var(--app-theme-sidebar-border-subtle)] bg-[var(--app-theme-sidebar)]"
  role="toolbar"
>
  <div class="h-full min-w-0 flex-1 overflow-x-auto">
    <div class="flex h-full w-max min-w-full items-center justify-center gap-1 px-2">
      {@render gitAction("fetch", Download, "Fetch", "Fetch from remote", "Fetch branches and tags from remote", onFetch)}
      {@render gitAction("pull", ArrowDownToLine, "Pull", "Pull from remote", "Pull from remote", onPull)}
      {@render gitAction("push", Upload, "Push", "Push to remote", "Push branch updates and tags to remote", onPush)}
      <button
        aria-label="Manage branches"
        aria-busy={pendingKind === "switchBranch" || pendingKind === "createBranch"}
        class="group inline-flex h-8 min-w-0 shrink-0 flex-row-reverse items-center justify-center gap-1.5 rounded-sm px-2.5 py-1 text-xs font-medium leading-4 text-[var(--app-theme-sidebar-foreground)] transition-colors hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-45"
        disabled={pending}
        title="Manage branches"
        type="button"
        onclick={onBranch}
      >
        <span>Branch</span>
        {#if pendingKind === "switchBranch" || pendingKind === "createBranch"}
          <LoaderCircle aria-hidden="true" class="animate-spin" size={16} strokeWidth={1.75} />
        {:else}
          <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16">
            <path d={BRANCH_ICON_PATH} fill="currentColor" fill-rule="evenodd" />
          </svg>
        {/if}
      </button>
      {@render gitAction("stash", Archive, "Stash", "Stash changes", "Stash changes", onStash)}
      {@render gitAction("stashPop", ArchiveRestore, "Pop", "Pop latest stash", "Pop latest stash", onPop, canPop)}
    </div>
  </div>
  {#if canOpenRepositoryLocally}
    <div class="relative z-30 mr-2 flex shrink-0 self-center">
      <div class="open-in-control inline-flex h-8 items-stretch overflow-hidden rounded-sm text-[var(--app-theme-sidebar-foreground)] transition-colors">
        <button
          aria-label={lastUsedTarget === "vscode" ? "Open in Visual Studio Code" : "Open in Explorer"}
          class="flex items-center px-2 hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-theme-focus)]"
          type="button"
          onclick={() => void runOpen(lastUsedTarget, lastUsedTarget === "vscode" ? onOpenInVSCode : onOpenInExplorer)}
        >
          {#if lastUsedTarget === "vscode"}
            <img alt="" aria-hidden="true" class="h-[17px] w-[17px] object-contain" src="/visual-studio-code.svg" />
          {:else}
            <img alt="" aria-hidden="true" class="h-[17px] w-[17px] object-contain" src="/file-explorer.png" />
          {/if}
        </button>
        <button
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          aria-label="Choose where to open repository"
          class="flex items-center px-1.5 hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-theme-focus)]"
          type="button"
          onclick={chooseOpenTarget}
        >
          <ChevronDown aria-hidden="true" size={13} strokeWidth={1.75} />
        </button>
      </div>
      {#if openError}
        <p class="absolute right-0 top-full mt-1 w-max max-w-72 rounded-lg border border-[var(--app-theme-border)] bg-[var(--app-theme-surface-overlay)] px-3 py-2 text-xs text-[var(--app-theme-text)] shadow-lg" role="status">{openError}</p>
      {/if}
    </div>
  {/if}

</div>

<style>
  .open-in-control:hover {
    background: color-mix(in srgb, var(--app-theme-sidebar-row-hover) 40%, transparent);
  }
</style>
