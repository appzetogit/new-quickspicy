import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { chatAPI } from "@food/api"
import { useChatSocket } from "@food/hooks/useChatSocket"

/**
 * Order chat for the rider home screen (QA #49).
 *
 * Listens on the rider's socket room for order chat messages from the
 * restaurant or the customer, keeps an unread count per order and peer, and
 * pops a toast with an Open action, so a restaurant's message is seen even
 * when the chat sheet is closed. The counts are also loaded from the server for
 * the active order, so a message that arrived while the app was closed (it got
 * a push) still shows on the Chat button.
 */

const REQUEST_CONFIG = { contextModule: "delivery" }
const PEERS = ["RESTAURANT", "USER"]
const PEER_NAMES = { RESTAURANT: "restaurant", USER: "customer" }

const keyFor = (orderId, peerRole) => `${String(orderId)}:${peerRole}`

export default function useRiderOrderChat({ activeOrderId = null } = {}) {
  const [chat, setChat] = useState(null) // { orderId, peerRole }
  const [unread, setUnread] = useState({})
  const chatRef = useRef(null)
  chatRef.current = chat

  const token = useMemo(() => {
    try {
      return localStorage.getItem("delivery_accessToken") || ""
    } catch {
      return ""
    }
  }, [])

  const clearUnread = useCallback((orderId, peerRole) => {
    const key = keyFor(orderId, peerRole)
    setUnread((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }, [])

  const openChat = useCallback(
    (orderId, peerRole = "RESTAURANT") => {
      if (!orderId) return
      setChat({ orderId: String(orderId), peerRole })
      clearUnread(orderId, peerRole)
    },
    [clearUnread],
  )

  const closeChat = useCallback(() => setChat(null), [])

  // Unread counts for the active order, from the server.
  const loadUnread = useCallback(async () => {
    if (!activeOrderId) return
    try {
      const listed = await chatAPI.listConversations({ orderId: activeOrderId }, REQUEST_CONFIG)
      const rows = listed?.data?.data?.conversations ?? []
      setUnread((prev) => {
        const next = { ...prev }
        for (const peerRole of PEERS) {
          const thread = rows.find((c) => String(c?.peerToken || "").split(":")[0] === peerRole)
          const key = keyFor(activeOrderId, peerRole)
          const open = chatRef.current
          const isOpen = open && open.orderId === String(activeOrderId) && open.peerRole === peerRole
          const count = isOpen ? 0 : Number(thread?.unread) || 0
          if (count > 0) next[key] = count
          else delete next[key]
        }
        return next
      })
    } catch {
      // Counts are a convenience; the socket and the push still deliver.
    }
  }, [activeOrderId])

  useEffect(() => {
    loadUnread()
    if (!activeOrderId) return undefined
    const timer = window.setInterval(loadUnread, 20000)
    return () => window.clearInterval(timer)
  }, [activeOrderId, loadUnread])

  const handleMessage = useCallback(
    (payload) => {
      const message = payload?.message || payload
      if (!message?.orderId) return
      if (message.recipientRole !== "DELIVERY_PARTNER") return
      const peerRole = message.senderRole
      if (!PEERS.includes(peerRole)) return

      const open = chatRef.current
      if (open && open.orderId === String(message.orderId) && open.peerRole === peerRole) return

      const key = keyFor(message.orderId, peerRole)
      setUnread((prev) => ({ ...prev, [key]: (prev[key] || 0) + 1 }))

      try {
        if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
          navigator.vibrate(150)
        }
      } catch {
        // Vibration is optional.
      }

      const preview = message.text
        ? String(message.text).slice(0, 120)
        : message.attachments?.length
          ? "Sent a photo"
          : ""
      toast(`New message from ${message.senderName || PEER_NAMES[peerRole]}`, {
        id: `rider-chat-${key}`,
        description: preview,
        duration: 8000,
        action: {
          label: "Open",
          onClick: () => openChat(message.orderId, peerRole),
        },
      })
    },
    [openChat],
  )

  useChatSocket({ token, module: "delivery", onMessage: handleMessage, enabled: Boolean(token) })

  const unreadFor = useCallback(
    (orderId, peerRole) => (orderId ? unread[keyFor(orderId, peerRole)] || 0 : 0),
    [unread],
  )

  return { chat, openChat, closeChat, unreadFor }
}
