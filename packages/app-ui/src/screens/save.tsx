import { useState } from "react";

import { post } from "../api";
import { address, useAction, useOverview } from "../state";
import { Button, CheckBox, Empty, LinkButton, Notice, Problem, Progress, Section } from "../ui";
import { number, plural, size } from "../words";
import { ChatList } from "./choose";

/** Says exactly what the button does and where things go, then does it. */
export function Save() {
  const { data: { account, chats, save, storage } } = useOverview();
  const [isAllowed, setIsAllowed] = useState(false);
  const { error, isBusy, run } = useAction();
  const act = (action: string, more: object = {}) => void run(() => post("/save", { action, ...more }));
  const unchecked = chats.selected - chats.selectedChecked;
  const isWorking = save.state === "running";
  const hasQueue = chats.queued > 0;

  if (!storage.isConnected) return (
    <Notice action={<LinkButton href="#/earnings">See potential earnings</LinkButton>} title="Choose storage before saving">
      Try a price for your checked chats, then choose where to store them.
    </Notice>
  );
  return (
    <div className="stack">
      {isWorking || hasQueue ? (
        <Section>
          <div className="job" role="status">
            <div>
              <strong>{isWorking ? `Saving ${number(Math.min(save.done + 1, save.total))} of ${number(save.total)}` : `Paused. ${plural(chats.queued, "chat")} still to save`}</strong>
              <p>
                {save.pauseReason === "storage" && !isWorking
                  ? "Your storage stopped answering. Check your connection, then carry on."
                  : isWorking ? "You can close this window. Traicer carries on in the background." : "Nothing is lost. Carry on when you like."}
              </p>
            </div>
            <div className="buttons">
              {isWorking
                ? <Button icon="pause" onClick={() => act("pause")}>Pause</Button>
                : <Button isBusy={isBusy} kind="primary" onClick={() => act("resume")}>Carry on</Button>}
              <Button disabled={isBusy} kind="quiet" onClick={() => act("stop")}>Stop</Button>
            </div>
          </div>
          <Progress label="Chats saved" max={save.total} value={save.done} />
        </Section>
      ) : null}
      {!isWorking && !hasQueue && save.saved + save.alreadyRecorded > 0 ? (
        <Notice action={<LinkButton href="#/saved">See saved traces</LinkButton>} title={`${plural(save.saved, "chat")} saved in your storage`} tone="good">
          {save.alreadyRecorded > 0 ? `${plural(save.alreadyRecorded, "chat")} had already been recorded live, so ${save.alreadyRecorded === 1 ? "it wasn't" : "they weren't"} saved twice. ` : ""}
          {account.isConnected ? "Traice got a summary of each one." : "Nothing was sent to Traice, because no account is connected."}
        </Notice>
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
      ) : !isWorking && !hasQueue && chats.failed === 0 && save.saved === 0 ? (
        <Empty action={<LinkButton href={address("chats")}>Choose chats</LinkButton>} icon="chat" title="No chats to save">
          Choose some chats first.
        </Empty>
      ) : null}
    </div>
  );
}
