import { X } from "lucide-react";
import { useEffect } from "react";
import { create } from "zustand";
import { useT } from "../../i18n";
import { IconButton } from "./controls";

type ToastMessage = {
  id: number;
  message: string;
  tone: "info" | "error" | "approval";
};
let lastId = 0;
const useToasts = create<{ messages: ToastMessage[] }>(() => ({
  messages: [],
}));

/** Shows a non-blocking app notification. Approval messages stay until dismissed. */
export function toast(message: string, tone: ToastMessage["tone"] = "info") {
  const id = ++lastId;
  useToasts.setState(({ messages }) => ({
    messages: [...messages, { id, message, tone }],
  }));
  return () => dismiss(id);
}

function dismiss(id: number) {
  useToasts.setState(({ messages }) => ({
    messages: messages.filter((message) => message.id !== id),
  }));
}

function Toast({ id, message, tone }: ToastMessage) {
  const t = useT();
  useEffect(() => {
    if (tone === "approval") return;
    const timer = window.setTimeout(() => dismiss(id), 4000);
    return () => window.clearTimeout(timer);
  }, [id, tone]);
  return (
    <div
      className="ui-toast"
      role={tone === "error" ? "alert" : "status"}
      data-tone={tone}
    >
      <span>{message}</span>
      <IconButton label={t("ui.toast.close")} onClick={() => dismiss(id)}>
        <X size={14} aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/** Mounts the app's notification viewport once. */
export function ToastViewport() {
  const messages = useToasts((state) => state.messages);
  return (
    <div className="ui-toast-viewport">
      {messages.slice(0, 3).map((message) => (
        <Toast key={message.id} {...message} />
      ))}
    </div>
  );
}
