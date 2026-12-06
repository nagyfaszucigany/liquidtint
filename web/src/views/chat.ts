import { h, clear, toast } from "../util/dom";
import { Bubble, type RevealPayload } from "../render/bubble";
import { MAX_BODY_CHARS } from "../crypto/e2ee";
import type { AppContext, View } from "../context";
import type { Contact, InboxRecord, OutgoingRecord } from "../types";
import type { WsState } from "../services/ws-client";
import { removeContact } from "../services/contacts";

const TTL_OPTIONS: Array<{ label: string; secs: number }> = [
  { label: "30 seconds", secs: 30 },
  { label: "1 minute", secs: 60 },
  { label: "5 minutes", secs: 300 },
  { label: "1 hour", secs: 3600 },
  { label: "1 day", secs: 86400 },
  { label: "7 days", secs: 604800 },
];

type FlameState = "lit" | "burning" | "out";

interface Row {
  id: string;
  el: HTMLDivElement;
  bubble: Bubble | null;
  flame: HTMLSpanElement;
  note: HTMLSpanElement;
  timer: HTMLElement;
  expiresAt: number;
  burnOnRead: boolean;
  side: "in" | "out";
  createdAt: number;
}

interface ThreadEntry {
  id: string;
  side: "in" | "out";
  createdAt: number;
  expiresAt: number;
  burnOnRead: boolean;
  statusText: string;
  flame: FlameState;
  tombstone: boolean;
}

let selectedContactId: string | null = null;

function flameIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M12 2c1 4-2 5.5-2 8.5 0 1.4.8 2.5 2 2.5 0-2 3-3 3-6 2 2 4 5 4 8a7 7 0 1 1-14 0c0-3 2-5 3-7 1 1 1.500 2 2 2-.5-3 0-5 2-8z");
  path.setAttribute("fill", "currentColor");
  svg.append(path);
  return svg;
}

function formatRemaining(secs: number): string {
  if (secs <= 0) {
    return "expired";
  }
  if (secs < 90) {
    return secs + "s";
  }
  if (secs < 5400) {
    return Math.round(secs / 60) + "m";
  }
  if (secs < 172800) {
    return Math.round(secs / 3600) + "h";
  }
  return Math.round(secs / 86400) + "d";
}

function readWindowMs(chars: number): number {
  return Math.min(90000, Math.max(8000, 6000 + chars * 70));
}

export function renderChat(root: HTMLElement, ctx: AppContext): View {
  clear(root);
  const rows = new Map<string, Row>();
  let contacts: Contact[] = [];
  let inbox: InboxRecord[] = [];
  let outgoing: OutgoingRecord[] = [];
  let destroyed = false;
  let typingTimer = 0;

  const stateDot = h("span", { class: "dot dot-off", title: "connection" });
  const stateLabel = h("span", { class: "state-label" }, "offline");
  const contactList = h("ul", { class: "contact-list", role: "list" });
  const threadTitle = h("h2", { class: "thread-title" }, "");
  const threadSub = h("span", { class: "thread-sub" }, "");
  const messageList = h("div", { class: "messages", role: "log" });
  const emptyState = h("div", { class: "empty" }, "Pair a contact to start. Messages disappear after one read.");
  const composerInput = h("textarea", { class: "composer-input", rows: 1, placeholder: "Message", maxLength: MAX_BODY_CHARS, spellcheck: false, autocomplete: "off" });
  const burnToggle = h("input", { type: "checkbox", id: "burn-toggle", checked: true });
  const ttlSelect = h("select", { class: "ttl-select", disabled: true, title: "Timer used when burn-on-read is off" });
  for (const option of TTL_OPTIONS) {
    ttlSelect.append(h("option", { value: String(option.secs) }, option.label));
  }
  ttlSelect.value = "300";
  const sendButton = h("button", { class: "btn btn-primary send", type: "button" }, "Send");
  const threadPane = h("section", { class: "pane-thread" });
  const listPane = h("aside", { class: "pane-list" });
  const shell = h("div", { class: "chat-shell" }, listPane, threadPane);

  burnToggle.addEventListener("change", () => {
    ttlSelect.disabled = burnToggle.checked;
  });

  const setConnection = (state: WsState): void => {
    const online = state === "online";
    stateDot.className = "dot " + (online ? "dot-on" : state === "connecting" || state === "authenticating" ? "dot-wait" : "dot-off");
    stateLabel.textContent = state === "suspended" ? "paused" : state;
  };
  setConnection(ctx.ws.state);
  const offState = ctx.ws.on("state", setConnection);

  const unknownSenders = (): string[] => {
    const known = new Set(contacts.map((c) => c.id));
    const seen = new Set<string>();
    for (const record of inbox) {
      if (!known.has(record.senderId)) {
        seen.add(record.senderId);
      }
    }
    return [...seen];
  };

  const unreadFor = (id: string): number => inbox.filter((r) => r.senderId === id && r.viewedAt === null).length;

  const renderContacts = (): void => {
    clear(contactList);
    for (const contact of contacts) {
      const unread = unreadFor(contact.id);
      const item = h(
        "li",
        { class: "contact" + (contact.id === selectedContactId ? " contact-active" : ""), role: "listitem" },
        h(
          "button",
          { class: "contact-btn", type: "button", on: { click: () => selectContact(contact.id) } },
          h("span", { class: "dot " + (ctx.messages.isPresent(contact.id) ? "dot-on" : "dot-off") }),
          h("span", { class: "contact-name" }, contact.handle),
          contact.verified ? h("span", { class: "badge" }, "verified") : h("span", { class: "badge badge-warn" }, "unverified"),
          unread > 0 ? h("span", { class: "unread" }, String(unread)) : null,
        ),
      );
      contactList.append(item);
    }
    for (const senderId of unknownSenders()) {
      const count = inbox.filter((r) => r.senderId === senderId).length;
      contactList.append(
        h(
          "li",
          { class: "contact contact-unknown" + (senderId === selectedContactId ? " contact-active" : "") },
          h(
            "button",
            { class: "contact-btn", type: "button", on: { click: () => selectContact(senderId) } },
            h("span", { class: "dot dot-wait" }),
            h("span", { class: "contact-name" }, "Unpaired " + senderId.slice(0, 6)),
            h("span", { class: "unread" }, String(count)),
          ),
        ),
      );
    }
    if (contacts.length === 0 && unknownSenders().length === 0) {
      contactList.append(h("li", { class: "contact-empty" }, "No contacts yet"));
    }
  };

  const currentContact = (): Contact | undefined => contacts.find((c) => c.id === selectedContactId);

  const entriesFor = (contactId: string): ThreadEntry[] => {
    const entries: ThreadEntry[] = [];
    for (const record of inbox) {
      if (record.senderId !== contactId) {
        continue;
      }
      entries.push({
        id: record.id,
        side: "in",
        createdAt: record.envelope.created_at,
        expiresAt: record.expiresAt,
        burnOnRead: record.envelope.burn_on_read,
        statusText: record.envelope.burn_on_read ? "burns after reading" : "timer",
        flame: "lit",
        tombstone: false,
      });
    }
    for (const record of outgoing) {
      if (record.contactId !== contactId) {
        continue;
      }
      entries.push({
        id: record.id,
        side: "out",
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
        burnOnRead: record.burnOnRead,
        statusText: record.status,
        flame: "lit",
        tombstone: false,
      });
    }
    for (const stone of ctx.messages.listTombstones()) {
      if (stone.contactId === contactId) {
        entries.push({
          id: stone.id,
          side: "out",
          createdAt: Math.floor(stone.until / 1000),
          expiresAt: 0,
          burnOnRead: true,
          statusText: "burnt on both sides",
          flame: "out",
          tombstone: true,
        });
      }
    }
    return entries.sort((a, b) => a.createdAt - b.createdAt);
  };

  const makeRow = (entry: ThreadEntry): Row => {
    const flame = h("span", { class: "flame flame-" + entry.flame });
    flame.append(flameIcon());
    const note = h("span", { class: "msg-note" }, entry.statusText);
    const timerFill = h("i", {});
    const timer = h("div", { class: "burn-timer", hidden: true }, timerFill);
    const el = h("div", { class: "msg msg-" + entry.side, dataset: { id: entry.id } });
    const row: Row = { id: entry.id, el, bubble: null, flame, note, timer, expiresAt: entry.expiresAt, burnOnRead: entry.burnOnRead, side: entry.side, createdAt: entry.createdAt };
    if (!entry.tombstone) {
      const maxWidth = Math.max(180, Math.min(420, Math.floor(messageList.clientWidth * 0.82) || 300));
      row.bubble = new Bubble({
        side: entry.side,
        maxWidth,
        label: entry.side === "in" ? "Tap to reveal" : "Your message - tap to view",
        request: async (): Promise<RevealPayload> => {
          if (entry.side === "in") {
            const view = await ctx.messages.beginView(entry.id);
            return { text: view.text, readMs: readWindowMs(view.text.length), burnAfter: view.burnOnRead, commit: view.commit, abort: view.abort };
          }
          const text = await ctx.messages.openOwn(entry.id);
          return { text, readMs: readWindowMs(text.length), burnAfter: false, commit: async () => undefined, abort: () => undefined };
        },
        onRevealed: (readMs) => {
          row.flame.className = "flame flame-burning";
          timer.hidden = false;
          timerFill.style.animationDuration = readMs + "ms";
          timerFill.classList.remove("run");
          void timerFill.offsetWidth;
          timerFill.classList.add("run");
        },
        onEnded: (reason) => {
          timer.hidden = true;
          if (reason === "burnt") {
            row.flame.className = "flame flame-out";
            row.note.textContent = "burnt";
            row.expiresAt = 0;
            window.setTimeout(() => {
              if (!destroyed) {
                row.el.classList.add("msg-gone");
              }
            }, 1800);
          } else {
            row.flame.className = "flame flame-lit";
          }
        },
        onError: (message) => toast(message, "error"),
      });
      el.append(row.bubble.element);
    } else {
      el.append(h("div", { class: "bubble bubble-burnt" }));
    }
    el.append(h("div", { class: "msg-meta" }, flame, note), timer);
    return row;
  };

  const reconcile = (): void => {
    const contactId = selectedContactId;
    if (!contactId) {
      for (const row of rows.values()) {
        row.bubble?.destroy();
        row.el.remove();
      }
      rows.clear();
      return;
    }
    const entries = entriesFor(contactId);
    const wanted = new Set(entries.map((e) => e.id));
    for (const [id, row] of rows) {
      if (!wanted.has(id)) {
        row.bubble?.destroy();
        row.el.remove();
        rows.delete(id);
      }
    }
    for (const entry of entries) {
      let row = rows.get(entry.id);
      if (!row) {
        row = makeRow(entry);
        rows.set(entry.id, row);
      }
      row.expiresAt = entry.expiresAt;
      if (entry.tombstone) {
        row.flame.className = "flame flame-out";
        row.note.textContent = entry.statusText;
      } else if (row.bubble && row.bubble.currentState !== "ended" && !row.bubble.isRevealed) {
        row.note.textContent = entry.statusText;
      } else if (entry.side === "out" && row.bubble && !row.bubble.isRevealed) {
        row.note.textContent = entry.statusText;
      }
      messageList.append(row.el);
    }
    emptyState.hidden = entries.length > 0;
    if (entries.length === 0) {
      emptyState.textContent = "No unread messages. Anything you send or receive burns after one view.";
    }
  };

  const renderThreadHeader = (): void => {
    const contact = currentContact();
    if (contact) {
      threadTitle.textContent = contact.handle;
      threadSub.textContent = (ctx.messages.isPresent(contact.id) ? "online" : "offline") + " - " + (contact.verified ? "verified" : "unverified");
    } else if (selectedContactId) {
      threadTitle.textContent = "Unpaired " + selectedContactId.slice(0, 6);
      threadSub.textContent = "pair this sender to read their messages";
    } else {
      threadTitle.textContent = "";
      threadSub.textContent = "";
    }
    const open = selectedContactId !== null;
    shell.classList.toggle("thread-open", open);
    composer.hidden = !open || !contact;
  };

  const selectContact = (id: string): void => {
    if (selectedContactId !== id) {
      for (const row of rows.values()) {
        row.bubble?.destroy();
        row.el.remove();
      }
      rows.clear();
    }
    selectedContactId = id;
    renderThreadHeader();
    renderContacts();
    reconcile();
    messageList.scrollTop = messageList.scrollHeight;
    if (!contacts.find((c) => c.id === id)) {
      toast("Pair this sender with a QR or link to read their messages");
    }
  };

  const doSend = async (): Promise<void> => {
    const contact = currentContact();
    const text = composerInput.value.trim();
    if (!contact || text.length === 0) {
      return;
    }
    sendButton.disabled = true;
    try {
      await ctx.messages.send(contact.id, text, {
        burnOnRead: burnToggle.checked,
        ttlSecs: burnToggle.checked ? null : Number(ttlSelect.value),
      });
      composerInput.value = "";
      composerInput.style.height = "auto";
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      sendButton.disabled = false;
      composerInput.focus();
    }
  };

  sendButton.addEventListener("click", () => {
    void doSend();
  });
  composerInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void doSend();
    }
  });
  composerInput.addEventListener("input", () => {
    composerInput.style.height = "auto";
    composerInput.style.height = Math.min(140, composerInput.scrollHeight) + "px";
    if (selectedContactId) {
      ctx.messages.sendTyping(selectedContactId);
    }
  });

  const composer = h(
    "div",
    { class: "composer glass", hidden: true },
    h("div", { class: "composer-options" }, h("label", { class: "check" }, burnToggle, h("span", {}, "Burn after reading")), ttlSelect),
    h("div", { class: "composer-row" }, composerInput, sendButton),
  );

  const back = h("button", { class: "btn btn-ghost back", type: "button", on: { click: () => { selectedContactId = null; renderThreadHeader(); reconcile(); renderContacts(); } } }, "Back");
  const removeBtn = h(
    "button",
    {
      class: "btn btn-ghost",
      type: "button",
      title: "Remove contact",
      on: {
        click: () => {
          void (async () => {
            const contact = currentContact();
            if (contact && window.confirm("Remove " + contact.handle + "?")) {
              await removeContact(contact.id);
              selectedContactId = null;
              await refresh();
            }
          })();
        },
      },
    },
    "Remove",
  );

  listPane.append(
    h(
      "header",
      { class: "bar" },
      h("div", { class: "brand brand-small" }, h("span", { class: "brand-mark" }), h("strong", {}, "Veil")),
      h("div", { class: "bar-actions" }, h("button", { class: "btn btn-icon", type: "button", title: "Pair contact", on: { click: () => ctx.navigate("pairing") } }, "+"), h("button", { class: "btn btn-icon", type: "button", title: "Diagnostics", on: { click: () => ctx.navigate("diagnostics") } }, "\u2699")),
    ),
    h("div", { class: "me" }, h("span", { class: "muted" }, "you are "), h("strong", {}, ctx.identity.profile.handle), h("span", { class: "conn" }, stateDot, stateLabel)),
    contactList,
  );
  threadPane.append(
    h("header", { class: "bar" }, back, h("div", { class: "thread-head" }, threadTitle, threadSub), removeBtn),
    h("div", { class: "messages-wrap" }, emptyState, messageList),
    composer,
  );
  root.append(shell);

  const refresh = async (): Promise<void> => {
    if (destroyed) {
      return;
    }
    [contacts, inbox, outgoing] = await Promise.all([ctx.messages.contacts(), ctx.messages.listInbox(), ctx.messages.listOutgoing()]);
    ctx.messages.watch(contacts.map((c) => c.id));
    renderContacts();
    renderThreadHeader();
    reconcile();
  };

  const offChanged = ctx.messages.on("changed", () => void refresh());
  const offContacts = ctx.messages.on("contacts", () => void refresh());
  const offPresence = ctx.messages.on("presence", () => {
    renderContacts();
    renderThreadHeader();
  });
  const offTyping = ctx.messages.on("typing", (from) => {
    if (from === selectedContactId) {
      threadSub.textContent = "typing...";
      window.clearTimeout(typingTimer);
      typingTimer = window.setTimeout(renderThreadHeader, 2500);
    }
  });
  const offError = ctx.messages.on("error", (message) => toast(message, "error"));

  const ticker = window.setInterval(() => {
    const now = Math.floor(Date.now() / 1000);
    for (const row of rows.values()) {
      if (row.expiresAt > 0 && row.bubble && !row.bubble.isRevealed && row.bubble.currentState !== "ended") {
        const remaining = row.expiresAt - now;
        const base = row.side === "out" ? row.note.textContent?.split(" - ")[0] ?? "" : row.burnOnRead ? "burns after reading" : "timer";
        row.note.textContent = base + " - expires in " + formatRemaining(remaining);
      }
    }
  }, 1000);

  void refresh();

  return {
    destroy: () => {
      destroyed = true;
      window.clearInterval(ticker);
      window.clearTimeout(typingTimer);
      offState();
      offChanged();
      offContacts();
      offPresence();
      offTyping();
      offError();
      for (const row of rows.values()) {
        row.bubble?.destroy();
      }
      rows.clear();
      clear(root);
    },
  };
}
