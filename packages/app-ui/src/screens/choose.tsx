import type { ChatFilter, ChatPage, ListedChat, ProjectList, ProjectSummary } from "@traice/local-app/contract";
import { HISTORY_SOURCES, type HistorySource } from "@traice/domain/sources";
import { useCallback, useEffect, useState } from "react";

import { get, post } from "../api";
import { LongList } from "../long-list";
import { address, useAction, useLoad, useOverview, usePlace } from "../state";
import { Badge, Button, CheckBox, Choices, Empty, Failed, Icon, LinkButton, Problem, Select, Skeleton, type Tone } from "../ui";
import {
  day,
  days,
  FAILURES,
  folderName,
  folderPath,
  number,
  plural,
  removedTotal,
  size,
  TOOL_NAMES,
  toolName,
} from "../words";

const DAY_MS = 86_400_000;
const NO_PROJECT = "none";
const PERIODS = [
  { label: "Any date", value: "" },
  { label: "Last 30 days", value: "30" },
  { label: "Last 3 months", value: "91" },
  { label: "Last 12 months", value: "365" },
] as const;

const useRowHeight = (small: number, large: number): number => {
  const [isNarrow, setIsNarrow] = useState(() => matchMedia("(max-width: 767px)").matches);
  useEffect(() => {
    const query = matchMedia("(max-width: 767px)");
    const change = () => setIsNarrow(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return isNarrow ? large : small;
};

const STATUS: Readonly<Record<string, readonly [string, Tone]>> = {
  failed: ["Not saved", "danger"],
  queued: ["Waiting to save", "neutral"],
  recorded: ["Already recorded live", "neutral"],
  saved: ["Saved", "good"],
  saving: ["Saving", "info"],
};

const WARNING_LABELS: Readonly<Record<string, string>> = {
  business_words: "Sensitive terms",
  keys_found: "Keys or passwords",
  many_removals: "Many removals",
  people: "Multiple emails",
};

export function ChatStatusBadge({ chat }: { readonly chat: ListedChat }) {
  const status = STATUS[chat.status];
  if (chat.failureCode) return <Badge tone={chat.failureCode === "empty" ? "neutral" : "danger"}>{FAILURES[chat.failureCode] ?? "Not saved"}</Badge>;
  if (status) return <Badge tone={status[1]}>{status[0]}</Badge>;
  if (chat.choice === "skipped") return <Badge>Skipped</Badge>;
  const first = chat.warnings?.[0];
  if (first && chat.warnings) return (
    <Badge tone="warning">
      {WARNING_LABELS[first] ?? "Flagged"}{chat.warnings.length > 1 ? ` +${chat.warnings.length - 1}` : ""}
    </Badge>
  );
  return null;
}

export const canChoose = (chat: ListedChat): boolean => !["queued", "recorded", "saved", "saving"].includes(chat.status);

function ProjectRow({ isLeftOut, onChange, project, source }: {
  readonly isLeftOut: boolean;
  readonly onChange: () => void;
  readonly project: ProjectSummary;
  readonly source: HistorySource | undefined;
}) {
  const { error, isBusy, run } = useAction();
  const name = folderName(project.project);
  const filter: ChatFilter = { project: project.project, ...(source ? { source } : {}) };
  const change = (work: () => Promise<unknown>) => void run(work).then(onChange);
  const isAll = project.selected > 0 && project.selected >= project.remaining;
  return (
    <div className={`row project ${isLeftOut ? "left-out" : ""}`}>
      <CheckBox
        checked={isAll}
        disabled={isBusy || isLeftOut || project.remaining === 0}
        isMixed={project.selected > 0}
        label={`Choose every chat in ${name}`}
        onChange={(checked) => change(() => post("/chats/choose", { choice: checked ? "selected" : null, filter }))}
      />
      <a className="row-link" href={address("chats", { query: { project: project.project ?? NO_PROJECT, ...(source ? { tool: source } : {}) } })}>
        <span className="row-text">
          <span className="row-title">{name}</span>
          <span className="row-detail path">{project.project ? folderPath(project.project) : project.sources.map(toolName).join(", ")}</span>
          <span className="row-detail">
            {plural(project.chats, "chat")} · {size(project.sizeBytes)} · {days(project.startedAt, project.endedAt)}
            {project.project ? ` · ${project.sources.map(toolName).join(", ")}` : ""}
          </span>
          {error ? <span className="row-error" role="alert">{error}</span> : null}
        </span>
        <span className="row-badges">
          {isLeftOut ? <Badge>Left out</Badge> : null}
          {project.selected > 0 ? <Badge tone="info">{number(project.selected)} chosen</Badge> : null}
          {project.saved > 0 ? <Badge tone="good">{number(project.saved)} saved</Badge> : null}
        </span>
      </a>
      {project.project ? (
        <Button
          aria-label={isLeftOut ? `Allow ${name} again` : `Leave out ${name}`}
          disabled={isBusy}
          kind="quiet"
          onClick={() => change(() => post("/projects/leave-out", { leftOut: !isLeftOut, project: project.project }))}
        >
          {isLeftOut ? "Allow" : "Leave out"}
        </Button>
      ) : null}
    </div>
  );
}

export function ChatRow({ chat, from, onChange, showProject = false }: {
  readonly chat: ListedChat;
  /** Where the chat's own page goes back to. */
  readonly from: string;
  readonly onChange: () => void;
  readonly showProject?: boolean;
}) {
  const { run } = useAction();
  const [wanted, setWanted] = useState<boolean>();
  const title = chat.title ?? "Chat without a title";
  const isChosen = wanted ?? chat.choice === "selected";
  useEffect(() => setWanted(undefined), [chat.choice]);
  const removed = removedTotal(chat.removed);
  return (
    <div className="row chat">
      <CheckBox
        checked={isChosen && canChoose(chat)}
        disabled={!canChoose(chat)}
        label={`Choose ${title}`}
        onChange={(checked) => {
          setWanted(checked);
          void run(() => post("/chats/choose", { choice: checked ? "selected" : null, filter: { chatKeys: [chat.chatKey] } }))
            .then(() => onChange());
        }}
      />
      <a className="row-link" href={address("chat", { query: { from }, rest: chat.chatKey })}>
        <span className="row-text">
          <span className="row-title">{title}</span>
          <span className="row-detail">
            {day(chat.endedAt)} · {toolName(chat.source)} · {size(chat.sizeBytes)}
            {showProject && chat.project ? ` · ${folderName(chat.project)}` : ""}
            {chat.status === "checked" ? ` · ${number(removed)} removed` : ""}
          </span>
        </span>
        <span className="row-badges">
          <ChatStatusBadge chat={chat} />
          {from.startsWith("review") ? <Icon className="row-arrow" name="chevron" /> : null}
        </span>
      </a>
    </div>
  );
}

export function ChatList({ filter, from, onChange, showProject = false, version }: {
  readonly filter: ChatFilter;
  readonly from: string;
  readonly onChange: () => void;
  readonly showProject?: boolean;
  readonly version: number | string;
}) {
  const key = JSON.stringify(filter);
  const rowHeight = useRowHeight(64, 92);
  const first = useLoad((signal) => post<ChatPage>("/chats", { ...filter, limit: 1 }, signal), `${key}:${version}`);
  const [total, setTotal] = useState<{ readonly key: string; readonly value: number }>();
  useEffect(() => {
    if (first.data) setTotal({ key, value: first.data.total });
  }, [first.data, key]);
  if (first.error) return <Failed onRetry={first.reload}>{first.error}</Failed>;
  if (total?.key !== key) return <Skeleton />;
  if (total.value === 0) return <Empty icon="chat" title="No chats here">Try another tool or date.</Empty>;
  return (
    <LongList<ListedChat>
      drawRow={(chat) => <ChatRow chat={chat} from={from} onChange={onChange} showProject={showProject} />}
      keyOf={(chat) => chat.chatKey}
      label="Chats"
      load={async (offset, limit, signal) => (await post<ChatPage>("/chats", { ...filter, limit, offset }, signal)).chats}
      resetKey={key}
      rowHeight={rowHeight}
      total={total.value}
      version={version}
    />
  );
}

/** Pick what might be sold: whole projects, or one chat at a time. Nothing is chosen until the person does it. */
export function Choose() {
  const { query } = usePlace();
  const { data: { chats: totals, scan } } = useOverview();
  const [view, setView] = useState<"chats" | "projects">("projects");
  const [tool, setTool] = useState(query.get("tool") ?? "");
  const [period, setPeriod] = useState("");
  const [version, setVersion] = useState(0);
  const { error, isBusy, run } = useAction();
  const source = HISTORY_SOURCES.find((name) => name === tool);
  const asked = query.get("project");
  const project = asked === null ? undefined : asked === NO_PROJECT ? null : asked;
  const list = useLoad((signal) => get<ProjectList>(`/projects${source ? `?source=${source}` : ""}`, signal), `${source}:${scan.finishedAt}:${totals.total}`);
  const { reload } = list;
  const refresh = useCallback(() => {
    setVersion((value) => value + 1);
    reload();
  }, [reload]);
  // Which day "30 days ago" is only has to be right to the day, so the list doesn't reload as time passes.
  const since = period ? Math.floor(Date.now() / DAY_MS) * DAY_MS - Number(period) * DAY_MS : undefined;
  const filter: ChatFilter = {
    ...(project === undefined ? {} : { project }),
    ...(since === undefined ? {} : { since }),
    ...(source ? { source } : {}),
  };
  const isInProject = project !== undefined;
  const showsChats = isInProject || view === "chats" || period !== "";
  const isLeftOut = typeof project === "string" && (list.data?.leftOut.includes(project) ?? false);
  const choose = (choice: "selected" | null) => void run(() => post("/chats/choose", { choice, filter })).then(refresh);
  const known = (Object.keys(totals.sources) as HistorySource[]).sort();

  if (totals.total === 0) {
    return scan.isRunning
      ? <Skeleton />
      : <Empty icon="search" title="No chats found yet">Look again, or add a file from ChatGPT or Claude.</Empty>;
  }
  return (
    <div className="stack">
      <div className="toolbar">
        {isInProject ? null : (
          <Choices label="Show" onChange={setView} options={[{ label: "Projects", value: "projects" }, { label: "All chats", value: "chats" }]} value={showsChats ? "chats" : view} />
        )}
        <Select label="Tool" onChange={setTool} options={[{ label: "Every tool", value: "" }, ...known.map((name) => ({ label: TOOL_NAMES[name], value: name }))]} value={source ?? ""} />
        <Select
          label="Date"
          onChange={(value) => {
            setPeriod(value);
            if (value) setView("chats");
          }}
          options={PERIODS}
          value={period}
        />
        <span className="toolbar-end">
          <Button disabled={isLeftOut} isBusy={isBusy} onClick={() => choose("selected")}>
            {source || period || isInProject ? "Choose all of these" : "Choose all"}
          </Button>
          <Button disabled={isBusy || totals.selected === 0} kind="quiet" onClick={() => choose(null)}>Choose none</Button>
        </span>
      </div>
      <Problem>{error}</Problem>
      <div className="section">
        {showsChats ? (
          <ChatList filter={filter} from={isInProject ? `chats?${query}` : "chats"} onChange={refresh} showProject={!isInProject} version={version} />
        ) : list.error ? (
          <Failed onRetry={list.reload}>{list.error}</Failed>
        ) : list.data ? (
          <div aria-label="Projects" className="section-rows" role="group">
            {list.data.projects.map((item) => (
              <ProjectRow
                isLeftOut={item.project !== null && list.data!.leftOut.includes(item.project)}
                key={item.project ?? NO_PROJECT}
                onChange={refresh}
                project={item}
                source={source}
              />
            ))}
          </div>
        ) : <Skeleton />}
      </div>
    </div>
  );
}

/** Stays in view while choosing, so the next step is never a scroll away. */
export function ChosenBar({ children, next }: { readonly children?: string; readonly next: { readonly href: string; readonly label: string } }) {
  const { data: { chats } } = useOverview();
  if (chats.selected === 0) return null;
  return (
    <div className="action-bar">
      <p aria-live="polite">
        <strong>{plural(chats.selected, "chat")} chosen</strong>
        <span>{children ?? size(chats.selectedBytes)}</span>
      </p>
      <LinkButton href={next.href} icon="arrow" kind="primary">{next.label}</LinkButton>
    </div>
  );
}
