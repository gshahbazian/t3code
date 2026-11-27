// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import type {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  ProjectEntry,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isExplicitRelativePath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { normalizeSearchQuery, scoreSubsequenceMatch } from "@t3tools/shared/searchRanking";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

export class WorkspaceEntriesWindowsPathUnsupportedError extends Schema.TaggedError<WorkspaceEntriesWindowsPathUnsupportedError>()(
  "WorkspaceEntriesWindowsPathUnsupportedError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    platform: Schema.String,
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Windows-style workspace path '${this.partialPath}' is not supported on '${this.platform}'${cwd}.`;
  }
}

export class WorkspaceEntriesCurrentProjectRequiredError extends Schema.TaggedError<WorkspaceEntriesCurrentProjectRequiredError>()(
  "WorkspaceEntriesCurrentProjectRequiredError",
  {
    partialPath: Schema.String,
  },
) {
  override get message(): string {
    return `A current project is required to browse relative workspace path '${this.partialPath}'.`;
  }
}

export class WorkspaceEntriesReadDirectoryError extends Schema.TaggedError<WorkspaceEntriesReadDirectoryError>()(
  "WorkspaceEntriesReadDirectoryError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    parentPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get pathMissing(): boolean {
    return (this.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }

  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Failed to read workspace directory '${this.parentPath}' while browsing '${this.partialPath}'${cwd}.`;
  }
}

export const WorkspaceEntriesBrowseError = Schema.Union([
  WorkspaceEntriesWindowsPathUnsupportedError,
  WorkspaceEntriesCurrentProjectRequiredError,
  WorkspaceEntriesReadDirectoryError,
]);
export type WorkspaceEntriesBrowseError = typeof WorkspaceEntriesBrowseError.Type;

export const WorkspaceEntriesError = Schema.Union([
  WorkspaceEntriesReadDirectoryError,
  WorkspacePaths.WorkspaceRootNotExistsError,
  WorkspacePaths.WorkspaceRootCreateFailedError,
  WorkspacePaths.WorkspaceRootStatFailedError,
  WorkspacePaths.WorkspaceRootNotDirectoryError,
  WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed,
]);
export type WorkspaceEntriesError = typeof WorkspaceEntriesError.Type;

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  {
    readonly browse: (
      input: FilesystemBrowseInput,
    ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesBrowseError>;
    readonly list: (
      input: ProjectListEntriesInput,
    ) => Effect.Effect<ProjectListEntriesResult, WorkspaceEntriesError>;
    readonly search: (
      input: ProjectSearchEntriesInput,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
    readonly listIgnoredFiles: (
      input: ProjectListIgnoredFilesInput,
    ) => Effect.Effect<ProjectListIgnoredFilesResult, WorkspaceEntriesError>;
    readonly searchContents: (
      input: ProjectSearchContentsInput,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceEntriesError>;
    readonly refresh: (cwd: string) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceEntries") {}

/** Ignored files offered for copying; more than this is a build folder, not config. */
const IGNORED_FILES_LIMIT = 200;

/** Paths sent to one `git check-ignore` call when labelling a folder's children. */
const IGNORE_CHECK_CHUNK_SIZE = 1000;

/** Children classified at once when listing a folder; each symlink costs a realpath and a stat. */
const SYMLINK_RESOLVE_BATCH_SIZE = 64;

const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<string, WorkspaceEntriesBrowseError> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
      cwd: input.cwd,
      partialPath: input.partialPath,
      platform,
    });
  }

  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, yield* HostProcess.HomeDirectory));
  }

  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(
    expandHomePath(input.cwd, yield* HostProcess.HomeDirectory),
    input.partialPath,
  );
});

// A link to an unresponsive network share must not hold up the local entries beside it.
const SYMLINK_TARGET_STAT_TIMEOUT = Duration.seconds(1);
// A timed-out stat cannot be cancelled and keeps a libuv worker (4 by default) busy,
// so cap target stats in flight to leave most of the pool to other fs work.
const MAX_PENDING_SYMLINK_TARGET_STATS = 2;

/** Places each linked entry before the first result that matches the query less closely. */
function mergeLinkedEntries(
  indexed: ProjectSearchEntriesResult,
  linked: ProjectSearchEntriesResult,
  query: string,
  limit: number,
): ProjectSearchEntriesResult {
  const score = (entry: ProjectEntry) =>
    scoreSubsequenceMatch(entry.path.toLowerCase(), query) ?? Number.POSITIVE_INFINITY;
  const indexedPaths = new Set(indexed.entries.map((entry) => entry.path));
  const pending = linked.entries
    .filter((entry) => !indexedPaths.has(entry.path))
    .map((entry) => ({ entry, score: score(entry) }))
    .toSorted((left, right) =>
      left.score === right.score ? 0 : left.score < right.score ? -1 : 1,
    );
  const entries: ProjectEntry[] = [];
  let nextPending = 0;
  for (const entry of indexed.entries) {
    const entryScore = score(entry);
    while (nextPending < pending.length && pending[nextPending]!.score < entryScore) {
      entries.push(pending[nextPending++]!.entry);
    }
    entries.push(entry);
  }
  for (; nextPending < pending.length; nextPending += 1) entries.push(pending[nextPending]!.entry);
  return {
    entries: entries.slice(0, limit),
    truncated: indexed.truncated || linked.truncated || entries.length > limit,
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  let pendingSymlinkTargetStats = 0;
  const statSymlinkTarget = (candidate: { readonly name: string; readonly fullPath: string }) => {
    if (pendingSymlinkTargetStats >= MAX_PENDING_SYMLINK_TARGET_STATS) {
      return Promise.resolve(null);
    }
    pendingSymlinkTargetStats++;
    return NodeFSP.stat(candidate.fullPath)
      .then(
        (stats) => (stats.isDirectory() ? candidate : null),
        () => null,
      )
      .finally(() => {
        pendingSymlinkTargetStats--;
      });
  };
  const vcsProcess = yield* VcsProcess.VcsProcess;

  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
  ): Effect.fn.Return<string, WorkspaceEntriesError> {
    return yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  });

  // Refreshing goes through `get`, which restarts the map's idle timer, so idleness is measured
  // from the last search, not the last refresh.
  const lastSearchedAt = new Map<string, number>();
  const indexIdleMillis = Duration.toMillis(WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL);
  const markSearched = (indexKey: string, now: number) => {
    // A record older than the timeout counts the same as none, so it can go.
    for (const [key, searchedAt] of lastSearchedAt) {
      if (now - searchedAt >= indexIdleMillis) lastSearchedAt.delete(key);
    }
    lastSearchedAt.set(indexKey, now);
  };

  const withSearchIndex = <A, E>(
    cwd: string,
    variant: WorkspaceSearchIndex.WorkspaceSearchIndexVariant,
    use: (searchIndex: WorkspaceSearchIndex.WorkspaceSearchIndex["Service"]) => Effect.Effect<A, E>,
  ) => {
    const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(cwd, variant);
    return Effect.gen(function* () {
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      return yield* use(yield* WorkspaceSearchIndex.WorkspaceSearchIndex);
    }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
  };

  // Search skips links that leave the workspace. One into another known workspace, as a worktree
  // thread of a plain project folder links non-repository entries back to the project, is
  // searched through that folder's own index. Checked once per symlink scan, not per keystroke.
  const knownLinksByScan = new WeakMap<
    ReadonlyArray<WorkspaceSearchIndex.OutsideLink>,
    ReadonlyArray<WorkspaceSearchIndex.OutsideLink>
  >();
  const knownOutsideLinks = Effect.fn("WorkspaceEntries.knownOutsideLinks")(function* (
    searchIndex: WorkspaceSearchIndex.WorkspaceSearchIndex["Service"],
  ) {
    const links = yield* searchIndex.listOutsideLinks();
    if (links.length === 0) return links;
    const cached = knownLinksByScan.get(links);
    if (cached !== undefined) return cached;
    const known = (yield* Effect.forEach(
      links,
      (link) =>
        knownWorkspaces.contains(link.target).pipe(Effect.map((isKnown) => isKnown && link)),
      { concurrency: 4 },
    )).filter((link) => link !== false);
    knownLinksByScan.set(links, known);
    return known;
  });

  /** A linked folder that cannot be searched is left out rather than failing the search. */
  const skipLinkedFolder =
    <A>(link: WorkspaceSearchIndex.OutsideLink, fallback: A) =>
    (cause: unknown) =>
      Effect.logWarning("Failed to search a linked folder", {
        path: link.path,
        target: link.target,
        cause,
      }).pipe(Effect.as(fallback));

  const searchLinkedEntries = Effect.fn("WorkspaceEntries.searchLinkedEntries")(function* (
    links: ReadonlyArray<WorkspaceSearchIndex.OutsideLink>,
    query: string,
    input: ProjectSearchEntriesInput,
  ) {
    const results = yield* Effect.forEach(
      links,
      Effect.fnUntraced(function* (link) {
        const entries: ProjectEntry[] = [];
        const kindMatches = input.imageOnly
          ? link.kind === "file" && isProjectFaviconPath(link.path)
          : input.kind === undefined || input.kind === link.kind;
        if (kindMatches && scoreSubsequenceMatch(link.path.toLowerCase(), query) !== null) {
          entries.push({ path: link.path, kind: link.kind });
        }
        if (link.kind !== "directory") return { entries, truncated: false };
        const prefix = `${link.path}/`;
        const linked = yield* withSearchIndex(link.target, "paths", (searchIndex) =>
          searchIndex.search(
            query.startsWith(prefix) ? query.slice(prefix.length) : query,
            input.limit,
            input.kind,
            input.imageOnly,
          ),
        ).pipe(Effect.catch(skipLinkedFolder(link, { entries: [], truncated: false })));
        for (const entry of linked.entries) entries.push({ ...entry, path: prefix + entry.path });
        return { entries, truncated: linked.truncated };
      }),
      { concurrency: 4 },
    );
    return {
      entries: results.flatMap((result) => result.entries),
      truncated: results.some((result) => result.truncated),
    };
  });

  const refresh: WorkspaceEntries["Service"]["refresh"] = Effect.fn("WorkspaceEntries.refresh")(
    function* (cwd) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
      );
      for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
        const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, variant);
        if (!(yield* RcMap.has(workspaceSearchIndexes.rcMap, indexKey))) {
          continue;
        }
        const searchedAt = lastSearchedAt.get(indexKey) ?? 0;
        if ((yield* Clock.currentTimeMillis) - searchedAt >= indexIdleMillis) {
          lastSearchedAt.delete(indexKey);
          yield* workspaceSearchIndexes.invalidate(indexKey);
          continue;
        }
        const recoverRefreshFailure = Effect.fn("WorkspaceEntries.recoverRefreshFailure")(
          function* (
            cause:
              | WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed
              | WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed,
          ) {
            yield* Effect.logWarning("Failed to refresh workspace search index", {
              cwd,
              variant,
              cause,
            });
            yield* workspaceSearchIndexes.invalidate(indexKey);
          },
        );
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          yield* searchIndex.refresh();
        }).pipe(
          Effect.provide(workspaceSearchIndexes.get(indexKey)),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: recoverRefreshFailure,
            WorkspaceSearchIndexRefreshFailed: recoverRefreshFailure,
          }),
        );
      }
    },
  );

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input) {
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);

      const dirents = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(parentPath, { withFileTypes: true }),
        catch: (cause) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: input.cwd,
            partialPath: input.partialPath,
            parentPath,
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
            return code === "EACCES" || code === "EPERM";
          },
          () => Effect.succeed([]),
        ),
      );

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
      const symlinkCandidates: Array<{ readonly name: string; readonly fullPath: string }> = [];
      for (const dirent of dirents) {
        if (
          !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
          (!showHidden && dirent.name.startsWith("."))
        ) {
          continue;
        }
        const fullPath = path.join(parentPath, dirent.name);
        if (dirent.isDirectory()) {
          entries.push({ name: dirent.name, fullPath });
        } else if (dirent.isSymbolicLink()) {
          symlinkCandidates.push({ name: dirent.name, fullPath });
        }
      }
      if (symlinkCandidates.length > 0) {
        const resolvedSymlinks = yield* Effect.forEach(
          symlinkCandidates,
          (candidate) =>
            Effect.promise(() => statSymlinkTarget(candidate)).pipe(
              Effect.timeoutOption(SYMLINK_TARGET_STAT_TIMEOUT),
              Effect.map(Option.getOrNull),
            ),
          { concurrency: MAX_PENDING_SYMLINK_TARGET_STATS },
        );
        for (const candidate of resolvedSymlinks) {
          if (candidate !== null) entries.push(candidate);
        }
      }

      return {
        parentPath,
        entries: entries.toSorted((left, right) => left.name.localeCompare(right.name)),
      };
    },
  );

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      const normalizedQuery = normalizeSearchQuery(input.query, {
        trimLeadingPattern: /^[@./]+/,
      });
      const searched = yield* withSearchIndex(normalizedCwd, "paths", (searchIndex) =>
        Effect.all({
          result: searchIndex.search(normalizedQuery, input.limit, input.kind, input.imageOnly),
          links: knownOutsideLinks(searchIndex),
        }),
      );
      const result =
        searched.links.length === 0
          ? searched.result
          : mergeLinkedEntries(
              searched.result,
              yield* searchLinkedEntries(searched.links, normalizedQuery, input),
              normalizedQuery,
              input.limit,
            );
      if (input.kind === "directory" || input.imageOnly) return result;
      const worktreeFiles = yield* findNestedWorktreeFiles(
        normalizedCwd,
        input.query,
        result.entries,
      );
      if (worktreeFiles.length === 0) return result;
      const entries = [...worktreeFiles, ...result.entries];
      return {
        entries: entries.slice(0, input.limit),
        truncated: result.truncated || entries.length > input.limit,
      };
    },
  );

  // The index skips gitignored folders, where agents often put worktrees (`.worktrees/x`).
  // A path relative to such a worktree is found only when it names an existing file exactly.
  const findNestedWorktreeFiles = Effect.fn("WorkspaceEntries.findNestedWorktreeFiles")(function* (
    cwd: string,
    query: string,
    indexed: ReadonlyArray<ProjectEntry>,
  ) {
    const relativePath = query.trim().replaceAll("\\", "/");
    if (
      !relativePath.includes("/") ||
      relativePath.endsWith("/") ||
      path.isAbsolute(relativePath) ||
      isWindowsAbsolutePath(relativePath) ||
      relativePath.split("/").some((segment) => segment === "..") ||
      indexed.some(
        (entry) =>
          entry.kind === "file" &&
          (entry.path === relativePath || entry.path.endsWith(`/${relativePath}`)),
      )
    ) {
      return [];
    }
    const listWorktrees = (args: ReadonlyArray<string>) =>
      vcsProcess
        .run({
          operation: "WorkspaceEntries.listWorktrees",
          command: "git",
          args: ["worktree", "list", "--porcelain", ...args],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout : undefined)),
          Effect.orElseSucceed(() => undefined),
        );
    // Only NUL framing keeps a newline in a worktree path. Pre-2.36 Git rejects `-z`.
    const listed =
      (yield* listWorktrees(["-z"])) ?? (yield* listWorktrees([]))?.replaceAll("\n", "\0");
    if (listed === undefined) return [];
    const realCwd = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => cwd));
    const worktreeRoots = listed.split("\0\0").flatMap((record) => {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      // A `prunable` record's directory is gone; another checkout may now sit there.
      if (worktree === undefined || fields.some((field) => field.startsWith("prunable"))) return [];
      const root = worktree.slice("worktree ".length);
      const relativeRoot = path.relative(realCwd, root);
      return relativeRoot === "" ||
        relativeRoot === ".." ||
        relativeRoot.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeRoot)
        ? []
        : [relativeRoot.split(path.sep).join("/")];
    });
    const matches = yield* Effect.promise(() =>
      Promise.all(
        worktreeRoots.map(async (relativeRoot) => {
          const candidate = `${relativeRoot}/${relativePath}`;
          const stat = await NodeFSP.stat(path.join(realCwd, candidate)).catch(() => null);
          return stat?.isFile() ? candidate : null;
        }),
      ),
    );
    return matches
      .filter((candidate) => candidate !== null)
      .map((candidate): ProjectEntry => ({ path: candidate, kind: "file" }));
  });

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    const { result, links } = yield* withSearchIndex(normalizedCwd, "content", (searchIndex) =>
      Effect.all({
        result: searchIndex.searchContents(input),
        links: knownOutsideLinks(searchIndex),
      }),
    );
    const folders = links.filter((link) => link.kind === "directory");
    if (folders.length === 0) return result;
    const linked = yield* Effect.forEach(
      folders,
      (link) =>
        withSearchIndex(link.target, "content", (searchIndex) =>
          searchIndex.searchContents(input),
        ).pipe(
          Effect.map((linkedResult) => ({
            truncated: linkedResult.truncated,
            matches: linkedResult.matches.map((match) => ({
              ...match,
              path: `${link.path}/${match.path}`,
            })),
          })),
          Effect.catch(skipLinkedFolder(link, { truncated: false, matches: [] })),
        ),
      { concurrency: 4 },
    );
    // Each folder ranks its own matches, so the merged list reads in path order; the sort is
    // stable, keeping a file's matches in line order.
    const matches = [...result.matches, ...linked.flatMap((folder) => folder.matches)].toSorted(
      (left, right) => (left.path === right.path ? 0 : left.path < right.path ? -1 : 1),
    );
    return {
      ...result,
      matches: matches.slice(0, input.limit),
      truncated:
        result.truncated ||
        linked.some((folder) => folder.truncated) ||
        matches.length > input.limit,
    };
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      if (input.directoryPath !== undefined) {
        const directoryPath = input.directoryPath;
        const toError = (cause: unknown) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: normalizedCwd,
            partialPath: directoryPath,
            parentPath: path.resolve(normalizedCwd, directoryPath),
            cause,
          });
        const target =
          directoryPath === ""
            ? { absolutePath: normalizedCwd, relativePath: "" }
            : yield* workspacePaths
                .resolveRelativePathWithinRoot({
                  workspaceRoot: normalizedCwd,
                  relativePath: directoryPath,
                })
                .pipe(Effect.mapError(toError));
        const isSameOrInside = (parent: string, child: string) => {
          const relativeChild = path.relative(parent, child);
          return (
            relativeChild !== ".." &&
            !relativeChild.startsWith(`..${path.sep}`) &&
            !path.isAbsolute(relativeChild)
          );
        };
        // A link may lead into another known workspace, as a worktree thread of a plain project
        // folder links the folder's non-repository entries back to the project.
        const { root, directory } = yield* Effect.tryPromise({
          try: async () => ({
            root: await NodeFSP.realpath(normalizedCwd),
            directory: await NodeFSP.realpath(target.absolutePath),
          }),
          catch: toError,
        });
        const relative = path.relative(root, directory);
        const directoryOutsideRoot = !isSameOrInside(root, directory);
        if (
          (directoryOutsideRoot ? directory : relative).split(path.sep).includes(".git") ||
          target.relativePath.split("/").includes(".git") ||
          (directoryOutsideRoot && !(yield* knownWorkspaces.contains(directory)))
        ) {
          return yield* toError(
            new Error("Directory must be inside a known workspace and outside .git."),
          );
        }
        const listed = yield* Effect.tryPromise({
          try: async () => {
            const children = await NodeFSP.readdir(directory, { withFileTypes: true });
            // Reject canonical ancestors so "Expand all folders" cannot follow a cycle.
            let visitedFolders: Promise<ReadonlyArray<string>> | undefined;
            const loadVisitedFolders = () =>
              (visitedFolders ??= (async () => {
                const folders = [root];
                let current = normalizedCwd;
                for (const segment of target.relativePath.split("/").filter(Boolean)) {
                  current = path.join(current, segment);
                  folders.push(await NodeFSP.realpath(current));
                }
                return folders;
              })());
            /** A link resolving outside the root carries its target, checked once listing ends. */
            type ChildKind = { readonly kind: ProjectEntry["kind"]; readonly outsideRoot?: string };
            const resolveSymlinkKind = async (name: string): Promise<ChildKind | undefined> => {
              const resolved = await NodeFSP.realpath(path.join(directory, name)).catch(
                () => undefined,
              );
              if (resolved === undefined) return undefined;
              const outsideRoot = !isSameOrInside(root, resolved);
              if (
                (outsideRoot ? resolved : path.relative(root, resolved))
                  .split(path.sep)
                  .includes(".git")
              ) {
                return undefined;
              }
              const stat = await NodeFSP.stat(resolved).catch(() => undefined);
              let kind: ProjectEntry["kind"];
              if (stat?.isFile()) {
                kind = "file";
              } else {
                if (!stat?.isDirectory()) return undefined;
                const folders = await loadVisitedFolders();
                if (folders.some((folder) => isSameOrInside(resolved, folder))) return undefined;
                kind = "directory";
              }
              return outsideRoot ? { kind, outsideRoot: resolved } : { kind };
            };
            // Bound filesystem work for directories such as pnpm node_modules.
            const kinds: Array<ChildKind | undefined> = [];
            for (let offset = 0; offset < children.length; offset += SYMLINK_RESOLVE_BATCH_SIZE) {
              kinds.push(
                ...(await Promise.all(
                  children
                    .slice(offset, offset + SYMLINK_RESOLVE_BATCH_SIZE)
                    .map(async (child): Promise<ChildKind | undefined> => {
                      if (child.name === ".git") return undefined;
                      if (child.isDirectory()) return { kind: "directory" };
                      if (child.isFile()) return { kind: "file" };
                      return child.isSymbolicLink() ? resolveSymlinkKind(child.name) : undefined;
                    }),
                )),
              );
            }
            const nestedGitRoots: Array<string> = [];
            const segments = target.relativePath.split("/").filter(Boolean);
            for (let index = 1; index <= segments.length; index += 1) {
              const candidate = segments.slice(0, index).join("/");
              const dotGit = await NodeFSP.lstat(path.join(normalizedCwd, candidate, ".git")).catch(
                () => null,
              );
              if (dotGit) nestedGitRoots.push(candidate);
            }
            return {
              nestedGitRoots,
              entries: children.flatMap((child, index) => {
                const childKind = kinds[index];
                if (childKind === undefined) return [];
                return [
                  {
                    entry: {
                      path: target.relativePath
                        ? `${target.relativePath}/${child.name}`
                        : child.name,
                      kind: childKind.kind,
                    } satisfies ProjectEntry,
                    outsideRoot: childKind.outsideRoot,
                  },
                ];
              }),
            };
          },
          catch: toError,
        });
        const nestedGitRoots = listed.nestedGitRoots;
        const entries = (yield* Effect.forEach(
          listed.entries,
          ({ entry, outsideRoot }) =>
            outsideRoot === undefined
              ? Effect.succeed(entry)
              : knownWorkspaces
                  .contains(outsideRoot)
                  .pipe(Effect.map((known) => (known ? entry : undefined))),
          { concurrency: 4 },
        )).filter((entry) => entry !== undefined);
        // Git refuses to classify paths beyond a symbolic link.
        const throughSymlink = relative !== target.relativePath.split("/").join(path.sep);
        let gitRoot = "";
        let gitPrefix = "";
        // stdin avoids argument limits; ignore classification is optional without git/repositories.
        // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
        const checkIgnore = (paths: ReadonlyArray<string>) =>
          vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: ["-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"],
              cwd: path.join(normalizedCwd, gitRoot),
              stdin: `${paths.map((entryPath) => `./${entryPath.slice(gitPrefix.length)}`).join("\0")}\0`,
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
        // Git refuses paths inside a submodule (128) but still answers for nested clones.
        for (const nestedGitRoot of nestedGitRoots) {
          if ((yield* checkIgnore([`${nestedGitRoot}/.git`]))?.exitCode !== 128) continue;
          gitRoot = nestedGitRoot;
          gitPrefix = `${gitRoot}/`;
        }
        const directoryGitPath = target.relativePath.slice(gitPrefix.length);
        // Check ignored folders once to avoid child index lookups; exit 0 guarantees no tracked descendants.
        // Symlinks and glob characters still need per-child checks.
        if (
          entries.length > IGNORE_CHECK_CHUNK_SIZE &&
          directoryGitPath !== "" &&
          !throughSymlink &&
          !/[*?[\\]/.test(directoryGitPath) &&
          (yield* checkIgnore([target.relativePath]))?.exitCode === 0
        ) {
          return {
            entries: entries.map((entry) => ({ ...entry, ignored: true })),
            truncated: false,
          };
        }
        const ignored = new Set<string>();
        for (let offset = 0; offset < entries.length; offset += IGNORE_CHECK_CHUNK_SIZE) {
          const result = yield* checkIgnore(
            entries.slice(offset, offset + IGNORE_CHECK_CHUNK_SIZE).map((entry) => entry.path),
          );
          if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) break;
          for (const ignoredPath of result.stdout.split("\0")) {
            ignored.add(gitPrefix + ignoredPath.replace(/^\.\//, ""));
          }
        }
        return {
          entries: entries.map((entry) =>
            ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
          ),
          truncated: false,
        };
      }
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.list();
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
    },
  );

  const listIgnoredFiles: WorkspaceEntries["Service"]["listIgnoredFiles"] = Effect.fn(
    "WorkspaceEntries.listIgnoredFiles",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    // `--directory` reports a folder holding nothing but ignored files as one
    // `name/` entry, which is how `node_modules` and build output drop out.
    const result = yield* vcsProcess
      .run({
        operation: "WorkspaceEntries.listIgnoredFiles",
        command: "git",
        args: [
          "-c",
          "core.fsmonitor=false",
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "-z",
        ],
        cwd: normalizedCwd,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 4 * 1024 * 1024,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!result || result.exitCode !== 0) return { files: [], truncated: false };
    // Filter before the cap so files sorting past it stay reachable by search.
    const query = input.query?.toLowerCase() ?? "";
    const paths = result.stdout
      .split("\0")
      .filter(
        (entry) => entry.length > 0 && !entry.endsWith("/") && entry.toLowerCase().includes(query),
      )
      .toSorted();
    const files = yield* Effect.promise(() =>
      Promise.all(
        paths.slice(0, IGNORED_FILES_LIMIT).map(async (relativePath) => {
          // lstat: a symlink usually points outside the workspace, where reads refuse to go.
          const stat = await NodeFSP.lstat(path.join(normalizedCwd, relativePath)).catch(
            () => null,
          );
          return stat?.isFile() ? { path: relativePath, byteLength: stat.size } : null;
        }),
      ),
    );
    return {
      files: files.filter((file) => file !== null),
      truncated: paths.length > IGNORED_FILES_LIMIT,
    };
  });

  return WorkspaceEntries.of({ browse, list, listIgnoredFiles, refresh, search, searchContents });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
  Layer.provide(VcsProcess.layer),
);
