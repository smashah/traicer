import type {
  AgentInstructionsSetting,
  HistorySource,
  TraceProvenance,
} from "@traice/domain";
import type { ChatFilter, ChatStatus, FoundChatRow, ProjectSummary } from "@traice/state-sqlite";

/** What the app's screens and its local server say to each other. */
export type { ChatFilter, ChatStatus, ProjectSummary };

export const SESSION_HEADER = "x-traicer-session";

export type JobState = "idle" | "paused" | "running";

export interface ScanStatus {
  readonly empty: number;
  readonly finishedAt?: number;
  readonly found: number;
  readonly helpers: number;
  readonly isRunning: boolean;
  readonly unreadable: number;
}

export interface CheckStatus {
  readonly done: number;
  readonly empty: number;
  readonly state: JobState;
  readonly total: number;
}

export type PauseReason = "asked" | "storage";

export interface SaveStatus {
  readonly alreadyRecorded: number;
  readonly done: number;
  readonly failed: number;
  readonly pauseReason?: PauseReason;
  readonly saved: number;
  readonly startedAt?: number;
  readonly state: JobState;
  readonly total: number;
}

export type SignInStatus =
  | { readonly phase: "done" | "finishing" | "idle" }
  | { readonly phase: "failed"; readonly message: string }
  | { readonly phase: "waiting"; readonly expiresAt: number };

export interface RecorderStatus {
  readonly calls?: { readonly failed: number; readonly recorded: number };
  readonly isProblem: boolean;
  readonly state: "off" | "on" | "paused";
  readonly traice: "connected" | "disconnected" | "unavailable";
}

export interface CloudflareStatus {
  readonly configured: boolean;
  readonly connection: { readonly bucket: string; readonly id: string } | null;
}

export interface AppOverview {
  readonly account: {
    readonly apiBaseUrl: string;
    readonly isConnected: boolean;
    readonly organisation?: string;
    /** The one setup step a person finishes on the website. */
    readonly nextUrl?: string;
    readonly signIn: SignInStatus;
  };
  readonly chats: {
    readonly endedAt: number | null;
    readonly failed: number;
    readonly flagged: number;
    readonly queued: number;
    readonly recorded: number;
    readonly saved: number;
    readonly selected: number;
    readonly selectedBytes: number;
    readonly selectedChecked: number;
    readonly selectedUsage: {
      readonly chats: number;
      readonly estimatedChats: number;
      readonly pendingChats: number;
      readonly tokens: number;
    };
    readonly sizeBytes: number;
    readonly skipped: number;
    readonly sources: Readonly<Partial<Record<HistorySource, number>>>;
    readonly startedAt: number | null;
    readonly total: number;
  };
  readonly check: CheckStatus;
  /** The desktop app has no `traicer` command, so it makes one to copy instead. */
  readonly isDesktop: boolean;
  /** True once the person has been through, or left, the first-run steps. */
  readonly isWelcomed: boolean;
  readonly recorder: RecorderStatus;
  readonly removedFromSelected: Readonly<Record<string, number>>;
  readonly save: SaveStatus;
  readonly scan: ScanStatus;
  readonly step?: string;
  readonly storage: {
    readonly bucket?: string;
    readonly connectionId?: string;
    readonly isConnected: boolean;
    readonly managed?: boolean;
    readonly place?: string;
  };
  readonly summaries: { readonly sent: number; readonly waiting: number };
  readonly traces: Readonly<Record<TraceProvenance, number>>;
  readonly version: string;
}

export interface ProjectList {
  readonly leftOut: readonly string[];
  readonly projects: readonly ProjectSummary[];
}

export interface ListedChat extends Omit<FoundChatRow, "fileModifiedAt" | "location"> {
  /** Read from the chat when it's shown. Kept in memory only. */
  readonly title?: string;
}

export interface ChatPage {
  readonly chats: readonly ListedChat[];
  readonly total: number;
}

/** A run of text. `kind` is set on a part that was removed, or on the marker left in its place. */
export interface Segment {
  readonly kind?: string;
  readonly text: string;
}

export interface PreviewMessage {
  readonly after: readonly Segment[];
  readonly before: readonly Segment[];
  readonly index: number;
  /** Set when a long message was shortened for the screen. The whole of it is checked and saved. */
  readonly isShortened: boolean;
  readonly name?: string;
  readonly removed: Readonly<Record<string, number>>;
  readonly role: "assistant" | "tool" | "tool_call" | "user";
}

export interface ChatPreview {
  /** How many messages lost something. */
  readonly changed: number;
  readonly chat: ListedChat;
  readonly heldBack: number;
  readonly messages: readonly PreviewMessage[];
  readonly model: string;
  readonly picturesLeftOut: number;
  readonly removed: Readonly<Record<string, number>>;
  readonly total: number;
  readonly words: { readonly everywhere: readonly string[]; readonly here: readonly string[] };
}

export interface SavedTrace {
  readonly capturedAt: string;
  readonly client?: string;
  readonly isOnTraice: boolean;
  /** Known only while the chat it came from is still on this computer. Never part of the trace. */
  readonly project?: string;
  /** Local history title. Never included in an export or a summary. */
  readonly title?: string;
  readonly provenance: TraceProvenance;
  readonly state: string;
  readonly traceId: string;
}

export interface SavedTracePage {
  readonly total: number;
  readonly traces: readonly SavedTrace[];
}

export interface SavedTraceView {
  readonly capturedAt: string;
  readonly messages: readonly { readonly name?: string; readonly role: PreviewMessage["role"]; readonly text: string }[];
  readonly model: string;
  readonly provenance: TraceProvenance;
  readonly removed: Readonly<Record<string, number>>;
}

/** Only requested when the owner chooses to reveal the local original. */
export type SavedComparison =
  | { readonly status: "missing" | "changed" }
  | { readonly status: "available"; readonly changes: readonly SavedChange[] };

export interface SavedChange {
  readonly index: number;
  readonly before: readonly Segment[];
  readonly after: readonly Segment[];
}

export interface BuyerRequest {
  readonly id: string;
  readonly step: "agree" | "choose" | "deliver" | "waiting";
  readonly traces: number;
}

export interface AppSettings {
  readonly agentInstructions: AgentInstructionsSetting;
  readonly cache: { readonly bytes: number; readonly entries: number };
  readonly desktop?: { readonly certificateTrusted: boolean; readonly opensAtLogin: boolean };
  readonly folder: string;
  readonly words: readonly string[];
}

export interface StorageForm {
  readonly accessKeyId?: string;
  readonly account?: string;
  readonly bucket?: string;
  readonly endpoint?: string;
  readonly kind?: string;
  readonly region?: string;
  readonly secretAccessKey?: string;
}

export interface Problem {
  readonly code: string;
  readonly message: string;
}

/** Pages the app may open in a real browser window. Anything else is refused. */
export const LINKS = {
  amazonKeys: "https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html",
  chatGptExport: "https://help.openai.com/en/articles/7260999-how-do-i-export-my-chatgpt-history-and-data",
  claudeExport: "https://support.claude.com/en/articles/9450526-export-your-claude-data",
  cloudflareBucket: "https://dash.cloudflare.com/?to=/:account/r2/new",
  cloudflareKeys: "https://dash.cloudflare.com/?to=/:account/r2/api-tokens",
  docs: "https://traice.market/docs/traicer",
  traice: "https://app.traice.market/dashboard",
  traiceProfile: "https://app.traice.market/seller/onboarding/profile",
} as const;
export type LinkName = keyof typeof LINKS;
