# 2. Repo config file rename validation

- Status: Proposed
- Date: 2026-12-14
- Deciders: safe-settings maintainers
- Related issue: [#1141](https://github.com/github-community-projects/safe-settings/issues/1141)

## Context

Safe-settings derives the **target repository** of a repo-level config from its
**filename**. A change to `repos/<slug>.yml` is processed against the
repository `<slug>`. `repository.name` inside the file overrides the desired
name, and the `repository` plugin renames the repository when the name differs
from the live one.

That gives one supported way to rename a repository:

```yaml
# repos/old-repo.yml (filename unchanged)
repository:
  name: new-repo
```

Issue #1141 reports the intuitive alternative, renaming the file to
`repos/new-repo.yml`, which does not work:

- The new file targets `new-repo`, which does not exist yet.
  - With `force_create: false`, creation is skipped (silently, outside dry runs).
  - With `force_create: true`, it either fails, because `new-repo`'s
    `repository.name` already exists as `old-repo`, or creates a **separate**
    repository from a template.
- Child plugins (teams, branches, …) then fail against the missing repository.
- After merge, `old-repo` is processed only with org and suborg settings, so its
  repo-level settings are no longer enforced.

The PR check run is where reviewers catch these mistakes. A PR can contain many
commits, so the rename might happen early and be followed by more edits to the
new file. The rename still has to be recognised.

## Decision

1. **Validate renames in the PR check run (NOP) only.** The `push` (apply) path
   is unchanged.
2. **Detect renames from the PR's net diff.** `pulls.listFiles` returns the
   base...head diff, where a renamed file has `status: 'renamed'` and
   `previous_filename`. Because this is the net diff and not a per-commit list,
   a rename made in any earlier commit is still detected after later commits
   modify the file. `index.js` carries this on the changed-repo descriptor as
   `{ repo, previousRepo, fileRenamed: true }`, and only when both paths are
   repo config files.
3. **Fail the check run for a renamed repo config file**, except when both of
   these hold:
   - the effective `repository.name` in the renamed file equals the new
     filename slug (case-insensitive; a missing `name` counts as equal), and
   - the repository already exists under that name. `repos.get` must return
     `data.name` equal to the slug, so a GitHub redirect from a former name
     does not count.

   The exception covers aligning a config filename with a repository that was
   already renamed in GitHub. The error message explains the supported method:
   keep the old filename and change `repository.name`.
4. **A failed renamed file is excluded from every repository sync path.**
   Validate before repository traversal or suborg-removal processing, and retain
   both the old and new repository names as case-insensitive exclusions for the
   run. This also applies when the PR changes `settings.yml` or a suborg config:
   neither direct processing nor bulk traversal may process those repositories.
   Protecting the old name prevents a rejected file rename from orphaning the
   source repository's settings.

   App-installation reconciliation honors the same exclusions in delta and full
   syncs. A rejected repo config alone does not trigger reconciliation. Suppress
   additions and removals for the excluded names, and preserve their live app
   membership in full syncs. Skip whole-installation switches between `all` and
   `selected` with an informational message, since those operations cannot
   exempt individual repositories.
   Unaffected repository changes continue to be reconciled.

   If validation leaves both the changed repo list and changed suborg list empty,
   app-installation reconciliation in the selected-repo path is
   skipped rather than called with empty delta inputs. Empty inputs trigger a
   full sync, which could otherwise report organization-wide reconciliation
   from unchanged config instead of only the validation error. If valid repo or
   suborg changes remain, reconciliation still runs for those changes.
5. **Report the supported rename explicitly.** When a changed repo config file
   was not renamed and its `repository.name` differs from the filename, the
   check run adds an informational `Repo rename: <old> -> <new>` entry. A
   missing `name` defaults to the filename and produces no entry.
6. **Use git's own rename detection only.** We don't pair removed and added
   files heuristically.

## Decisions and rationale

- **Error rather than rename-aware sync.** Supporting file renames as repository
  renames would require separating the *operational target* slug from the
  *config lookup* slug everywhere `settings.js` uses `repo.repo` (config
  loading, app-installation delta diffing, changed-repo tracking, NOP
  filtering). Failing the PR fixes the reported confusion with a much smaller,
  NOP-only change, and it points users to the method that already works.
- **PR only.** The PR check is the guard. Keeping `push` unchanged avoids
  touching apply-time behaviour and per-commit extraction.
- **Net diff over commit history.** Using `listFiles` instead of walking the
  PR's commits keeps detection stable across any number of later commits, at no
  extra API cost.
- **Allow the "already renamed" case.** If a repository was renamed in GitHub,
  for example by an admin with `BLOCK_REPO_RENAME_BY_HUMAN` disabled, renaming
  its config file to match is legitimate and must not be blocked.
- **Skip app reconciliation for an empty filtered delta.** The app-installation
  sync interprets empty delta inputs as a full sync. Calling it after every
  changed repo config was rejected would therefore process unchanged
  organization-wide configuration; skip the call unless a valid repo or suborg
  change remains.
- **Retain exclusions beyond the changed-file list.** Filtering that list alone
  does not prevent bulk traversal, suborg-removal processing, or app targeting
  from rediscovering rejected repositories. Exclusions must survive all these
  paths. In a full app sync, omission from desired state normally means removal,
  so excluded repositories must retain their live membership instead.

## Consequences

### Positive

- The #1141 failure mode is caught before merge, with an actionable message.
- No accidental repository creation from a renamed config file in a reviewed PR.
- The supported rename is visible to reviewers in the check run.

### Negative / limitations

- Git reports a rename only when the old and new contents are at least about 50%
  similar. If later commits rewrite most of the file, the PR shows a removal plus
  an addition and no rename error is raised. The new file is then treated as a
  new repository, which is the existing behaviour.
- Enforcement depends on branch protection requiring the safe-settings check. A
  rename pushed directly, or merged despite the failure, behaves as before.
- One extra `repos.get` call per renamed repo config file in a PR.
- A rejected rename prevents app-installation selection-mode switches in that
  dry run. The report explains the skipped switch; fix the rename before relying
  on the preview of an organization-wide app-access change.

## Alternatives considered

- **Rename-aware sync on PR and push** (use the old slug as the target and the
  new file as the config). Rejected for now because of the wide
  operational/config slug split it requires and its regression risk.
- **Compare-based (`before...after`) detection on push.** Deferred, since the
  push path is intentionally unchanged.
- **Pairing removed and added repo files heuristically.** Rejected because it
  is ambiguous when a PR removes and adds several repo configs.
- **Failing every `repository.name` / filename mismatch.** Rejected because
  that would block the supported rename method.
