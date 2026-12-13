import type { KeyboardEvent } from "react";

export function submitTodoOnCtrlEnter(event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) {
  const hasPrimaryModifier = (event.ctrlKey && !event.metaKey) || (event.metaKey && !event.ctrlKey);
  if (event.defaultPrevented || event.key !== "Enter" || !hasPrimaryModifier || event.altKey || event.shiftKey) return;
  // Some Android keyboards report keyCode 229 while confirming an IME candidate.
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

  event.preventDefault();
  if (event.repeat) return;
  event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
}
