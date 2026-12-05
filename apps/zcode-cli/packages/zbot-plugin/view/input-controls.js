const inputKey = "openzwork.zbot.pendingInputs.v2";
const oldInputKey = "openzwork.zbot.pendingInput.v1";
const localInputs = new Map();
try {
  const saved = JSON.parse(
    sessionStorage.getItem(inputKey) ?? sessionStorage.getItem(oldInputKey) ?? "[]",
  );
  for (const input of Array.isArray(saved) ? saved : [saved]) {
    if (input && typeof input.requestId === "string" && typeof input.text === "string")
      localInputs.set(input.requestId, input);
  }
} catch {}
const lastInput = [...localInputs.values()].at(-1);
if (lastInput) $("prompt").value = lastInput.text;
let revision = lastInput?.revisionOf ? { key: lastInput.revisionOf } : null;
function saveLocalInputs() {
  try {
    if (localInputs.size)
      sessionStorage.setItem(inputKey, JSON.stringify([...localInputs.values()]));
    else sessionStorage.removeItem(inputKey);
    sessionStorage.removeItem(oldInputKey);
  } catch {}
}
function pendingInputs() {
  return [
    ...new Map([
      ...(snapshot?.pendingRequests ?? []).map((i) => [i.requestId, i]),
      ...localInputs,
    ]).values(),
  ];
}
function updateSend() {
  $("draftMemoryQuery").disabled = busy || Boolean($("prompt").value) || Boolean(revision);
  const saved = [...localInputs.values()].some(
    (i) => i.text === $("prompt").value && i.revisionOf === revision?.key,
  );
  $("send").disabled = busy || saved || (!snapshot?.brainId && pendingInputs().length > 0);
}
async function submitInput(text, retry, prior) {
  const input = prior ?? {
    requestId: newRequestId(),
    text,
    ...(revision ? { revisionOf: revision.key } : {}),
  };
  localInputs.set(input.requestId, input);
  saveLocalInputs();
  let result;
  try {
    result = await call(retry ? "retry" : "send", input);
  } catch (e) {
    throw Error(String(e.message ?? e) + " (" + input.requestId + ")");
  }
  if (typeof result.accepted !== "boolean" || result.requestId !== input.requestId)
    throw Error(lang.sendPending);
  localInputs.delete(input.requestId);
  saveLocalInputs();
  if (!result.accepted) throw Error(result.reason ?? lang.rejected);
  if (revision?.key === input.revisionOf && $("prompt").value === input.text) {
    revision = null;
    $("prompt").value = "";
  }
}
