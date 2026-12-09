# Commit comparisons

The history graph offers a context-menu action to compare a commit with the
current working directory. The details panel shows the selected commit metadata
and the paths that differ; selecting a path opens its content diff.

This comparison is distinct from a commit's normal file list, which compares
the commit with its first parent. The server runs Git domain operations and
includes staged, unstaged, and untracked working-directory changes. The client
only chooses the comparison mode and renders the returned file list and diff.
Untracked files are represented as additions when the selected commit lacks
the path. If a staged removal leaves an untracked path on disk, the comparison
checks its content and mode against the selected commit. Renames use Git's detected
path pair when the original path has moved. The file list and open diff
refresh with working-tree status, including edits that keep the same Git
status letter.

The diff shows removals from the selected commit and additions from the working
tree. When Git converts a checkout's CRLF line endings to LF for that path, the
comparison uses the normalized text for both the patch and its displayed
contents. Files whose line endings Git tracks retain those differences.
