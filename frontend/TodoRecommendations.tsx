import { getTodoRecommendations } from "./api";
import { TodoRecommendationPanel } from "./TodoRecommendationPanel";
import type { NotebookState } from "./types";

export function TodoRecommendations(props: {
  state: NotebookState;
  day: string;
  column: string;
  controlsTarget: HTMLElement | null;
  refreshRecords?: () => Promise<boolean>;
  refreshDisabled?: boolean;
  onSaveFocus?: (focus: string) => Promise<unknown>;
  onOpenSettings?: () => void;
}) {
  return <TodoRecommendationPanel {...props} fetchPicks={getTodoRecommendations} />;
}
