/** Commands whose arguments may contain account credentials. Never put them in local chat history. */
export function isSensitiveChatCommand(text: string): boolean {
  return /^\/(?:login|l|register|reg|changepassword|changepass)(?:\s|$)/i.test(text.trim());
}

/** Keep the command visible for diagnostics while hiding all credential arguments. */
export function chatTextForDisplay(text: string): string {
  return isSensitiveChatCommand(text) ? `${text.trim().split(/\s/, 1)[0]} [已隐藏]` : text;
}
