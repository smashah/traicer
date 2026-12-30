import { useState } from "react";

import { post } from "../api";
import { useAction, useOverview } from "../state";
import { Badge, Button, Choices, Empty, LinkButton, Notice, Problem, Progress, Section } from "../ui";
import { number, plural, removedList, removedTotal, sentence } from "../words";
import { ChatList } from "./choose";

const NOT_PERFECT =
  "Traicer looks for things like keys, passwords and email addresses. It can miss some, and it doesn't know which names or facts are private. Open a few chats and check them yourself.";

/** Runs the same clean-up a save does, and shows what it took out before anything is saved. */
export function Review() {
  const { data: { chats, check, removedFromSelected } } = useOverview();
  const { error, isBusy, run } = useAction();
  const [shown, setShown] = useState<"all" | "flagged">("all");
  const [version, setVersion] = useState(0);
  const waiting = chats.selected - chats.selectedChecked;
  const isRunning = check.state === "running";
  const removed = removedList(removedFromSelected);
  const start = () => void run(() => post("/check", { action: "start" }));

  if (chats.selected === 0) {
    return (
      <Empty action={<LinkButton href="#/chats">Choose chats</LinkButton>} icon="chat" title="No chats chosen">
        Choose the chats you might want to sell, then check them here.
      </Empty>
    );
  }
  return (
    <div className="stack">
      {isRunning ? (
        <Section>
          <div className="job" role="status">
            <div>
              <strong>Checking {number(Math.min(check.done + 1, check.total))} of {number(check.total)}</strong>
              <p>You can open chats while this runs.</p>
            </div>
            <Button icon="pause" onClick={() => void run(() => post("/check", { action: "stop" }))}>Pause</Button>
          </div>
          <Progress label="Chats checked" max={check.total} value={check.done} />
        </Section>
      ) : waiting > 0 ? (
        <Notice
          action={<Button isBusy={isBusy} kind="primary" onClick={start}>{chats.selectedChecked > 0 ? "Check the rest" : `Check ${plural(chats.selected, "chat")}`}</Button>}
          title={`${plural(waiting, "chosen chat")} ${waiting === 1 ? "hasn't" : "haven't"} been checked`}
        >
          Traicer reads each one here, on your computer, and shows you what it takes out.
        </Notice>
      ) : null}
      <Problem>{error}</Problem>
      {chats.selectedChecked > 0 ? (
        <Section description={NOT_PERFECT} title={`${number(removedTotal(removedFromSelected))} things taken out of ${plural(chats.selectedChecked, "chat")}`}>
          {removed.length > 0 ? (
            <ul className="tally">
              {removed.map(({ count, name }) => <li key={name}><strong>{number(count)}</strong> {name}</li>)}
            </ul>
          ) : <p>Traicer found nothing to take out.</p>}
          {check.empty > 0 ? <p className="hint">{sentence(plural(check.empty, "chat"))} had no answer from the AI, so {check.empty === 1 ? "it was" : "they were"} skipped.</p> : null}
        </Section>
      ) : null}
      <Section
        action={chats.flagged > 0 ? <Badge tone="warning">{plural(chats.flagged, "chat")} to look at</Badge> : null}
        description="Open a chat to see it before and after."
        isFlush
        title="Your chosen chats"
      >
        {chats.flagged > 0 ? (
          <div className="toolbar inside">
            <Choices
              label="Show"
              onChange={setShown}
              options={[{ label: "All", value: "all" }, { label: `Look at these first (${number(chats.flagged)})`, value: "flagged" }]}
              value={shown}
            />
          </div>
        ) : null}
        <ChatList
          filter={{ choice: "selected", ...(shown === "flagged" && chats.flagged > 0 ? { flagged: true } : {}) }}
          from="review"
          onChange={() => setVersion((value) => value + 1)}
          showProject
          // Rows show their result as each check finishes.
          version={version + chats.selectedChecked}
        />
      </Section>
    </div>
  );
}
