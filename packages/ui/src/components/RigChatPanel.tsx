import { useState } from "react";
import { useRigChat } from "../hooks/useRigChat.js";

interface RigChatPanelProps {
  rigId: string;
}

export function RigChatPanel({ rigId }: RigChatPanelProps) {
  const { messages, isLoading, send, isSending, sendError } = useRigChat(rigId);
  const [input, setInput] = useState("");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = input.trim();
    if (!text || isSending) return;
    send({ body: text, sender: "ui" }, { onSuccess: () => setInput("") });
  };

  return (
    <div data-testid="rig-chat-panel" className="flex flex-col h-full">
      {/* Messages */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {isLoading ? (
          <div className="font-mono text-[10px] text-on-surface-variant text-center">Loading messages...</div>
        ) : messages.length === 0 ? (
          <div className="font-mono text-[10px] text-on-surface-variant text-center italic">No messages yet</div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} data-testid={`chat-msg-${msg.id}`}>
              {msg.kind === "topic" ? (
                <div
                  data-testid={`chat-topic-${msg.id}`}
                  className="border-t border-b border-outline-variant bg-background px-2 py-1.5 text-center font-mono text-[9px] uppercase tracking-wider text-on-surface-variant"
                >
                  {msg.topic}
                </div>
              ) : (
                <div className="border-l-2 border-outline-variant pl-2">
                  <div data-testid={`chat-sender-${msg.id}`} className="font-mono text-[9px] font-bold text-on-surface-variant">
                    {msg.sender}
                  </div>
                  <div className="font-mono text-[10px] leading-relaxed text-on-surface whitespace-pre-wrap">
                    {msg.body}
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Send form */}
      <form data-testid="chat-send-form" onSubmit={handleSubmit} className="border-t border-outline-variant p-2 flex gap-2">
        <input
          data-testid="chat-input"
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Type a message..."
          className="flex-1 px-2 py-1 border border-outline-variant font-mono text-[10px]"
          disabled={isSending}
        />
        <button
          data-testid="chat-send-btn"
          type="submit"
          disabled={isSending || !input.trim()}
          className="px-3 py-1 border border-outline-variant font-mono text-[9px] uppercase hover:bg-surface-high disabled:opacity-50"
        >
          Send
        </button>
      </form>
      {sendError && (
        <div role="alert" className="px-3 pb-2 font-mono text-[10px] text-destructive">
          Send not confirmed ({sendError.message}). Your draft is kept; try again.
        </div>
      )}
    </div>
  );
}
