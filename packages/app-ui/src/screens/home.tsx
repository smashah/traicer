import type { AppOverview } from "@traice/local-app/contract";

import { address, useOverview } from "../state";
import { Icon, type IconName, LinkButton, Page, Section } from "../ui";
import { number, plural, size, TOOL_NAMES } from "../words";
import type { HistorySource } from "@traice/domain/sources";

interface Todo {
  readonly detail: string;
  readonly href: string;
  readonly icon: IconName;
  readonly title: string;
}

/** What needs the person, most useful first. */
export const todos = ({ account, chats, check, recorder, save, storage }: AppOverview): readonly Todo[] => [
  ...(save.state === "paused" && chats.queued > 0
    ? [{ detail: "Saving is paused.", href: address("save"), icon: "pause" as const, title: `Carry on saving ${plural(chats.queued, "chat")}` }]
    : []),
  ...(chats.failed > 0
    ? [{ detail: "See why, then try again.", href: address("save"), icon: "alert" as const, title: `${plural(chats.failed, "chat")} couldn't be saved` }]
    : []),
  ...(chats.selected > 0 && chats.selectedChecked < chats.selected
    ? [{ detail: "See what gets taken out before anything is saved.", href: address("review"), icon: "shield" as const, title: check.state === "running" ? "View privacy check" : `Check ${plural(chats.selected - chats.selectedChecked, "chosen chat")}` }]
    : []),
  ...(chats.selected > 0 && chats.selectedChecked === chats.selected
    ? [{ detail: "Try a price and review the next steps before saving.", href: address("earnings"), icon: "lock" as const, title: `See potential earnings for ${plural(chats.selected, "checked chat")}` }]
    : []),
  ...(storage.isConnected || chats.selected > 0 ? [] : [{ detail: "Your chats are kept in storage you own.", href: address("storage"), icon: "cloud" as const, title: "Connect your storage" }]),
  ...(storage.isConnected && account.nextUrl
    ? [{ detail: "Tell buyers what you work on, and what you're allowed to sell.", href: address("storage"), icon: "user" as const, title: "Finish your seller profile" }]
    : []),
  ...(recorder.isProblem ? [{ detail: "Your coding tool kept working.", href: address("recording"), icon: "alert" as const, title: "The last session wasn't recorded" }] : []),
];

export function Home() {
  const { data } = useOverview();
  const { account, chats, recorder, save, scan, storage, traces } = data;
  const list = todos(data);
  const left = chats.total - chats.saved - chats.recorded;
  const tools = (Object.entries(chats.sources) as [HistorySource, number][]).sort((one, two) => two[1] - one[1]);
  return (
    <Page
      action={<LinkButton href="#/chats" icon="chat" kind="primary">Choose past chats</LinkButton>}
      description="Your chats stay on this computer until you save them, and then they go to storage you own."
      title="Home"
    >
      <dl className="figures">
        <div><dt>Past chats found</dt><dd>{number(chats.total)}</dd><dd className="hint">{scan.isRunning ? "Still looking…" : `${number(left)} not saved yet`}</dd></div>
        <div><dt>Imported</dt><dd>{number(traces.imported_transcript)}</dd><dd className="hint">{save.state === "running" ? `Saving ${number(save.done + 1)} of ${number(save.total)}` : "From your history"}</dd></div>
        <div><dt>Recorded live</dt><dd>{number(traces.provider_exchange)}</dd><dd className="hint">{recorder.state === "on" ? "Ready to record" : recorder.state === "paused" ? "Paused" : "Recording is off"}</dd></div>
        <div><dt>Traice account</dt><dd className="word">{account.isConnected ? "Connected" : "Not connected"}</dd><dd className="hint">{account.isConnected ? account.organisation ?? "Summaries are sent" : "Optional"}</dd></div>
      </dl>
      <Section isFlush title={list.length > 0 ? "What to do next" : "You're up to date"}>
        {list.length > 0 ? list.map((todo) => (
          <div className="row" key={todo.title}>
            <a className="row-link" href={todo.href}>
              <span className="tile"><Icon name={todo.icon} /></span>
              <span className="row-text"><span className="row-title">{todo.title}</span><span className="row-detail">{todo.detail}</span></span>
              <Icon className="row-arrow" name="chevron" />
            </a>
          </div>
        )) : (
          <p className="footnote plain">{storage.isConnected ? "Nothing needs you. Choose more past chats, or record a new session." : ""}</p>
        )}
      </Section>
      <Section isFlush title="Where your chats are">
        {tools.length === 0 ? <p className="footnote plain">{scan.isRunning ? "Looking…" : "No chats found on this computer yet."}</p> : tools.map(([tool, count]) => (
          <div className="row" key={tool}>
            <a className="row-link" href={address("chats", { query: { tool } })}>
              <span className="row-text"><span className="row-title">{TOOL_NAMES[tool]}</span></span>
              <strong className="count">{number(count)}</strong><Icon className="row-arrow" name="chevron" />
            </a>
          </div>
        ))}
        {chats.total > 0 ? <p className="footnote">{size(chats.sizeBytes)} in all, before pictures and repeats are left out.</p> : null}
      </Section>
    </Page>
  );
}
