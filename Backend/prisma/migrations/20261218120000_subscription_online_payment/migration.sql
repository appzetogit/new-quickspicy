-- A restaurant paying its subscription invoice online (Cashfree).
ALTER TYPE "SubscriptionTxnType" ADD VALUE IF NOT EXISTS 'online_payment';
