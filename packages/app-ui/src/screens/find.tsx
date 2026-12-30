import { useRef, useState } from "react";
import type { HistorySource } from "@traice/domain";

import { post, upload } from "../api";
import { useAction, useOverview } from "../state";
import { Badge, Button, Notice, OutsideLink, Problem, Row, Section } from "../ui";
import { number, plural, TOOL_NAMES } from "../words";

const FOLDER_TOOLS = ["claude-code", "codex", "opencode"] as const satisfies readonly HistorySource[];

export function ScanSummary() {
  const { data: { chats, scan } } = useOverview();
  const { error, isBusy, run } = useAction();
  return (
    <Section
      action={
        <Button busyLabel="Looking…" isBusy={isBusy || scan.isRunning} onClick={() => void run(() => post("/scan"))}>
          Look again
        </Button>
      }
      description="Traicer looks in the folders where these tools keep their chats. It only reads them."
      isFlush
      title="Coding tools"
    >
      {FOLDER_TOOLS.map((tool) => {
        const count = chats.sources[tool] ?? 0;
        return (
          <Row
            detail={count > 0 ? undefined : scan.isRunning ? "Looking…" : "No chats on this computer"}
            end={count > 0 ? <strong className="count">{number(count)}</strong> : null}
            key={tool}
            title={TOOL_NAMES[tool]}
          />
        );
      })}
      {error ? <div className="section-content"><Problem>{error}</Problem></div> : null}
      {scan.finishedAt && scan.helpers + scan.unreadable > 0 ? (
        <p className="footnote">
          {scan.helpers > 0 ? `${plural(scan.helpers, "chat")} between an agent and its own helpers ${scan.helpers === 1 ? "isn't" : "aren't"} shown. ` : ""}
          {scan.unreadable > 0 ? `${plural(scan.unreadable, "file")} couldn't be read.` : ""}
        </p>
      ) : null}
    </Section>
  );
}

interface Added {
  readonly chats: number;
  readonly ignored: number;
  readonly source?: HistorySource;
}

export function AddFile() {
  const { data: { chats } } = useOverview();
  const input = useRef<HTMLInputElement>(null);
  const [added, setAdded] = useState<Added>();
  const { error, isBusy, run } = useAction();
  const add = (file: File | undefined) => {
    if (!file) return;
    setAdded(undefined);
    void run(async () => setAdded(await upload<Added>("/files", file)));
  };
  const known = (chats.sources.chatgpt ?? 0) + (chats.sources.claude ?? 0);
  return (
    <Section
      action={known > 0 ? <Badge>{plural(known, "chat")}</Badge> : null}
      description="These apps don't keep readable chats on your computer, so Traicer can't find them by itself. Ask ChatGPT or Claude for a copy of your data, then add the file here."
      title="ChatGPT and Claude, on the web or in their apps"
    >
      <div
        className="drop"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          if (!isBusy) add(event.dataTransfer.files[0]);
        }}
      >
        <Button busyLabel="Reading the file…" icon="file" isBusy={isBusy} onClick={() => input.current?.click()}>
          Add a file
        </Button>
        <p>Or drop it here. It can be the ZIP you were sent, or the conversations.json inside it.</p>
        <input
          accept=".zip,.json,application/zip,application/json"
          aria-label="Your ChatGPT or Claude data file"
          className="sr-only"
          onChange={(event) => {
            add(event.target.files?.[0]);
            event.target.value = "";
          }}
          ref={input}
          tabIndex={-1}
          type="file"
        />
      </div>
      <Problem>{error}</Problem>
      {added ? (
        <Notice title={`${plural(added.chats, "chat")} added${added.source ? ` from ${TOOL_NAMES[added.source]}` : ""}`} tone="good">
          {added.ignored > 0 ? `${plural(added.ignored, "empty chat")} left out. ` : ""}
          Traicer keeps a locked copy until you close it. If you come back later, add the file again.
        </Notice>
      ) : null}
      <p className="hint">
        How to get your file: <OutsideLink name="chatGptExport">ChatGPT's guide</OutsideLink> or{" "}
        <OutsideLink name="claudeExport">Claude's guide</OutsideLink>.
      </p>
    </Section>
  );
}
