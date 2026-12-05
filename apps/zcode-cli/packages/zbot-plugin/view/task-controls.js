function showRevision() {
  const key = revision?.key;
  $("revisionBox").hidden = !key;
  updateSend();
  if (key)
    $("revisionTitle").textContent =
      lang.revisionTitle +
      " · " +
      (snapshot?.items.find((item) => item.key === key)?.title ?? revision?.title ?? "");
}
$("cancelRevision").onclick = () => {
  revision = null;
  showRevision();
  $("prompt").focus();
};
let reader = null;
function closeReader() {
  reader = null;
  $("deliveryReader").hidden = true;
  $("deliveryText").textContent = "";
}
async function readPage(view, preview = false) {
  $("readMore").disabled = true;
  try {
    const { delivery } = await call("delivery", {
      key: view.key,
      ...(preview ? {} : { offset: view.offset }),
    });
    if (reader !== view) return;
    if (!delivery) throw Error(lang.noDelivery);
    if (view.offset === 0) {
      $("deliveryFiles").replaceChildren(...delivery.files.map((file) => node("li", file.name)));
      $("deliveryFiles").hidden = !delivery.files.length;
    }
    $("deliveryText").append(document.createTextNode(delivery.text));
    view.offset = delivery.nextOffset;
    $("readMore").hidden = view.offset === undefined;
  } finally {
    if (reader === view) $("readMore").disabled = false;
  }
}
function openReader(item, preview = false) {
  reader = { key: item.key, offset: 0 };
  $("deliveryText").textContent = "";
  $("deliveryFiles").hidden = true;
  $("deliveryHeading").textContent = item.title;
  $("deliveryReader").hidden = false;
  $("readMore").hidden = false;
  $("deliveryReader").scrollIntoView({ block: "nearest" });
  return readPage(reader, preview);
}
$("closeDelivery").onclick = closeReader;
$("readMore").onclick = () =>
  reader && reader.offset !== undefined && action(() => readPage(reader));
function taskCard(item) {
  const card = node("div", undefined, "stack");
  card.dataset.assignment = item.key;
  if (item.focused) {
    card.dataset.focused = "";
    card.tabIndex = -1;
  }
  const line = node("div", undefined, "row");
  line.append(
    item.sessionId ? sessionButton(item.sessionId, item.title) : node("span", item.title),
    node("span", lang[item.status] ?? item.status, "secondary state"),
  );
  card.append(line);
  if (item.observationUnavailable) card.append(node("span", lang.unavailableStatus, "secondary"));
  if (item.deliveryPending) card.append(node("span", lang.pendingDelivery, "secondary"));
  if (item.status === "needs_attention" && item.sessionId)
    card.append(
      button(lang.viewQuestions, () =>
        chooseChat({ sessionId: item.sessionId, title: item.title }),
      ),
    );
  if (item.status !== "completed" || !item.sessionId) return card;
  if (item.delivery?.text) card.append(node("p", item.delivery.text, "delivery"));
  if (item.delivery?.files.length) {
    const files = node("ul");
    for (const file of item.delivery.files) files.append(node("li", file.name));
    card.append(files);
  }
  const actions = node("div", undefined, "actions");
  if (item.delivery?.nextOffset !== undefined)
    actions.append(button(lang.fullReply, () => openReader(item)));
  if (!item.delivery) actions.append(button(lang.loadDelivery, () => openReader(item, true)));
  const revise = button(lang.revise, () => {
    if (busy) return;
    revision = { key: item.key, title: item.title };
    showRevision();
    $("prompt").focus();
  });
  revise.dataset.revise = "";
  actions.append(revise);
  card.append(actions);
  return card;
}
function appendOption(group, label, input, option) {
  label.append(input, document.createTextNode(option.label));
  group.append(label);
  if (option.description) {
    const description = node("p", option.description, "secondary");
    description.id = newRequestId();
    input.setAttribute("aria-describedby", description.id);
    group.append(description);
  }
  if (option.preview) {
    const details = node("details");
    details.append(
      node("summary", lang.optionPreview + " · " + option.label),
      node("pre", option.preview, "option-preview"),
    );
    group.append(details);
  }
}
async function findChats(query, cursor) {
  const request = ++searchRequest;
  const page = await call("chats", { query, ...(cursor ? { cursor } : {}) });
  if (request !== searchRequest || !snapshot?.granted) return;
  const list = $("chatList");
  if (!cursor) list.replaceChildren();
  list.querySelector("[data-more]")?.remove();
  for (const chat of page.sessions) {
    const entry = button(chat.title + " · " + chat.workspace, () => chooseChat(chat), "link");
    entry.dataset.chat = chat.sessionId;
    list.append(entry);
  }
  if (page.nextCursor) {
    const more = button(lang.moreChats, () => findChats(query, page.nextCursor));
    more.dataset.more = "";
    list.append(more);
  }
  if (!list.children.length) list.append(node("p", lang.noChats));
}
$("chatSearch").onsubmit = (event) => {
  event.preventDefault();
  action(() => findChats($("chatQuery").value.trim()));
};
$("openQuestionChat").onclick = () =>
  selectedChat && action(() => call("open", { sessionId: selectedChat.sessionId }));
$("reloadQuestions").onclick = () => selectedChat && action(() => chooseChat(selectedChat));
function questionForm(chat, item) {
  const form = node("form", undefined, "card stack");
  const fields = item.questions.map((q, index) => {
    const group = node("fieldset");
    group.append(node("legend", q.question));
    for (const option of q.options) {
      const label = node("label"),
        input = node("input");
      input.type = q.multiSelect ? "checkbox" : "radio";
      input.name = "option-" + index;
      input.value = option.value;
      appendOption(group, label, input, option);
    }
    const other = node("input"),
      label = node("label", lang.other);
    other.type = "text";
    other.maxLength = 16000;
    other.id = newRequestId();
    label.htmlFor = other.id;
    group.append(label, other);
    form.append(group);
    return { q, group, other };
  });
  const submit = node("button", lang.answer);
  submit.type = "submit";
  form.append(submit);
  form.onsubmit = (event) => {
    event.preventDefault();
    if (submit.disabled || selectedChat !== chat) return;
    const entries = [];
    for (const { q, group, other } of fields) {
      const checked = [...group.querySelectorAll("input:checked")].map((o) => o.value);
      const extra = other.value.trim();
      const values = extra && !q.multiSelect ? [extra] : [...checked, ...(extra ? [extra] : [])];
      if (values.length) entries.push([q.question, values]);
    }
    if (!entries.length) {
      $("questionStatus").textContent = lang.needAnswer;
      return;
    }
    submit.disabled = true;
    action(async () => {
      try {
        const result = await call("answerQuestion", {
          sessionId: chat.sessionId,
          id: item.id,
          answers: Object.fromEntries(entries),
        });
        if (selectedChat !== chat) return;
        await chooseChat(chat, result.status === "accepted" ? lang.answered : lang.ended);
      } finally {
        submit.disabled = false;
      }
    });
  };
  return form;
}
async function chooseChat(chat, notice = "") {
  const request = ++questionRequest;
  selectedChat = chat;
  $("questionBoard").open = true;
  $("selectedChat").hidden = false;
  $("chatName").textContent = chat.title;
  $("chatQuestions").replaceChildren();
  $("questionStatus").textContent = notice;
  const data = await call("questions", { sessionId: chat.sessionId });
  if (request !== questionRequest || !snapshot?.granted) return;
  $("chatQuestions").replaceChildren(...data.questions.map((q) => questionForm(chat, q)));
  if (!data.questions.length && !notice) $("questionStatus").textContent = lang.noQuestions;
}
let reportDecisionKey;
function renderReportDecisions(reports) {
  const key = JSON.stringify([lang.resendReport, reports]);
  if (reportDecisionKey === key) return;
  reportDecisionKey = key;
  const section = $("reportDecisions");
  section.hidden = !reports.length;
  section.replaceChildren(
    ...reports.map(({ requestId, model, assignments }) => {
      const card = node("div", undefined, "card stack");
      card.setAttribute("role", "group");
      card.setAttribute("aria-label", assignments.join(" · "));
      const controls = node("div", undefined, "actions");
      controls.append(
        button(lang.resendReport, () => call("resolveReport", { requestId, action: "resend" })),
        button(lang.discardReport, () => call("resolveReport", { requestId, action: "discard" })),
      );
      card.append(
        node("strong", assignments.join(" · ")),
        node(
          "p",
          lang.reportUnconfirmed.replace("{model}", () => model || lang.follow),
        ),
        controls,
      );
      return card;
    }),
  );
}
