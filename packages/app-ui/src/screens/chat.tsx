import type { ChatPreview, PreviewMessage, Segment } from "@traice/local-app/contract";
import { useEffect, useRef, useState } from "react";

import { get, messageOf, post } from "../api";
import { Redactions } from "../redactions";
import { address, useAction, useLoad, usePlace } from "../state";
import { Badge, Button, CheckBox, Choices, Empty, Failed, LinkButton, Notice, Page, Problem, Section, Skeleton } from "../ui";
import {
  days,
  FAILURES,
  folderName,
  number,
  plural,
  removedName,
  removedTotal,
  sentence,
  toolName,
  WARNINGS,
} from "../words";
import { canChoose, ChatStatusBadge } from "./choose";

const PAGE = 40;
const ROLES: Readonly<Record<PreviewMessage["role"], string>> = {
  assistant: "AI",
  tool: "Result",
  tool_call: "AI used",
  user: "You",
};

/** Chat text is only ever drawn as text, so nothing in a chat can act on this page. */
function Text({ side, segments }: { readonly segments: readonly Segment[]; readonly side: "after" | "before" }) {
  return (
    <div className="chat-text">
      {segments.map((segment, index) => {
        if (!segment.kind) return <span key={index}>{segment.text}</span>;
        const name = removedName(segment.kind);
        return side === "before" ? (
          <del key={index}><span className="sr-only">Taken out: </span>{segment.text}<span className="sr-only"> (end)</span></del>
        ) : (
          <mark key={index} title={segment.text}>{sentence(name)} removed</mark>
        );
      })}
    </div>
  );
}

function Message({ chatKey, message, view }: { readonly chatKey: string; readonly message: PreviewMessage; readonly view: View }) {
  const [whole, setWhole] = useState<PreviewMessage>();
  const [error, setError] = useState<string>();
  const shown = whole ?? message;
  const isChanged = removedTotal(shown.removed) > 0;
  const label = `${ROLES[shown.role]}${shown.name ? ` ${shown.name}` : ""}`;
  return (
    <article aria-label={label} className={`message ${shown.role}`}>
      <header><strong>{label}</strong>{isChanged ? <Badge tone="info">{number(removedTotal(shown.removed))} removed</Badge> : null}</header>
      {isChanged ? (
        <div className={`compare ${view}`}>
          <section aria-label="Before"><h3>Before</h3><Text segments={shown.before} side="before" /></section>
          <section aria-label="After"><h3>After</h3><Text segments={shown.after} side="after" /></section>
        </div>
      ) : <Text segments={shown.after} side="after" />}
      {shown.isShortened ? (
        <button
          className="text-link"
          onClick={() => {
            setError(undefined);
            get<PreviewMessage>(`/chats/${chatKey}/messages/${message.index}`).then(setWhole, (problem: unknown) => setError(messageOf(problem)));
          }}
          type="button"
        >
          Show all of this message
        </button>
      ) : null}
      {error ? <p className="row-error" role="alert">{error}</p> : null}
    </article>
  );
}

type View = "after" | "before" | "both";

function Messages({ chatKey, first, onlyChanged, view }: {
  readonly chatKey: string;
  readonly first: ChatPreview;
  readonly onlyChanged: boolean;
  readonly view: View;
}) {
  const [messages, setMessages] = useState(first.messages);
  const [error, setError] = useState<string>();
  const [isLoading, setIsLoading] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const total = onlyChanged ? first.changed : first.total;
  const hasMore = messages.length < total;
  const more = async () => {
    setIsLoading(true);
    setError(undefined);
    try {
      const next = await get<ChatPreview>(`/chats/${chatKey}/preview?from=${messages.length}&count=${PAGE}${onlyChanged ? "&changed=yes" : ""}`);
      setMessages((now) => [...now, ...next.messages.filter(({ index }) => index > (now.at(-1)?.index ?? -1))]);
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setIsLoading(false);
    }
  };
  const latest = useRef(more);
  latest.current = more;
  useEffect(() => {
    if (!hasMore || isLoading || error || !end.current) return;
    const watcher = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void latest.current();
    }, { rootMargin: "800px" });
    watcher.observe(end.current);
    return () => watcher.disconnect();
  }, [hasMore, isLoading, error]);
  return (
    <div className="messages" data-agent-hidden="">
      {messages.map((message) => <Message chatKey={chatKey} key={message.index} message={message} view={view} />)}
      <Problem>{error}</Problem>
      {hasMore ? <div className="more" ref={end}><Button busyLabel="Loading…" isBusy={isLoading} onClick={() => void more()}>Show more</Button></div> : null}
    </div>
  );
}

function Words({ onChange, preview }: { readonly onChange: () => void; readonly preview: ChatPreview }) {
  const [word, setWord] = useState("");
  const [isEverywhere, setIsEverywhere] = useState(true);
  const { error, isBusy, run } = useAction();
  const { chatKey } = preview.chat;
  const change = async (kind: "add" | "remove", text: string, key?: string) => {
    if (!await run(() => post("/words", { change: kind, word: text, ...(key ? { chatKey: key } : {}) }))) return;
    if (kind === "add") setWord("");
    onChange();
  };
  const all = [
    ...preview.words.everywhere.map((text) => ({ key: undefined, text })),
    ...preview.words.here.map((text) => ({ key: chatKey, text })),
  ];
  return (
    <Section description="Such as a client's name, a project's name or an address. Traicer takes it out wherever it appears, in capitals or not." title="Take out something else">
      <form
        className="inline-form"
        onSubmit={(event) => {
          event.preventDefault();
          void change("add", word, isEverywhere ? undefined : chatKey);
        }}
      >
        <input aria-label="Words to take out" autoComplete="off" maxLength={200} onChange={(event) => setWord(event.target.value)} placeholder="Type the words" value={word} />
        <Button disabled={word.trim().length < 2} isBusy={isBusy} type="submit">Take out</Button>
      </form>
      <CheckBox checked={isEverywhere} onChange={setIsEverywhere}>Take it out of every chat, not only this one</CheckBox>
      <Problem>{error}</Problem>
      {all.length > 0 ? (
        <ul className="chips">
          {all.map(({ key, text }) => (
            <li key={`${key ?? ""}:${text}`}>
              <span>{text}</span>
              <button className="icon-button" onClick={() => void change("remove", text, key)} type="button">
                <span aria-hidden="true">×</span><span className="sr-only">Stop taking out {text}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </Section>
  );
}

const BACK: Readonly<Record<string, string>> = { chats: "Past chats", review: "Check chats", save: "Save" };

/** One chat, before and after. The original is read from the tool's own file each time and never copied. */
export function Chat() {
  const { query, rest: chatKey } = usePlace();
  const [view, setView] = useState<View>("both");
  const [asked, setAsked] = useState<boolean>();
  const [version, setVersion] = useState(0);
  const { error, isBusy, run } = useAction();
  const from = query.get("from") ?? "chats";
  const back = { href: `#/${from}`, label: BACK[from.split("?")[0]!] ?? "Back" };
  const wantsChanged = asked ?? true;
  const loaded = useLoad(async (signal) => {
    const read = (changed: boolean) => get<ChatPreview>(`/chats/${chatKey}/preview?from=0&count=${PAGE}${changed ? "&changed=yes" : ""}`, signal);
    const preview = await read(wantsChanged);
    // Nothing was taken out, so show the chat itself instead of an empty list.
    if (wantsChanged && asked === undefined && preview.changed === 0) return { onlyChanged: false, preview: await read(false) };
    return { onlyChanged: wantsChanged, preview };
  }, `${chatKey}:${version}:${wantsChanged}`);

  if (loaded.error) return <Page back={back} title="Chat"><Section><Failed onRetry={loaded.reload}>{loaded.error}</Failed></Section></Page>;
  if (!loaded.data) return <Page back={back} description="Reading it and taking out private details…" title="Chat"><Section><Skeleton rows={6} /></Section></Page>;
  const { onlyChanged, preview } = loaded.data;
  const { chat } = preview;
  const refresh = () => setVersion((value) => value + 1);
  const choose = (choice: "selected" | "skipped" | null) =>
    void run(() => post("/chats/choose", { choice, filter: { chatKeys: [chat.chatKey] } })).then(refresh);
  return (
    <Page
      action={canChoose(chat) ? (
        <div className="buttons">
          <Button isBusy={isBusy} onClick={() => choose(chat.choice === "skipped" ? null : "skipped")}>
            {chat.choice === "skipped" ? "Don't skip" : "Skip this chat"}
          </Button>
          <Button isBusy={isBusy} kind={chat.choice === "selected" ? "plain" : "primary"} onClick={() => choose(chat.choice === "selected" ? null : "selected")}>
            {chat.choice === "selected" ? "Chosen. Undo" : "Choose this chat"}
          </Button>
        </div>
      ) : <ChatStatusBadge chat={chat} />}
      back={back}
      description={`${toolName(chat.source)} · ${folderName(chat.project)} · ${days(chat.startedAt, chat.endedAt)} · ${preview.model}`}
      title={chat.title ?? "Chat without a title"}
    >
      <Problem>{error}</Problem>
      {chat.status === "saved" ? (
        <Notice
          action={<LinkButton href={address("saved", { rest: chat.traceId ?? "" })}>{chat.traceId ? "View saved copy" : "View saved chats"}</LinkButton>}
          title="You’re previewing the local chat"
        >
          This preview uses your current redaction rules. Changes here won’t update the copy in your storage.
        </Notice>
      ) : null}
      {chat.failureCode ? <Notice tone="warning">{FAILURES[chat.failureCode] ?? "This chat wasn't saved."}.</Notice> : null}
      {chat.warnings && chat.warnings.length > 0 ? (
        <Notice title="Read this one before you choose it" tone="warning">
          <ul>{chat.warnings.map((warning) => <li key={warning}>{WARNINGS[warning] ?? "It may hold private details."}</li>)}</ul>
        </Notice>
      ) : null}
      <div className="chat-layout">
        <div className="chat-main">
          <div className="toolbar">
            <Choices label="Messages" onChange={(value) => setAsked(value === "changed")} options={[{ label: `Changed (${number(preview.changed)})`, value: "changed" }, { label: `Whole chat (${number(preview.total)})`, value: "all" }]} value={onlyChanged ? "changed" : "all"} />
            <Choices label="Version" onChange={setView} options={[{ label: "Both", value: "both" }, { label: "Before", value: "before" }, { label: "After", value: "after" }]} value={view} />
          </div>
          {preview.messages.length === 0 ? (
            <Section><Empty icon="check" title="Nothing was taken out of this chat">Look at the whole chat to be sure that's right.</Empty></Section>
          ) : <Messages chatKey={chatKey} first={preview} key={`${version}:${onlyChanged}`} onlyChanged={onlyChanged} view={view} />}
        </div>
        <aside className="chat-side">
          <Redactions counts={preview.removed}>
            {preview.heldBack > 0 ? (
              <p className="hint">{sentence(plural(preview.heldBack, "instruction file, note or skill list", "instruction files, notes and skill lists"))} kept out of the chat.</p>
            ) : null}
            {preview.picturesLeftOut > 0 ? (
              <p className="hint">{sentence(plural(preview.picturesLeftOut, "picture or file", "pictures and files"))} left out, because Traicer can't check inside them.</p>
            ) : null}
          </Redactions>
          <Words onChange={refresh} preview={preview} />
        </aside>
      </div>
    </Page>
  );
}
