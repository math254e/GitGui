<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { useRepositoryRouteAdapter } from "$lib/workspace/repository-routing";
  import { repositoryRouteFromParams } from "$lib/workspace/routes";
  import RepositoryRoute from "./RepositoryRoute.svelte";

  let { children } = $props();
  const adapter = useRepositoryRouteAdapter();
  if (!adapter) throw new Error("The repository route adapter was not mounted at the application root.");
  const request = $derived(repositoryRouteFromParams(page.route.id, page.params));
  function navigate(path: string, options: { replaceState: boolean }): void {
    // Keep the browser's endpoint query and fragment through route changes.
    void goto(path + page.url.search + page.url.hash, options);
  }
</script>

<RepositoryRoute {request} {adapter} {navigate} />
{@render children()}
