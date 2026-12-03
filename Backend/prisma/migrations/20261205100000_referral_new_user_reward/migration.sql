-- QA #122: only the customer who shared a code was paid; the friend who used
-- it got nothing. What the friend (the new customer) gets, credited to their
-- wallet when the code is applied. 0 keeps the old behaviour.
ALTER TABLE "food_referral_settings" ADD COLUMN "referralRewardReferee" DECIMAL(14,2) NOT NULL DEFAULT 0;
