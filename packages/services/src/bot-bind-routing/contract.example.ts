import type { BindingHandlers, BindingInput } from "./contract.js";

export function requestWindowBinding(
  handlers: BindingHandlers,
  input: BindingInput,
  signal: AbortSignal,
) {
  return handlers.create(input, signal);
}
