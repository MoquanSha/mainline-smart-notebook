import type { NotebookState, TodoCommentAttachment } from "./types";
import type { Recommendation } from "../runtime/app/ai/todo-recommendations";
import { getAccessToken } from "./auth";

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getAccessToken();
  const response = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new ApiError(payload?.error ?? `请求失败（${response.status}）`, response.status);
  }

  return response.json() as Promise<T>;
}

function visibleState(state: NotebookState): NotebookState {
  return {
    ...state,
    tasks: state.tasks.filter((item) => !item.deletedAt),
    captures: state.captures.filter((item) => !item.deletedAt),
    proposals: state.proposals.filter((item) => !item.deletedAt),
    dailyTasks: state.dailyTasks.filter((item) => !item.deletedAt),
    days: state.days.filter((item) => !item.deletedAt),
  };
}

export async function getState(): Promise<NotebookState> {
  return visibleState(await request<NotebookState>("/api/state"));
}

export function getTodoRecommendations(
  column: string,
  zone: string,
  revision: string,
  signal: AbortSignal,
  refresh = false,
  extra?: { timeBucket?: string; snoozedIds?: string[] },
) {
  return request<{revision?: string; picks: Recommendation[] | null}>("/api/todo-recommendations", {
    method: "POST",
    body: JSON.stringify({ column, zone, revision, refresh, ...extra }),
    signal,
  });
}

export async function saveProviderApiKey(apiKey: string): Promise<NotebookState> {
  return visibleState(await request<NotebookState>("/api/ai-key", {
    method: "POST",
    body: JSON.stringify({ apiKey }),
  }));
}

export async function clearProviderApiKey(): Promise<NotebookState> {
  return visibleState(await request<NotebookState>("/api/ai-key", {
    method: "POST",
    body: JSON.stringify({ clear: true }),
  }));
}

export async function performAction(
  action: string,
  payload: Record<string, unknown> = {},
): Promise<NotebookState> {
  return visibleState(await request<NotebookState>("/api/action", {
    method: "POST",
    body: JSON.stringify({ action, ...payload }),
  }));
}

export async function organizeCaptures(
  captureIds?: string[],
): Promise<NotebookState> {
  return visibleState(await request<NotebookState>("/api/organize", {
    method: "POST",
    body: JSON.stringify({ captureIds }),
  }));
}

export async function importData(file: File): Promise<NotebookState> {
  const text = await file.text();
  return performAction("data.import", { text, filename: file.name });
}

export async function uploadTodoCommentImage(file: File): Promise<TodoCommentAttachment> {
  const payload = await request<{ attachment: TodoCommentAttachment }>("/api/todo-comment-image", {
    method: "POST",
    headers: {
      "Content-Type": file.type,
      "X-File-Name": encodeURIComponent(file.name),
    },
    body: file,
  });
  return payload.attachment;
}

export function downloadExport(): void {
  window.location.href = "/api/export";
}
