import type { SavedChange, SavedComparison, SavedTrace, SavedTracePage, SavedTraceView } from "@traice/local-app/contract";
import { memo, useMemo, useState } from "react";

import { get, messageOf, post } from "../api";
import { Redactions } from "../redactions";
import { address, go, useAction, useLoad, useOverview, usePlace } from "../state";
import { Badge, Button, Choices, Dialog, Empty, Failed, LinkButton, Notice, Page, Problem, Section, Skeleton } from "../ui";
import { folderName, moment, number, plural, removedTotal, toolName } from "../words";

const PAGE = 50;
const MESSAGE_PAGE = 40;
const ROLES = { assistant: "AI", tool: "Result", tool_call: "AI used", user: "You" } as const;
type Origin = "all" | SavedTrace["provenance"];

/** Never shows an imported chat as recorded live: a file on disk could have been changed. */
export function OriginBadge({ provenance }: { readonly provenance: SavedTrace["provenance"] }) {
  return provenance === "imported_transcript"
    ? <Badge>Imported from history</Badge>
    : <Badge tone="good">Recorded live</Badge>;
}

const TRACE_STATE: Readonly<Record<string, string>> = {
  encrypted: "In your storage",
  failed: "Not saved",
  manifest_pending: "In your storage",
  observed: "Saving",
};

function useSavedPage() {
  const { query } = usePlace();
  const filter = query.get("origin");
  const origin: Origin = filter === "imported_transcript" || filter === "provider_exchange" ? filter : "all";
  const requested = Number(query.get("offset"));
  const offset = Number.isSafeInteger(requested) && requested > 0 && requested % PAGE === 0 ? requested : 0;
  const href = (source: Origin, start: number, id?: string) => address("saved", {
    query: {
      ...(query.get("from") === "save" ? { from: "save" } : {}),
      ...(source !== "all" ? { origin: source } : {}),
      ...(start ? { offset: String(start) } : {}),
    },
    ...(id ? { rest: id } : {}),
  });
  return { href, offset, origin };
}

export function SavedTraces() {
  const { data: { traces } } = useOverview();
  const { origin, offset: requested, href } = useSavedPage();
  const saved = traces.imported_transcript + traces.provider_exchange;
  const total = origin === "all" ? saved : traces[origin];
  const offset = Math.min(requested, Math.max(0, Math.ceil(total / PAGE) - 1) * PAGE);
  // Keep the page steady during an import. Newly saved chats can arrive every second.
  const list = useLoad(
    (signal) => get<SavedTracePage>(`/traces?limit=${PAGE}&offset=${offset}${origin === "all" ? "" : `&provenance=${origin}`}`, signal),
    `${origin}:${offset}:${total > 0}`,
    "Traicer couldn’t load the list of saved chats on this computer. Try loading the list again."
  );
  if (saved === 0) {
    return (
      <Section>
        <Empty action={<LinkButton href="#/chats">Choose past chats</LinkButton>} icon="archive" title="Nothing saved yet">
          Chats you save, and sessions you record, are listed here.
        </Empty>
      </Section>
    );
  }
  return (
    <div className="stack">
      <div className="toolbar">
        <Choices<Origin>
          label="Where they came from"
          onChange={(value) => go(href(value, 0))}
          options={[
            { label: "All", value: "all" },
            { label: `Imported (${number(traces.imported_transcript)})`, value: "imported_transcript" },
            { label: `Recorded live (${number(traces.provider_exchange)})`, value: "provider_exchange" },
          ]}
          value={origin}
        />
        <div className="toolbar-end">
          <Button onClick={list.reload}>
            {list.data && total > list.data.total ? `Refresh · ${number(total - list.data.total)} new` : "Refresh list"}
          </Button>
        </div>
      </div>
      <Section isFlush>
        {list.error ? <Failed onRetry={list.reload}>{list.error}</Failed> : list.data ? (
          <>
            {list.data.traces.length === 0 ? <Empty icon="archive" title="No chats in this view">Choose All to see everything you’ve saved.</Empty> : null}
            {list.data.traces.map((trace) => (
              <div className="row trace" key={trace.traceId}>
                <a className="row-link" href={href(origin, offset, trace.traceId)}>
                  <span className="row-text" data-agent-hidden="">
                    <span className="row-title">{trace.title ?? toolName(trace.client)}</span>
                    <span className="row-detail">
                      {trace.title ? `${toolName(trace.client)} · ` : ""}{trace.project ? `${folderName(trace.project)} · ` : ""}
                      {moment(trace.capturedAt)} · {trace.isOnTraice ? "In your storage, summary sent" : TRACE_STATE[trace.state] ?? "In your storage"}
                    </span>
                  </span>
                  <span className="row-badges"><OriginBadge provenance={trace.provenance} /></span>
                </a>
              </div>
            ))}
            {list.data.total > PAGE ? (
              <div className="pager">
                <Button disabled={offset === 0} onClick={() => go(href(origin, offset - PAGE))}>Newer</Button>
                <span>{number(offset + 1)} to {number(Math.min(offset + PAGE, list.data.total))} of {number(list.data.total)}</span>
                <Button disabled={offset + PAGE >= list.data.total} onClick={() => go(href(origin, offset + PAGE))}>Older</Button>
              </div>
            ) : null}
          </>
        ) : <Skeleton />}
      </Section>
    </div>
  );
}

function Messages({ trace, changes }: { readonly trace: SavedTraceView; readonly changes?: readonly SavedChange[] }) {
  const [limit, setLimit] = useState(MESSAGE_PAGE);
  const [changedOnly, setChangedOnly] = useState(false);
  const byIndex = useMemo(() => new Map(changes?.map((change) => [change.index, change] as const)), [changes]);
  const total = changedOnly && changes ? changes.length : trace.messages.length;
  return (
    <div className="messages" data-agent-hidden="">
      {changes?.length ? (
        <div className="toolbar">
          <Choices
            label="Messages to compare"
            onChange={(value) => { setChangedOnly(value === "changes"); setLimit(MESSAGE_PAGE); }}
            options={[
              { label: `All messages (${number(trace.messages.length)})`, value: "all" },
              { label: `Changed (${number(changes.length)})`, value: "changes" },
            ]}
            value={changedOnly ? "changes" : "all"}
          />
        </div>
      ) : null}
      {Array.from({ length: Math.min(limit, total) }, (_, position) => {
        const index = changedOnly && changes ? changes[position]!.index : position;
        const message = trace.messages[index]!;
        const edit = byIndex.get(index);
        return (
          <article className={`message ${message.role}`} key={index}>
            <header>
              <strong>{ROLES[message.role]}{message.name ? ` ${message.name}` : ""}</strong>
              {changes ? <span>{edit ? "Changed" : "Unchanged"}</span> : null}
            </header>
            {edit ? (
              <div className="compare both">
                <section aria-label="Original on this computer">
                  <h3>Before · Current local original</h3>
                  <div className="chat-text">{edit.before.map((part, i) => part.kind ? <del key={i}>{part.text}</del> : part.text)}</div>
                </section>
                <section aria-label="Saved copy">
                  <h3>After · Saved copy</h3>
                  <div className="chat-text">{edit.after.map((part, i) => part.kind ? <mark key={i}>{part.text}</mark> : part.text)}</div>
                </section>
              </div>
            ) : <div className="chat-text">{message.text}</div>}
          </article>
        );
      })}
      {limit < total ? (
        <div className="more">
          <Button onClick={() => setLimit((value) => value + MESSAGE_PAGE)}>
            Show {number(Math.min(MESSAGE_PAGE, total - limit))} more · {number(total - limit)} left
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Unmounting this view releases the original text and cancels any pending read. */
function Comparison({ trace, traceId }: { readonly trace: SavedTraceView; readonly traceId: string }) {
  const { data, error, reload } = useLoad(
    (signal) => get<SavedComparison>(`/traces/${traceId}/compare`, signal),
    traceId,
    "Traicer couldn’t compare the two copies. Your saved chat is still available below."
  );
  return (
    <>
      {error || (data && data.status !== "available") ? (
        <Notice action={<Button onClick={reload}>Check again</Button>} title="Only the saved copy is available" tone="warning">
          {error ?? (data?.status === "changed"
            ? "The original chat or your privacy settings may have changed. Traicer can’t match the messages to this saved copy."
            : "Traicer couldn’t find or read the original on this computer. If you imported an export, add the same file again.")}
        </Notice>
      ) : !data ? <p role="status">Matching the original on this computer to your saved chat…</p>
        : <p role="status">{data.changes.length ? "Changed messages show both versions. Unchanged messages appear once." : "The message text matches your saved copy."}</p>}
      <Messages trace={trace} {...(data?.status === "available" ? { changes: data.changes } : {})} />
    </>
  );
}

const Transcript = memo(function Transcript({ trace, traceId }: { readonly trace: SavedTraceView; readonly traceId: string }) {
  const [compare, setCompare] = useState(false);
  const imported = trace.provenance === "imported_transcript";
  return (
    <>
      <div className="split">
        <div>
          <h2>Saved transcript · {plural(trace.messages.length, "message")}</h2>
          <p className="hint">
            {imported
              ? "Comparing shows the original as it is on this computer now, including private details. Your saved copy won’t change."
              : "Traicer recorded this session live. It removed the private details it found before saving and didn’t keep the original."}
          </p>
        </div>
        {imported ? (
          <Button
            aria-pressed={compare}
            data-agent-confirm={compare ? undefined : "Reveals the original chat, including private details"}
            onClick={() => setCompare(!compare)}
          >
            {compare ? "Hide original" : "Compare with original"}
          </Button>
        ) : null}
      </div>
      {compare ? <Comparison trace={trace} traceId={traceId} /> : <Messages trace={trace} />}
    </>
  );
});

export function SavedTraceScreen() {
  const { rest } = usePlace();
  const traceId = encodeURIComponent(rest);
  const { origin, offset, href } = useSavedPage();
  const [isDeleting, setIsDeleting] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const { error, isBusy, run } = useAction();
  const loaded = useLoad((signal) => get<SavedTraceView>(`/traces/${traceId}`, signal), traceId);
  const back = { href: href(origin, offset), label: "Saved traces" };
  const download = async () => {
    setExportError(undefined);
    try {
      const file = new Blob([JSON.stringify(await get<unknown>(`/traces/${traceId}/file`), null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = `${traceId}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    } catch (problem) {
      setExportError(messageOf(problem));
    }
  };
  const remove = (
    <Dialog isOpen={isDeleting} onClose={() => setIsDeleting(false)} title="Delete this trace?">
      <p>It's deleted from your storage for good, and its summary is taken off Traice. The chat in the tool's own history isn't touched.</p>
      <Problem>{error}</Problem>
      <footer>
        <Button onClick={() => setIsDeleting(false)}>Keep it</Button>
        <Button
          busyLabel="Deleting…"
          isBusy={isBusy}
          kind="danger"
          onClick={() => void run(() => post(`/traces/${traceId}/delete`)).then((isDone) => {
            if (isDone) go(back.href);
          })}
        >
          Delete for good
        </Button>
      </footer>
    </Dialog>
  );
  if (loaded.error) {
    return (
      <Page action={<Button icon="trash" onClick={() => setIsDeleting(true)}>Delete</Button>} back={back} title="Saved trace">
        <Section><Failed onRetry={loaded.reload}>{loaded.error}</Failed></Section>{remove}
      </Page>
    );
  }
  if (!loaded.data) return <Page back={back} description="Getting it from your storage and unlocking it…" title="Saved trace"><Section><Skeleton rows={6} /></Section></Page>;
  const trace = loaded.data;
  return (
    <Page
      action={<div className="buttons"><Button onClick={() => void download()}>Download saved copy</Button><Button icon="trash" onClick={() => setIsDeleting(true)}>Delete</Button></div>}
      back={back}
      description={<>{moment(trace.capturedAt)} · {trace.model} <OriginBadge provenance={trace.provenance} /></>}
      title="Saved trace"
    >
      <Problem>{exportError}</Problem>
      {removedTotal(trace.removed) > 0 ? <Redactions counts={trace.removed} /> : null}
      <Transcript trace={trace} traceId={traceId} />
      {remove}
    </Page>
  );
}
