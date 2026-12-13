// What a tool result's `_meta["workout-mcp/view"]` holds: the Worker writes it, the card reads it. See docs/mcp.md.
// No imports, so both tsconfigs can check it.

export const VIEW_KEY = 'workout-mcp/view';

export type StepRow =
  | { kind: 'repeat'; times: number; rows: StepRow[] }
  | { kind: 'step'; label: string; intensity: string; duration: string; targets: string[] };

export type PlannedTotals = { seconds: number; meters: number; steps: number; open_steps: number };

export type CardWorkout = {
  id: string;
  date: string;
  name: string;
  sport: string;
  sub_sport?: string;
  tags?: string[];
  notes?: string;
  comment?: string;
  completed_at?: string;
  planned: PlannedTotals;
  url: string;
  rows: StepRow[];
};

export type CardNote = { id: string; date?: string; end_date?: string; text?: string };

export type View = { open_url: string } & (
  | { kind: 'workouts'; workouts: CardWorkout[]; notes?: CardNote[]; message?: string }
  | { kind: 'deleted'; workout: { id: string; date: string; name: string; sport: string } }
  | { kind: 'note'; note: CardNote; deleted?: boolean }
  | { kind: 'file'; filename: string; bytes: number; workout: { name: string; date: string; sport: string } }
  | { kind: 'stats'; workout: CardWorkout | null; stats: unknown }
  | { kind: 'document'; title: string; markdown: string | null; purpose?: string; saved?: boolean }
  | { kind: 'recordings'; listing: unknown }
  | { kind: 'route'; route: unknown; points: Array<[number, number]> }
);

/** Distributes over the union, so each kind keeps its own fields. */
export type ViewBody = View extends infer V ? (V extends View ? Omit<V, 'open_url'> : never) : never;
