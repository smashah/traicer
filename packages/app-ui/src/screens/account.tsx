import { useState } from "react";

import { post } from "../api";
import { openLink, useAction, useOverview } from "../state";
import { Badge, Button, Dialog, Notice, Problem, Section } from "../ui";
import { number, plural } from "../words";

export function AccountPanel({ onContinue }: { readonly onContinue?: () => void }) {
  const { data: { account, storage, summaries } } = useOverview();
  const { error, isBusy, run } = useAction();
  const [url, setUrl] = useState<string>();
  const [isLeaving, setIsLeaving] = useState(false);
  const { signIn } = account;
  const start = () => void run(async () => {
    setUrl(undefined);
    setUrl((await post<{ url: string }>("/sign-in")).url);
  });

  if (account.isConnected && signIn.phase !== "finishing") {
    if (onContinue) {
      return (
        <Section action={<Badge tone="good">Connected</Badge>} title="Traice Market">
          <div className="split">
            <p>
              <strong>{account.organisation ?? "Your computer is connected"}</strong><br />
              <span className="hint">
                {storage.isConnected
                  ? "You can review what will be saved before you confirm."
                  : "Next, connect Cloudflare or choose your own storage."}
              </span>
            </p>
            <Button icon="arrow" kind="primary" onClick={onContinue}>
              {storage.isConnected ? "Review and save" : "Choose storage"}
            </Button>
          </div>
        </Section>
      );
    }
    return (
      <Section action={<Badge tone="good">Connected</Badge>} title="Your Traice Market account">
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
                {plural(summaries.sent, "summary", "summaries")} sent.{summaries.waiting > 0 ? ` ${number(summaries.waiting)} waiting to go.` : ""}
              </span>
            </p>
            <div className="buttons">
              <Button onClick={() => openLink("traice")}>Open Traice</Button>
              <Button kind="quiet" onClick={() => setIsLeaving(true)}>Disconnect</Button>
            </div>
          </div>
        </div>
        <Dialog isOpen={isLeaving} onClose={() => setIsLeaving(false)} title="Disconnect this computer?">
          <p>Traicer will stop sending summaries. Your saved chats will stay in your storage.</p>
          {storage.managed ? (
            <div>
              <p>This computer will stop recording and lose access to your bucket. Traice Market will keep its access until you revoke it.</p>
              <Button
                isBusy={isBusy}
                kind="quiet"
                onClick={() => void run(() => post("/storage/cloudflare/open"))}
              >
                Manage storage on Traice Market
              </Button>
            </div>
          ) : null}
          <p>To remove the computer from your account too, open Traice Market and go to your devices.</p>
          <Problem>{error}</Problem>
          <footer>
            <Button onClick={() => setIsLeaving(false)}>Keep it connected</Button>
            <Button data-agent-confirm="Disconnect this computer from Traice Market" isBusy={isBusy} kind="danger" onClick={() => void run(() => post("/sign-out")).then((isDone) => isDone && setIsLeaving(false))}>Disconnect</Button>
          </footer>
        </Dialog>
      </Section>
    );
  }
  return (
    <Section title="Connect to Traice Market">
      <p>
        {storage.isConnected ? "Sign in to manage buyer requests." : "Sign in to connect Cloudflare and manage buyer requests."}
        {" "}Traice Market receives a summary of each saved chat. You choose what to list and approve each buyer.
      </p>
      {signIn.phase === "failed" ? <Problem>{signIn.message}</Problem> : null}
      <Problem>{error}</Problem>
      {signIn.phase === "waiting" || signIn.phase === "finishing" ? (
        <div className="job" role="status">
          <div>
            <strong>{signIn.phase === "waiting" ? "Finish signing in through your browser" : "Connecting this computer…"}</strong>
            <p>
              This page will update automatically.
              {url && signIn.phase === "waiting" ? <> <a data-agent-hidden href={url} rel="noopener noreferrer" target="_blank">Reopen sign-in</a></> : null}
            </p>
          </div>
          {signIn.phase === "waiting" ? <Button isBusy={isBusy} onClick={() => void run(() => post("/sign-in", { action: "cancel" }))}>Cancel</Button> : null}
        </div>
      ) : (
        <div className="buttons">
          <Button busyLabel="Opening your browser…" icon="user" isBusy={isBusy} kind="primary" onClick={start}>Sign in or create an account</Button>
          {onContinue ? (
            <Button disabled={isBusy} kind="quiet" onClick={onContinue}>
              {storage.isConnected ? "Continue without an account" : "Set up storage manually"}
            </Button>
          ) : null}
        </div>
      )}
      <p className="hint">Seller access is limited. Signing in never lists or sells your chats.</p>
    </Section>
  );
}
