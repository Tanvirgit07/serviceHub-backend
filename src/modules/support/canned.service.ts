import { prisma } from "../../config/prisma.js";
import AppError from "../../errors/AppError.js";
import { cleanHtml, hasText } from "./support.shared.js";

const dto = (r: { id: string; label: string; body: string; createdAt: Date; updatedAt: Date }) => ({ id: r.id, label: r.label, body: r.body, createdAt: r.createdAt, updatedAt: r.updatedAt });
const isUnique = (e: unknown) => (e as { code?: string }).code === "P2002";

const list = async () => (await prisma.cannedReply.findMany({ orderBy: { label: "asc" } })).map(dto);
const create = async (adminId: string, input: { label: string; body: string }) => {
  const body = cleanHtml(input.body);
  if (!hasText(body, 3)) throw new AppError("Write the reply text", 400);
  try { return dto(await prisma.cannedReply.create({ data: { label: input.label.trim(), body, createdById: adminId } })); }
  catch (e) { if (isUnique(e)) throw new AppError("A canned reply with this name already exists", 409); throw e; }
};
const update = async (id: string, input: { label?: string; body?: string }) => {
  const row = await prisma.cannedReply.findUnique({ where: { id } });
  if (!row) throw new AppError("Canned reply not found", 404);
  const body = input.body === undefined ? undefined : cleanHtml(input.body);
  if (body !== undefined && !hasText(body, 3)) throw new AppError("Write the reply text", 400);
  try { return { before: dto(row), after: dto(await prisma.cannedReply.update({ where: { id }, data: { ...(input.label ? { label: input.label.trim() } : {}), ...(body !== undefined ? { body } : {}) } })) }; }
  catch (e) { if (isUnique(e)) throw new AppError("A canned reply with this name already exists", 409); throw e; }
};
const remove = async (id: string) => {
  const row = await prisma.cannedReply.findUnique({ where: { id } });
  if (!row) throw new AppError("Canned reply not found", 404);
  await prisma.cannedReply.delete({ where: { id } });
  return dto(row);
};

export const cannedService = { list, create, update, remove };
