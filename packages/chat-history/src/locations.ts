import { homedir, platform } from "node:os";
import { join } from "node:path";

export interface HistoryPlace {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly system: NodeJS.Platform;
}

export const thisComputer = (): HistoryPlace => ({
  environment: process.env,
  home: homedir(),
  system: platform(),
});

const given = (value: string | undefined): string | undefined => value?.trim() || undefined;

/** Each tool lets people move its folder with a variable, so that comes first. */
export const claudeCodeFolders = ({ environment, home }: HistoryPlace): readonly string[] => {
  const moved = given(environment.CLAUDE_CONFIG_DIR);
  return moved
    ? [join(moved, "projects")]
    : [join(home, ".claude", "projects"), join(given(environment.XDG_CONFIG_HOME) ?? join(home, ".config"), "claude", "projects")];
};

export const codexFolders = ({ environment, home }: HistoryPlace): readonly string[] => {
  const folder = given(environment.CODEX_HOME) ?? join(home, ".codex");
  return [join(folder, "sessions"), join(folder, "archived_sessions")];
};

/** OpenCode uses the same folder on every system, with the usual places as a fallback. */
export const openCodeFolders = ({ environment, home, system }: HistoryPlace): readonly string[] => {
  const moved = given(environment.XDG_DATA_HOME);
  return [
    join(moved ?? join(home, ".local", "share"), "opencode"),
    ...(system === "darwin" ? [join(home, "Library", "Application Support", "opencode")] : []),
    ...(system === "win32"
      ? [
          join(given(environment.LOCALAPPDATA) ?? join(home, "AppData", "Local"), "opencode"),
          join(given(environment.APPDATA) ?? join(home, "AppData", "Roaming"), "opencode"),
        ]
      : []),
  ];
};

/**
 * Coding tools make a copy of a project's folder for each piece of work. Those
 * belong to one project, so they're listed under it.
 */
export const projectFolder = (folder: string): string => {
  const claude = /^(.*?)[/\\]\.claude[/\\]worktrees[/\\]/.exec(`${folder}/`);
  if (claude?.[1]) return claude[1];
  const managed = /^(.*?[/\\]\.(?:t3|codex|cursor|conductor)[/\\]worktrees[/\\][^/\\]+)[/\\]/.exec(`${folder}/`);
  return managed?.[1] ?? folder;
};
