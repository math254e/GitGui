<script lang="ts">
  import { page } from "$app/state";
  import { Link2, Palette, Settings } from "@lucide/svelte";
  import { useWorkspaceStore } from "$lib/workspace";
  import { SETTINGS_SECTIONS, settingsPath, type SettingsSection } from "$lib/workspace/routes";

  let { children } = $props();
  const store = useWorkspaceStore();

  const sectionLabels: Record<SettingsSection, string> = {
    general: "General",
    appearance: "Appearance",
    connections: "Connections",
  };

  const activeSection = $derived<SettingsSection>(
    SETTINGS_SECTIONS.find(
      (section) => page.route.id === settingsPath(section),
    ) ?? "general",
  );
</script>

<section class="h-full min-h-0 overflow-auto bg-[var(--app-theme-canvas)] text-[var(--app-theme-text)]">
  <div class="flex min-h-full w-full flex-col lg:flex-row">
    <aside class="w-full shrink-0 border-b border-[var(--app-theme-sidebar-border-subtle)] bg-[var(--app-theme-sidebar)] lg:w-[258px] lg:border-r lg:border-b-0">
      <div class="lg:sticky lg:top-0">
        <nav class="flex gap-1 p-2 lg:flex-col" aria-label="Settings categories">
          {#each SETTINGS_SECTIONS as section (section)}
            <button
              type="button"
              class={`flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-3 lg:w-full lg:flex-none text-left transition-colors ${
                activeSection === section
                  ? "bg-[var(--app-theme-sidebar-row-active)] text-[var(--app-theme-sidebar-foreground)]"
                  : "bg-[var(--app-theme-sidebar)] text-[var(--app-theme-sidebar-muted-foreground)] hover:bg-[var(--app-theme-sidebar-row-hover)] hover:text-[var(--app-theme-sidebar-foreground)]"
              }`}
              aria-current={activeSection === section ? "page" : undefined}
              onclick={() => void store.navigateTo(settingsPath(section))}
            >
              {#if section === "general"}
                <Settings aria-hidden="true" class="mt-0.5 shrink-0" size={17} />
              {:else if section === "appearance"}
                <Palette aria-hidden="true" class="mt-0.5 shrink-0" size={17} />
              {:else}
                <Link2 aria-hidden="true" class="mt-0.5 shrink-0" size={17} />
              {/if}
              <span class="text-sm font-medium">{sectionLabels[section]}</span>
            </button>
          {/each}
        </nav>
      </div>
    </aside>

    <main class="min-w-0 flex-1">
      {@render children()}
    </main>
  </div>
</section>
