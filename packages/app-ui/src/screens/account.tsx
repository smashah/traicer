import { useState } from "react";

import { post } from "../api";
import { openLink, useAction, useOverview } from "../state";
import { Badge, Button, Dialog, LinkButton, Notice, Problem, Section } from "../ui";
import { number, plural } from "../words";

export function AccountPanel() {
  const { data: { account, storage, summaries } } = useOverview();
  const { error, isBusy, run } = useAction();
  const [url, setUrl] = useState<string>();
  const [isLeaving, setIsLeaving] = useState(false);
  const { signIn } = account;
  const start = () => void run(async () => setUrl((await post<{ url: string }>("/sign-in")).url));

  if (account.isConnected && signIn.phase !== "finishing") {
    return (
      <Section action={<Badge tone="good">Connected</Badge>} title="Your Traice account">
        <div className="stack">
          {account.nextUrl ? (
            <Notice action={<Button onClick={() => openLink("nextStep")}>Finish on Traice</Button>} title="One thing left">
              Tell buyers what you work on, and which work you're allowed to sell.
            </Notice>
          ) : null}
          <div className="split">
            <p>
              <strong>{account.organisation ?? "This computer is connected"}</strong><br />
              <span className="hint">
                {plural(summaries.sent, "summary", "summaries")} sent.{summaries.waiting > 0 ? ` ${number(summaries.waiting)} waiting to go.` : ""} Your chats stay in your own storage.
              </span>
            </p>
            <div className="buttons">
              <Button onClick={() => openLink("traice")}>Open Traice</Button>
              <Button kind="quiet" onClick={() => setIsLeaving(true)}>Disconnect</Button>
            </div>
          </div>
        </div>
        <Dialog isOpen={isLeaving} onClose={() => setIsLeaving(false)} title="Disconnect this computer?">
          <p>Traicer stops sending summaries. Your saved traces stay in your storage. To remove the computer from your account too, open Traice and go to your devices.</p>
          <Problem>{error}</Problem>
          <footer>
            <Button onClick={() => setIsLeaving(false)}>Keep it connected</Button>
            <Button isBusy={isBusy} kind="danger" onClick={() => void run(() => post("/sign-out")).then((isDone) => isDone && setIsLeaving(false))}>Disconnect</Button>
          </footer>
        </Dialog>
      </Section>
    );
  }
  return (
    <Section title="Connect your Traice account">
      <div className="stack">
        <p>
          Traice is where buyers find your work. Sign in and this computer is connected for you, with no code to type.
          Traice then gets a summary of each saved chat, never the chat itself.
        </p>
        <p className="hint">Traice isn't open to every seller yet. Everything here works without an account, and you can connect one later.</p>
        {signIn.phase === "failed" ? <Problem>{signIn.message}</Problem> : null}
        <Problem>{error}</Problem>
        {storage.isConnected ? (
          signIn.phase === "waiting" || signIn.phase === "finishing" ? (
            <div className="job" role="status">
              <div>
                <strong>{signIn.phase === "waiting" ? "Finish signing in, in your browser" : "Connecting this computer…"}</strong>
                <p>
                  This page changes when you're done.
                  {url && signIn.phase === "waiting" ? <> No new tab? <a href={url} rel="noopener noreferrer" target="_blank">Open the sign-in page</a>.</> : null}
                </p>
              </div>
              {signIn.phase === "waiting" ? <Button onClick={() => void run(() => post("/sign-in", { action: "cancel" }))}>Cancel</Button> : null}
            </div>
          ) : <div><Button busyLabel="Opening your browser…" icon="user" isBusy={isBusy} kind="primary" onClick={start}>Sign in to Traice</Button></div>
        ) : (
          <Notice action={<LinkButton href="#/storage">Connect storage</LinkButton>}>Connect your storage first. That's also when Traicer makes the key that proves this computer is yours.</Notice>
        )}
      </div>
    </Section>
  );
}
