import type { SavedTrace, SavedTracePage, SavedTraceView } from "@traice/local-app/contract";
import { useState } from "react";

import { get, messageOf, post } from "../api";
import { address, useAction, useLoad, useOverview, usePlace } from "../state";
import { Badge, Button, Choices, Dialog, Empty, Failed, LinkButton, Page, Problem, Section, Skeleton } from "../ui";
import { folderName, moment, number, removedList, toolName } from "../words";

const PAGE = 50;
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

export function SavedTraces() {
  const { data: { summaries, traces } } = useOverview();
  const [origin, setOrigin] = useState<Origin>("all");
  const [offset, setOffset] = useState(0);
  const saved = traces.imported_transcript + traces.provider_exchange;
  const list = useLoad(
    (signal) => get<SavedTracePage>(`/traces?limit=${PAGE}&offset=${offset}${origin === "all" ? "" : `&provenance=${origin}`}`, signal),
    `${origin}:${offset}:${saved}:${summaries.sent}`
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
        <Choices
          label="Where they came from"
          onChange={(value) => {
            setOrigin(value);
            setOffset(0);
          }}
          options={[
            { label: "All", value: "all" },
            { label: `Imported (${number(traces.imported_transcript)})`, value: "imported_transcript" },
            { label: `Recorded live (${number(traces.provider_exchange)})`, value: "provider_exchange" },
          ]}
          value={origin}
        />
      </div>
      <Section isFlush>
        {list.error ? <Failed onRetry={list.reload}>{list.error}</Failed> : list.data ? (
          <>
            {list.data.traces.map((trace) => (
              <div className="row trace" key={trace.traceId}>
                <a className="row-link" href={address("saved", { rest: trace.traceId })}>
                  <span className="row-text">
                    <span className="row-title">{trace.project ? `${folderName(trace.project)}, ${toolName(trace.client)}` : toolName(trace.client)}</span>
                    <span className="row-detail">{moment(trace.capturedAt)} · {trace.isOnTraice ? "In your storage, summary sent" : TRACE_STATE[trace.state] ?? "In your storage"}</span>
                  </span>
                  <span className="row-badges"><OriginBadge provenance={trace.provenance} /></span>
                </a>
              </div>
            ))}
            {list.data.total > PAGE ? (
              <div className="pager">
                <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Newer</Button>
                <span>{number(offset + 1)} to {number(Math.min(offset + PAGE, list.data.total))} of {number(list.data.total)}</span>
                <Button disabled={offset + PAGE >= list.data.total} onClick={() => setOffset(offset + PAGE)}>Older</Button>
              </div>
            ) : null}
          </>
        ) : <Skeleton />}
      </Section>
    </div>
  );
}

export function SavedTraceScreen() {
  const { rest: traceId } = usePlace();
  const [isDeleting, setIsDeleting] = useState(false);
  const [exportError, setExportError] = useState<string>();
  const { error, isBusy, run } = useAction();
  const loaded = useLoad((signal) => get<SavedTraceView>(`/traces/${traceId}`, signal), traceId);
  const back = { href: "#/saved", label: "Saved traces" };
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
            if (isDone) location.hash = "#/saved";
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
  const removed = removedList(trace.removed);
  return (
    <Page
      action={<div className="buttons"><Button onClick={() => void download()}>Download</Button><Button icon="trash" onClick={() => setIsDeleting(true)}>Delete</Button></div>}
      back={back}
      description={<>{moment(trace.capturedAt)} · {trace.model} <OriginBadge provenance={trace.provenance} /></>}
      title="Saved trace"
    >
      <Problem>{exportError}</Problem>
      {removed.length > 0 ? (
        <Section title="Taken out before it was saved">
          <ul className="tally">{removed.map(({ count, name }) => <li key={name}><strong>{number(count)}</strong> {name}</li>)}</ul>
        </Section>
      ) : null}
      <div className="messages">
        {trace.messages.slice(0, 300).map((message, index) => (
          <article className={`message ${message.role}`} key={index}>
            <header><strong>{ROLES[message.role]}{message.name ? ` ${message.name}` : ""}</strong></header>
            <div className="chat-text">{message.text.slice(0, 6000)}{message.text.length > 6000 ? "…" : ""}</div>
          </article>
        ))}
        {trace.messages.length > 300 ? <p className="hint">Showing the first 300 of {number(trace.messages.length)} messages. Download it to read the rest.</p> : null}
      </div>
      {remove}
    </Page>
  );
}
