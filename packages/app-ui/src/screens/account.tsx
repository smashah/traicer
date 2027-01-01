import { useState } from "react";

import { post } from "../api";
import { openLink, useAction, useOverview, usePlace } from "../state";
import { Badge, Button, Dialog, Notice, Problem, Section } from "../ui";
import { number, plural } from "../words";

export function AccountPanel({ onContinue }: { readonly onContinue?: () => void }) {
  const { data: { account, isDesktop, storage, summaries } } = useOverview();
  const { page } = usePlace();
  const { error, isBusy, run } = useAction();
  const [url, setUrl] = useState<string>();
  const [isLeaving, setIsLeaving] = useState(false);
  const { signIn } = account;
  const start = () => void run(async () => {
    setUrl(undefined);
    const { url: signInUrl } = await post<{ url: string }>("/sign-in", { returnTo: page });
    if (isDesktop) setUrl(signInUrl);
    else location.assign(signInUrl);
  });

  if (account.isConnected && signIn.phase !== "finishing") {
    if (onContinue) {
      return (
        <div className="linked-account" role="status">
          <Notice action={
            <Button icon="arrow" kind="primary" onClick={onContinue}>
              {storage.isConnected ? "Review and save" : "Choose storage"}
            </Button>
          } title="You’re connected to Traice Market!" tone="good">
            {account.organisation ? `Signed in to ${account.organisation}. ` : null}
            {storage.isConnected
              ? "Review your selected chats before saving them."
              : "Your chats are still on this computer. Choose where to save them next."}
          </Notice>
        </div>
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
                onClick={() => void run(async () => {
                  const { url } = await post<{ url: string }>("/storage/cloudflare/open");
                  if (!isDesktop) location.assign(url);
                })}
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
            <strong>{signIn.phase === "waiting" ? "Sign-in is still open" : "Connecting this computer…"}</strong>
            <p>
              {isDesktop || signIn.phase === "finishing" ? "This page will update automatically." : "Continue to Traice Market or cancel to stay here."}
              {url && signIn.phase === "waiting" ? <> <a data-agent-hidden href={url} rel="noopener noreferrer" target="_blank">Reopen sign-in</a></> : null}
            </p>
          </div>
          {signIn.phase === "waiting" ? (
            <div className="buttons">
              {!isDesktop ? <Button isBusy={isBusy} kind="primary" onClick={start}>Continue sign-in</Button> : null}
              <Button isBusy={isBusy} onClick={() => void run(() => post("/sign-in", { action: "cancel" }))}>Cancel</Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="buttons">
          <Button busyLabel="Preparing secure sign-in…" icon="user" isBusy={isBusy} kind="primary" onClick={start}>Sign in or create an account</Button>
          {onContinue ? (
            <Button disabled={isBusy} kind="quiet" onClick={onContinue}>
              {storage.isConnected ? "Continue without an account" : "Set up storage manually"}
            </Button>
          ) : null}
        </div>
      )}
      {!isDesktop && navigator.userAgent.includes("Macintosh") ? (
        <p className="hint" role="status">Varlock may ask for Touch ID to protect Traicer’s keys on this Mac.</p>
      ) : null}
      <p className="hint">Seller access is limited. Signing in never lists or sells your chats.</p>
    </Section>
  );
}
