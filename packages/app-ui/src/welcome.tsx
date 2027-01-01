import { type ReactNode, useEffect, useRef } from "react";

import { post } from "./api";
import { address, go, useAction, useOverview, usePlace } from "./state";
import { Earnings } from "./screens/earnings";
import { Chat } from "./screens/chat";
import { Choose } from "./screens/choose";
import { AddFile, ScanSummary } from "./screens/find";
import { Review } from "./screens/review";
import { SavedPage, SavePage } from "./screens/save";
import { StorageStep } from "./screens/storage";
import { Button, Icon, Page } from "./ui";
import { number, plural } from "./words";

const STEPS = [
  { label: "Find", page: "find" },
  { label: "Choose", page: "chats" },
  { label: "Review", page: "review" },
  { label: "Earnings", page: "earnings" },
  { label: "Storage", page: "storage" },
  { label: "Save", page: "save" },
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
  const step = page === "chat" ? "review" : page === "saved" ? "save" : page;
  const index = STEPS.findIndex((item) => item.page === step);

  if (!isStep(step)) {
    return (
      <main className="welcome">
        <Brand />
        <h1 tabIndex={-1}>Your past AI chats could be worth something</h1>
        <p className="lead">Traicer finds the coding chats already on this computer, takes out private details, and saves the ones you pick so you can offer them for sale on Traice.</p>
        <ul className="promises">
          <li><Icon name="search" /><span><strong>See what you have first.</strong> No account and no setup needed to look.</span></li>
          <li><Icon name="shield" /><span><strong>Review the changes.</strong> Compare each copy and try a price for your chats.</span></li>
          <li><Icon name="lock" /><span><strong>You control access.</strong> Traicer encrypts chats on this computer before saving them to your storage.</span></li>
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
    earnings: () => <Earnings onContinue={() => open(storage.isConnected ? "save" : "storage")} />,
    chats: () => (
      <Page description="Leave out any project that belongs to an employer or a client. Nothing is chosen until you choose it." title="Choose chats to review">
        <Choose />
        <Footer next={<Button disabled={chats.selected === 0} icon="arrow" kind="primary" onClick={() => {
          void post("/check", { action: "start" }).then(refresh, () => undefined);
          open("review");
        }}>Review chats</Button>}>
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
    review: () => page === "chat" ? <Chat /> : <Review onContinue={() => open("earnings")} />,
    save: () => page === "saved" ? <SavedPage /> : (
      <SavePage>
        {save.state !== "running" && chats.queued === 0 && traces.imported_transcript > 0 && chats.selected === 0
          ? <Footer next={<Button icon="arrow" kind="primary" isBusy={isBusy} onClick={finish}>Go to the app</Button>}><strong>{plural(traces.imported_transcript, "chat")} saved</strong></Footer>
          : null}
      </SavePage>
    ),
    storage: () => <StorageStep onContinue={() => open("save")} />,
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
