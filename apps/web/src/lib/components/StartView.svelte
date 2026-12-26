<script lang="ts">
  import type { ScopedRepositoryRef } from "@gitgui/client-runtime/workspace";
  import { CloudDownload, FolderOpen, PlusSquare } from "@lucide/svelte";
  import { connectionStatusLabel } from "./connection-status";
  import GroupedRepositoriesHome, { type GroupedRepository } from "./GroupedRepositoriesHome.svelte";

  type Repository = {
    repositoryId: string;
    root: string;
    title: string;
    missing?: boolean;
  };

  type FlatHome = {
    repositories: readonly Repository[];
    onChooseRepository: () => void;
    onCreateRepository: () => void;
    onOpenRepository: (repositoryId: string) => void;
    onRemoveRepository: (repositoryId: string) => void | Promise<void>;
  };

  type GroupedHome = {
    groupedRepositories: readonly GroupedRepository[];
    onOpenScopedRepository: (target: ScopedRepositoryRef) => void;
  };

  type Props = (FlatHome & Partial<GroupedHome> | GroupedHome & Partial<FlatHome>) & {
    loading: boolean;
    error: string;
    connectionError?: boolean;
    canCreateRepository?: boolean;
    canOpenRepository?: boolean;
    canRemoveRepository?: boolean;
    openUnavailableReason?: string;
    createUnavailableReason?: string;
    removeUnavailableReason?: string;
    onRetryConnection?: () => void;
    onRemoveScopedRepository?: (target: ScopedRepositoryRef) => void | Promise<void>;
    environments?: readonly { id: string; label: string; primary: boolean; canOpen?: boolean; canCreate: boolean; openReason?: string; createReason?: string }[];
    onChooseRepositoryForEnvironment?: (environmentId: string) => void;
    onCreateRepositoryForEnvironment?: (environmentId: string) => void;
    environmentCatalogs?: readonly { id: string; label: string; loading: boolean; error: string; connectionStatus: string }[];
    onRetryEnvironmentCatalog?: (environmentId: string) => void;
  };

  let {
    repositories,
    loading,
    error,
    connectionError = false,
    onChooseRepository,
    onCreateRepository,
    onRemoveRepository,
    canCreateRepository = false,
    canOpenRepository = false,
    canRemoveRepository = false,
    openUnavailableReason = "Session authorization is unavailable.",
    createUnavailableReason = "Session authorization is unavailable.",
    removeUnavailableReason = "Session authorization is unavailable.",
    onOpenRepository,
    onRetryConnection,
    groupedRepositories,
    onOpenScopedRepository,
    onRemoveScopedRepository,
    environments,
    onChooseRepositoryForEnvironment,
    onCreateRepositoryForEnvironment,
    environmentCatalogs = [],
    onRetryEnvironmentCatalog,
  }: Props = $props();

  let operationEnvironmentId = $state("");
  const canCreateHere = $derived(environments === undefined ? canCreateRepository : environments.find((entry) => entry.id === operationEnvironmentId)?.canCreate === true);
  const operationEnvironment = $derived(environments?.find((entry) => entry.id === operationEnvironmentId));
  const canOpenHere = $derived(environments === undefined ? canOpenRepository : operationEnvironment?.canOpen === true);
  const openReason = $derived(operationEnvironment?.openReason || openUnavailableReason);
  const createReason = $derived(operationEnvironment?.createReason || createUnavailableReason);
  $effect(() => {
    if (!environments?.some((entry) => entry.id === operationEnvironmentId)) {
      operationEnvironmentId = environments?.find((entry) => entry.primary)?.id ?? environments?.[0]?.id ?? "";
    }
  });

  // Flat adapters own the environment. Only the repository ID leaves this view.
  const flatRepositories = $derived<GroupedRepository[]>((repositories ?? []).map((repo) => ({
    groupId: repo.repositoryId,
    title: repo.title,
    locations: [{
      target: { environmentId: "", repositoryId: repo.repositoryId },
      environmentLabel: "",
      path: repo.root,
      missing: repo.missing,
      openTitle: repo.missing ? "Directory missing. Restore it and select this repository to retry, or remove it from GitGui." : undefined,
      removeAvailability: {
        allowed: canRemoveRepository && !loading,
        reason: !canRemoveRepository ? removeUnavailableReason : loading ? "Please wait." : "",
      },
    }],
  })));
</script>

<section class="h-full min-h-0 overflow-auto bg-[var(--app-theme-canvas)] text-[var(--app-theme-text)]">
  <div class="mx-auto flex min-h-full w-full max-w-[1120px] flex-col px-5 py-6 sm:px-8 lg:px-10">
    <header class="flex flex-wrap items-center justify-between gap-x-5 gap-y-3 border-b border-[var(--app-theme-border-subtle)] pb-4">
      <div class="flex min-w-0 flex-col gap-1">
        <h1 class="text-xl font-semibold leading-tight text-[var(--app-theme-text)]">Repositories</h1>
        <span class="text-sm text-[var(--app-theme-text-muted)]">Open a repository to view history and changes.</span>
      </div>

    <div class="flex flex-wrap items-center gap-2">
      <button
        class="inline-flex h-8 items-center justify-center gap-2 rounded-sm border border-[var(--app-theme-input)] bg-[var(--app-theme-surface)] px-3 text-sm font-medium text-[var(--app-theme-text)] transition-colors hover:bg-[var(--app-theme-sidebar-row-hover)] disabled:cursor-not-allowed disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--app-theme-focus)]"
        type="button"
        disabled={loading || !canOpenHere}
        title={canOpenHere ? "Open a repository path" : openReason}
        onclick={() => onChooseRepositoryForEnvironment && operationEnvironmentId ? onChooseRepositoryForEnvironment(operationEnvironmentId) : onChooseRepository?.()}
      >
        <FolderOpen aria-hidden="true" class="text-[var(--app-theme-text-muted)]" size={16} />
        {loading ? "Opening" : "Open"}
      </button>

      <button
        class="inline-flex h-8 items-center justify-center gap-2 rounded-sm border border-[var(--app-theme-input)] bg-[var(--app-theme-surface)] px-3 text-sm font-medium text-[var(--app-theme-text-muted)] disabled:cursor-not-allowed disabled:opacity-60"
        type="button"
        title="Cloning is not yet available"
        disabled
      >
        <CloudDownload aria-hidden="true" class="text-[var(--app-theme-text-muted)]" size={16} />
        Clone
      </button>

      <button
        class="inline-flex h-8 items-center justify-center gap-2 rounded-sm border border-[var(--app-theme-input)] bg-[var(--app-theme-surface)] px-3 text-sm font-medium text-[var(--app-theme-text)] transition-colors hover:bg-[var(--app-theme-sidebar-row-hover)] disabled:cursor-not-allowed disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--app-theme-focus)]"
        type="button"
        disabled={!canCreateHere || loading}
        title={canCreateHere ? "Create a repository" : createReason}
        onclick={() => onCreateRepositoryForEnvironment && operationEnvironmentId ? onCreateRepositoryForEnvironment(operationEnvironmentId) : onCreateRepository?.()}
      >
        <PlusSquare aria-hidden="true" class="text-[var(--app-theme-text-muted)]" size={16} />
        Create
      </button>
      {#if environments && environments.length > 1}
        <label class="sr-only" for="repository-operation-environment">Environment for open and create</label>
        <select id="repository-operation-environment" value={operationEnvironmentId} onchange={(event) => { operationEnvironmentId = event.currentTarget.value; }} disabled={loading}
          class="h-8 max-w-52 rounded-sm border border-[var(--app-theme-input)] bg-[var(--app-theme-surface)] px-2 text-sm text-[var(--app-theme-text)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--app-theme-focus)]">
          {#each environments as environment (environment.id)}<option value={environment.id}>{environment.label}</option>{/each}
        </select>
      {/if}
    </div>
    </header>

    {#if !canOpenHere || !canCreateHere}
      <p class="mt-2 text-sm text-[var(--app-theme-text-secondary)]" aria-label="Repository action availability">{!canOpenHere && !canCreateHere && openReason === createReason ? `Open and Create: ${openReason}` : [!canOpenHere ? `Open: ${openReason}` : "", !canCreateHere ? `Create: ${createReason}` : ""].filter(Boolean).join(" · ")}</p>
    {/if}

    {#if error}
      <div class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-sm border border-[var(--app-theme-error-border)] bg-[var(--app-theme-error-surface)] px-3 py-2 text-sm text-[var(--app-theme-error-foreground)]">
        <span>{error}</span>
        {#if connectionError && onRetryConnection}
          <button class="inline-flex h-8 items-center justify-center rounded-sm border border-[var(--app-theme-error-border)] bg-[var(--app-theme-surface-raised)] px-3 text-sm font-medium text-[var(--app-theme-error-foreground)] transition hover:bg-[var(--app-theme-error-surface)] disabled:cursor-not-allowed disabled:opacity-55"
            type="button" disabled={loading} onclick={onRetryConnection}>
            {loading ? "Restarting…" : "Retry connection"}
          </button>
        {/if}
      </div>
    {/if}

    {#if groupedRepositories !== undefined && onOpenScopedRepository}
      {#each environmentCatalogs as catalog (catalog.id)}
        {#if catalog.loading || catalog.error || catalog.connectionStatus !== "connected"}
          <div class="mt-3 flex flex-wrap items-center justify-between gap-3 border-l-2 border-[var(--app-theme-focus)] bg-[var(--app-theme-surface-raised)] px-3 py-2 text-sm text-[var(--app-theme-text-secondary)]" aria-label={`${catalog.label} repositories`}>
            <p role={catalog.error ? "alert" : "status"}>
              <span class="font-medium text-[var(--app-theme-text)]">{catalog.label}:</span>
              {catalog.error || (catalog.loading ? "Loading repositories…" : connectionStatusLabel(catalog.connectionStatus))}
            </p>
            {#if onRetryEnvironmentCatalog && (catalog.error || catalog.connectionStatus === "blocked" || catalog.connectionStatus === "offline")}
              <button class="rounded-sm border border-[var(--app-theme-input)] bg-[var(--app-theme-surface)] px-3 py-1 text-sm text-[var(--app-theme-text)] hover:bg-[var(--app-theme-sidebar-row-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--app-theme-focus)] disabled:cursor-not-allowed disabled:opacity-55"
                type="button" disabled={catalog.loading} aria-label={`Retry ${catalog.label} repositories`} onclick={() => onRetryEnvironmentCatalog(catalog.id)}>
                {catalog.connectionStatus === "connected" ? "Retry repositories" : "Retry connection"}
              </button>
            {/if}
          </div>
        {/if}
      {/each}
      <GroupedRepositoriesHome
        repositories={groupedRepositories}
        onOpenLocation={onOpenScopedRepository}
        onRemoveLocation={onRemoveScopedRepository}
      />
    {:else}
      <GroupedRepositoriesHome
        repositories={flatRepositories}
        onOpenLocation={({ repositoryId }) => onOpenRepository?.(repositoryId)}
        onRemoveLocation={({ repositoryId }) => onRemoveRepository?.(repositoryId)}
      />
    {/if}
  </div>
</section>
