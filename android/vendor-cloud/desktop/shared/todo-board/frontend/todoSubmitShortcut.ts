import type { KeyboardEvent } from "react";

export function submitTodoOnCtrlEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
  if (event.defaultPrevented || event.key !== "Enter" || !event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
  // Some Android keyboards report keyCode 229 while confirming an IME candidate.
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

  event.preventDefault();
  if (event.repeat) return;
  event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
}
