import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Loader2, Send, X } from "lucide-react"
import { toast } from "sonner"

import { chatAPI } from "@food/api"
import { useChatSocket } from "@food/hooks/useChatSocket"

/**
 * The rider's side of an order chat with the restaurant (or the customer).
 *
 * QA #49: a restaurant could message the rider -- the server stored the
 * message and emitted it into the rider's `delivery:<id>` room -- but the rider
 * app had no screen that read those threads, so the message never showed. This
 * sheet lists the order's thread with that peer, listens on the rider's room,
 * and polls the order's threads as a fallback for a WebView whose socket
 * dropped while the app was in the background.
 */

const REQUEST_CONFIG = { contextModule: "delivery" }
const POLL_MS = 5000

const PEER_LABELS = {
  RESTAURANT: "Restaurant",
  USER: "Customer",
}

export const isOrderObjectId = (value) => /^[a-f0-9]{24}$/i.test(String(value ?? ""))

/** The database id of an order object, whatever key the rider app holds it under. */
export const resolveChatOrderId = (order) => {
  if (!order) return null
  const candidates = [order.orderMongoId, order._id, order.id, order.orderId]
  return candidates.find((value) => isOrderObjectId(value)) || null
}

const clockTime = (value) =>
  value
    ? new Date(value).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true })
    : ""

const peerRoleOf = (conversation) => String(conversation?.peerToken || "").split(":")[0]

/** True when a message belongs to this rider's thread with `peerRole` on `orderId`. */
export const isMessageForThread = (message, orderId, peerRole) => {
  if (!message || String(message.orderId || "") !== String(orderId || "")) return false
  const roles = [message.senderRole, message.recipientRole]
  return roles.includes("DELIVERY_PARTNER") && roles.includes(peerRole)
}

const mergeMessages = (prev, incoming) => {
  if (!incoming?.length) return prev
  const byId = new Map(prev.map((m) => [m.id, m]))
  let changed = false
  for (const message of incoming) {
    if (!message?.id) continue
    const existing = byId.get(message.id)
    if (!existing || existing.readAt !== message.readAt) {
      byId.set(message.id, { ...existing, ...message })
      changed = true
    }
  }
  if (!changed) return prev
  return [...byId.values()].sort(
    (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime(),
  )
}

export default function OrderChatSheet({ orderId, peerRole = "RESTAURANT", title, subtitle, onClose }) {
  const [conversationId, setConversationId] = useState(null)
  const [messages, setMessages] = useState([])
  const [loading, setLoading] = useState(true)
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const bottomRef = useRef(null)
  const conversationIdRef = useRef(null)
  conversationIdRef.current = conversationId

  const peerLabel = PEER_LABELS[peerRole] || "Chat"

  const token = useMemo(() => {
    try {
      return localStorage.getItem("delivery_accessToken") || ""
    } catch {
      return ""
    }
  }, [])

  const markRead = useCallback((id) => {
    if (!id) return
    chatAPI.markRead(id, REQUEST_CONFIG).catch(() => {})
  }, [])

  // The order's threads, each with its latest messages. Used for the first
  // load and as the polling fallback.
  const refresh = useCallback(async ({ initial = false } = {}) => {
    if (!orderId) return
    const listed = await chatAPI.listConversations({ orderId }, REQUEST_CONFIG)
    const rows = listed?.data?.data?.conversations ?? []
    const thread = rows.find((c) => peerRoleOf(c) === peerRole)
    if (!thread) return

    if (!conversationIdRef.current) setConversationId(thread.conversationId)

    if (initial) {
      // Opening the history marks the peer's messages read.
      const history = await chatAPI.getHistory(
        { conversationId: thread.conversationId, limit: 100 },
        REQUEST_CONFIG,
      )
      setMessages((prev) => mergeMessages(prev, history?.data?.data?.messages ?? thread.messages ?? []))
      return
    }

    setMessages((prev) => mergeMessages(prev, thread.messages ?? []))
    if (Number(thread.unread) > 0) markRead(thread.conversationId)
  }, [orderId, peerRole, markRead])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    refresh({ initial: true })
      .catch(() => {
        if (!cancelled) toast.error("Could not open the chat")
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    const timer = window.setInterval(() => {
      refresh().catch(() => {})
    }, POLL_MS)

    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [refresh])

  const handleIncoming = useCallback(
    (payload) => {
      const message = payload?.message || payload
      if (!isMessageForThread(message, orderId, peerRole)) return
      if (!conversationIdRef.current) setConversationId(message.conversationId)
      setMessages((prev) => mergeMessages(prev, [message]))
      if (message.senderRole === peerRole) markRead(message.conversationId)
    },
    [orderId, peerRole, markRead],
  )

  useChatSocket({ token, module: "delivery", onMessage: handleIncoming, enabled: Boolean(orderId) })

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" })
  }, [messages])

  const handleSend = async () => {
    const text = draft.trim()
    if (!text || sending || !orderId) return
    setSending(true)
    try {
      const response = await chatAPI.sendMessage({ orderId, peerRole, text }, REQUEST_CONFIG)
      const sent = response?.data?.data?.message
      setDraft("")
      if (sent) {
        if (!conversationIdRef.current) setConversationId(sent.conversationId)
        setMessages((prev) => mergeMessages(prev, [sent]))
      }
    } catch (error) {
      toast.error(error?.response?.data?.message || "Message not sent")
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="fixed inset-0 z-[300] flex items-end justify-center bg-black/40" role="dialog" aria-modal="true">
      <div className="flex h-[85dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-gray-100 px-5 py-4">
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">Chat with {peerLabel}</p>
            <h2 className="truncate text-lg font-black text-gray-900">{title || peerLabel}</h2>
            {subtitle ? <p className="truncate text-xs text-gray-500">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close chat"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-gray-100 text-gray-700 active:scale-95"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto bg-gray-50 px-4 py-4">
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
            </div>
          ) : messages.length === 0 ? (
            <p className="py-10 text-center text-sm text-gray-500">
              No messages yet. Say hello to the {peerLabel.toLowerCase()}.
            </p>
          ) : (
            <div className="space-y-3">
              {messages.map((message) => {
                const mine = message.senderRole === "DELIVERY_PARTNER"
                return (
                  <div key={message.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                    <div
                      className={`max-w-[80%] rounded-2xl px-3.5 py-2.5 ${
                        mine ? "bg-[#00B761] text-white" : "border border-gray-200 bg-white text-gray-900"
                      }`}
                    >
                      {!mine && message.senderName ? (
                        <p className="mb-0.5 text-[10px] font-bold text-gray-500">{message.senderName}</p>
                      ) : null}
                      {message.attachments?.length ? (
                        <div className="mb-1 flex flex-wrap gap-2">
                          {message.attachments.map((file) => (
                            <a key={file.path || file.url} href={file.url} target="_blank" rel="noreferrer">
                              <img
                                src={file.url}
                                alt={file.name || "Attachment"}
                                loading="lazy"
                                className="max-h-40 max-w-[10rem] rounded-lg object-cover"
                              />
                            </a>
                          ))}
                        </div>
                      ) : null}
                      {message.text ? (
                        <p className="whitespace-pre-wrap break-words text-sm">{message.text}</p>
                      ) : null}
                      <p className={`mt-1 text-[10px] ${mine ? "text-white/80" : "text-gray-400"}`}>
                        {clockTime(message.createdAt)}
                      </p>
                    </div>
                  </div>
                )
              })}
              <div ref={bottomRef} />
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-gray-100 bg-white px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                handleSend()
              }
            }}
            placeholder={`Message the ${peerLabel.toLowerCase()}...`}
            maxLength={2000}
            className="flex-1 rounded-xl border border-gray-300 bg-white px-4 py-3 text-sm text-gray-900 placeholder:text-gray-400 focus:border-[#00B761] focus:outline-none focus:ring-2 focus:ring-[#00B761]/30"
          />
          <button
            type="button"
            onClick={handleSend}
            disabled={sending || !draft.trim()}
            aria-label="Send"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#00B761] text-white disabled:opacity-50 active:scale-95"
          >
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
          </button>
        </div>
      </div>
    </div>
  )
}
