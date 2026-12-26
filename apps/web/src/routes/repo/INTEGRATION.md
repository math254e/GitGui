# Repository route integration

The root provides `createApplicationRouteAdapter` once next to the application
tab coordinator. Both repository URL forms share `repo/+layout.svelte` and a
single `RepositoryRoute`. The two child pages are empty. `RepositoryPage` owns
the view, including disposal of its diff renderer.

The canonical route is `/repo/<environmentId>/<repositoryId>`. Its SvelteKit
route group `(scoped)` lets `/repo/[repositoryId]` keep its existing parameter.
This follows the environment-qualified references in T3's
`apps/web/src/threadRoutes.ts` and `routes/_chat.$environmentId.$threadId.tsx`
at `70cd258d8aac43ea57494527b00bf36de3efa6c0`. GitGui owns repository
identity, tab activation and ambiguity handling.

## Activation and navigation

The adapter reports readiness after application tabs and registrations restore.
It exposes the registered environments, open and active targets, and candidate
repositories from the catalogs and loaded workspaces. A target consists of both
IDs. The adapter exposes a view only when the workspace and active repository
match it. Keying the presentation by both IDs keeps equal repository IDs on
different hosts from sharing component state.

Activation selects an existing exact tab or prepares and opens it once. The
coordinator handles tab persistence. The route aborts superseded activations
and ignores late errors. Selecting a tab from the application chrome navigates
to its scoped path. Closing a tab or removing its repository publishes the
surviving tab state. If the displayed tab disappears, only the route replaces
the URL, keeping the query and fragment. The same route entry cannot reopen a
closed tab. A subsequent history entry can.

## Previously saved links

The root reads `gitgui.selectedEnvironment.v3` once as a migration hint.
If browser storage is inaccessible, the hint is absent. The active tab does
not supply this hint. The adapter reports complete legacy catalogs only when
every registered environment has a live or cached snapshot. An offline host
without a snapshot cannot establish uniqueness. Ambiguous links offer an
environment and path choice, then replace the old URL with a scoped one.

Desktop links follow the same rules. `gitgui://repo/<environmentId>/<repositoryId>`
carries its environment explicitly. `gitgui://repo/<repositoryId>` retains the
saved-link resolution rules.
