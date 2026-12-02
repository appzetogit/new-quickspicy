-- Admin alerts (approval requests, withdrawals, chats, profile and bank change
-- requests...) were push + socket only, so the panel's notification list could
-- not show anything it could not rebuild from a pending queue. Each alert is
-- now kept per admin in food_notifications.
ALTER TYPE "OwnerType" ADD VALUE IF NOT EXISTS 'ADMIN';
ALTER TYPE "NotificationSource" ADD VALUE IF NOT EXISTS 'ADMIN_ALERT';
