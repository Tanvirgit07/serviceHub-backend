-- how the customer actually paid (bKash, Visa card, Bangla QR …), as reported by the gateway — display only
ALTER TABLE "Payment" ADD COLUMN "channel" TEXT;
ALTER TABLE "Order" ADD COLUMN "paymentChannel" TEXT;
