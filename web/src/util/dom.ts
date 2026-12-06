type Child = Node | string | null | undefined | false;

export interface Props {
  class?: string;
  id?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  title?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  rows?: number;
  maxLength?: number;
  autocomplete?: string;
  spellcheck?: boolean;
  role?: string;
  hidden?: boolean;
  min?: string;
  max?: string;
  dataset?: Record<string, string>;
  aria?: Record<string, string>;
  on?: Partial<{ [K in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[K]) => void }>;
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  const target = el as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) {
      continue;
    }
    if (key === "class") {
      el.className = value as string;
    } else if (key === "dataset") {
      for (const [k, v] of Object.entries(value as Record<string, string>)) {
        el.dataset[k] = v;
      }
    } else if (key === "aria") {
      for (const [k, v] of Object.entries(value as Record<string, string>)) {
        el.setAttribute("aria-" + k, v);
      }
    } else if (key === "on") {
      for (const [name, handler] of Object.entries(value as Record<string, EventListener>)) {
        el.addEventListener(name, handler);
      }
    } else if (key === "maxLength") {
      target["maxLength"] = value;
    } else {
      target[key] = value;
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    el.append(child);
  }
  return el;
}

export function clear(el: Element): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

export function toast(message: string, tone: "info" | "error" = "info"): void {
  const host = document.querySelector(".toast-host") ?? document.body.appendChild(h("div", { class: "toast-host", role: "status" }));
  const node = h("div", { class: "toast toast-" + tone }, message);
  host.append(node);
  window.setTimeout(() => node.classList.add("toast-out"), 3200);
  window.setTimeout(() => node.remove(), 3800);
}
