import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../utils/logger.js";

const { smtp, resendApiKey, emailEnabled, outboxMaxAttempts } = env.notifications;

/* ----------------------------------------------- queue ----------------------------------------------- */
export const enqueueEmail = (o: { userId?: string | null; to: string; subject: string; body: string }) =>
  prisma.outbox.create({ data: { channel: "EMAIL", userId: o.userId ?? null, to: o.to, subject: o.subject.slice(0, 200), body: o.body } });

/* ----------------------------------------------- senders ----------------------------------------------- */
export interface Sender { send(row: { to: string; subject: string; body: string }): Promise<void> }

let mailer: Transporter | null = null;
const emailSender: Sender = {
  async send({ to, subject, body }) {
    if (resendApiKey) {
      const from = smtp.from || "ServiceHub <onboarding@resend.dev>";
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${resendApiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: [to], subject, text: body }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(err?.message || `Resend HTTP ${res.status}`);
      }
      return;
    }
    mailer ??= nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    await mailer.sendMail({ from: smtp.from, to, subject, text: body });
  },
};

let override: Partial<Record<"EMAIL", Sender>> = {};
/** Tests plug a fake sender in here. */
export const setSenders = (o: Partial<Record<"EMAIL", Sender>>) => { override = o; };
const senderFor = (channel: "EMAIL"): Sender | null => override[channel] ?? (emailEnabled ? emailSender : null);

/* ----------------------------------------------- worker ----------------------------------------------- */
const BATCH = 25;
const backoffMs = (attempts: number) => Math.min(60 * 60_000, 30_000 * 2 ** (attempts - 1));

/** Sends due PENDING rows (`only` limits it to those ids — tests use it so they ignore the rest of a shared database). Safe to run from several processes: a row is claimed with a conditional update first. Returns how many were sent. */
export const processOutbox = async (now = new Date(), only?: string[]): Promise<number> => {
  const channels = (["EMAIL"] as const).filter((c) => senderFor(c));
  if (!channels.length) return 0;
  const due = await prisma.outbox.findMany({ where: { status: "PENDING", channel: { in: [...channels] }, nextAttemptAt: { lte: now }, ...(only ? { id: { in: only } } : {}) }, orderBy: { createdAt: "asc" }, take: BATCH });
  let sent = 0;
  for (const row of due) {
    // claim: push nextAttemptAt forward so a second worker skips it while we are sending
    const claim = await prisma.outbox.updateMany({ where: { id: row.id, status: "PENDING", nextAttemptAt: row.nextAttemptAt }, data: { nextAttemptAt: new Date(now.getTime() + 5 * 60_000) } });
    if (claim.count !== 1) continue;
    try {
      await senderFor("EMAIL")!.send(row);
      await prisma.outbox.update({ where: { id: row.id }, data: { status: "SENT", sentAt: new Date(), attempts: { increment: 1 }, lastError: null } });
      sent++;
    } catch (e) {
      const attempts = row.attempts + 1;
      const message = (e instanceof Error ? e.message : "send failed").slice(0, 300);
      const failed = attempts >= outboxMaxAttempts;
      await prisma.outbox.update({ where: { id: row.id }, data: { attempts, lastError: message, status: failed ? "FAILED" : "PENDING", nextAttemptAt: new Date(Date.now() + backoffMs(attempts)) } });
      logger.warn("outbox send failed", { outboxId: row.id, channel: row.channel, attempts, final: failed });
    }
  }
  return sent;
};

let timer: NodeJS.Timeout | null = null;
export const startOutboxWorker = () => {
  if (timer || env.nodeEnv === "test") return;
  if (!emailEnabled) { logger.info("Outbox worker idle: no SMTP configured, e-mail stays queued"); return; }
  const tick = () => processOutbox().catch((e) => logger.error("outbox worker failed", { error: e instanceof Error ? e.message : "unknown" }));
  timer = setInterval(tick, env.notifications.outboxIntervalMs);
  timer.unref();
  void tick();
};
export const stopOutboxWorker = () => { if (timer) clearInterval(timer); timer = null; };
