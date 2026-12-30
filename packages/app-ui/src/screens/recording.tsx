import type { BuyerRequest } from "@traice/local-app/contract";
import { useState } from "react";

import { get, post } from "../api";
import { useAction, useLoad, useOverview } from "../state";
import { Badge, Button, Empty, Failed, LinkButton, Notice, Problem, Section, Skeleton } from "../ui";
import { number, plural } from "../words";

const COMMANDS = [
  { label: "Once in each project", text: "traicer project link" },
  { label: "Claude Code", text: "traicer run -- claude" },
  { label: "Codex", text: "traicer run -- codex" },
  { label: "OpenCode", text: "traicer run -- opencode" },
] as const;

function Command({ text }: { readonly text: string }) {
  const [isCopied, setIsCopied] = useState(false);
  return (
    <div className="command">
      <code>{text}</code>
      <Button
        kind="quiet"
        onClick={() => void navigator.clipboard.writeText(text).then(() => {
          setIsCopied(true);
          setTimeout(() => setIsCopied(false), 2000);
        }, () => undefined)}
      >
        {isCopied ? "Copied" : "Copy"}<span className="sr-only"> {text}</span>
      </Button>
    </div>
  );
}

const TOOLS = [
  { label: "Claude Code", value: "claude-code" },
  { label: "Codex", value: "codex" },
  { label: "OpenCode", value: "opencode" },
  { label: "Another tool", value: "other" },
] as const;

/** For the desktop app, which has no `traicer` command to run. */
function MadeCommands({ isOn }: { readonly isOn: boolean }) {
  const [command, setCommand] = useState<{ readonly isOther: boolean; readonly text: string; readonly tool: string }>();
  const { error, isBusy, run } = useAction();
  return (
    <Section description="Live recordings are worth more trust to a buyer than imported chats, because Traicer saw them happen. Choose your tool, then paste the command into a terminal in your project." title="Record a new session">
      <div className="stack">
        <div className="buttons">
          {TOOLS.map(({ label, value }) => (
            <Button
              disabled={!isOn}
              isBusy={isBusy}
              key={value}
              onClick={() => void run(async () => {
                const made = await post<{ readonly command: string }>("/recorder/command", { tool: value });
                setCommand({ isOther: value === "other", text: made.command, tool: label });
              })}
            >
              {label}
            </Button>
          ))}
        </div>
        <Problem>{error}</Problem>
        {isOn ? null : <p className="hint">Turn recording on first.</p>}
        {isOn && command ? (
          <div className="commands" role="status">
            <div><span>{command.tool}</span><Command text={command.text} /></div>
            {command.isOther ? <p className="hint">Put your tool's own command at the end. It only works if you trust Traicer's certificate in <a className="text-link" href="#/settings">Settings</a>, and not every tool allows it.</p> : null}
            <p className="hint">This works on this computer for one day, or until Traicer closes. Make a new one after that. Don't share it.</p>
          </div>
        ) : null}
      </div>
    </Section>
  );
}

export function RecordingPanel() {
  const { data: { isDesktop, recorder, storage, traces } } = useOverview();
  const { error, isBusy, run } = useAction();
  const act = (action: string) => void run(() => post("/recorder", { action }));
  if (!storage.isConnected) {
    return <Section><Empty action={<LinkButton href="#/storage">Connect storage</LinkButton>} icon="record" title="Recording needs storage">Connect storage you own, and Traicer can save new sessions as you work.</Empty></Section>;
  }
  return (
    <div className="stack">
      {recorder.isProblem ? <Notice title="The last session wasn't recorded" tone="warning">Your coding tool kept working. Check that your storage is reachable, then record again.</Notice> : null}
      <Section
        action={<Badge tone={recorder.state === "on" ? "good" : "neutral"}>{recorder.state === "on" ? "On" : recorder.state === "paused" ? "Paused" : "Off"}</Badge>}
        title={recorder.state === "on" ? "Ready to record" : recorder.state === "paused" ? "Recording is paused" : "Recording is off"}
      >
        <div className="split">
          <p>
            {plural(traces.provider_exchange, "live recording")} saved.
            {recorder.calls ? ` ${number(recorder.calls.recorded)} since Traicer started${recorder.calls.failed > 0 ? `, and ${number(recorder.calls.failed)} failed` : ""}.` : ""}
            <br /><span className="hint">Only sessions you start through Traicer are recorded. Nothing else is watched.</span>
          </p>
          <div className="buttons">
            {recorder.state === "off" ? <Button busyLabel="Starting…" isBusy={isBusy} kind="primary" onClick={() => act("start")}>Turn on</Button> : null}
            {recorder.state === "on" ? <Button icon="pause" isBusy={isBusy} onClick={() => act("pause")}>Pause</Button> : null}
            {recorder.state === "paused" ? <Button isBusy={isBusy} kind="primary" onClick={() => act("resume")}>Carry on</Button> : null}
            {recorder.state === "off" ? null : <Button isBusy={isBusy} kind="quiet" onClick={() => act("stop")}>Turn off</Button>}
          </div>
        </div>
        <Problem>{error}</Problem>
      </Section>
      {isDesktop ? <MadeCommands isOn={recorder.state === "on"} /> : <Section description="Live recordings are worth more trust to a buyer than imported chats, because Traicer saw them happen. Start your tool with one of these in a terminal." title="Record a new session">
        <div className="commands">
          {COMMANDS.map(({ label, text }) => <div key={text}><span>{label}</span><Command text={text} /></div>)}
        </div>
      </Section>}
    </div>
  );
}

const STEPS = {
  agree: { button: "Agree to the terms", detail: "Your traces are chosen. Agreeing signs the terms you set on Traice." },
  choose: { button: "Choose traces for this buyer", detail: "Traicer picks saved traces that match. Imported chats are only used if the buyer accepts them." },
  deliver: { button: "Prepare the delivery", detail: "Traicer unlocks the agreed traces here and locks them again for this buyer only." },
  waiting: { button: "", detail: "Nothing for you to do here right now." },
} as const satisfies Record<BuyerRequest["step"], { button: string; detail: string }>;
const ACTIONS = { agree: "agree", choose: "choose", deliver: "deliver" } as const;

export function RequestsPanel() {
  const { data: { account, recorder } } = useOverview();
  const { error, isBusy, run } = useAction();
  const list = useLoad((signal) => get<{ readonly requests: readonly BuyerRequest[] }>("/requests", signal), `${recorder.state}:${account.isConnected}`);
  if (!account.isConnected) {
    return <Section><Empty action={<LinkButton href="#/storage">Connect an account</LinkButton>} title="No account connected">Buyers can only ask for your traces once you have a Traice account.</Empty></Section>;
  }
  if (recorder.state === "off") {
    return <Section><Empty action={<LinkButton href="#/recording">Go to recording</LinkButton>} title="Turn recording on first">The part of Traicer that records also prepares what buyers asked for.</Empty></Section>;
  }
  return (
    <div className="stack">
      <Problem>{error}</Problem>
      <Section isFlush>
        {list.error ? <Failed onRetry={list.reload}>{list.error}</Failed> : !list.data ? <Skeleton /> : list.data.requests.length === 0 ? (
          <Empty title="No requests right now">When a buyer asks for your traces and you accept on Traice, the work to do here shows up.</Empty>
        ) : list.data.requests.map((request) => (
          <div className="row tall" key={request.id}>
            <span className="row-text">
              <span className="row-title">Request {request.id.slice(0, 8)}, up to {plural(request.traces, "trace")}</span>
              <span className="row-detail wrap">{STEPS[request.step].detail}</span>
            </span>
            {request.step === "waiting" ? null : (
              <Button isBusy={isBusy} onClick={() => void run(() => post(`/requests/${request.id}`, { action: ACTIONS[request.step as keyof typeof ACTIONS] })).then(list.reload)}>
                {STEPS[request.step].button}
              </Button>
            )}
          </div>
        ))}
      </Section>
    </div>
  );
}
