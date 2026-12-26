import type {
  CommitFile,
  CommitInfo,
  GitIntegrationAction,
  GitStashBefore,
  GitStashTarget,
  RepositorySnapshot,
  StashInfo,
} from "@gitgui/contracts";
import type { WorkingTreeDiffSource } from "$lib/components/WorkingTreePanel.svelte";
import type { GitGuiClient } from "@gitgui/client-runtime";
import type { ClientWorkspace } from "$lib/client-runtime";

/** The graph row the user has selected in a repository. */
export type SelectedGraphItem =
  | { type: "changes" }
  | { type: "commit"; commit: CommitInfo }
  | { type: "stash"; stash: StashInfo };

/** Capture when opening a menu/dialog, before active environment or refs change. */
export type StashActionContext = {
  readonly environmentId: string;
  readonly repositoryId: string;
  readonly target: Readonly<GitStashTarget>;
};

/** One open repository tab, including the selection state the tab owns. */
export type WorkspaceRepo = {
  id: string;
  title: string;
  root: string;
  isWorktree: boolean;
  snapshot?: RepositorySnapshot;
  error?: string | null;
  loading: boolean;
  selectedGraphItem: SelectedGraphItem | null;
  /** Distinguish an intentionally cleared selection from a still-loading tab. */
  selectionInitialized?: boolean;
  selectedFile: CommitFile | null;
  selectedFileSource: WorkingTreeDiffSource | null;
  selectedChangePaths: string[];
  selectedChangeSource: WorkingTreeDiffSource | null;
};

export type RepositoryListItem = {
  repositoryId: string;
  root: string;
  title: string;
  missing?: boolean;
};

/** A graph the server produced for a reduced set of refs. */
export type FilteredGraphView = {
  key: string;
  commits: RepositorySnapshot["commits"];
  graph: RepositorySnapshot["graph"];
  sourceGraph: RepositorySnapshot["graph"];
};

export type GitActionKind =
  | "resolveConflict"
  | "stage"
  | "unstage"
  | "commit"
  | "amend"
  | "fetch"
  | "pull"
  | "push"
  | "integration"
  | "switchBranch"
  | "createBranch"
  | "createTag"
  | "deleteTag"
  | "checkoutTag"
  | "pushTag"
  | "replaceFetchedTags"
  | "renameBranch"
  | "deleteBranch"
  | "restoreBranch"
  | "removeWorktree"
  | "stash";

export type GitActionRequest = {
  kind: GitActionKind;
  label: string;
  /** A change of checkout leaves the stash saved. Integration and pull restore it. */
  protect?: { operation: "switch" | GitIntegrationAction | "pull"; target: string };
  action: (repositoryId: string, client: GitGuiClient, stashBefore?: GitStashBefore) => Promise<unknown>;
  affectedPaths?: string[];
  successMessage?: string;
  onApplied?: (result?: unknown) => void | Promise<void>;
  /** Present a custom result after refresh completes and pending status clears. */
  onSucceeded?: (result: unknown) => void;
  /** Return true when the caller has presented its own notification. */
  onFailed?: (error: unknown) => boolean;
};

export type PendingGitAction = GitActionRequest & {
  repositoryId: string;
  environmentId: string;
  client: GitGuiClient;
  workspace: ClientWorkspace;
};

export type LayoutStorage = {
  sidebarWidth?: number;
  detailsWidth?: number;
};
