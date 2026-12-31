import { useState } from "react";

import { post } from "../api";
import { Redactions } from "../redactions";
import { address, go, useAction, useOverview, usePlace } from "../state";
import { Button, Choices, Empty, Icon, LinkButton, Page, Problem, Progress } from "../ui";
import { number, plural } from "../words";
import { ChatList } from "./choose";

function CheckProgress({ onContinue }: { readonly onContinue: () => void }) {
  const { data: { chats, check } } = useOverview();
  const { error, isBusy, run } = useAction();
  const waiting = chats.selected - chats.selectedChecked;
  const running = check.state === "running";
  const complete = !running && waiting === 0;
  const paused = check.state === "paused" && !complete;
  const processed = running ? check.done : chats.selectedChecked;
  const total = running ? Math.max(check.done, check.total) : chats.selected;
  const percent = total ? Math.floor(processed * 100 / total) : 0;
  const toggle = () => void run(() => post("/check", { action: running ? "stop" : "start" }));
  const title = running ? "Checking chats" : complete ? "Check complete" : paused ? "Check paused" : "Privacy check";

  return (
    <div className={`check-progress${complete ? " complete" : ""}`}>
      <div className="check-summary">
        <span className="check-symbol"><Icon name={complete ? "check" : paused ? "pause" : "shield"} /></span>
        <div>
          <h2 aria-live="polite">{title}</h2>
          <p>{running
            ? `${number(processed)} of ${number(total)} processed`
            : complete ? `${plural(chats.selectedChecked, "chat")} checked`
            : `${plural(waiting, "chat")} left to check`}</p>
        </div>
        {complete ? (
          <Button icon="arrow" kind="primary" onClick={onContinue}>See potential earnings</Button>
        ) : (
          <Button icon={running ? "pause" : "play"} isBusy={isBusy} kind={running ? "plain" : "primary"} onClick={toggle}>
            {running ? "Pause" : paused ? "Resume" : "Check chats"}
          </Button>
        )}
      </div>
      {!complete ? (
        <div className="check-meter">
          <Progress label={running ? "Chats processed this run" : "Selected chats checked"} max={total} value={processed} />
          <strong>{percent}%</strong>
        </div>
      ) : null}
      {check.empty > 0 ? <p className="hint">{number(check.empty)} skipped because the AI didn’t reply.</p> : null}
      <Problem>{error}</Problem>
    </div>
  );
}

export function Review({ onContinue }: { readonly onContinue?: () => void }) {
  const { data: { chats, check, removedFromSelected } } = useOverview();
  const { query } = usePlace();
  const flagged = query.get("show") === "flagged" && chats.flagged > 0;
  const [version, setVersion] = useState(0);
  const next = onContinue ?? (() => go(address("earnings")));
  return (
    <Page
      {...(onContinue ? {} : { back: { href: "#/chats", label: "Past chats" } })}
      description="Check for names and private details Traicer may have missed. Nothing has been saved yet."
      title="Review private details"
    >
      {chats.selected === 0 ? (
        <Empty action={<LinkButton href="#/chats">Choose chats</LinkButton>} icon="chat" title="No chats selected">
          {check.empty > 0
            ? `Traicer skipped ${plural(check.empty, "chat")} because the AI didn’t reply. Choose other chats to continue.`
            : "Choose the chats you want to check."}
        </Empty>
      ) : (
        <div className="review">
          <CheckProgress onContinue={next} />
          <div className="review-results">
            {chats.selectedChecked > 0 ? (
              <Redactions checked={chats.selectedChecked} counts={removedFromSelected} />
            ) : null}
            <section className="section review-chats" aria-label="Selected chats">
              <header>
                {chats.flagged > 0 ? (
                  <Choices
                    label="Filter selected chats"
                    onChange={(value) => go(value === "flagged" ? "#/review?show=flagged" : "#/review")}
                    options={[
                      { label: <>All chats <span className="filter-count">{number(chats.selected)}</span></>, value: "all" },
                      { label: <>Flagged <span className="filter-count flagged">{number(chats.flagged)}</span></>, value: "flagged" },
                    ]}
                    value={flagged ? "flagged" : "all"}
                  />
                ) : <h2>{plural(chats.selected, "selected chat")}</h2>}
                <p className="hint">{flagged ? "Check these chats for sensitive details before saving." : "Open a chat to compare it before and after removal."}</p>
              </header>
              <ChatList
                filter={{ choice: "selected", ...(flagged ? { flagged: true } : {}) }}
                from={flagged ? "review?show=flagged" : "review"}
                onChange={() => setVersion((value) => value + 1)}
                showProject
                version={`${version}:${chats.selectedChecked}:${chats.selected}:${chats.flagged}`}
              />
            </section>
          </div>
        </div>
      )}
    </Page>
  );
}
