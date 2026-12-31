import { type ReactNode, StrictMode, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";

import { readConnection, startSession, watchConnection } from "./api";
import { address, go, OverviewProvider, useOverview, usePlace } from "./state";
import { AccountPanel } from "./screens/account";
import { Chat } from "./screens/chat";
import { Choose, ChosenBar } from "./screens/choose";
import { Earnings } from "./screens/earnings";
import { AddFile, ScanSummary } from "./screens/find";
import { Home } from "./screens/home";
import { RecordingPanel, RequestsPanel } from "./screens/recording";
import { Review } from "./screens/review";
import { Save } from "./screens/save";
import { SavedTraces, SavedTraceScreen } from "./screens/saved";
import { SettingsPanel } from "./screens/settings";
import { StoragePanel, StorageStep } from "./screens/storage";
import { applyTheme, readTheme } from "./theme";
import { Dialog, Icon, type IconName, LinkButton, Page } from "./ui";
import { Brand, Welcome } from "./welcome";
import { folderName, number, plural } from "./words";

interface NavItem {
  readonly icon: IconName;
  readonly label: string;
  readonly page: string;
}
const NAVIGATION: readonly { readonly items: readonly NavItem[]; readonly title: string }[] = [
  {
    items: [
      { icon: "home", label: "Home", page: "home" },
      { icon: "chat", label: "Past chats", page: "chats" },
      { icon: "archive", label: "Saved traces", page: "saved" },
    ],
    title: "Your chats",
  },
  {
    items: [
      { icon: "record", label: "Recording", page: "recording" },
      { icon: "inbox", label: "Buyer requests", page: "requests" },
    ],
    title: "Work",
  },
  {
    items: [
      { icon: "cloud", label: "Storage and account", page: "storage" },
      { icon: "gear", label: "Settings", page: "settings" },
    ],
    title: "Setup",
  },
];
/** Pages without a row of their own belong to one that has. */
const PARENTS: Readonly<Record<string, string>> = { account: "storage", chat: "chats", earnings: "chats", find: "chats", review: "chats", save: "chats" };

function ChatsPage() {
  const { query } = usePlace();
  const { data: { chats } } = useOverview();
  const project = query.get("project");
  const next = chats.selected > 0 && chats.selectedChecked === chats.selected
    ? { href: address("earnings"), label: "See potential earnings" }
    : { href: address("review"), label: "Review chats" };
  return (
    <Page
      action={project === null ? <LinkButton href="#/find" icon="search">Find more chats</LinkButton> : null}
      {...(project === null ? {} : { back: { href: "#/chats", label: "Past chats" } })}
      description={project === null ? "Chats already on this computer. Leave out any project that belongs to an employer or a client." : "Open a chat to see it before and after."}
      title={project === null ? "Past chats" : project === "none" ? "Not in a project" : folderName(project)}
    >
      <Choose key={project ?? ""} />
      <ChosenBar next={next} />
    </Page>
  );
}

const screens: Readonly<Record<string, () => ReactNode>> = {
  account: () => <StoragePage />,
  chat: () => <Chat />,
  chats: () => <ChatsPage />,
  earnings: () => <EarningsPage />,
  find: () => <Page back={{ href: "#/chats", label: "Past chats" }} description="Everything here happens on your computer. Nothing is sent anywhere." title="Find more chats"><ScanSummary /><AddFile /></Page>,
  home: () => <Home />,
  recording: () => <Page description="Save new sessions as you work, instead of importing them later." title="Recording"><RecordingPanel /></Page>,
  requests: () => <Page description="What buyers on Traice asked you for. Nothing is sent until you press the button." title="Buyer requests"><RequestsPanel /></Page>,
  review: () => <Review />,
  save: () => <Page back={{ href: "#/earnings", label: "Potential earnings" }} description="Review where your chats will go before you confirm." title="Save chats"><Save /></Page>,
  settings: () => <Page description="How Traicer looks, and what it keeps out." title="Settings"><SettingsPanel /></Page>,
  storage: () => <StoragePage />,
};

function EarningsPage() {
  const { data: { storage } } = useOverview();
  return <Earnings onContinue={() => go(storage.isConnected ? "#/save" : "#/storage?from=earnings")} />;
}

function StoragePage() {
  const { query } = usePlace();
  if (query.get("from") === "earnings") return <StorageStep onContinue={() => go("#/save")} />;
  return (
    <Page description="Manage this computer’s connection to Traice Market and your storage." title="Storage and account">
      <AccountPanel />
      <StoragePanel />
    </Page>
  );
}

function Navigation({ active, onPick }: { readonly active: string; readonly onPick?: () => void }) {
  const { data: { chats } } = useOverview();
  return (
    <>
      {NAVIGATION.map((group) => (
        <div className="nav-group" key={group.title}>
          <p>{group.title}</p>
          {group.items.map((item) => (
            <a aria-current={item.page === active ? "page" : undefined} className="nav-link" href={address(item.page)} key={item.page} onClick={onPick}>
              <Icon name={item.icon} />
              <span>{item.label}</span>
              {item.page === "chats" && chats.selected > 0 ? <em aria-label={`${plural(chats.selected, "chat")} chosen`}>{number(chats.selected)}</em> : null}
            </a>
          ))}
        </div>
      ))}
    </>
  );
}

function App() {
  const { data } = useOverview();
  const { page, rest } = usePlace();
  const [isMoreOpen, setIsMoreOpen] = useState(false);
  if (!data.isWelcomed) return <Welcome />;
  const active = PARENTS[page] ?? page;
  const screen = page === "saved" && rest ? () => <SavedTraceScreen /> : page === "saved"
    ? () => <Page description="Everything Traicer has put in your storage. Only this computer can unlock it." title="Saved traces"><SavedTraces /></Page>
    : screens[page] ?? screens.home!;
  return (
    <div className="shell">
      <a className="skip" href="#main" onClick={(event) => {
        event.preventDefault();
        document.querySelector<HTMLElement>("#main h1")?.focus();
      }}>Skip to content</a>
      <aside className="sidebar">
        <a className="brand-link" href="#/home"><Brand /></a>
        <nav aria-label="Pages"><Navigation active={active} /></nav>
        <p className="sidebar-foot"><Icon name="lock" />Running on this computer only</p>
      </aside>
      <main id="main">{screen()}</main>
      <nav aria-label="Main pages" className="phone-bar">
        {NAVIGATION[0]!.items.map((item) => (
          <a aria-current={item.page === active ? "page" : undefined} href={address(item.page)} key={item.page}><Icon name={item.icon} />{item.label}</a>
        ))}
        <button aria-haspopup="dialog" onClick={() => setIsMoreOpen(true)} type="button"><Icon name="more" />More</button>
      </nav>
      <Dialog isOpen={isMoreOpen} onClose={() => setIsMoreOpen(false)} title="All pages"><Navigation active={active} onPick={() => setIsMoreOpen(false)} /></Dialog>
    </div>
  );
}

const Loading = () => <main className="lonely"><p role="status">Opening Traicer…</p></main>;

function Root() {
  const connection = useSyncExternalStore(watchConnection, readConnection);
  if (connection === "expired") {
    return <main className="lonely"><Brand /><h1>Open Traicer again</h1><p>This window isn't connected to Traicer. Open the Traicer app, or run <code>traicer</code> in a terminal.</p></main>;
  }
  return (
    <>
      {connection === "closed" ? <div className="closed" role="alert">Traicer has closed, so this page can't change anything. Run <code>traicer</code> in a terminal, or open the Traicer app.</div> : null}
      <OverviewProvider fallback={<Loading />}><App /></OverviewProvider>
    </>
  );
}

applyTheme(readTheme());
await startSession();
createRoot(document.querySelector("#app")!).render(<StrictMode><Root /></StrictMode>);
