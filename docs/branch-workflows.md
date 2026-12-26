# Branch context menus

## Syncing a selected branch

Toolbar and graph actions on the current branch use the same sync workflow.
Pull fetches its configured upstream once, checks that the original branch
and HEAD are still current, then integrates the fetched commit. A pull with
nothing incoming preserves local merges. By default the branch fast-forwards
when possible and merges divergent histories. Branch-specific rebase settings
override `pull.rebase`. Pull supports linear and merge-preserving rebases,
respects `pull.ff` and uses `merge.ff` for merges when `pull.ff` is unset.
Fast-forward-only settings can still reject divergence. Interactive rebase
requires a terminal. Fetch remains the separate action for synchronizing tags.

The first Push of a new branch in the default simple configuration establishes
its upstream, unless automatic setup is explicitly disabled. If Git rejects
the current branch because that upstream has new commits, the notification
offers **Pull**. The client checks the repository, environment and branch
again before starting. The user decides when to push again.

For another branch, the server
requires one configured upstream, validates the selected tip, and pushes only
that branch to its upstream. Pull fetches directly into that branch using Git's
fast-forward-only ref update; Git rejects divergence and branches checked out in
another worktree. These branch-targeted RPCs are advertised independently so
older servers do not enable unsupported actions. A fetched ref can still move
between the initial tip check and Git's ref update; Git performs its own ref
locking and fast-forward check.

## Keeping local edits

With `git.stash_before`, a dirty checkout offers a choice before switching
branches, checking out a tag or commit, or creating and switching to a branch
from a different commit. **Bring changes** asks Git to carry edits across.
If Git refuses to overwrite a local file, the dialog offers **Stash and switch**
and **Cancel**. Stashing leaves the named entry in Stashes on success.

For Pull, Merge, Rebase, Cherry-pick and Revert, the stash option temporarily
saves staged edits, unstaged edits and untracked files. GitGui checks the
reviewed checkout and verifies the new stash identity before proceeding.
Ignored files stay out of the stash. If an ignored file would be lost, move
it aside before retrying. Clean checkouts proceed without a dialog.

When Git pauses, a record in that worktree's Git metadata associates the
operation with the exact stash. GitGui attempts to restore the saved files and
index after completion or abort, including after a restart. If restoring
conflicts, inspect the worktree and the retained entry in Stashes. Pull and
integration results can include a separate `stashIssue` warning when the
operation completed and the backup could not be restored. Finishing
outside GitGui leaves the stash for manual restoration. External Git processes
can still change files or refs during these operations.

## Merge, rebase and single-commit actions

The sidebar and graph offer merge and rebase for local and remote-tracking
branches. Rebase can also target a full commit ID on servers with
`git.integration.commit_target`. Merge allows fast-forward and uses the
selected branch name in merge commits. Explicit Rebase uses linear replay
and leaves other refs alone. Rebase can skip already-applied commits and
rewrite published history.

With `git.integration.commit_actions`, the graph offers **Cherry-pick commit**
and **Revert commit** on non-merge commits. Merge commits require selecting a
mainline parent and are disabled. The backend checks both reviewed tips and
runs the action against the reviewed object ID.

The server inspects the checkout's own Git metadata and unmerged index, including
for externally started operations. The working-tree row in the Git graph
shows the operation even with no file changes. Its menu offers Abort and,
for rebase, Skip. After all conflicted files have been staged, the row offers
Continue.
Choose **Resolve conflicts** or select an unmerged file to open the
[conflict editor](working-tree-workflow.md#resolving-conflicts). External edits
and staging also work. Repository status invalidations re-inspect Git state.
During a merge, GitGui keeps controls visible and explains when an attempted
branch switch, pull, checkout, stash, amend, or new integration must wait.
Staging remains available for conflict resolution.
Abort and Skip require confirmation. Unknown
sequencer states are displayed without recovery actions. Git hooks and signing
remain enabled; editors are suppressed. Git command execution currently has no
hard deadline for a hook or signing program that hangs, so an operation can
continue after a client request times out. Refresh before deciding what to do;
never repeat an operation solely because its response was lost.

An optional **Push rewritten branch…** action on the current branch's context
menu checks the current branch's
configured remote upstream directly and requires a separate confirmation. It
supports one matching fetch and push destination; ambiguous or different URLs
must be configured before use. The dialog displays the remote branch and tips,
and reports affected commit counts when the local object database can calculate
them. The server rechecks the review and pushes the reviewed local commit with
an explicit expected-tip `--force-with-lease`. Concurrent remote updates are
rejected; a lease cannot protect collaborators who already used old history.
GitGui does not record a pre-rebase remote baseline, so it cannot report whether
the remote changed during the rebase itself. External configuration changes can
race the final validation and Git invocation, as with other external Git
operations; avoid changing remote configuration concurrently. Credentials are
not included in the review payload or shown in the dialog.

Squash merge and interactive rebase remain deferred.

Local branches in the sidebar expose **Rename branch…** and **Delete branch…**.
The commit graph context menu lists those actions directly for each associated
branch, alongside commit, checkout, integration, worktree, and tag actions.
Unimplemented actions are disabled. Pull and Push appear on branch tips; they
target the selected local branch as described above. Merge is enabled only when
the selected commit has one unambiguous branch target, and the server review
must still match the selected commit. Checkout of another local branch, rebase,
branch/tag creation, and comparison use their existing workflows.
Folder rows and remote refs do not offer local rename/delete actions.

Creation uses the selected commit's object ID, rather than whichever commit is
selected elsewhere in the UI. The dialog identifies the starting commit and
defaults **Switch to this branch** to checked. Unchecking it creates only the
branch. The toolbar's Branch action starts from HEAD using the same dialog.
Git validates names and rejects duplicates. Local missing-input validation stays
in the form; submitted operations close the dialog immediately and report
success or failure through Sonner.

Dialogs use the app's compact square controls and active palette. Inputs show a
regular border without a focus highlight or glow. The ordinary delete
confirmation has no helper paragraph; the unmerged confirmation retains one
short warning in normal text.

Renaming preserves the local branch tip, existing reflog history and branch
configuration. It also updates worktrees checked out on the branch, including
the current worktree. Git rejects existing destination branches. Remote names
are unchanged.

Deletion first requires confirmation of the named local branch. Rust follows
Git's safe-delete merge rule (the resolved upstream when present, otherwise
HEAD). Unmerged branches return the structured `branch_not_merged` error,
without mutation. A Sonner warning offers **Review deletion**, which opens a
second confirmation explaining that commits may become difficult to recover
and requires a separate **Delete anyway** action. Force is never enabled for
unrelated failures. Deleting a branch checked out in any worktree
is rejected by Rust even with force enabled. Linked-worktree branches in the
sidebar offer the worktree actions below. Remote
branches are unaffected.

The additive `git.branch.rename` and `git.branch.delete` RPCs require
`repository:operate` and advertise matching capabilities. Older servers keep
these menu actions disabled. Both methods require the expected branch tip and
operate on literal local refs, rejecting a moved branch or a checkout alias.
Neither operation retries a mutation after failure or during refresh.

### Recovering a deleted branch

Open **Deleted branches** below **Local branches** in the repository sidebar.
Choose **Restore** beside the saved name, commit and deletion date. GitGui
recreates that local branch without switching worktrees, resetting the index
or changing files. Restoration recovers the commit history reachable from the
tip. It does not rebuild the original reflog, upstream configuration, removed
worktree directory or uncommitted changes.

Repository snapshots include optional `deletedBranches` entries. On each
snapshot, including refreshes triggered by worktree HEAD changes, GitGui
checks for worktrees pointing to a saved but missing branch. The sidebar
opens the section and lists those worktree paths first. An intentionally
unborn branch can look the same, so restoration always requires a user action.
Existing branch names hide recovery entries. The `git.branch.restore` RPC
requires its advertised capability and `repository:operate`. Rust validates
the full saved ID, deletion timestamp and affected worktrees, then creates
the missing branch and consumes that specific recovery ref in one transaction.
A changed worktree list, moved tip or competing branch creation stops the
restore. A failed refresh never retries it.

Safe, forced and post-worktree branch deletions create a ref under
`refs/gitgui/deleted-branches/v1/<unix-ms>/<oid>/<name>` in the same
transaction that compares and deletes the reviewed branch. A hook veto or
lock failure during preparation aborts both changes. Ordinary renames and
deletions outside GitGui do not create entries. Saved tips survive normal
Git garbage collection and stay out of GitGui's branch list and graph.
These are local Git refs, visible to Git tools. A mirror push or a custom
refspec covering this namespace can transfer them.

The server offers restoration for 30 days from deletion. Expired entries
disappear on refresh and fail server validation. The next successful branch
deletion or restore tries to prune up to 32 expired, unchanged recovery refs
under Git's ref locks. An idle repository can retain the underlying objects
longer. Snapshot reads never prune. A failed or oversized recovery listing
leaves the regular checkout usable. Inspect `git for-each-ref
refs/gitgui/deleted-branches/` if the list is unavailable.

### Concurrency and partial completion (C41)

Within a server, writers acquire the registration lock first. Worktree removal
takes all relevant registration locks in sorted, deduplicated order. Writers
then share one lock keyed by Git's canonical common directory, including
branch create, switch, checkout, rename, delete, worktree add/remove, commit,
stage, stash, integration and sync operations. The blocking worker owns the
guards and verifies the checkout and common directory again after waiting.
Unrelated repositories can progress independently. Other servers and external
Git commands do not participate.

**Reviewed tips.** The original race moved a branch between review and
`git branch`, which could delete or rename the replacement. Safe deletion,
forced deletion and deletion after worktree removal now use a prepared
`git update-ref --no-deref --stdin` transaction with the full expected old
object ID. Git removes the reflog with the ref. Rust rejects symbolic sources,
checks worktrees and detached rebase/bisect state, and repeats safe-delete
ancestry checks under the ref lock using literal object IDs. Force skips only
the ancestry check. After deletion, GitGui removes local branch settings
under a separate verification that the name is still absent. A cleanup
failure reports the completed deletion and leaves recovery to the user.

**Rename.** Git's files backend can move the source log before its native
rename reaches a prepared hook. Rejecting that hook can strand the log.
GitGui instead holds a prepared verification of the reviewed source while
`git branch --copy` copies the history and configuration without force. The
new branch log records a copy. Each affected HEAD gets a conditional
`symref-update` from the exact old name, verifying the destination tip in
the same transaction. The final deletion compares both tips and refuses
a source still in use. An intervening move can leave both branches or only
some HEADs retargeted. Inspect both branches and worktrees after an error.
GitGui never tries to undo the copy by deleting a possibly changed ref.

There is no single transaction for Git's copy, separate worktree HEADs, ref
deletion and configuration. Git's native copy owns its destination existence
check. A competing creator inside that command can race the check. The
destination is verified again before removing the source. Keep external
writers idle. Checked-out rename requires Git's symref transaction commands.
A backend with a repository-wide writer lock (observed with reftable on
Git 2.53.0) can refuse the nested copy. GitGui stops without falling back
to a name-only move. Config edits and movement of an upstream or HEAD used
for ancestry are also outside the source ref lock.

An isolated Git 2.53.0 trial on both files and reftable used a single
transaction to create the destination and delete the expected source.
It protected destination creation, but the new log contained only one
entry instead of the two historical entries, and the branch description
remained under the old name. The guarded native copy retains this metadata.

**Concurrent checkout.** In the second reproduction, a linked worktree
switched successfully in a prepared reference hook after native Git's
worktree check. GitGui now reads the worktree list again after the prepared
hook returns, immediately before committing deletion. The reproduced switch
aborts deletion. An external switch can still resolve the branch earlier and
write HEAD after that final read, or a new worktree can appear. A branch ref
lock does not lock the worktree registry or every HEAD. In an isolated
Git 2.53.0 test, holding a prepared `symref-verify HEAD` made `git switch`
fail after changing files and the index, leaving HEAD on the old branch.
A separate experiment found that an existing index lock blocked a linked
switch before it touched files. The index lock had already been released
when the switch reached its prepared HEAD hook. `git worktree lock` still
allowed switching. GitGui checks for both `index.lock` and `HEAD.lock` in
every worktree at deletion review and again after preparation. It never
creates or removes those files. Unrelated Git operations can also trigger
this conservative refusal.

GitGui checks again after commit. If a worktree may point at the missing
branch, it reports the recovery ID, keeps the configuration and refreshes
the recovery list. A switch finishing after that observation may only be
detected on a later snapshot. The rename, delete and combined removal
dialogs retain their concurrency warnings.

Regression tests interleave real Git commands before transaction preparation,
during prepared and committed hooks, and between rename stages. They cover
packed refs, linked HEADs, retained history/config, checkout and destination
conflicts, failed cleanup, and a moved tip after directory removal. Server
tests observe actual lock contention and cancellation, and verify independent
repository progress.

Dialogs and open menus are scoped to the repository and environment that opened
them. Repository or environment changes dismiss them. Submitted branch,
worktree, stash, discard, repository-opening, and theme dialogs close before
their operation runs. Results appear through Sonner. Mutation errors preserve
the cached repository view; successful mutations with
failed refreshes use the existing refresh-only retry notification.
Result notifications are emitted after refresh and pending-state cleanup, so
the operation status text clears when its Sonner result appears.

Verification covers branch tips and upstream preservation, duplicate and invalid
names, checkout aliases, current and linked-worktree deletion, safe and forced
deletion, stale tips, and creation at a chosen commit with and without checkout.
An authenticated WebSocket test verifies both mutation methods reject read-only
sessions and require explicit force for unmerged deletion. Browser checks on
Windows exercised the context menus, keyboard access, dialogs, cancellation,
duplicate-name errors, stale deletion rejection, and checkout defaults. Fault
injection verified a successful rename with a failed repository refresh: the
dialog closed, the refresh-only retry recovered, and rename was not repeated.
The production web build, TypeScript/Svelte checks, server library tests, and
focused Git and protocol registry tests pass.

## Worktree actions in branch and worktree menus

Remote checkout reuses the same-named local tracking branch or a single
unambiguous tracking branch. If another worktree has it checked out, GitGui
opens that worktree. Otherwise GitGui can create a tracking branch and
suggests an available name if an unrelated local branch has the requested name.

Worktree creation uses `git.worktree.create` with `repository:operate`. Rust
chooses a sibling of the main repository named `<repository>-<branch>` with
unsafe characters replaced by hyphens. When the path is occupied, it tries
a numbered suffix starting at `-2` and leaves the existing path alone.

The graph also offers worktree creation for a selected commit (detached HEAD)
or branch. The local branch sidebar offers the same branch action. Local
branches already checked out in a worktree are unavailable.
Commit worktrees use the abbreviated object ID in the sibling folder name.
The graph checkout menu can also check out the selected commit in the current
worktree with detached HEAD. Git protects conflicting local changes.

Right-clicking a linked-worktree branch in the sidebar or graph offers the same
actions as its entry in the Worktrees list:

- Rename the local branch.
- Remove this worktree, preserving its branch.
- Remove the worktree and delete its branch.

Removal confirms the exact directory and branch. It is unavailable for the main
worktree and the currently open worktree; switch to another worktree first.
Detached worktrees offer removal without branch actions. Menus preserve the
compact dialog style and use a wider menu for the full action labels. Branch
and worktree menu actions use the normal text color. The clicked row keeps its
hover highlight until the menu closes, matching the staging context menu.

`git.worktree.remove` requires `repository:operate` and its advertised capability.
Rust verifies that the path is a registered linked worktree of the selected
repository and that HEAD and its branch still match the review. Locked
worktrees, pending operations and hidden index changes block removal.
**Stash local changes before removing** saves changes from the reviewed
linked worktree in the shared stash list. It stops for ignored files and
nested repositories. Unchecked removal requires a clean worktree and can
delete ignored files along with the directory. Branch force never enables
`git worktree remove --force`.

For combined removal, an unmerged branch produces a Sonner warning with
**Review deletion**, followed by the existing second explicit confirmation
before the worktree is removed. Branch deletion is checked again
after removal. If the branch changed, the result reports the removed worktree
and failed deletion. If only configuration cleanup fails, the result reports
both removals and a warning. Neither failure repeats directory removal.

On Windows, Git's recursive deletion can traverse npm directory junctions, then
leave dangling links behind and fail with `Directory not empty`. Before calling
Git removal, Rust finds directory reparse points without traversing them. If
any exist, Git must report a clean worktree and confirm every link is ignored;
only then are the links themselves detached. Their targets are untouched. A
non-ignored directory link is refused. Worktrees with both submodules and
directory links are refused before preparation, including uninitialized
gitlinks, so Git cannot fall back to traversing those links. Git repeats its
removal checks afterward.

Git can unregister a worktree even when directory deletion fails. After a
failed removal, Rust rechecks the registration and completes deletion using the platform's native
filesystem removal only if Git already unregistered the reviewed worktree. It
revalidates the exact canonical directory, rejects a replacement link or new
Git metadata, and removes junctions and symlinks without following their targets.
Bounded retries cover transient filesystem contention. Dirty and locked
worktrees still use Git's refusal; no worktree force is enabled. If cleanup
cannot finish, GitGui clears the stale catalog entry and reports the remaining
path through Sonner. Branch deletion proceeds only after filesystem cleanup
succeeds; otherwise the branch is kept.

An isolated diagnostic reproduced the exact error with Git for Windows
2.49.0 and a clean npm-style junction worktree. The preventive path removed the
same layout successfully and preserved a file reached through an external
junction target.

The server holds the source and registered target repository locks in a stable
order. Successful removal cleans matching catalog entries and caches; the
initiating client forgets their tabs, recents, and drafts without issuing a
second catalog deletion. Catalog persistence failures are reported as warnings
after successful worktree removal. Other clients revalidate through existing
repository refresh behavior.

Worktree verification covers literal paths with spaces and Unicode, keeping or
deleting the branch, locked/current/main worktrees, stale HEAD and branch
reviews, unrelated paths, detached checkouts, and branch deletion failures after
directory removal. A scoped WebSocket test verifies catalog cleanup without
requiring a second client deletion. Menu and workspace tests verify action parity,
capability guards, and forgetting removed entries. Browser checks exercise the
sidebar branch, graph badge, and worktree menus, renaming a checked-out branch,
removal cancellation, keeping the branch, combined removal of an open tab,
dirty worktree refusal, unmerged confirmation, and stale selection rejection.
