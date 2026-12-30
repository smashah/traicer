import { type ReactNode, useEffect, useRef } from "react";

import { post } from "./api";
import { address, go, useAction, useOverview, usePlace } from "./state";
import { AccountPanel } from "./screens/account";
import { Chat } from "./screens/chat";
import { Choose } from "./screens/choose";
import { AddFile, ScanSummary } from "./screens/find";
import { Review } from "./screens/review";
import { Save } from "./screens/save";
import { StoragePanel } from "./screens/storage";
import { Button, Icon, Page } from "./ui";
import { number, plural } from "./words";

const STEPS = [
  { label: "Find", page: "find" },
  { label: "Choose", page: "chats" },
  { label: "Check", page: "review" },
  { label: "Storage", page: "storage" },
  { label: "Save", page: "save" },
  { label: "Account", page: "account" },
] as const;
type StepPage = (typeof STEPS)[number]["page"];

const isStep = (page: string): page is StepPage => STEPS.some((step) => step.page === page);

export const Brand = () => (
  <span className="brand"><span className="brand-mark"><Icon name="shield" /></span>Traicer</span>
);

function Footer({ children, next }: { readonly children?: ReactNode; readonly next: ReactNode }) {
  return <div className="action-bar"><p aria-live="polite">{children}</p><div className="buttons">{next}</div></div>;
}

/**
 * The first run. Finding, choosing and checking need no account and no storage,
 * so people see what they have before being asked for anything.
 */
export function Welcome() {
  const { page } = usePlace();
  const { data, refresh } = useOverview();
  const { chats, save, scan, storage, traces } = data;
  const { isBusy, run } = useAction();
  const saveStep = (step: string) => post("/step", { step });
  const open = (to: StepPage) => {
    void saveStep(to).catch(() => undefined);
    go(address(to));
  };
  // Carries on from where they stopped last time.
  const hasResumed = useRef(false);
  useEffect(() => {
    if (hasResumed.current) return;
    hasResumed.current = true;
    if (page === "home" && data.step && isStep(data.step)) go(address(data.step));
  }, [data.step, page]);
  const finish = () => void run(async () => {
    await saveStep("finished");
    await refresh();
    go(address("home"));
  });
  const step = page === "chat" ? "review" : page;
  const index = STEPS.findIndex((item) => item.page === step);

  if (!isStep(step)) {
    return (
      <main className="welcome">
        <Brand />
        <h1 tabIndex={-1}>Your past AI chats could be worth something</h1>
        <p className="lead">Traicer finds the coding chats already on this computer, takes out private details, and saves the ones you pick so you can offer them for sale on Traice.</p>
        <ul className="promises">
          <li><Icon name="search" /><span><strong>See what you have first.</strong> No account and no setup needed to look.</span></li>
          <li><Icon name="shield" /><span><strong>Check before and after.</strong> See what's taken out of each chat before you save it.</span></li>
          <li><Icon name="lock" /><span><strong>They stay yours.</strong> Chats are locked and kept in storage you own. Traice never gets them.</span></li>
        </ul>
        <div className="buttons">
          <Button
            icon="arrow"
            kind="primary"
            onClick={() => {
              void post("/scan").then(refresh, () => undefined);
              open("find");
            }}
          >
            Find my chats
          </Button>
          <Button disabled={isBusy} kind="quiet" onClick={finish}>Skip to the app</Button>
        </div>
      </main>
    );
  }

  const found = chats.total;
  const screens: Readonly<Record<StepPage, () => ReactNode>> = {
    account: () => (
      <Page description="You're nearly done. This step is optional." title="Connect your account">
        <AccountPanel />
        <Footer next={<Button isBusy={isBusy} kind={data.account.isConnected ? "primary" : "plain"} onClick={finish}>{data.account.isConnected ? "Go to the app" : "Not now"}</Button>}>
          {plural(traces.imported_transcript, "chat")} saved in your storage
        </Footer>
      </Page>
    ),
    chats: () => (
      <Page description="Leave out any project that belongs to an employer or a client. Nothing is chosen until you choose it." title="Choose what you might sell">
        <Choose />
        <Footer next={<Button disabled={chats.selected === 0} icon="arrow" kind="primary" onClick={() => {
          void post("/check", { action: "start" }).then(refresh, () => undefined);
          open("review");
        }}>Check them</Button>}>
          {chats.selected > 0 ? <strong>{plural(chats.selected, "chat")} chosen</strong> : "Choose at least one chat to carry on."}
        </Footer>
      </Page>
    ),
    find: () => (
      <Page description="Everything here happens on your computer. Nothing is sent anywhere." title={scan.isRunning ? "Looking for your chats…" : found > 0 ? `${number(found)} chats found` : "No chats found yet"}>
        <ScanSummary />
        <AddFile />
        <Footer next={<Button disabled={found === 0} icon="arrow" kind="primary" onClick={() => open("chats")}>Choose chats</Button>}>
          {found > 0 ? <><strong>{plural(found, "chat")}</strong><span>You pick which ones next.</span></> : scan.isRunning ? "Looking…" : "Add a file to carry on, or skip this for now."}
        </Footer>
      </Page>
    ),
    review: () => page === "chat" ? <Chat /> : (
      <Page description="This is what Traicer takes out. Nothing has been saved yet." title="Check before and after">
        <Review />
        <Footer next={<Button disabled={chats.selected === 0 || data.check.state === "running"} icon="arrow" kind="primary" onClick={() => open(storage.isConnected ? "save" : "storage")}>{storage.isConnected ? "Save them" : "Connect storage"}</Button>}>
          {data.check.state === "running" ? "Checking…" : <strong>{plural(chats.selected, "chat")} chosen</strong>}
        </Footer>
      </Page>
    ),
    save: () => (
      <Page description="Read this once. It says exactly where your chats go." title="Save your chats">
        <Save />
        {save.state !== "running" && traces.imported_transcript > 0 && chats.selected === 0
          ? <Footer next={<Button icon="arrow" kind="primary" onClick={() => open("account")}>Carry on</Button>}><strong>{plural(traces.imported_transcript, "chat")} saved</strong></Footer>
          : null}
      </Page>
    ),
    storage: () => (
      <Page description="A place on the internet that belongs to you. A small amount is free with Cloudflare." title="Where should your chats be kept?">
        <StoragePanel />
        {storage.isConnected
          ? <Footer next={<Button icon="arrow" kind="primary" onClick={() => open("save")}>Carry on</Button>}><strong>Your storage works</strong></Footer>
          : null}
      </Page>
    ),
  };
  return (
    <div className="setup">
      <header className="setup-bar">
        <Brand />
        <nav aria-label="Setup steps">
          <ol>
            {STEPS.map((item, position) => (
              <li aria-current={position === index ? "step" : undefined} className={position < index ? "done" : ""} key={item.page}>
                {position < index
                  ? <a href={address(item.page)}><Icon name="check" />{item.label}</a>
                  : <span><i aria-hidden="true">{position + 1}</i>{item.label}</span>}
              </li>
            ))}
          </ol>
          <p aria-hidden="true">Step {index + 1} of {STEPS.length}: {STEPS[index]?.label}</p>
        </nav>
        <Button disabled={isBusy} kind="quiet" onClick={finish}>Finish later</Button>
      </header>
      <main id="main">{screens[step]()}</main>
    </div>
  );
}
