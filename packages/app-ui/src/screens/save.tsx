import { type ReactNode, useState } from "react";

import { post } from "../api";
import { address, useAction, useOverview, usePlace } from "../state";
import { Button, CheckBox, Empty, LinkButton, Notice, Page, Problem, Progress, Section } from "../ui";
import { moment, number, plural, size } from "../words";
import { ChatList } from "./choose";
import { SavedTraces, SavedTraceScreen } from "./saved";

export function SavedPage() {
  const { query, rest } = usePlace();
  const { data: { isWelcomed, save } } = useOverview();
  if (rest) return <SavedTraceScreen key={rest} />;
  const fromSave = !isWelcomed || query.get("from") === "save";
  return (
    <Page
      {...(fromSave ? { back: { href: "#/save", label: save.state === "idle" ? "Back to results" : "Back to save progress" } } : {})}
      description={<>
        {save.state === "running" ? "Saving continues in the background. " : null}
        Open an imported chat to see what Traicer removed. You can compare both copies if the original is still on this computer.
      </>}
      title="Saved traces"
    >
      <SavedTraces />
    </Page>
  );
}

export function SavePage({ children }: { readonly children?: ReactNode }) {
  const { data: { chats, isWelcomed, save, storage, traces } } = useOverview();
  const active = save.state === "running" || chats.queued > 0;
  const hasResults = chats.selected === 0 && (save.done > 0 || chats.failed > 0 || traces.imported_transcript > 0);
  let title = "Save your chats";
  if (active) title = save.state === "running" ? "Saving your chats" : "Saving paused";
  else if (hasResults) {
    if (chats.failed > 0) title = "Some chats need attention";
    else if (save.saved > 0) title = `${plural(save.saved, "chat")} saved`;
    else title = "Your saved chats";
  }
  return (
    <Page
      {...(isWelcomed ? { back: { href: "#/earnings", label: "Potential earnings" } } : {})}
      description={storage.isConnected && (active || hasResults)
        ? <>Traicer removes the private details it finds and encrypts each chat on this computer before sending it to <strong>{storage.bucket}</strong>{storage.place ? ` on ${storage.place}` : ""}.</>
        : "Review where your chats will go before you confirm."}
      title={title}
    >
      <Save />
      {children}
    </Page>
  );
}

/** Says exactly what the button does and where things go, then does it. */
function Save() {
  const { data: { account, chats, save, storage, summaries, traces } } = useOverview();
  const [isAllowed, setIsAllowed] = useState(false);
  const { error, isBusy, run } = useAction("Traicer couldn’t update this save. Check how many chats are still waiting before trying again.");
  const act = (action: string, more: object = {}) => void run(() => post("/save", { action, ...more }));
  const unchecked = chats.selected - chats.selectedChecked;
  const isWorking = save.state === "running";
  const active = isWorking || chats.queued > 0;
  const hasSaved = traces.imported_transcript + traces.provider_exchange > 0;
  const total = Math.max(save.total, save.done + chats.queued);
  const percent = total > 0 ? Math.floor(save.done * 100 / total) : 0;

  if (!storage.isConnected) return (
    <Notice action={<LinkButton href="#/earnings">See potential earnings</LinkButton>} title="Choose storage before saving">
      Try a price for your checked chats, then choose where to store them.
    </Notice>
  );
  return (
    <div className="stack">
      {active ? (
        <div className="check-progress">
          <div className="job">
            <div>
              <strong className="count" role="status">{number(save.done)} of {plural(total, "chat")} processed</strong>
              {save.startedAt ? <span className="hint"> · Started {moment(save.startedAt)}</span> : null}
              <p>
                {isWorking ? "You can close this window. Keep this computer awake and online."
                  : save.pauseReason === "storage" ? "Traicer couldn’t save to your bucket. Check your connection and storage access, then resume."
                  : "Traicer kept your place. Resume when you’re ready."}
              </p>
            </div>
            <div className="buttons">
              {isWorking
                ? <Button icon="pause" isBusy={isBusy} onClick={() => act("pause")}>Pause</Button>
                : <Button icon="play" isBusy={isBusy} kind="primary" onClick={() => act("resume")}>Resume</Button>}
              <Button disabled={isBusy} kind="quiet" onClick={() => act("stop")}>Stop</Button>
            </div>
          </div>
          <div className="check-meter">
            <Progress label="Chats processed" max={total} value={save.done} />
            <strong>{percent}%</strong>
          </div>
          <p className="hint">If you stop, saved copies stay in your bucket and waiting chats return to your selection.</p>
        </div>
      ) : null}
      {active || (save.done > 0 && chats.selected === 0) ? (
        <dl aria-label="This save" className="figures">
          <div><dt>Newly saved</dt><dd>{number(save.saved)}</dd></div>
          <div><dt>Remaining</dt><dd>{number(chats.queued)}</dd></div>
          <div><dt>Already saved</dt><dd>{number(save.alreadyRecorded)}</dd></div>
          <div><dt>Failed attempts</dt><dd>{number(save.failed)}</dd></div>
        </dl>
      ) : null}
      {active || (hasSaved && chats.selected === 0) ? (
        <Section
          action={hasSaved ? <LinkButton href="#/saved?from=save" icon="archive" kind={active ? "plain" : "primary"}>View saved chats</LinkButton> : null}
          description={hasSaved
            ? "Open an imported chat and choose Compare with original to see what Traicer removed."
            : "You can open each chat as soon as it’s saved."}
          title="Review saved chats"
        >
          <ul className="facts">
            <li><strong>Original chats</strong><span>Traicer leaves the originals in place. Keep them on this computer for comparison.</span></li>
            <li>
              <strong>Traice Market</strong>
              <span>{account.isConnected
                ? <>Traicer sends summaries in batches. They exclude chat text and titles.<br />Summaries from this computer · {number(summaries.sent)} sent · {number(summaries.waiting)} waiting</>
                : "No account is connected. Summaries stay on this computer until you sign in."}</span>
            </li>
          </ul>
        </Section>
      ) : null}
      {chats.failed > 0 ? (
        <Section
          action={<Button isBusy={isBusy} onClick={() => act("retry")}>Try again</Button>}
          isFlush
          title={`${plural(chats.failed, "chat")} couldn't be saved`}
        >
          <ChatList filter={{ status: "failed" }} from="save" onChange={() => undefined} showProject version={chats.failed} />
        </Section>
      ) : null}
      <Problem>{error}</Problem>
      {chats.selected > 0 ? (
        <Section title={`Save ${plural(chats.selected, "chat")}`}>
          <div className="stack">
            <ul className="facts">
              <li><strong>Where they go</strong><span>Your own storage: {storage.bucket}{storage.place ? `, on ${storage.place}` : ""}. Each chat is locked first, and only this computer has the key.</span></li>
              <li>
                <strong>What Traice gets</strong>
                <span>
                  {account.isConnected
                    ? "A summary with the tool, model, date, size and removal count. Buyers can see totals. Traice Market doesn’t receive the chat text or its title."
                    : "Nothing for now. If you connect an account later, it gets only a summary: the tool, the AI model, the date, the size, and how many private details were taken out."}
                </span>
              </li>
              {storage.managed ? <li><strong>Cloudflare access</strong><span>Traice Market holds the Cloudflare connection and grants temporary access to this computer. Your decryption key stays here.</span></li> : null}
              <li><strong>How they're marked</strong><span>As imported from your history. Buyers can see they weren't recorded live.</span></li>
            </ul>
            {unchecked > 0 ? (
              <Notice action={<LinkButton href="#/review">Check them</LinkButton>} tone="warning">
                {plural(unchecked, "chat")} you chose {unchecked === 1 ? "hasn't" : "haven't"} been checked yet. Private details are still taken out, but you won't have seen the result.
              </Notice>
            ) : null}
            <CheckBox checked={isAllowed} onChange={setIsAllowed}>
              I'm allowed to sell this work. It isn't an employer's or a client's, unless they agreed.
            </CheckBox>
            <div className="submit">
              <Button busyLabel="Starting…" disabled={!isAllowed} icon="lock" isBusy={isBusy} kind="primary" onClick={() => act("start", { allowed: isAllowed })}>
                Lock and save {plural(chats.selected, "chat")} to my storage
              </Button>
              <span className="hint">{isAllowed ? size(chats.selectedBytes) : "Tick the box first."}</span>
            </div>
          </div>
        </Section>
      ) : !active && !hasSaved && chats.failed === 0 && save.done === 0 ? (
        <Empty action={<LinkButton href={address("chats")}>Choose chats</LinkButton>} icon="chat" title="No chats to save">
          Choose some chats first.
        </Empty>
      ) : null}
    </div>
  );
}
